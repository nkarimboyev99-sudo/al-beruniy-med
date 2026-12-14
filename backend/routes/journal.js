const express = require('express');
const router = express.Router();
const PatientDiagnosis = require('../models/PatientDiagnosis');
const Patient = require('../models/Patient');
const Category = require('../models/Category');
const Diagnosis = require('../models/Diagnosis');
const { auth, doctorOrAdmin } = require('../middleware/auth');
const { getDiagnosisPaymentAmount, getDiagnosisSubtotal } = require('../utils/finance');
const { syncDiagnosisTransaction } = require('./patientDiagnoses');

const normalizeText = (value) => (value || '').toString().trim().toLowerCase();
const toId = (value) => {
    if (!value) return '';
    if (typeof value === 'string') return value;
    if (value._id) return value._id.toString();
    return value.toString();
};

const isResultConfirmed = (results = {}) => results.isConfirmed === true ||
    (results.isConfirmed === undefined && !!results.savedAt);

const getJournalDate = (pd) => pd.results?.savedAt || pd.createdAt;

const rowMatchesCategory = (values = {}, categoryId, categoryName) => {
    if (!categoryId) return true;
    const rowCategoryId = toId(values._categoryId);
    const rowCategoryName = normalizeText(values._categoryName);

    if (!rowCategoryId && !rowCategoryName) return true;

    return (rowCategoryId && rowCategoryId === categoryId) ||
        (rowCategoryName && rowCategoryName === normalizeText(categoryName));
};

const entryMatchesCategory = (pd, categoryId, categoryName) => {
    if (!categoryId) return true;

    if (Array.isArray(pd.diagnosisPrices) && pd.diagnosisPrices.some(dp =>
        toId(dp.categoryId) === categoryId ||
        normalizeText(dp.categoryName) === normalizeText(categoryName)
    )) {
        return true;
    }

    if (toId(pd.diagnosis?.category) === categoryId) return true;

    return (pd.results?.rows || []).some(row => rowMatchesCategory(row.values || {}, categoryId, categoryName));
};

const addResultValue = (target, key, value) => {
    if (!key || value === undefined || value === null || value === '') return;
    target[key] = value;
};

// Narx faqat tanlangan kategoriya (analiz turi) bo'yicha hisoblanadi.
// Bitta PatientDiagnosis bir nechta kategoriyadagi analizlarni o'z ichiga olishi mumkin;
// Jurnalda har bir tabda umumiy summa emas, faqat shu tabga tegishli narx ko'rinadi.
// Chegirma berilgan bo'lsa chegirmali narx, bo'lmasa analizning asl narxi ko'rsatiladi.
const toMoneyNumber = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
};

const priceMatchesCategory = (dp, categoryId, categoryName) => {
    if (!categoryId) return true;
    return (dp.categoryId && toId(dp.categoryId) === categoryId) ||
        (dp.categoryName && normalizeText(dp.categoryName) === normalizeText(categoryName));
};

const getCategorySubtotal = (pd, categoryId, categoryName) => {
    const prices = Array.isArray(pd.diagnosisPrices) ? pd.diagnosisPrices : [];
    return prices
        .filter(dp => priceMatchesCategory(dp, categoryId, categoryName))
        .reduce((sum, dp) => sum + Math.max(0, toMoneyNumber(dp.price)), 0);
};

const getDiscountPercent = (pd) => Math.min(100, Math.max(0, toMoneyNumber(pd.discountPercent)));
const getFixedDiscount = (pd) => Math.max(0, toMoneyNumber(pd.discount));

// Natijalarda ko'ringan, lekin narxi saqlanmagan analizlar uchun joriy narxlar
const buildCurrentPriceLookup = (categoryDiagnoses = []) => {
    const byId = new Map();
    const byName = new Map();
    categoryDiagnoses.forEach(d => {
        const price = Math.max(0, toMoneyNumber(d.price));
        if (d._id) byId.set(toId(d._id), price);
        if (d.name) byName.set(normalizeText(d.name), price);
    });
    return { byId, byName };
};

const getFallbackCategorySubtotal = (pd, lookup, categoryId, categoryName) => {
    if (!lookup || !categoryId) return 0;
    const seen = new Set();
    let sum = 0;
    const add = (diagnosisId, name) => {
        const id = toId(diagnosisId);
        const key = id || normalizeText(name);
        if (!key || seen.has(key)) return;
        let price;
        if (id && lookup.byId.has(id)) price = lookup.byId.get(id);
        else if (name && lookup.byName.has(normalizeText(name))) price = lookup.byName.get(normalizeText(name));
        if (price === undefined) return;
        seen.add(key);
        sum += price;
    };

    const columns = Array.isArray(pd.results?.columns) ? pd.results.columns : [];
    const idName = columns[0]?.id || 'col_1';
    (pd.results?.rows || []).forEach(row => {
        const values = row.values || {};
        if (!rowMatchesCategory(values, categoryId, categoryName)) return;
        add(values._diagnosisId, values[idName]);
    });

    const mainDiagnosis = pd.diagnosis;
    if (mainDiagnosis && toId(mainDiagnosis.category) === categoryId) {
        add(mainDiagnosis._id, mainDiagnosis.name);
    }

    return sum;
};

const getCategoryPrice = (pd, categoryId, categoryName, fallbackSubtotal = 0) => {
    const payable = getDiagnosisPaymentAmount(pd);
    if (!categoryId) return payable;

    const allSubtotal = getDiagnosisSubtotal(pd);
    const savedSubtotal = getCategorySubtotal(pd, categoryId, categoryName);
    // Saqlangan narx bo'lmasa, natijalar bo'yicha joriy narxdan foydalanamiz
    const categorySubtotal = savedSubtotal > 0 ? savedSubtotal : Math.max(0, toMoneyNumber(fallbackSubtotal));

    // Kategoriya narxi aniqlanmasa: boshqa narxlar ham yo'q bo'lsa jami summani ko'rsatamiz
    if (categorySubtotal <= 0) return allSubtotal <= 0 ? payable : 0;

    // Chegirma berilgan bo'lsa chegirmali narx
    const percent = getDiscountPercent(pd);
    if (percent > 0) {
        return Math.max(0, Math.round(categorySubtotal * (100 - percent) / 100));
    }

    const fixedDiscount = getFixedDiscount(pd);
    if (fixedDiscount > 0 && allSubtotal > 0) {
        const share = Math.min(categorySubtotal, Math.round(fixedDiscount * categorySubtotal / allSubtotal));
        return Math.max(0, categorySubtotal - share);
    }

    // Chegirma yo'q bo'lsa asl narx
    return categorySubtotal;
};

// Jurnalda bitta tab narxi tahrirlanganda faqat shu kategoriyaga tegishli
// diagnosisPrices yozuvlari o'zgartiriladi, umumiy summa farq miqdoriga yangilanadi.
const applyCategoryPriceEdit = (pd, categoryId, categoryName, targetCategoryPrice, fallbackSubtotal = 0) => {
    const target = Math.max(0, toMoneyNumber(targetCategoryPrice));
    const priceEntries = Array.isArray(pd.diagnosisPrices) ? pd.diagnosisPrices : [];
    const matchingIndexes = priceEntries
        .map((dp, idx) => (priceMatchesCategory(dp, categoryId, categoryName) ? idx : -1))
        .filter(idx => idx >= 0);

    // Kategoriya bo'yicha narx bo'linmasi yo'q — eski xatti-harakat (umumiy summani yozish)
    if (!categoryId || matchingIndexes.length === 0) {
        pd.totalAmount = target;
        return;
    }

    const payableBefore = getDiagnosisPaymentAmount(pd);
    const allSubtotalBefore = getDiagnosisSubtotal(pd);
    const categorySubtotalBefore = matchingIndexes.reduce(
        (sum, idx) => sum + Math.max(0, toMoneyNumber(priceEntries[idx].price)), 0
    );
    const displayBefore = getCategoryPrice(pd, categoryId, categoryName, fallbackSubtotal);
    const displayDelta = target - displayBefore;
    if (displayDelta === 0) return;

    // Ko'rinadigan (chegirmali) narxni gross narxga aylantiramiz
    let grossFactor = 1;
    const percent = getDiscountPercent(pd);
    if (percent > 0) {
        grossFactor = (100 - percent) / 100;
    } else {
        const fixedDiscount = getFixedDiscount(pd);
        if (fixedDiscount > 0 && allSubtotalBefore > 0) {
            grossFactor = Math.max(0.01, 1 - fixedDiscount / allSubtotalBefore);
        }
    }
    const desiredSubtotal = Math.max(0, Math.round(target / (grossFactor || 1)));
    const deltaGross = desiredSubtotal - categorySubtotalBefore;

    let remaining = deltaGross;
    matchingIndexes.forEach((entryIdx, pos) => {
        const entry = priceEntries[entryIdx];
        const currentPrice = Math.max(0, toMoneyNumber(entry.price));
        let share;
        if (categorySubtotalBefore <= 0) {
            // Narxlar 0 bo'lsa butun farqni bitta yozuvga qo'yamiz
            share = pos === 0 ? remaining : 0;
        } else if (pos === matchingIndexes.length - 1) {
            share = remaining;
        } else {
            share = Math.round(deltaGross * currentPrice / categorySubtotalBefore);
        }
        remaining -= share;
        entry.price = Math.max(0, currentPrice + share);
    });

    pd.totalAmount = Math.max(0, payableBefore + displayDelta);
    pd.markModified('diagnosisPrices');
};

const extractResultValues = (pd, categoryId, categoryName) => {
    const resultValues = {};

    if (!pd.results) return resultValues;

    const columns = Array.isArray(pd.results.columns) ? pd.results.columns : [];
    const idName = columns[0]?.id || 'col_1';
    const idResult = columns[1]?.id || 'col_2';

    (pd.results.rows || []).forEach(row => {
        const values = row.values || {};
        if (!rowMatchesCategory(values, categoryId, categoryName)) return;

        const resultValue = values[idResult];
        const testName = values[idName];
        const diagnosisId = toId(values._diagnosisId);

        addResultValue(resultValues, diagnosisId ? `diagnosis:${diagnosisId}` : '', resultValue);
        addResultValue(resultValues, testName, resultValue);

        Object.entries(values).forEach(([key, value]) => {
            if (key.startsWith('_') || key === idName || key === idResult) return;
            if (value && typeof value === 'object') return;
            addResultValue(resultValues, key, value);
        });
    });

    if (pd.results.values && typeof pd.results.values === 'object') {
        Object.entries(pd.results.values).forEach(([key, value]) => addResultValue(resultValues, key, value));
    }

    return resultValues;
};

// Get categories for Journal tabs
router.get('/categories', auth, doctorOrAdmin, async (req, res) => {
    try {
        const categories = await Category.find({ isActive: true }).sort({ order: 1, createdAt: 1 }).lean();
        res.json(categories);
    } catch (error) {
        res.status(500).json({ message: 'Kategoriyalarni olishda xatolik' });
    }
});

// Get Journal entries by category and filters
router.get('/', auth, doctorOrAdmin, async (req, res) => {
    try {
        const { categoryId, month, search, dateFrom, dateTo } = req.query;

        let query = { isActive: true };

        // Filter by date range or month. Results saved date is handled after fetching.
        if (month && typeof month === 'string' && month.includes('-')) {
            const [yearStr, monthStr] = month.split('-');
            const year = parseInt(yearStr, 10);
            const mon = parseInt(monthStr, 10) - 1;
            if (!isNaN(year) && !isNaN(mon)) {
                const start = new Date(year, mon, 1);
                const end = new Date(year, mon + 1, 0, 23, 59, 59, 999);
                query.$or = [
                    { 'results.savedAt': { $gte: start, $lte: end } },
                    { 'results.savedAt': { $exists: false }, createdAt: { $gte: start, $lte: end } },
                    { 'results.savedAt': null, createdAt: { $gte: start, $lte: end } }
                ];
            }
        } else if (dateFrom || dateTo) {
            const dateQuery = {};
            if (dateFrom) dateQuery.$gte = new Date(dateFrom);
            if (dateTo) {
                const end = new Date(dateTo);
                end.setHours(23, 59, 59, 999);
                dateQuery.$lte = end;
            }
            query.$or = [
                { 'results.savedAt': dateQuery },
                { 'results.savedAt': { $exists: false }, createdAt: dateQuery },
                { 'results.savedAt': null, createdAt: dateQuery }
            ];
        }

        const patientDiagnoses = await PatientDiagnosis.find(query)
            .populate('patient', 'fullName dailyNumber referringDoctor phone gender age ageType createdAt')
            .populate({ path: 'diagnosis', select: 'category name code' })
            .populate('doctor', 'fullName')
            .sort({ createdAt: -1 })
            .lean();

        // Get target Category
        let selectedCategory = null;
        if (categoryId) {
            selectedCategory = await Category.findById(categoryId).lean();
        }

        // Get diagnoses for columns in selected category
        let categoryDiagnoses = [];
        if (selectedCategory) {
            categoryDiagnoses = await Diagnosis.find({
                category: selectedCategory._id,
                isActive: true
            }).sort({ order: 1, createdAt: 1 }).lean();
        }
        const priceLookup = selectedCategory ? buildCurrentPriceLookup(categoryDiagnoses) : null;

        // Filter patient diagnoses relevant to selected category if specified
        const filteredEntries = patientDiagnoses.filter(pd =>
            entryMatchesCategory(pd, categoryId, selectedCategory?.name)
        );

        // Format rows for Journal table
        const rows = filteredEntries.map(pd => {
            const patient = pd.patient || {};
            const resultValues = extractResultValues(pd, categoryId, selectedCategory?.name);

            let formattedDate = '';
            try {
                const journalDate = getJournalDate(pd);
                if (journalDate) {
                    formattedDate = new Date(journalDate).toISOString().split('T')[0];
                }
            } catch (e) {
                formattedDate = '';
            }

            return {
                _id: pd._id,
                patientId: patient._id || null,
                dailyNumber: pd.dailyNumber || patient.dailyNumber || '-',
                patientName: patient.fullName || pd.patientName || 'Noma\'lum',
                date: formattedDate,
                createdAt: pd.createdAt,
                referringDoctor: pd.customReferringDoctor || patient.referringDoctor || 'amb',
                totalPrice: pd.totalAmount || 0,
                categoryPrice: getCategoryPrice(
                    pd,
                    categoryId,
                    selectedCategory?.name,
                    getFallbackCategorySubtotal(pd, priceLookup, categoryId, selectedCategory?.name)
                ),
                results: resultValues,
                customValues: pd.journalCustomValues || {},
                hasResults: isResultConfirmed(pd.results)
            };
        });

        res.json({
            category: selectedCategory,
            testNames: categoryDiagnoses.map(d => ({ _id: d._id, name: d.name, code: d.code, order: d.order })),
            patients: rows
        });
    } catch (error) {
        console.error('Error fetching journal:', error);
        res.status(500).json({ message: 'Jurnal ma\'lumotlarini olishda xatolik' });
    }
});

// Add a new journal entry manually
router.post('/entry', auth, doctorOrAdmin, async (req, res) => {
    try {
        const { patientName, categoryId, referringDoctor, totalPrice, date, results } = req.body;

        if (!patientName) {
            return res.status(400).json({ message: 'Bemor F.I.O kiritilishi shart' });
        }

        const { getNextDailyNumber } = require('../utils/dailyNumber');
        const dailyNum = await getNextDailyNumber();

        // Mavjud bemorni qidirish (bugungi sana ichida)
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);
        let patient = await Patient.findOne({
            fullName: new RegExp(`^\\s*${patientName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').trim()}\\s*$`, 'i'),
            createdAt: { $gte: todayStart }
        });

        if (!patient) {
            patient = await Patient.create({
                fullName: patientName,
                referringDoctor: referringDoctor || 'amb',
                dailyNumber: dailyNum,
                registeredBy: req.user._id
            });
        }

        let selectedCat = null;
        if (categoryId) {
            selectedCat = await Category.findById(categoryId);
        }

        const entryDate = date ? new Date(date) : new Date();

        const newEntry = await PatientDiagnosis.create({
            patient: patient._id,
            patientName: patient.fullName,
            doctor: req.user._id,
            doctorName: req.user.fullName,
            diagnosisName: selectedCat ? selectedCat.name : 'Laboratoriya Jurnali',
            dailyNumber: dailyNum,
            customReferringDoctor: referringDoctor || 'amb',
            totalAmount: Number(totalPrice) || 0,
            diagnosisPrices: selectedCat ? [{
                categoryId: selectedCat._id,
                categoryName: selectedCat.name,
                price: Number(totalPrice) || 0
            }] : [],
            results: {
                title: selectedCat ? selectedCat.name : 'Jurnal Yozuvi',
                savedAt: entryDate,
                isConfirmed: true,
                rows: [{
                    values: results || {}
                }]
            },
            createdAt: entryDate
        });

        res.status(201).json({ success: true, message: 'Yangi yozuv qo\'shildi', entry: newEntry });
    } catch (error) {
        console.error('Error creating journal entry:', error);
        res.status(500).json({ message: 'Yangi yozuv qo\'shishda xatolik' });
    }
});

// Update a journal entry (inline edit)
router.put('/entry/:id', auth, doctorOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { referringDoctor, totalPrice, categoryId, results, customValues } = req.body;

        const pd = await PatientDiagnosis.findById(id);
        if (!pd) {
            return res.status(404).json({ message: 'Analiz topilmadi' });
        }

        if (referringDoctor !== undefined) {
            pd.customReferringDoctor = referringDoctor;
            if (pd.patient) {
                await Patient.findByIdAndUpdate(pd.patient, { referringDoctor });
            }
        }

        if (totalPrice !== undefined) {
            const selectedCategory = categoryId ? await Category.findById(categoryId).lean() : null;
            let fallbackSubtotal = 0;
            if (categoryId) {
                const catDiagnoses = await Diagnosis.find({ category: categoryId, isActive: true }).lean();
                fallbackSubtotal = getFallbackCategorySubtotal(
                    pd,
                    buildCurrentPriceLookup(catDiagnoses),
                    categoryId,
                    selectedCategory?.name
                );
            }
            applyCategoryPriceEdit(pd, categoryId, selectedCategory?.name, totalPrice, fallbackSubtotal);
        }

        if (results && typeof results === 'object') {
            if (!pd.results) pd.results = { rows: [{ values: {} }] };
            if (!Array.isArray(pd.results.rows) || pd.results.rows.length === 0) {
                pd.results.rows = [{ values: {} }];
            }
            pd.results.rows[0].values = { ...pd.results.rows[0].values, ...results };
            pd.markModified('results');
        }

        if (customValues && typeof customValues === 'object') {
            pd.journalCustomValues = { ...pd.journalCustomValues, ...customValues };
            pd.markModified('journalCustomValues');
        }

        await pd.save();

        // Narx tahriri Hisob-kitobdagi moliya yozuviga ham darhol sinxronlanadi
        if (totalPrice !== undefined) {
            await syncDiagnosisTransaction(pd, req.user._id);
        }

        res.json({ success: true, message: 'Jurnal yozuvi yangilandi', entry: pd });
    } catch (error) {
        console.error('Error updating journal entry:', error);
        res.status(500).json({ message: 'Jurnal yozuvini yangilashda xatolik' });
    }
});

module.exports = router;

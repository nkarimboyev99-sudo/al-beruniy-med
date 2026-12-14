const express = require('express');
const crypto = require('crypto');
const Transaction = require('../models/Transaction');
const Patient = require('../models/Patient');
const { auth, adminOnly, doctorOrAdmin } = require('../middleware/auth');
const {
    getDiagnosisPaymentAmount
} = require('../utils/finance');

const router = express.Router();

const PatientDiagnosis = require('../models/PatientDiagnosis');
let accountingSyncPromise = null;

async function cleanupDuplicatePatients() {
    try {
        const patients = await Patient.find({}).sort({ createdAt: 1 }).lean();
        const grouped = new Map();

        for (const p of patients) {
            const normName = (p.fullName || '').trim().toLowerCase();
            const phone = (p.phone || '').trim();
            const dateStr = p.createdAt ? new Date(p.createdAt).toISOString().split('T')[0] : '';
            const key = phone ? `${normName}:${phone}:${dateStr}` : `${normName}:${dateStr}`;

            if (!grouped.has(key)) {
                grouped.set(key, []);
            }
            grouped.get(key).push(p);
        }

        for (const list of grouped.values()) {
            if (list.length < 2) continue;
            const primaryId = list[0]._id;
            const duplicateIds = list.slice(1).map(p => p._id);

            console.log(`🧹 Merging ${duplicateIds.length} duplicate Patient records into primary ${primaryId}...`);

            await PatientDiagnosis.updateMany(
                { patient: { $in: duplicateIds } },
                { $set: { patient: primaryId } }
            );

            await Transaction.updateMany(
                { patient: { $in: duplicateIds } },
                { $set: { patient: primaryId } }
            );

            await Patient.deleteMany({ _id: { $in: duplicateIds } });
        }
    } catch (e) {
        console.error('Error in cleanupDuplicatePatients:', e);
    }
}

async function cleanupDuplicateDiagnoses() {
    try {
        const activeDiagnoses = await PatientDiagnosis.find({ isActive: true }).sort({ createdAt: 1 }).lean();
        const grouped = new Map();

        for (const diag of activeDiagnoses) {
            const pid = diag.patient ? diag.patient.toString() : '';
            const rawName = diag.diagnosisName || '';
            const normalizedName = rawName.replace(/^Analiz:\s*/i, '').trim().toLowerCase();
            const dateStr = diag.createdAt ? new Date(diag.createdAt).toISOString().split('T')[0] : '';
            const amount = diag.totalAmount || 0;
            const key = `${pid}:${normalizedName}:${amount}:${dateStr}`;

            if (!grouped.has(key)) {
                grouped.set(key, []);
            }
            grouped.get(key).push(diag);
        }

        const duplicateDiagnosisIds = [];
        for (const list of grouped.values()) {
            if (list.length < 2) continue;
            for (let i = 1; i < list.length; i++) {
                duplicateDiagnosisIds.push(list[i]._id);
            }
        }

        if (duplicateDiagnosisIds.length > 0) {
            console.log(`🧹 Cleaning up ${duplicateDiagnosisIds.length} duplicate PatientDiagnosis entries...`);
            await PatientDiagnosis.updateMany(
                { _id: { $in: duplicateDiagnosisIds } },
                { $set: { isActive: false } }
            );
            await Transaction.deleteMany({ patientDiagnosis: { $in: duplicateDiagnosisIds } });
        }

        const incomeTx = await Transaction.find({ type: 'income' }).sort({ date: 1 }).lean();
        const txGrouped = new Map();

        for (const tx of incomeTx) {
            const pid = tx.patient ? tx.patient.toString() : '';
            const desc = (tx.description || '').replace(/^Analiz:\s*/i, '').trim().toLowerCase();
            const dateStr = tx.date ? new Date(tx.date).toISOString().split('T')[0] : '';
            const pdId = tx.patientDiagnosis ? tx.patientDiagnosis.toString() : '';
            const amount = tx.amount || 0;

            let key = '';
            if (pdId) {
                key = `pd:${pdId}`;
            } else {
                key = `raw:${pid}:${desc}:${amount}:${dateStr}:${tx.paymentMethod || 'cash'}`;
            }

            if (!txGrouped.has(key)) {
                txGrouped.set(key, []);
            }
            txGrouped.get(key).push(tx);
        }

        const duplicateTxIds = [];
        for (const list of txGrouped.values()) {
            if (list.length < 2) continue;
            for (let i = 1; i < list.length; i++) {
                duplicateTxIds.push(list[i]._id);
            }
        }

        if (duplicateTxIds.length > 0) {
            console.log(`🧹 Cleaning up ${duplicateTxIds.length} duplicate Transaction entries...`);
            await Transaction.deleteMany({ _id: { $in: duplicateTxIds } });
        }
    } catch (e) {
        console.error('Error cleaning up duplicate diagnoses/transactions:', e);
    }
}

function deduplicateTransactions(transactions) {
    const seen = new Set();
    const result = [];

    for (const t of transactions) {
        let key = '';
        if (t.patientDiagnosis) {
            const pdId = t.patientDiagnosis._id ? t.patientDiagnosis._id.toString() : t.patientDiagnosis.toString();
            key = `pd:${pdId}`;
        } else {
            const pid = t.patient ? (t.patient._id ? t.patient._id.toString() : t.patient.toString()) : '';
            const dateStr = t.date ? new Date(t.date).toISOString().split('T')[0] : '';
            const desc = (t.description || '').replace(/^Analiz:\s*/i, '').trim().toLowerCase();
            key = `raw:${pid}:${desc}:${t.amount}:${dateStr}:${t.type}:${t.paymentMethod}`;
        }

        if (!seen.has(key)) {
            seen.add(key);
            result.push(t);
        }
    }

    return result;
}

// To'liq sinxronizatsiya og'ir (butun bazani skanlaydi). Yangi/o'zgargan analizlar uchun
// Transaction darhol syncDiagnosisTransaction orqali yoziladi, shuning uchun bu to'liq
// tekshiruvni har so'rovda emas, balki daqiqada bir martadan ko'p bo'lmagan holda bajaramiz.
let accountingSyncLastRun = 0;
const ACCOUNTING_SYNC_INTERVAL_MS = 5 * 60 * 1000;

async function ensureAccountingSync(creatorId = null) {
    if (accountingSyncPromise) return accountingSyncPromise;
    if (Date.now() - accountingSyncLastRun < ACCOUNTING_SYNC_INTERVAL_MS) return;

    accountingSyncPromise = (async () => {
        // DIQQAT: cleanupDuplicatePatients/cleanupDuplicateDiagnoses har bir GET so'rovida
        // butun bazani skanlab o'chirish/birlashtirish qilardi va hisobotni juda sekinlashtirardi.
        // Ular endi faqat POST /api/transactions/cleanup-duplicates orqali qo'lda chaqiriladi.

        const activePatientIds = await Patient.distinct('_id');

        const activeDiagnoses = await PatientDiagnosis.find({
            isActive: true,
            patient: { $in: activePatientIds }
        }).select('patient diagnosisName totalAmount diagnosisPrices discount discountPercent paymentMethod createdAt doctor').lean();

        const activeDiagnosisIds = activeDiagnoses.map(d => d._id);

        const deleteQuery = [];
        // excluded: true bo'lgan yozuvlar audit uchun saqlanadi (o'chirilmaydi)
        if (activePatientIds.length > 0) {
            deleteQuery.push({ excluded: { $ne: true }, patient: { $exists: true, $ne: null, $nin: activePatientIds } });
        }
        if (activeDiagnosisIds.length > 0) {
            deleteQuery.push({ excluded: { $ne: true }, patientDiagnosis: { $exists: true, $ne: null, $nin: activeDiagnosisIds } });
        }
        if (deleteQuery.length > 0) {
            await Transaction.deleteMany({ $or: deleteQuery });
        }

        let defaultCreatorId = creatorId;
        if (!defaultCreatorId) {
            const User = require('../models/User');
            const adminUser = await User.findOne({ role: 'admin' }).select('_id').lean();
            if (adminUser) defaultCreatorId = adminUser._id;
        }

        const existingTx = await Transaction.find({
            patientDiagnosis: { $in: activeDiagnosisIds }
        }).select('patientDiagnosis amount paymentMethod').lean();

        const existingMap = new Map();
        existingTx.forEach(tx => {
            if (tx.patientDiagnosis) {
                existingMap.set(tx.patientDiagnosis.toString(), tx);
            }
        });

        const bulkOps = [];
        const toDeleteIds = [];

        for (const diagnosis of activeDiagnoses) {
            const amount = getDiagnosisPaymentAmount(diagnosis);
            if (amount <= 0) {
                toDeleteIds.push(diagnosis._id);
                continue;
            }

            const existing = existingMap.get(diagnosis._id.toString());
            const paymentMethod = diagnosis.paymentMethod || 'cash';

            if (existing && existing.amount === amount && existing.paymentMethod === paymentMethod) {
                continue;
            }

            const discountPercent = diagnosis.discountPercent || 0;
            const discountStr = discountPercent > 0 ? ` (${discountPercent}% chegirma)` : '';
            const createdBy = diagnosis.doctor?._id || diagnosis.doctor || defaultCreatorId;

            bulkOps.push({
                updateOne: {
                    filter: { patientDiagnosis: diagnosis._id },
                    update: {
                        $set: {
                            type: 'income',
                            category: 'service',
                            amount,
                            description: `Analiz: ${diagnosis.diagnosisName || ''}${discountStr}`.trim(),
                            patient: diagnosis.patient,
                            patientDiagnosis: diagnosis._id,
                            paymentMethod,
                            date: diagnosis.createdAt || new Date(),
                            ...(createdBy ? { createdBy } : {})
                        }
                    },
                    upsert: true
                }
            });
        }

        if (toDeleteIds.length > 0) {
            bulkOps.push({
                deleteMany: {
                    filter: { patientDiagnosis: { $in: toDeleteIds } }
                }
            });
        }

        if (bulkOps.length > 0) {
            await Transaction.bulkWrite(bulkOps);
        }
    })().catch(err => {
        console.error('Accounting sync error:', err);
    }).finally(() => {
        accountingSyncLastRun = Date.now();
        accountingSyncPromise = null;
    });

    return accountingSyncPromise;
}

async function buildAccountingEntries(filter, creatorId = null) {
    await ensureAccountingSync(creatorId);

    // DIQQAT: patientDiagnosis ni populate qilmaymiz! Uning ichida katta "diagnosisPrices"
    // ro'yxati bor edi va javob 48+ MB bo'lib, hisobot sahifasini 80-100 soniya sekinlashtirardi.
    // Deduplikatsiya uchun faqat patientDiagnosis ObjectId ning o'zi yetarli.
    const transactions = await Transaction.find({ ...filter, excluded: { $ne: true } })
        .populate('patient', 'fullName')
        .populate('medicine', 'name')
        .populate('createdBy', 'fullName')
        .sort({ date: -1 })
        .lean();

    return deduplicateTransactions(transactions);
}
// Get all transactions
router.get('/', auth, adminOnly, async (req, res) => {
    try {
        const { startDate, endDate, type, category } = req.query;
        const filter = {};

        if (type) filter.type = type;
        if (category) filter.category = category;

        if (startDate || endDate) {
            filter.date = {};
            if (startDate) filter.date.$gte = new Date(startDate);
            if (endDate) filter.date.$lte = new Date(endDate);
        }

        // Only include transactions for active (existing) patients
        const transactions = await buildAccountingEntries(filter, req.user._id);
        res.json(transactions);
    } catch (error) {
        res.status(500).json({ message: 'Server xatosi' });
    }
});

// Get summary statistics
router.get('/summary', auth, adminOnly, async (req, res) => {
    try {
        const { startDate, endDate } = req.query;
        const filter = {};

        if (startDate || endDate) {
            filter.date = {};
            if (startDate) filter.date.$gte = new Date(startDate);
            if (endDate) filter.date.$lte = new Date(endDate);
        }

        // Only include transactions for active (existing) patients
        const transactions = await buildAccountingEntries(filter, req.user._id);

        const summary = {
            totalIncome: 0,
            totalExpense: 0,
            netProfit: 0,
            byCategory: {}
        };

        transactions.forEach(t => {
            if (t.type === 'income') {
                summary.totalIncome += t.amount;
            } else {
                summary.totalExpense += t.amount;
            }

            if (!summary.byCategory[t.category]) {
                summary.byCategory[t.category] = { income: 0, expense: 0 };
            }
            summary.byCategory[t.category][t.type] += t.amount;
        });

        summary.netProfit = summary.totalIncome - summary.totalExpense;

        res.json(summary);
    } catch (error) {
        res.status(500).json({ message: 'Server xatosi' });
    }
});

// Get daily summary for chart
router.get('/daily', auth, adminOnly, async (req, res) => {
    try {
        const { days = 7 } = req.query;
        const startDate = new Date();
        startDate.setDate(startDate.getDate() - parseInt(days));
        const filter = {
            date: { $gte: startDate }
        };

        const transactions = await buildAccountingEntries(filter, req.user._id);
        const grouped = {};
        transactions.forEach(t => {
            const d = new Date(t.date);
            const key = new Date(d.getFullYear(), d.getMonth(), d.getDate()).toISOString().split('T')[0];
            const groupKey = `${key}:${t.type}`;
            grouped[groupKey] = grouped[groupKey] || { _id: { date: key, type: t.type }, total: 0 };
            grouped[groupKey].total += Number(t.amount || 0);
        });

        res.json(Object.values(grouped).sort((a, b) => a._id.date.localeCompare(b._id.date)));
    } catch (error) {
        res.status(500).json({ message: 'Server xatosi' });
    }
});

// Create transaction
router.post('/', auth, doctorOrAdmin, async (req, res) => {
    try {
        const { type, category, amount, description, patient, medicine, quantity, paymentMethod, date } = req.body;

        const transaction = await Transaction.create({
            type,
            category,
            amount,
            description,
            patient,
            medicine,
            quantity,
            paymentMethod,
            date: date || new Date(),
            createdBy: req.user._id
        });

        const populated = await Transaction.findById(transaction._id)
            .populate('patient', 'fullName')
            .populate('medicine', 'name')
            .populate('createdBy', 'fullName');

        res.status(201).json(populated);
    } catch (error) {
        console.error('Transaction error:', error);
        res.status(500).json({ message: 'Server xatosi' });
    }
});

// Update transaction
router.put('/:id', auth, adminOnly, async (req, res) => {
    try {
        const transaction = await Transaction.findByIdAndUpdate(
            req.params.id,
            req.body,
            { new: true }
        )
            .populate('patient', 'fullName')
            .populate('medicine', 'name');

        if (!transaction) {
            return res.status(404).json({ message: 'Tranzaksiya topilmadi' });
        }

        res.json(transaction);
    } catch (error) {
        res.status(500).json({ message: 'Server xatosi' });
    }
});

// Delete transaction
router.delete('/:id', auth, adminOnly, async (req, res) => {
    try {
        const transaction = await Transaction.findByIdAndDelete(req.params.id);

        if (!transaction) {
            return res.status(404).json({ message: 'Tranzaksiya topilmadi' });
        }

        if (transaction.patientDiagnosis) {
            await PatientDiagnosis.findByIdAndUpdate(transaction.patientDiagnosis, { isActive: false });
        }

        res.json({ message: 'Tranzaksiya o\'chirildi' });
    } catch (error) {
        res.status(500).json({ message: 'Server xatosi' });
    }
});

// Bulk delete transactions
router.post('/bulk-delete', auth, adminOnly, async (req, res) => {
    try {
        const { ids } = req.body;
        if (!Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ message: 'O\'chirish uchun tranzaksiyalar tanlanmagan' });
        }

        const transactions = await Transaction.find({ _id: { $in: ids } }).select('patientDiagnosis').lean();
        const pdIds = transactions.filter(t => t.patientDiagnosis).map(t => t.patientDiagnosis);

        if (pdIds.length > 0) {
            await PatientDiagnosis.updateMany(
                { _id: { $in: pdIds } },
                { $set: { isActive: false } }
            );
        }

        await Transaction.deleteMany({ _id: { $in: ids } });

        res.json({ message: `${ids.length} ta tranzaksiya o'chirildi` });
    } catch (error) {
        console.error('Bulk delete error:', error);
        res.status(500).json({ message: 'Server xatosi' });
    }
});

// Manual cleanup endpoint for duplicate patients, diagnoses & transactions
router.post('/cleanup-duplicates', auth, adminOnly, async (req, res) => {
    try {
        await cleanupDuplicatePatients();
        await cleanupDuplicateDiagnoses();
        await ensureAccountingSync(req.user._id);
        res.json({ message: 'Keraksiz takroriy bemorlar va unga bog\'liq tranzaksiyalar muvaffaqiyatli tozalandi.' });
    } catch (error) {
        console.error('Cleanup duplicates error:', error);
        res.status(500).json({ message: 'Server xatosi' });
    }
});

// ===== Xavfsiz dublikat analiz tekshiruvi va tozalash =====
// Bir xil bemor + bir xil analiz nomi + bir xil summa + bir xil kun, qisqa vaqt ichida
// (standart 10 daqiqa) takror yaratilgan PatientDiagnosis yozuvlarini topadi.
// Tozalashda ma'lumot O'CHIRILMAYDI: dublikat analiz "isActive: false" qilinadi,
// uning moliya yozuvi esa "excluded: true" belgilanadi (hisobotdan chiqadi, bazada qoladi).
const DUP_DEFAULT_MAX_SPAN_MINUTES = 10;
const normalizeDupName = (value) => (value || '').toString().trim().replace(/\s+/g, ' ').toLowerCase();
const dupDayKey = (value) => {
    if (!value) return 'invalid';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return 'invalid';
    return d.toISOString().slice(0, 10);
};
// Natijalar mazmunining barmoq izi (faqat mazmun, vaqt emas) — nusxalar bir xilmi aniqlash uchun
const resultsFingerprint = (results) => {
    if (!results || !results.savedAt) return null;
    const payload = JSON.stringify({
        title: results.title || '',
        columns: (results.columns || []).map(c => ({ id: c.id || '', name: c.name || '' })),
        rows: (results.rows || []).map(r => r.values),
        conclusion: results.conclusion || ''
    });
    return crypto.createHash('sha1').update(payload).digest('hex');
};

async function collectDuplicateDiagnoses(maxSpanMinutesInput) {
    const maxSpanMinutes = Math.min(Math.max(Number(maxSpanMinutesInput) || DUP_DEFAULT_MAX_SPAN_MINUTES, 1), 24 * 60);
    const maxSpanMs = maxSpanMinutes * 60 * 1000;

    // Og'ir "results" maydonini barcha yozuvlar uchun yuklamaymiz — faqat guruhlarga tushgan
    // yozuvlar uchun keyinroq alohida o'qiymiz.
    const diagnoses = await PatientDiagnosis.find({ isActive: true })
        .select('patient diagnosisName totalAmount createdAt isActive')
        .lean();

    const groups = new Map();
    diagnoses.forEach(d => {
        if (!d.patient) return;
        const key = [String(d.patient), normalizeDupName(d.diagnosisName), Number(d.totalAmount) || 0, dupDayKey(d.createdAt)].join('|');
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(d);
    });

    // 1-bosqich: vaqt oralig'i bo'yicha dublikat ehtimoli bor guruhlarni ajratamiz
    const candidates = [];
    groups.forEach(list => {
        if (list.length < 2) return;
        const sorted = [...list].sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
        const spanMs = new Date(sorted[sorted.length - 1].createdAt || 0) - new Date(sorted[0].createdAt || 0);
        // Uzoq oraliq (masalan, bir necha soat) — haqiqiy takror tashrif bo'lishi mumkin, tegilmaydi
        if (spanMs > maxSpanMs) return;
        candidates.push({ sorted, spanMs });
    });

    // 2-bosqich: faqat shu guruhlardagi natijalarni o'qiymiz
    const candidateIds = [];
    candidates.forEach(({ sorted }) => sorted.forEach(d => candidateIds.push(d._id)));
    const resultsMap = new Map();
    if (candidateIds.length > 0) {
        const resDocs = await PatientDiagnosis.find({ _id: { $in: candidateIds } })
            .select('results.title results.columns.id results.columns.name results.rows.values results.conclusion results.savedAt results.isConfirmed')
            .lean();
        resDocs.forEach(d => resultsMap.set(String(d._id), d.results || null));
    }

    const groupsOut = [];
    const skippedGroups = [];
    const duplicateIds = [];
    const deactivateIds = [];

    candidates.forEach(({ sorted, spanMs }) => {
        const copies = sorted.map(d => {
            const results = resultsMap.get(String(d._id)) || null;
            return {
                doc: d,
                results,
                fingerprint: resultsFingerprint(results),
                rowCount: results && Array.isArray(results.rows) ? results.rows.length : 0
            };
        });

        const withResults = copies.filter(c => c.fingerprint);
        let resultsMode = 'none';
        if (withResults.length === 1) {
            resultsMode = 'single';
        } else if (withResults.length > 1) {
            const uniqueFingerprints = new Set(withResults.map(c => c.fingerprint));
            resultsMode = uniqueFingerprints.size === 1 ? 'identical' : 'different';
        }

        // Qoldiriladigan nusxa: natijasi bor, tasdiqlangan, eng to'liq (ko'p qatorli), keyin eng eski
        const rank = (c) => [
            c.fingerprint ? 0 : 1,
            c.results && c.results.isConfirmed === true ? 0 : 1,
            -c.rowCount,
            new Date(c.doc.createdAt || 0).getTime()
        ];
        let keeper;
        if (resultsMode === 'none') {
            keeper = copies[0];
        } else if (resultsMode === 'single') {
            keeper = withResults[0];
        } else {
            keeper = [...copies].sort((a, b) => {
                const ra = rank(a);
                const rb = rank(b);
                for (let i = 0; i < ra.length; i += 1) {
                    if (ra[i] !== rb[i]) return ra[i] - rb[i];
                }
                return 0;
            })[0];
        }

        const duplicates = copies.filter(c => String(c.doc._id) !== String(keeper.doc._id));
        // Moliyaviy dublikat: ortiqcha nusxalarning yozuvlari har holatda hisobotdan chiqariladi
        duplicates.forEach(c => duplicateIds.push(c.doc._id));
        // Analizning o'zini faqat natijalar yo'qolmaydigan holatda nofaol qilamiz.
        // Natijalar har xil bo'lsa (resultsMode='different') analizlar O'CHIRILMAYDI/nofaol qilinmaydi.
        const deactivate = resultsMode !== 'different';
        if (deactivate) {
            duplicates.forEach(c => deactivateIds.push(c.doc._id));
        }

        groupsOut.push({
            patient: String(keeper.doc.patient),
            diagnosisName: keeper.doc.diagnosisName || '',
            amount: Number(keeper.doc.totalAmount) || 0,
            day: dupDayKey(keeper.doc.createdAt),
            count: copies.length,
            spanSeconds: Math.round(spanMs / 1000),
            keeperId: String(keeper.doc._id),
            keeperHasResults: !!keeper.fingerprint,
            keeperRowCount: keeper.rowCount,
            resultsMode,
            resultsCopies: withResults.length,
            deactivateDiagnoses: deactivate,
            duplicateIds: duplicates.map(c => String(c.doc._id))
        });
    });

    let txStats = { count: 0, incomeSum: 0 };
    if (duplicateIds.length > 0) {
        const agg = await Transaction.aggregate([
            { $match: { patientDiagnosis: { $in: duplicateIds }, excluded: { $ne: true } } },
            {
                $group: {
                    _id: null,
                    count: { $sum: 1 },
                    incomeSum: { $sum: { $cond: [{ $eq: ['$type', 'income'] }, '$amount', 0] } }
                }
            }
        ]);
        if (agg[0]) txStats = { count: agg[0].count || 0, incomeSum: agg[0].incomeSum || 0 };
    }

    const expectedExcludedSum = groupsOut.reduce((s, g) => s + (g.count - 1) * g.amount, 0);

    return {
        maxSpanMinutes,
        activeDiagnosesScanned: diagnoses.length,
        groupsCount: groupsOut.length,
        skippedGroups,
        duplicateIds,
        deactivateIds,
        groups: groupsOut,
        txStats,
        expectedExcludedSum
    };
}

function formatDuplicateReport(data) {
    const groups = [...data.groups]
        .sort((a, b) => (b.count - 1) * b.amount - (a.count - 1) * a.amount)
        .slice(0, 400)
        .map(g => ({
            patient: g.patient,
            diagnosisName: g.diagnosisName,
            amount: g.amount,
            day: g.day,
            count: g.count,
            spanSeconds: g.spanSeconds,
            keeperId: g.keeperId,
            keeperHasResults: g.keeperHasResults,
            keeperRowCount: g.keeperRowCount,
            resultsMode: g.resultsMode,
            resultsCopies: g.resultsCopies,
            deactivateDiagnoses: g.deactivateDiagnoses,
            duplicateIdsCount: g.duplicateIds.length
        }));

    const resultsSummary = { none: 0, single: 0, identical: 0, different: 0 };
    data.groups.forEach(g => {
        if (resultsSummary[g.resultsMode] !== undefined) resultsSummary[g.resultsMode] += 1;
    });

    return {
        generatedAt: new Date().toISOString(),
        maxSpanMinutes: data.maxSpanMinutes,
        activeDiagnosesScanned: data.activeDiagnosesScanned,
        groupsCount: data.groupsCount,
        skippedGroupsCount: data.skippedGroups.length,
        skippedGroups: data.skippedGroups.slice(0, 50),
        duplicateRecordsCount: data.duplicateIds.length,
        diagnosesToDeactivate: data.deactivateIds.length,
        expectedExcludedSum: data.expectedExcludedSum,
        transactionsToExclude: data.txStats.count,
        transactionsExcludedSum: data.txStats.incomeSum,
        resultsSummary,
        // Rollback uchun to'liq ro'yxat (dry-run natijasini saqlab qo'ysangiz, keyin tiklash mumkin)
        diagnosisIdsToDeactivate: data.deactivateIds.map(id => String(id)),
        diagnosisIdsToExcludeTransactions: data.duplicateIds.map(id => String(id)),
        groups
    };
}

// Faqat tekshirish (hech narsani o'zgartirmaydi)
router.get('/duplicate-diagnoses', auth, adminOnly, async (req, res) => {
    try {
        const data = await collectDuplicateDiagnoses(req.query.maxSpanMinutes);
        res.json({ dryRun: true, ...formatDuplicateReport(data) });
    } catch (error) {
        console.error('Duplicate diagnoses report error:', error);
        res.status(500).json({ message: 'Server xatosi' });
    }
});

// Tozalash: confirm=1 bo'lmasa faqat hisobot qaytaradi (hech narsa o'zgarmaydi)
router.post('/cleanup-duplicate-diagnoses', auth, adminOnly, async (req, res) => {
    try {
        const confirm = req.query.confirm === '1' || req.query.confirm === 'true' || req.body?.confirm === true;
        const maxSpanMinutes = req.query.maxSpanMinutes ?? req.body?.maxSpanMinutes;
        const data = await collectDuplicateDiagnoses(maxSpanMinutes);
        const report = formatDuplicateReport(data);

        if (!confirm) {
            return res.json({
                dryRun: true,
                message: 'Hech narsa o\'zgartirilmadi. Tozalash uchun confirm=1 bilan qayta yuboring.',
                ...report
            });
        }

        if (data.duplicateIds.length === 0) {
            return res.json({ dryRun: false, message: 'Dublikat yozuvlar topilmadi.', ...report });
        }

        const now = new Date();
        // Faqat natijasi yo'qolmaydigan (natijalar bir xil yoki bittasida bor) dublikatlarni nofaol qilamiz
        const pdResult = data.deactivateIds.length > 0
            ? await PatientDiagnosis.updateMany(
                { _id: { $in: data.deactivateIds } },
                { $set: { isActive: false } }
            )
            : { modifiedCount: 0 };

        // Tranzaksiyalar o'chirilmaydi — excluded belgilanadi va hisobotlarda ko'rinmaydi
        const txResult = await Transaction.updateMany(
            { patientDiagnosis: { $in: data.duplicateIds }, excluded: { $ne: true } },
            { $set: { excluded: true, excludedReason: 'duplicate-diagnosis', excludedAt: now } }
        );

        res.json({
            dryRun: false,
            message: `${pdResult.modifiedCount} ta dublikat analiz nofaol qilindi, ${txResult.modifiedCount} ta ortiqcha moliya yozuvi hisobotdan chiqarildi. Hech qanday ma'lumot o'chirilmadi.`,
            deactivatedDiagnoses: pdResult.modifiedCount,
            excludedTransactions: txResult.modifiedCount,
            changedDiagnosisIds: data.deactivateIds.map(id => String(id)),
            excludedTransactionDiagnosisIds: data.duplicateIds.map(id => String(id)),
            ...report
        });
    } catch (error) {
        console.error('Cleanup duplicate diagnoses error:', error);
        res.status(500).json({ message: 'Server xatosi' });
    }
});

// Tozalashni qaytarish (rollback): nofaol qilingan analizlarni va chiqarilgan yozuvlarni tiklaydi
router.post('/restore-duplicates', auth, adminOnly, async (req, res) => {
    try {
        const ids = Array.isArray(req.body?.diagnosisIds) ? req.body.diagnosisIds : [];
        if (ids.length === 0) {
            return res.status(400).json({ message: 'diagnosisIds ro\'yxati kerak' });
        }
        const pdResult = await PatientDiagnosis.updateMany(
            { _id: { $in: ids } },
            { $set: { isActive: true } }
        );
        const txResult = await Transaction.updateMany(
            { patientDiagnosis: { $in: ids }, excluded: true },
            { $set: { excluded: false, excludedReason: null, excludedAt: null } }
        );
        res.json({
            message: 'Tiklandi',
            reactivatedDiagnoses: pdResult.modifiedCount,
            restoredTransactions: txResult.modifiedCount
        });
    } catch (error) {
        console.error('Restore duplicates error:', error);
        res.status(500).json({ message: 'Server xatosi' });
    }
});

module.exports = router;

const mongoose = require('mongoose');

const transactionSchema = new mongoose.Schema({
    type: {
        type: String,
        enum: ['income', 'expense'],
        required: true
    },
    category: {
        type: String,
        enum: ['medicine_sale', 'medicine_purchase', 'service', 'salary', 'rent', 'utilities', 'other'],
        default: 'other'
    },
    amount: {
        type: Number,
        required: true,
        min: 0
    },
    description: {
        type: String,
        trim: true
    },
    patient: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Patient'
    },
    patientDiagnosis: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'PatientDiagnosis'
    },
    medicine: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Medicine'
    },
    quantity: {
        type: Number,
        default: 1
    },
    paymentMethod: {
        type: String,
        enum: ['cash', 'card', 'transfer', 'other'],
        default: 'cash'
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: false
    },
    date: {
        type: Date,
        default: Date.now
    },
    // Dublikat deb topilgan yozuvlar o'chirilmaydi, faqat hisobotdan chiqariladi (audit uchun saqlanadi)
    excluded: {
        type: Boolean,
        default: false
    },
    excludedReason: {
        type: String
    },
    excludedAt: {
        type: Date
    }
}, {
    timestamps: true
});

// Tezlik uchun indekslar (ma'lumotni o'zgartirmaydi, faqat qidiruvni tezlashtiradi)
transactionSchema.index({ patient: 1 });
transactionSchema.index({ patientDiagnosis: 1 });
transactionSchema.index({ date: -1 });
transactionSchema.index({ type: 1 });

module.exports = mongoose.model('Transaction', transactionSchema);

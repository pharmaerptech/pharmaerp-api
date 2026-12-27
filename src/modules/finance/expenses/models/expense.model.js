import mongoose from "mongoose";
import {
  EXPENSE_STATUS,
  EXPENSE_PAYMENT_STATUS,
  EXPENSE_PAYMENT_SOURCE_TYPE,
  EXPENSE_CASH_PARTITION,
  EXPENSE_PAYMENT_MODE,
  EXPENSE_GST_RATES,
  EXPENSE_CATEGORY_KIND,
  EXPENSE_PAYMENT_RECORD_STATUS,
} from "../constants/expense.constant.js";

const denominationSubSchema = new mongoose.Schema(
  {
    denomination: { type: Number, required: true, min: 1 },
    quantity: { type: Number, required: true, min: 0, validate: Number.isInteger },
    subtotal: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const expensePaymentSubSchema = new mongoose.Schema(
  {
    paidAt: { type: Date, required: true, default: Date.now },
    istDate: { type: String, required: true },
    amount: { type: Number, required: true, min: 0.01 },
    sourceType: {
      type: String,
      enum: Object.values(EXPENSE_PAYMENT_SOURCE_TYPE),
      required: true,
    },
    cashPartition: {
      type: String,
      enum: [...Object.values(EXPENSE_CASH_PARTITION), null],
      default: null,
    },
    paymentMode: {
      type: String,
      enum: Object.values(EXPENSE_PAYMENT_MODE),
      required: true,
    },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "Branch", default: null },
    bankAccountId: { type: mongoose.Schema.Types.ObjectId, ref: "BankAccount", default: null },
    bankAccountSnapshot: {
      accountName: { type: String, default: "" },
      bankName: { type: String, default: "" },
      maskedAccountNumber: { type: String, default: "" },
      ledgerAccountId: { type: mongoose.Schema.Types.ObjectId, ref: "Account", default: null },
    },
    denominations: { type: [denominationSubSchema], default: [] },
    referenceNumber: { type: String, trim: true, default: "" },
    chequeNumber: { type: String, trim: true, default: "" },
    chequeDate: { type: Date, default: null },
    note: { type: String, trim: true, default: "", maxlength: 400 },
    shiftId: { type: mongoose.Schema.Types.ObjectId, ref: "Shift", default: null },
    businessDayId: { type: mongoose.Schema.Types.ObjectId, ref: "BusinessDay", default: null },
    cashTransactionId: { type: mongoose.Schema.Types.ObjectId, ref: "CashTransaction", default: null },
    companyCashTransactionId: { type: mongoose.Schema.Types.ObjectId, ref: "CompanyCashTransaction", default: null },
    bankTransactionId: { type: mongoose.Schema.Types.ObjectId, ref: "BankTransaction", default: null },
    journalVoucherId: { type: mongoose.Schema.Types.ObjectId, ref: "JournalVoucher", default: null },
    journalVoucherNumber: { type: String, default: null },
    status: {
      type: String,
      enum: Object.values(EXPENSE_PAYMENT_RECORD_STATUS),
      default: EXPENSE_PAYMENT_RECORD_STATUS.POSTED,
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    createdByName: { type: String, default: "" },
    cancelledAt: { type: Date, default: null },
    cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { _id: true }
);

const attachmentSubSchema = new mongoose.Schema(
  {
    fileName: { type: String, trim: true, required: true },
    mimeType: { type: String, trim: true, default: "" },
    size: { type: Number, default: 0 },
    url: { type: String, trim: true, default: "" },
    uploadedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const expenseSchema = new mongoose.Schema(
  {
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Workspace",
      required: true,
      index: true,
    },
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
      index: true,
    },
    branchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      default: null,
      index: true,
    },
    expenseNumber: {
      type: String,
      required: true,
      trim: true,
    },
    expenseDate: {
      type: Date,
      required: true,
      index: true,
    },
    istDate: {
      type: String,
      required: true,
      index: true,
    },
    financialPeriodId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "FinancialPeriod",
      default: null,
    },
    categoryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ExpenseCategory",
      default: null,
      index: true,
    },
    categoryNameSnapshot: {
      type: String,
      required: true,
      trim: true,
    },
    categoryKind: {
      type: String,
      enum: Object.values(EXPENSE_CATEGORY_KIND),
      default: EXPENSE_CATEGORY_KIND.GENERAL,
    },
    expenseAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      required: true,
      index: true,
    },
    expenseAccountCodeSnapshot: { type: String, default: "" },
    expenseAccountNameSnapshot: { type: String, default: "" },
    payableAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      default: null,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 160,
    },
    notes: {
      type: String,
      trim: true,
      default: "",
      maxlength: 1000,
    },
    payeeName: { type: String, trim: true, default: "", maxlength: 120 },
    payeePhone: { type: String, trim: true, default: "", maxlength: 20 },
    payeeGstin: { type: String, trim: true, uppercase: true, default: "", maxlength: 20 },
    billReferenceNumber: { type: String, trim: true, default: "", maxlength: 80 },
    periodMeta: {
      forMonth: { type: String, trim: true, default: "" },
      periodFrom: { type: Date, default: null },
      periodTo: { type: Date, default: null },
    },
    // Dedicated Salary / Payroll links (optional — set for Employee salaries & advances)
    employeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      default: null,
      index: true,
    },
    payrollRunId: {
      type: String,
      trim: true,
      default: null,
      index: true,
    },
    salaryMeta: {
      paymentNature: {
        type: String,
        enum: [
          "SALARY",
          "ADVANCE",
          "MONTHLY_SALARY",
          "WEEKLY_WAGES",
          "SALARY_ADVANCE",
          "BONUS_INCENTIVE",
          null,
        ],
        default: null,
      },
      payPeriodMonth: { type: String, trim: true, default: "" },
      employeeCodeSnapshot: { type: String, trim: true, default: "" },
      employeeNameSnapshot: { type: String, trim: true, default: "" },
      designationSnapshot: { type: String, trim: true, default: "" },
      employmentTypeSnapshot: { type: String, trim: true, default: "" },
      salaryCycle: { type: String, trim: true, default: "" },
      paymentSplitMode: {
        type: String,
        enum: ["CASH", "COMPANY_CASH", "BANK", "SPLIT", null],
        default: null,
      },
      settlementMode: {
        type: String,
        enum: ["FULL", "PARTIAL", "UNPAID", null],
        default: null,
      },
      cashAmount: { type: Number, default: 0 },
      bankAmount: { type: Number, default: 0 },
      employeeBankSnapshot: {
        accountHolderName: { type: String, trim: true, default: "" },
        bankName: { type: String, trim: true, default: "" },
        maskedAccountNumber: { type: String, trim: true, default: "" },
        ifscCode: { type: String, trim: true, default: "" },
        upiId: { type: String, trim: true, default: "" },
      },
      workedDays: { type: Number, default: null },
      totalWorkingDays: { type: Number, default: null },
      basePay: { type: Number, default: 0 },
      overtimePay: { type: Number, default: 0 },
      bonusAmount: { type: Number, default: 0 },
      allowancesAmount: { type: Number, default: 0 },
      deductionsAmount: { type: Number, default: 0 },
      advanceRecoveredAmount: { type: Number, default: 0 },
      netSalaryAmount: { type: Number, default: 0 },
    },
    baseAmount: { type: Number, required: true, min: 0.01 },
    isGstApplied: { type: Boolean, default: false },
    gstInclusive: { type: Boolean, default: false },
    gstRate: { type: Number, enum: EXPENSE_GST_RATES, default: 0 },
    isInterState: { type: Boolean, default: false },
    taxableAmount: { type: Number, required: true, min: 0.01 },
    cgstAmount: { type: Number, default: 0, min: 0 },
    sgstAmount: { type: Number, default: 0, min: 0 },
    igstAmount: { type: Number, default: 0, min: 0 },
    gstAmount: { type: Number, default: 0, min: 0 },
    roundOffAmount: { type: Number, default: 0 },
    totalAmount: { type: Number, required: true, min: 0.01 },
    paidAmount: { type: Number, default: 0, min: 0 },
    dueAmount: { type: Number, required: true, min: 0 },
    status: {
      type: String,
      enum: Object.values(EXPENSE_STATUS),
      default: EXPENSE_STATUS.POSTED,
      index: true,
    },
    paymentStatus: {
      type: String,
      enum: Object.values(EXPENSE_PAYMENT_STATUS),
      default: EXPENSE_PAYMENT_STATUS.UNPAID,
      index: true,
    },
    payments: { type: [expensePaymentSubSchema], default: [] },
    journalVoucherId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "JournalVoucher",
      default: null,
      index: true,
    },
    journalVoucherNumber: { type: String, default: null },
    createdFromLevel: {
      type: String,
      enum: ["business", "store"],
      default: "business",
    },
    idempotencyKey: {
      type: String,
      trim: true,
      default: null,
    },
    tags: { type: [String], default: [] },
    attachments: { type: [attachmentSubSchema], default: [] },
    postedAt: { type: Date, default: null },
    postedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    postedByName: { type: String, default: "" },
    cancelledAt: { type: Date, default: null },
    cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    cancelledByName: { type: String, default: "" },
    cancelReason: { type: String, trim: true, default: "" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    createdByName: { type: String, default: "" },
    createdByEmail: { type: String, default: "" },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    updatedByName: { type: String, default: "" },
    updatedByEmail: { type: String, default: "" },
    isDeleted: { type: Boolean, default: false, index: true },
    deletedAt: { type: Date, default: null },
    deletedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

expenseSchema.methods.toSafeObject = function () {
  const obj = this.toObject();
  delete obj.__v;
  return obj;
};

expenseSchema.index(
  { companyId: 1, expenseNumber: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false } }
);
expenseSchema.index(
  { companyId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } }
);
expenseSchema.index({
  workspaceId: 1,
  companyId: 1,
  branchId: 1,
  status: 1,
  paymentStatus: 1,
  updatedAt: -1,
  createdAt: -1,
  _id: -1,
});
expenseSchema.index({ workspaceId: 1, companyId: 1, istDate: -1, createdAt: -1 });
expenseSchema.index({ workspaceId: 1, companyId: 1, expenseAccountId: 1, expenseDate: -1 });
expenseSchema.index({ workspaceId: 1, companyId: 1, categoryId: 1, expenseDate: -1 });
expenseSchema.index({
  companyId: 1,
  employeeId: 1,
  "salaryMeta.payPeriodMonth": 1,
  "salaryMeta.paymentNature": 1,
});

export const Expense =
  mongoose.models.Expense || mongoose.model("Expense", expenseSchema);

export default Expense;

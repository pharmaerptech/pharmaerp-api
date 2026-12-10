import mongoose from "mongoose";
import {
  CASH_TRANSACTION_TYPE,
  CASH_TRANSACTION_DIRECTION,
  CASH_TRANSACTION_STATUS,
  CASH_SETTLEMENT_STATUS,
} from "../constants/cashTransaction.constant.js";

const cashTransactionSchema = new mongoose.Schema(
  {
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Workspace",
      required: [true, "Workspace is required"],
      index: true,
    },

    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: [true, "Company is required"],
      index: true,
    },

    transactionNumber: {
      type: String,
      required: [true, "Transaction number is required"],
      trim: true,
    },

    transactionDate: {
      type: Date,
      required: [true, "Transaction date is required"],
      index: true,
    },

    // Branch this cash transaction belongs to
    branchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      required: [true, "Branch is required"],
      index: true,
    },

    // Which cash partition this transaction affects
    cashPartition: {
      type: String,
      enum: ["running", "frozen"],
      required: [true, "Cash partition is required"],
      index: true,
    },


    transactionType: {
      type: String,
      enum: Object.values(CASH_TRANSACTION_TYPE),
      required: [true, "Transaction type is required"],
      index: true,
    },

    direction: {
      type: String,
      enum: Object.values(CASH_TRANSACTION_DIRECTION),
      required: [true, "Transaction direction is required"],
      index: true,
    },

    amount: {
      type: Number,
      required: [true, "Amount is required"],
      min: [0, "Amount must be zero or greater"],
    },

    // UTR / Reference / Receipt number
    referenceNumber: {
      type: String,
      trim: true,
      default: null,
    },

    narration: {
      type: String,
      trim: true,
      default: null,
      maxlength: 500,
    },

    // Counter-party account to offset the cash ledger
    counterpartyAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      default: null,
      index: true,
    },

    // Linked journal voucher
    journalVoucherId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "JournalVoucher",
      default: null,
      index: true,
    },

    denominations: {
      type: Array,
      default: [],
    },

    shiftId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Shift",
      default: null,
      index: true,
    },

    businessDayId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "BusinessDay",
      default: null,
      index: true,
    },

    cashLedgerAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      default: null,
      index: true,
    },

    settlementStatus: {
      type: String,
      enum: Object.values(CASH_SETTLEMENT_STATUS),
      default: CASH_SETTLEMENT_STATUS.PENDING_DAY_CLOSE,
      index: true,
    },

    settledAt: {
      type: Date,
      default: null,
    },

    dayClosingVoucherId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "JournalVoucher",
      default: null,
    },

    status: {
      type: String,
      enum: Object.values(CASH_TRANSACTION_STATUS),
      default: CASH_TRANSACTION_STATUS.DRAFT,
      index: true,
    },

    postedAt: {
      type: Date,
      default: null,
    },

    postedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    cancelledAt: {
      type: Date,
      default: null,
    },

    cancelledBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    cancellationReason: {
      type: String,
      trim: true,
      default: null,
    },

    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },

    deletedAt: {
      type: Date,
      default: null,
    },

    deletedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: [true, "Created by user is required"],
    },
  },
  {
    timestamps: true,
  },
);

cashTransactionSchema.methods.toSafeObject = function () {
  const obj = this.toObject();
  delete obj.__v;
  if (this.invoice || (this._doc && this._doc.invoice)) {
    obj.invoice = this.invoice || this._doc.invoice;
  }
  return obj;
};

// Unique index: transactionNumber per company
cashTransactionSchema.index(
  { companyId: 1, transactionNumber: 1 },
  { unique: true },
);

cashTransactionSchema.index({
  workspaceId: 1,
  companyId: 1,
  branchId: 1,
  cashPartition: 1,
  isDeleted: 1,
  transactionDate: -1,
});

cashTransactionSchema.index({
  workspaceId: 1,
  companyId: 1,
  transactionType: 1,
  direction: 1,
  status: 1,
  isDeleted: 1,
});

cashTransactionSchema.index({
  companyId: 1,
  branchId: 1,
  settlementStatus: 1,
  status: 1,
  isDeleted: 1,
});

const CashTransaction =
  mongoose.models.CashTransaction ||
  mongoose.model("CashTransaction", cashTransactionSchema);

export default CashTransaction;

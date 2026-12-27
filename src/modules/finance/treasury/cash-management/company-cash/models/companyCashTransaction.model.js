import mongoose from "mongoose";
import {
  COMPANY_CASH_SOURCE_TYPE,
  COMPANY_CASH_TX_DIRECTION,
  COMPANY_CASH_TX_STATUS,
} from "../constants/companyCash.constant.js";

const denominationEntrySchema = new mongoose.Schema(
  {
    denomination: {
      type: Number,
      required: true,
      min: 1,
    },
    quantity: {
      type: Number,
      required: true,
      min: 0,
      validate: {
        validator: Number.isInteger,
        message: "Denomination quantity must be an integer",
      },
    },
    subtotal: {
      type: Number,
      required: true,
      min: 0,
    },
  },
  { _id: false },
);

/**
 * CompanyCashTransaction
 * Dedicated sub-ledger for Company HQ cash vault (CCT-YYYY-NNNNN).
 * Kept strictly separate from branch CashTransaction so Shift, BusinessDay,
 * and day-close consolidation have zero regression risk.
 */
const companyCashTransactionSchema = new mongoose.Schema(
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

    direction: {
      type: String,
      enum: Object.values(COMPANY_CASH_TX_DIRECTION),
      required: [true, "Transaction direction is required"],
      index: true,
    },

    sourceType: {
      type: String,
      enum: Object.values(COMPANY_CASH_SOURCE_TYPE),
      required: [true, "Source type is required"],
      index: true,
    },

    sourceId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
      index: true,
    },

    branchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      default: null,
      index: true,
    },

    amount: {
      type: Number,
      required: [true, "Amount is required"],
      min: [0.01, "Amount must be greater than zero"],
    },

    denominations: {
      type: [denominationEntrySchema],
      default: [],
    },

    referenceNumber: {
      type: String,
      trim: true,
      default: null,
    },

    narration: {
      type: String,
      trim: true,
      maxlength: 500,
      default: null,
    },

    counterpartyAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      default: null,
      index: true,
    },

    cashLedgerAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      default: null,
      index: true,
    },

    journalVoucherId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "JournalVoucher",
      default: null,
      index: true,
    },

    status: {
      type: String,
      enum: Object.values(COMPANY_CASH_TX_STATUS),
      default: COMPANY_CASH_TX_STATUS.POSTED,
      index: true,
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
      maxlength: 500,
      default: null,
    },

    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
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

companyCashTransactionSchema.methods.toSafeObject = function () {
  const obj = this.toObject();
  delete obj.__v;
  return obj;
};

companyCashTransactionSchema.index(
  { companyId: 1, transactionNumber: 1 },
  { unique: true },
);
companyCashTransactionSchema.index({
  workspaceId: 1,
  companyId: 1,
  isDeleted: 1,
  updatedAt: -1,
  createdAt: -1,
  _id: -1,
});
companyCashTransactionSchema.index({
  workspaceId: 1,
  companyId: 1,
  isDeleted: 1,
  transactionDate: -1,
  createdAt: -1,
});
companyCashTransactionSchema.index({
  workspaceId: 1,
  companyId: 1,
  sourceType: 1,
  sourceId: 1,
  isDeleted: 1,
});
companyCashTransactionSchema.index({
  workspaceId: 1,
  companyId: 1,
  direction: 1,
  status: 1,
  isDeleted: 1,
});

const CompanyCashTransaction =
  mongoose.models.CompanyCashTransaction ||
  mongoose.model("CompanyCashTransaction", companyCashTransactionSchema);

export default CompanyCashTransaction;

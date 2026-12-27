import mongoose from "mongoose";
import { COMPANY_CASH_TRANSFER_STATUS } from "../constants/companyCashTransferSlip.constant.js";

const denominationLineSchema = new mongoose.Schema(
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
 * CompanyCashTransferSlip (CCS-YYYY-NNNNN)
 * Transfers physical sealed cash from a Branch Reserve (frozen) safe
 * to the Company HQ single cash pool (CompanyCash) via SYS-COMPANY-CASH-TRANSIT.
 */
const companyCashTransferSlipSchema = new mongoose.Schema(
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

    fromBranchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      required: [true, "Source branch is required"],
      index: true,
    },

    sourcePartition: {
      type: String,
      enum: ["frozen"],
      default: "frozen",
      immutable: true,
    },

    slipNumber: {
      type: String,
      required: [true, "Slip number is required"],
      trim: true,
    },

    slipDate: {
      type: Date,
      required: [true, "Slip date is required"],
      index: true,
    },

    amount: {
      type: Number,
      required: [true, "Amount is required"],
      min: [0.01, "Amount must be greater than zero"],
    },

    denominations: {
      type: [denominationLineSchema],
      required: true,
      validate: {
        validator: (arr) => Array.isArray(arr) && arr.length > 0,
        message: "At least one denomination entry is required",
      },
    },

    receivedDenominations: {
      type: [denominationLineSchema],
      default: [],
    },

    carrierName: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },

    bagSealReference: {
      type: String,
      trim: true,
      maxlength: 100,
      default: null,
    },

    narration: {
      type: String,
      trim: true,
      maxlength: 500,
      default: null,
    },

    status: {
      type: String,
      enum: Object.values(COMPANY_CASH_TRANSFER_STATUS),
      default: COMPANY_CASH_TRANSFER_STATUS.PREPARED,
      index: true,
    },

    dispatchJournalVoucherId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "JournalVoucher",
      default: null,
    },

    dispatchCashTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CashTransaction",
      default: null,
    },

    receiptJournalVoucherId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "JournalVoucher",
      default: null,
    },

    receiptCompanyCashTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CompanyCashTransaction",
      default: null,
    },

    reversalJournalVoucherId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "JournalVoucher",
      default: null,
    },

    reversalCashTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CashTransaction",
      default: null,
    },

    receivedAt: { type: Date, default: null },
    receivedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    receiptNote: { type: String, trim: true, maxlength: 500, default: null },

    rejectedAt: { type: Date, default: null },
    rejectedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    rejectionReason: { type: String, trim: true, maxlength: 500, default: null },

    cancelledAt: { type: Date, default: null },
    cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    cancellationReason: { type: String, trim: true, maxlength: 500, default: null },

    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },

    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },

    deletedAt: { type: Date, default: null },
    deletedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },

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

companyCashTransferSlipSchema.methods.toSafeObject = function () {
  const obj = this.toObject();
  delete obj.__v;
  return obj;
};

companyCashTransferSlipSchema.index(
  { companyId: 1, slipNumber: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false } },
);
companyCashTransferSlipSchema.index(
  { companyId: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: {
      isDeleted: false,
      idempotencyKey: { $type: "string" },
    },
  },
);
companyCashTransferSlipSchema.index({
  workspaceId: 1,
  companyId: 1,
  fromBranchId: 1,
  status: 1,
  isDeleted: 1,
});
companyCashTransferSlipSchema.index({
  workspaceId: 1,
  companyId: 1,
  status: 1,
  slipDate: -1,
  isDeleted: 1,
});

const CompanyCashTransferSlip =
  mongoose.models.CompanyCashTransferSlip ||
  mongoose.model("CompanyCashTransferSlip", companyCashTransferSlipSchema);

export default CompanyCashTransferSlip;

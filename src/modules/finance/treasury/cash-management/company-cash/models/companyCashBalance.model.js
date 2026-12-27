import mongoose from "mongoose";
import { COMPANY_CASH_LEDGER_ACTION } from "../constants/companyCash.constant.js";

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
      min: [0, "Quantity cannot be negative"],
      default: 0,
      validate: {
        validator: Number.isInteger,
        message: "Denomination quantity must be an integer",
      },
    },
    subtotal: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
  },
  { _id: false },
);

const cashLedgerEntrySchema = new mongoose.Schema(
  {
    action: {
      type: String,
      enum: Object.values(COMPANY_CASH_LEDGER_ACTION),
      required: true,
    },
    amount: {
      type: Number,
      required: true,
    },
    note: {
      type: String,
      default: "",
      maxlength: 500,
    },
    referenceNumber: {
      type: String,
      default: null,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    date: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false },
);

/**
 * CompanyCashBalance
 * Single unified cash pool for Company Head Office — NO running/frozen split.
 * totalBalance is always maintained equal to SUM(denominations[i].denomination * quantity).
 */
const companyCashBalanceSchema = new mongoose.Schema(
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

    totalBalance: {
      type: Number,
      default: 0,
      min: [0, "Company cash balance cannot be negative"],
    },

    denominations: {
      type: [denominationLineSchema],
      default: [],
    },

    cashLedger: {
      type: [cashLedgerEntrySchema],
      default: [],
    },

    lastUpdatedAt: {
      type: Date,
      default: null,
    },

    lastUpdatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  {
    timestamps: true,
  },
);

companyCashBalanceSchema.methods.toSafeObject = function () {
  const obj = this.toObject();
  delete obj.__v;
  return obj;
};

companyCashBalanceSchema.index({ companyId: 1 }, { unique: true });
companyCashBalanceSchema.index({ workspaceId: 1, companyId: 1 });

const CompanyCashBalance =
  mongoose.models.CompanyCashBalance ||
  mongoose.model("CompanyCashBalance", companyCashBalanceSchema);

export default CompanyCashBalance;

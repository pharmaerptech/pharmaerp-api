import mongoose from "mongoose";

/**
 * CompanyCash
 * Anchor document linking a Company to its single unified cash ledger account (CCASH-*).
 * Unlike BranchCash, CompanyCash has NO running / frozen partition.
 * Monetary balance & physical denominations live in CompanyCashBalance.
 */
const companyCashSchema = new mongoose.Schema(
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

    ledgerAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      required: [true, "Ledger account is required"],
      index: true,
    },

    isActive: {
      type: Boolean,
      default: true,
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

companyCashSchema.methods.toSafeObject = function () {
  const obj = this.toObject();
  delete obj.__v;
  return obj;
};

companyCashSchema.index({ companyId: 1 }, { unique: true });
companyCashSchema.index({ workspaceId: 1, companyId: 1, isActive: 1 });

const CompanyCash =
  mongoose.models.CompanyCash ||
  mongoose.model("CompanyCash", companyCashSchema);

export default CompanyCash;

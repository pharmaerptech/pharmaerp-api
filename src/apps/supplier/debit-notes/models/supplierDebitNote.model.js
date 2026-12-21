import mongoose from "mongoose";

const supplierDebitNoteSchema = new mongoose.Schema(
  {
    supplierUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SupplierUser",
      required: true,
    },
    buyerCompanyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
    },
    supplierId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Supplier",
      default: null,
    },
    dnNumber: { type: String, trim: true, required: true },
    linkedBillNo: { type: String, trim: true, default: "" },
    issueDate: { type: String, required: true },
    reason: { type: String, default: "RATE_DIFF" },
    reasonLabel: { type: String, default: "Rate / Price Difference" },
    taxableAmount: { type: Number, min: 0, default: 0 },
    gstPercent: { type: Number, min: 0, default: 18 },
    totalAmount: { type: Number, min: 0, default: 0 },
    status: { type: String, enum: ["SUBMITTED", "ACCEPTED", "DISPUTED"], default: "SUBMITTED" },
    notes: { type: String, trim: true, default: "" },
    attachment: {
      name: { type: String, default: "" },
      size: { type: Number, default: 0 },
      type: { type: String, default: "" },
      uploadedAt: { type: Date, default: null },
    },
  },
  { timestamps: true },
);

const SupplierDebitNote =
  mongoose.models.SupplierDebitNote ||
  mongoose.model("SupplierDebitNote", supplierDebitNoteSchema);

export default SupplierDebitNote;


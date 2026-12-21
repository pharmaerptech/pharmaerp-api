import mongoose from "mongoose";

const supplierLedgerEntrySchema = new mongoose.Schema(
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
    date: { type: String, required: true },
    entryType: {
      type: String,
      enum: ["OPENING", "SALE_BILL", "PAYMENT", "CREDIT_NOTE", "DEBIT_NOTE", "ADJUSTMENT"],
      default: "PAYMENT",
    },
    refNo: { type: String, trim: true, default: "" },
    description: { type: String, trim: true, default: "" },
    debit: { type: Number, min: 0, default: 0 },
    credit: { type: Number, min: 0, default: 0 },
    paymentMode: { type: String, trim: true, default: "" },
  },
  { timestamps: true },
);

const SupplierLedgerEntry =
  mongoose.models.SupplierLedgerEntry ||
  mongoose.model("SupplierLedgerEntry", supplierLedgerEntrySchema);

export default SupplierLedgerEntry;


import mongoose from "mongoose";

const supplierSaleReturnSchema = new mongoose.Schema(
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
    returnNo: { type: String, trim: true, required: true },
    source: {
      type: String,
      enum: ["SUPPLIER_CREATED", "BUYER_PURCHASE_RETURN"],
      default: "SUPPLIER_CREATED",
    },
    sourcePurchaseReturnId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "PurchaseReturn",
      default: null,
    },
    linkedBillId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SupplierSaleBill",
      default: null,
    },
    linkedBillNo: { type: String, trim: true, default: "" },
    creditNoteNo: { type: String, trim: true, default: "" },
    returnDate: {
      type: String,
      default: () => new Date().toISOString().slice(0, 10),
    },
    reason: {
      type: String,
      enum: ["FRESH", "EXPIRED", "DAMAGED", "NEAR_EXPIRY", "RATE_DIFF", "OTHER"],
      default: "FRESH",
    },
    reasonLabel: { type: String, trim: true, default: "Fresh / Sellable Return" },
    isInterState: { type: Boolean, default: false },
    restockToInventory: { type: Boolean, default: true },
    restocked: { type: Boolean, default: false },
    status: {
      type: String,
      enum: ["PENDING", "COMPLETED", "REJECTED"],
      default: "COMPLETED",
    },
    notes: { type: String, trim: true, default: "" },
    items: { type: [mongoose.Schema.Types.Mixed], default: [] },
    totals: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  },
  { timestamps: true },
);

const SupplierSaleReturn =
  mongoose.models.SupplierSaleReturn ||
  mongoose.model("SupplierSaleReturn", supplierSaleReturnSchema);

export default SupplierSaleReturn;


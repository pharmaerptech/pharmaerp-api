import mongoose from "mongoose";

const supplierSaleBillSchema = new mongoose.Schema(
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
    branchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      default: null,
    },
    supplierId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Supplier",
      default: null,
    },
    billNo: { type: String, trim: true, required: true },
    source: { type: String, enum: ["CREATED", "UPLOADED"], default: "CREATED" },
    status: {
      type: String,
      enum: ["DRAFT", "GENERATED", "SUBMITTED", "VERIFIED", "DISPATCHED"],
      default: "GENERATED",
    },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: "SupplierSalesOrder", default: null },
    poNumber: { type: String, trim: true, default: "" },
    billDate: { type: String, required: true },
    dueDate: { type: String, default: "" },
    paymentTerms: { type: String, default: "NET_30" },
    isInterState: { type: Boolean, default: false },
    transportRef: { type: String, trim: true, default: "" },
    ewayBillNo: { type: String, trim: true, default: "" },
    dispatchBoxCount: { type: Number, min: 1, default: 1 },
    dispatchedAt: { type: Date, default: null },
    linkedPurchaseBillId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "PurchaseBill",
      default: null,
    },
    linkedPurchaseBillNo: { type: String, trim: true, default: "" },
    inwardStatus: {
      type: String,
      enum: ["PENDING", "ACCEPTED", "REJECTED"],
      default: "PENDING",
    },
    inwardAcceptedAt: { type: Date, default: null },
    inwardAcceptedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    inwardRejectedAt: { type: Date, default: null },
    inwardRejectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    inwardRejectionReason: { type: String, trim: true, default: null },
    destination: {
      name: { type: String, default: "" },
      branchName: { type: String, default: "" },
      branchCode: { type: String, default: "" },
      address: { type: String, default: "" },
      city: { type: String, default: "" },
      state: { type: String, default: "" },
      stateCode: { type: String, default: "" },
      pincode: { type: String, default: "" },
      phone: { type: String, default: "" },
      gstin: { type: String, default: "" },
    },
    notes: { type: String, trim: true, default: "" },
    attachment: {
      name: { type: String, default: "" },
      size: { type: Number, default: 0 },
      type: { type: String, default: "" },
      uploadedAt: { type: Date, default: null },
    },
    items: { type: [mongoose.Schema.Types.Mixed], default: [] },
    totals: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  },
  { timestamps: true },
);

const SupplierSaleBill =
  mongoose.models.SupplierSaleBill ||
  mongoose.model("SupplierSaleBill", supplierSaleBillSchema);

export default SupplierSaleBill;


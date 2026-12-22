import mongoose from "mongoose";

const purchaseRequestPoolSchema = new mongoose.Schema(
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
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WorkspaceProduct",
      default: null,
    },
    sku: { type: String, trim: true, uppercase: true, default: "" },
    productName: { type: String, trim: true, required: true },
    pack: { type: String, trim: true, default: "" },
    hsn: { type: String, trim: true, default: "3004" },
    requestedQty: { type: Number, min: 1, required: true, default: 10 },
    rate: { type: Number, min: 0, default: 0 },
    mrp: { type: Number, min: 0, default: 0 },
    preferredSupplierId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Supplier",
      default: null,
    },
    priority: {
      type: String,
      enum: ["NORMAL", "URGENT"],
      default: "NORMAL",
    },
    source: {
      type: String,
      enum: ["MANUAL", "LOW_STOCK", "POS"],
      default: "MANUAL",
    },
    status: {
      type: String,
      enum: ["OPEN", "PO_DRAFTED", "SENT", "TRANSFER_CREATED", "CANCELLED"],
      default: "OPEN",
      index: true,
    },
    purchaseOrderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SupplierSalesOrder",
      default: null,
    },
    poNumber: { type: String, trim: true, default: "" },
    transferOrderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TransferOrder",
      default: null,
    },
    transferNo: { type: String, trim: true, default: "" },
    transferSourceBranchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      default: null,
    },
    notes: { type: String, trim: true, default: "" },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  { timestamps: true },
);

purchaseRequestPoolSchema.index({ companyId: 1, status: 1, createdAt: -1 });

const PurchaseRequestPool =
  mongoose.models.PurchaseRequestPool ||
  mongoose.model("PurchaseRequestPool", purchaseRequestPoolSchema);

export default PurchaseRequestPool;


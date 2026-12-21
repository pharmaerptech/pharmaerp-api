import mongoose from "mongoose";

const supplierOrderItemSchema = new mongoose.Schema(
  {
    sku: { type: String, trim: true, uppercase: true, default: "" },
    productName: { type: String, trim: true, required: true },
    hsn: { type: String, trim: true, default: "3004" },
    pack: { type: String, trim: true, default: "" },
    orderedQty: { type: Number, min: 0, required: true },
    billedQty: { type: Number, min: 0, default: 0 },
    rate: { type: Number, min: 0, default: 0 },
    mrp: { type: Number, min: 0, default: 0 },
    gstPercent: { type: Number, min: 0, default: 12 },
  },
  { _id: false },
);

const supplierSalesOrderSchema = new mongoose.Schema(
  {
    supplierUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SupplierUser",
      default: null,
    },
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Workspace",
      default: null,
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
      required: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    orderNo: { type: String, trim: true, required: true },
    poNumber: { type: String, trim: true, default: "" },
    orderDate: { type: String, default: () => new Date().toISOString().slice(0, 10) },
    expectedDelivery: { type: String, default: "" },
    status: {
      type: String,
      enum: ["DRAFT", "PENDING", "ACCEPTED", "PARTIAL", "BILLED", "DISPATCHED", "CANCELLED"],
      default: "DRAFT",
    },
    linkedBillIds: { type: [String], default: [] },
    notes: { type: String, trim: true, default: "" },
    items: { type: [supplierOrderItemSchema], default: [] },
  },
  { timestamps: true },
);

const SupplierSalesOrder =
  mongoose.models.SupplierSalesOrder ||
  mongoose.model("SupplierSalesOrder", supplierSalesOrderSchema);

export default SupplierSalesOrder;


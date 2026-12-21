import mongoose from "mongoose";

const supplierInventoryBatchSchema = new mongoose.Schema(
  {
    supplierUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SupplierUser",
      required: true,
    },
    sku: { type: String, trim: true, uppercase: true, required: true },
    productName: { type: String, trim: true, required: true },
    manufacturer: { type: String, trim: true, default: "Generic Pharma" },
    batchNo: { type: String, trim: true, uppercase: true, required: true },
    expiry: { type: String, trim: true, required: true },
    hsn: { type: String, trim: true, default: "3004" },
    pack: { type: String, trim: true, default: "10 Tabs" },
    mrp: { type: Number, min: 0, default: 0 },
    ptr: { type: Number, min: 0, default: 0 },
    gstPercent: { type: Number, min: 0, default: 12 },
    qty: { type: Number, min: 0, default: 0 },
    freeQty: { type: Number, min: 0, default: 0 },
    reorderLevel: { type: Number, min: 0, default: 50 },
    source: { type: String, enum: ["MANUAL", "IMPORT"], default: "IMPORT" },
    isRecentlyUpdated: { type: Boolean, default: false },
    lastImportBatchId: { type: String, default: null },
  },
  { timestamps: true },
);

supplierInventoryBatchSchema.index(
  { supplierUserId: 1, sku: 1, batchNo: 1 },
  { unique: true },
);

const SupplierInventoryBatch =
  mongoose.models.SupplierInventoryBatch ||
  mongoose.model("SupplierInventoryBatch", supplierInventoryBatchSchema);

export default SupplierInventoryBatch;


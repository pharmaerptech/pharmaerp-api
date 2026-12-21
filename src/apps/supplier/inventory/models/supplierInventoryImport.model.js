import mongoose from "mongoose";

const supplierInventoryImportSchema = new mongoose.Schema(
  {
    supplierUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SupplierUser",
      required: true,
    },
    importCode: { type: String, required: true, trim: true },
    fileName: { type: String, required: true, trim: true },
    totalRows: { type: Number, default: 0 },
    addedCount: { type: Number, default: 0 },
    updatedCount: { type: Number, default: 0 },
    skippedCount: { type: Number, default: 0 },
    conflictMode: { type: String, enum: ["merge", "replace", "skip"], default: "merge" },
    totalValue: { type: Number, default: 0 },
  },
  { timestamps: true },
);

const SupplierInventoryImportLog =
  mongoose.models.SupplierInventoryImportLog ||
  mongoose.model("SupplierInventoryImportLog", supplierInventoryImportSchema);

export default SupplierInventoryImportLog;


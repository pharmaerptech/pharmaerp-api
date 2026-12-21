import mongoose from "mongoose";
import { SUPPLIER_CONNECTION_STATUS } from "../constants/supplierAuth.constant.js";

/**
 * Links ONE global SupplierUser to ONE ERP Buyer Company's local Supplier record.
 * Mirrors the InterCompanyConnection handshake pattern so additional ERP buyers
 * cannot silently attach to an existing supplier without supplier approval.
 */
const supplierConnectionSchema = new mongoose.Schema(
  {
    supplierUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SupplierUser",
      required: true,
    },

    buyerWorkspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Workspace",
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
      required: true,
    },

    status: {
      type: String,
      enum: Object.values(SUPPLIER_CONNECTION_STATUS),
      default: SUPPLIER_CONNECTION_STATUS.PENDING,
    },

    requestedByUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    note: {
      type: String,
      trim: true,
      maxlength: 300,
      default: "",
    },

    // Supplier-managed overrides for this buyer (never mutates the buyer's ERP Company doc)
    aliasName: {
      type: String,
      trim: true,
      maxlength: 200,
      default: "",
    },

    contactPerson: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "",
    },

    contactPhone: {
      type: String,
      trim: true,
      maxlength: 30,
      default: "",
    },

    creditLimit: {
      type: Number,
      min: 0,
      default: 0,
    },

    creditDays: {
      type: Number,
      min: 0,
      default: 30,
    },

    defaultDiscountPct: {
      type: Number,
      min: 0,
      max: 100,
      default: 0,
    },

    respondedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  },
);

supplierConnectionSchema.index(
  { supplierUserId: 1, buyerCompanyId: 1 },
  { unique: true },
);

supplierConnectionSchema.index(
  { buyerCompanyId: 1, supplierId: 1 },
  { unique: true },
);

const SupplierConnection =
  mongoose.models.SupplierConnection ||
  mongoose.model("SupplierConnection", supplierConnectionSchema);

export default SupplierConnection;


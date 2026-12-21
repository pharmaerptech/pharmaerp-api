import mongoose from "mongoose";
import { SUPPLIER_USER_STATUS } from "../constants/supplierAuth.constant.js";

/**
 * Global Supplier Panel account.
 * One real distributor maps to ONE SupplierUser even when linked to many ERP buyer companies.
 */
const supplierUserSchema = new mongoose.Schema(
  {
    username: {
      type: String,
      required: [true, "Username is required"],
      trim: true,
      lowercase: true,
    },

    passwordHash: {
      type: String,
      required: [true, "Password hash is required"],
      select: false,
    },

    mustChangePassword: {
      type: Boolean,
      default: true,
    },

    businessName: {
      type: String,
      required: [true, "Business name is required"],
      trim: true,
      maxlength: 200,
    },

    contactPerson: {
      type: String,
      trim: true,
      default: null,
    },

    email: {
      type: String,
      trim: true,
      lowercase: true,
      default: null,
    },

    mobile: {
      type: String,
      trim: true,
      default: null,
    },

    gstNumber: {
      type: String,
      trim: true,
      uppercase: true,
      default: null,
    },

    drugLicenseNumber: {
      type: String,
      trim: true,
      uppercase: true,
      default: null,
    },

    dlNo21B: { type: String, trim: true, uppercase: true, default: "" },
    state: { type: String, trim: true, default: "" },
    stateCode: { type: String, trim: true, default: "27" },
    city: { type: String, trim: true, default: "" },
    address: { type: String, trim: true, default: "" },
    bankName: { type: String, trim: true, default: "" },
    accountNo: { type: String, trim: true, default: "" },
    ifsc: { type: String, trim: true, uppercase: true, default: "" },
    upiId: { type: String, trim: true, default: "" },

    isUsingPharmaErp: {
      type: Boolean,
      default: false,
    },

    migratedCompanyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      default: null,
    },

    status: {
      type: String,
      enum: Object.values(SUPPLIER_USER_STATUS),
      default: SUPPLIER_USER_STATUS.ACTIVE,
    },

    lastLoginAt: {
      type: Date,
      default: null,
    },

    createdByUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    createdByCompanyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      default: null,
    },
  },
  {
    timestamps: true,
  },
);

supplierUserSchema.index({ username: 1 }, { unique: true });

supplierUserSchema.index(
  { gstNumber: 1 },
  {
    unique: true,
    partialFilterExpression: { gstNumber: { $type: "string", $ne: "" } },
  },
);

const SupplierUser =
  mongoose.models.SupplierUser ||
  mongoose.model("SupplierUser", supplierUserSchema);

export default SupplierUser;


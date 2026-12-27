import mongoose from "mongoose";
import {
  EMPLOYEE_STATUS,
  EMPLOYMENT_TYPE,
  EMPLOYEE_DESIGNATION,
  SALARY_CYCLE,
  SALARY_PAYMENT_PREFERENCE,
} from "../constants/employee.constant.js";

const PHONE_REGEX = /^[6-9][0-9]{9}$/;
const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/;
const AADHAAR_LAST4_REGEX = /^[0-9]{4}$/;
const IFSC_REGEX = /^[A-Z]{4}0[A-Z0-9]{6}$/;

const optionalPattern = (regex) => (val) => {
  if (val === null || val === undefined || val === "") return true;
  return regex.test(String(val));
};

const employeeAddressSchema = new mongoose.Schema(
  {
    addressLine1: { type: String, trim: true, default: "", maxlength: 200 },
    addressLine2: { type: String, trim: true, default: "", maxlength: 200 },
    city: { type: String, trim: true, default: "", maxlength: 80 },
    state: { type: String, trim: true, default: "", maxlength: 80 },
    pincode: { type: String, trim: true, default: "", maxlength: 12 },
  },
  { _id: false }
);

const bankDetailsSchema = new mongoose.Schema(
  {
    accountHolderName: { type: String, trim: true, default: "", maxlength: 140 },
    bankName: { type: String, trim: true, default: "", maxlength: 120 },
    accountNumber: { type: String, trim: true, default: "", maxlength: 40 },
    ifscCode: {
      type: String,
      trim: true,
      uppercase: true,
      default: "",
      validate: {
        validator: optionalPattern(IFSC_REGEX),
        message: "Invalid IFSC code format",
      },
    },
    branchName: { type: String, trim: true, default: "", maxlength: 120 },
  },
  { _id: false }
);

const salaryConfigSchema = new mongoose.Schema(
  {
    salaryCycle: {
      type: String,
      enum: Object.values(SALARY_CYCLE),
      default: SALARY_CYCLE.MONTHLY,
    },
    baseSalary: {
      type: Number,
      min: [0, "Base salary cannot be negative"],
      default: 0,
    },
    defaultPaymentPreference: {
      type: String,
      enum: Object.values(SALARY_PAYMENT_PREFERENCE),
      default: SALARY_PAYMENT_PREFERENCE.CASH,
    },
    upiId: { type: String, trim: true, default: "", maxlength: 120 },
    bankDetails: { type: bankDetailsSchema, default: () => ({}) },
  },
  { _id: false }
);

const employeeSchema = new mongoose.Schema(
  {
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Workspace",
      required: [true, "Workspace is required"],
      index: true,
    },
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: [true, "Company is required"],
      index: true,
    },
    branchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      required: [true, "Branch is required for employee creation"],
      index: true,
    },
    employeeCode: {
      type: String,
      required: [true, "Employee code is required"],
      trim: true,
      uppercase: true,
      maxlength: 32,
    },

    // Optional ERP software login link (non-ERP workers omit both)
    hasErpAccess: {
      type: Boolean,
      default: false,
      index: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    workspaceMemberId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WorkspaceMember",
      default: null,
    },

    // Identity, contact & address
    fullName: {
      type: String,
      required: [true, "Full name is required"],
      trim: true,
      minlength: [2, "Full name must be at least 2 characters"],
      maxlength: [140, "Full name cannot exceed 140 characters"],
    },
    gender: {
      type: String,
      enum: ["male", "female", "other", null],
      default: null,
    },
    dateOfBirth: {
      type: Date,
      default: null,
    },
    phone: {
      type: String,
      trim: true,
      default: null,
      validate: {
        validator: optionalPattern(PHONE_REGEX),
        message: "Phone must be a valid 10-digit Indian mobile number",
      },
    },
    alternatePhone: {
      type: String,
      trim: true,
      default: null,
      validate: {
        validator: optionalPattern(PHONE_REGEX),
        message: "Alternate phone must be a valid 10-digit Indian mobile number",
      },
    },
    email: {
      type: String,
      lowercase: true,
      trim: true,
      default: null,
      maxlength: 140,
    },
    address: {
      type: employeeAddressSchema,
      default: () => ({}),
    },

    // Store role & employment type
    designation: {
      type: String,
      trim: true,
      lowercase: true,
      default: EMPLOYEE_DESIGNATION.HELPER,
      maxlength: 60,
      index: true,
    },
    employmentType: {
      type: String,
      enum: Object.values(EMPLOYMENT_TYPE),
      default: EMPLOYMENT_TYPE.FULL_TIME,
      index: true,
    },

    // KYC & Payout setup
    panNumber: {
      type: String,
      trim: true,
      uppercase: true,
      default: null,
      validate: {
        validator: optionalPattern(PAN_REGEX),
        message: "Invalid PAN format (expected AAAAA9999A)",
      },
    },
    aadhaarLast4: {
      type: String,
      trim: true,
      default: null,
      validate: {
        validator: optionalPattern(AADHAAR_LAST4_REGEX),
        message: "Aadhaar last 4 digits must contain exactly 4 numeric digits",
      },
    },
    salaryConfig: {
      type: salaryConfigSchema,
      default: () => ({}),
    },

    // Personal Chart of Accounts ledger & opening balance (mirrors Supplier / Customer)
    ledgerAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      default: null,
      index: true,
    },
    openingBalance: {
      type: Number,
      min: [0, "Opening balance cannot be negative"],
      default: 0,
    },
    openingBalanceType: {
      type: String,
      enum: ["dr", "cr"],
      default: "dr",
    },

    // Running advance & payout summary (maintained atomically from personal ledger)
    advanceBalance: {
      type: Number,
      min: [0, "Advance balance cannot be negative"],
      default: 0,
    },
    lastSalaryPaidAt: {
      type: Date,
      default: null,
    },
    lastSalaryPeriodMonth: {
      type: String,
      trim: true,
      default: null,
    },

    notes: {
      type: String,
      trim: true,
      default: "",
      maxlength: 800,
    },
    status: {
      // Allow legacy "on_leave" / "resigned" values during reads while forms emit active / inactive
      type: String,
      enum: [...Object.values(EMPLOYEE_STATUS), "on_leave", "resigned"],
      default: EMPLOYEE_STATUS.ACTIVE,
      index: true,
    },

    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
    deletedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  { timestamps: true }
);

employeeSchema.index(
  { companyId: 1, employeeCode: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false } }
);

employeeSchema.index(
  { workspaceId: 1, userId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      isDeleted: false,
      userId: { $type: "objectId" },
    },
  }
);

employeeSchema.index({ workspaceId: 1, companyId: 1, branchId: 1, status: 1, isDeleted: 1 });
employeeSchema.index({ workspaceId: 1, companyId: 1, branchId: 1, updatedAt: -1, _id: -1 });

const Employee = mongoose.model("Employee", employeeSchema);

export default Employee;

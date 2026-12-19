import mongoose from "mongoose";
import {
  EXPENSE_CATEGORY_KIND,
  EXPENSE_CATEGORY_STATUS,
  EXPENSE_PAYMENT_MODE,
  EXPENSE_ICON_KEYS,
} from "../constants/expense.constant.js";

const expenseCategorySchema = new mongoose.Schema(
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
    categoryCode: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      minlength: 2,
      maxlength: 40,
    },
    categoryName: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 80,
    },
    categoryKind: {
      type: String,
      enum: Object.values(EXPENSE_CATEGORY_KIND),
      default: EXPENSE_CATEGORY_KIND.GENERAL,
    },
    ledgerAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      required: true,
      index: true,
    },
    defaultPaymentMode: {
      type: String,
      enum: [...Object.values(EXPENSE_PAYMENT_MODE), null],
      default: null,
    },
    isGstEligible: {
      type: Boolean,
      default: false,
    },
    requiresPayee: {
      type: Boolean,
      default: false,
    },
    isStoreAllowed: {
      type: Boolean,
      default: true,
    },
    iconKey: {
      type: String,
      enum: EXPENSE_ICON_KEYS,
      default: "receipt",
    },
    description: {
      type: String,
      trim: true,
      default: "",
      maxlength: 300,
    },
    sortOrder: {
      type: Number,
      default: 100,
    },
    isSystemCategory: {
      type: Boolean,
      default: false,
    },
    status: {
      type: String,
      enum: Object.values(EXPENSE_CATEGORY_STATUS),
      default: EXPENSE_CATEGORY_STATUS.ACTIVE,
      index: true,
    },
    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
    deletedAt: { type: Date, default: null },
    deletedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

expenseCategorySchema.methods.toSafeObject = function () {
  const obj = this.toObject();
  delete obj.__v;
  return obj;
};

expenseCategorySchema.index(
  { companyId: 1, categoryCode: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false } }
);
expenseCategorySchema.index(
  { companyId: 1, categoryName: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false } }
);
expenseCategorySchema.index({ workspaceId: 1, companyId: 1, status: 1, sortOrder: 1 });

export const ExpenseCategory =
  mongoose.models.ExpenseCategory ||
  mongoose.model("ExpenseCategory", expenseCategorySchema);

export default ExpenseCategory;

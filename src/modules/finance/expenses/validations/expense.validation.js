import Joi from "joi";
import {
  EXPENSE_STATUS,
  EXPENSE_PAYMENT_STATUS,
  EXPENSE_PAYMENT_SOURCE_TYPE,
  EXPENSE_CASH_PARTITION,
  EXPENSE_PAYMENT_MODE,
  EXPENSE_CATEGORY_KIND,
  EXPENSE_GST_RATES,
  EXPENSE_CATEGORY_STATUS,
  EXPENSE_ICON_KEYS,
} from "../constants/expense.constant.js";

const objectId = Joi.string().regex(/^[0-9a-fA-F]{24}$/).messages({
  "string.pattern.base": "Invalid ID format",
});

const denominationItemSchema = Joi.object({
  denomination: Joi.number().positive().required(),
  quantity: Joi.number().integer().min(0).required(),
  subtotal: Joi.number().min(0).optional(),
});

const paymentPayloadSchema = Joi.object({
  amount: Joi.number().positive().precision(2).required(),
  sourceType: Joi.string()
    .valid(...Object.values(EXPENSE_PAYMENT_SOURCE_TYPE))
    .required(),
  cashPartition: Joi.string()
    .valid(...Object.values(EXPENSE_CASH_PARTITION))
    .allow(null)
    .optional(),
  paymentMode: Joi.string()
    .valid(...Object.values(EXPENSE_PAYMENT_MODE))
    .required(),
  branchId: objectId.allow(null, "").optional(),
  bankAccountId: objectId.allow(null, "").when("sourceType", {
    is: EXPENSE_PAYMENT_SOURCE_TYPE.BANK_ACCOUNT,
    then: Joi.required(),
    otherwise: Joi.optional(),
  }),
  denominations: Joi.array().items(denominationItemSchema).default([]),
  referenceNumber: Joi.string().trim().max(80).allow("", null).optional(),
  chequeNumber: Joi.string().trim().max(40).allow("", null).optional(),
  chequeDate: Joi.date().iso().allow(null, "").optional(),
  note: Joi.string().trim().max(400).allow("", null).optional(),
  paidAt: Joi.date().iso().optional(),
});

export const expenseIdParamSchema = Joi.object({
  expenseId: objectId.required(),
});

export const categoryIdParamSchema = Joi.object({
  categoryId: objectId.required(),
});

export const createExpenseCategorySchema = Joi.object({
  categoryCode: Joi.string().trim().uppercase().min(2).max(40).required(),
  categoryName: Joi.string().trim().min(2).max(80).required(),
  categoryKind: Joi.string()
    .valid(...Object.values(EXPENSE_CATEGORY_KIND))
    .default(EXPENSE_CATEGORY_KIND.GENERAL),
  ledgerAccountId: objectId.allow(null, "").optional(),
  accountGroupId: objectId.allow(null, "").optional(),
  defaultPaymentMode: Joi.string()
    .valid(...Object.values(EXPENSE_PAYMENT_MODE))
    .allow(null, "")
    .optional(),
  isGstEligible: Joi.boolean().default(false),
  requiresPayee: Joi.boolean().default(false),
  isStoreAllowed: Joi.boolean().default(true),
  iconKey: Joi.string().valid(...EXPENSE_ICON_KEYS).default("receipt"),
  description: Joi.string().trim().max(300).allow("", null).optional(),
  sortOrder: Joi.number().integer().min(0).max(9999).default(100),
});

export const updateExpenseCategorySchema = Joi.object({
  categoryName: Joi.string().trim().min(2).max(80).optional(),
  categoryKind: Joi.string().valid(...Object.values(EXPENSE_CATEGORY_KIND)).optional(),
  defaultPaymentMode: Joi.string()
    .valid(...Object.values(EXPENSE_PAYMENT_MODE))
    .allow(null, "")
    .optional(),
  isGstEligible: Joi.boolean().optional(),
  requiresPayee: Joi.boolean().optional(),
  isStoreAllowed: Joi.boolean().optional(),
  iconKey: Joi.string().valid(...EXPENSE_ICON_KEYS).optional(),
  description: Joi.string().trim().max(300).allow("", null).optional(),
  sortOrder: Joi.number().integer().min(0).max(9999).optional(),
  status: Joi.string().valid(...Object.values(EXPENSE_CATEGORY_STATUS)).optional(),
}).min(1);

export const listCategoriesQuerySchema = Joi.object({
  search: Joi.string().trim().max(120).allow("").optional(),
  status: Joi.string().valid("all", ...Object.values(EXPENSE_CATEGORY_STATUS)).optional(),
  categoryKind: Joi.string().valid("all", ...Object.values(EXPENSE_CATEGORY_KIND)).optional(),
  branchId: Joi.string().allow("", "all").optional(),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(50),
  all: Joi.boolean().optional(),
  includeStats: Joi.boolean().default(true),
});

export const createExpenseSchema = Joi.object({
  expenseDate: Joi.alternatives().try(Joi.date().iso(), Joi.string().regex(/^\d{4}-\d{2}-\d{2}$/)).required(),
  branchId: objectId.allow(null, "").optional(),
  categoryId: objectId.allow(null, "").optional(),
  expenseAccountId: objectId.allow(null, "").optional(),
  title: Joi.string().trim().min(2).max(160).required(),
  notes: Joi.string().trim().max(1000).allow("", null).optional(),
  payeeName: Joi.string().trim().max(120).allow("", null).optional(),
  payeePhone: Joi.string().trim().max(20).allow("", null).optional(),
  payeeGstin: Joi.string().trim().max(20).allow("", null).optional(),
  billReferenceNumber: Joi.string().trim().max(80).allow("", null).optional(),
  periodMeta: Joi.object({
    forMonth: Joi.string().trim().regex(/^$|^\d{4}-\d{2}$/).allow("", null).optional(),
    periodFrom: Joi.date().iso().allow(null, "").optional(),
    periodTo: Joi.date().iso().allow(null, "").optional(),
  }).optional(),
  baseAmount: Joi.number().positive().precision(2).required(),
  isGstApplied: Joi.boolean().default(false),
  gstInclusive: Joi.boolean().default(false),
  gstRate: Joi.number().valid(...EXPENSE_GST_RATES).default(0),
  isInterState: Joi.boolean().default(false),
  roundOffAmount: Joi.number().min(-10).max(10).default(0),
  status: Joi.string()
    .valid(EXPENSE_STATUS.DRAFT, EXPENSE_STATUS.POSTED)
    .default(EXPENSE_STATUS.POSTED),
  settlementMode: Joi.string().valid("FULL", "PARTIAL", "UNPAID").default("FULL"),
  initialPayment: paymentPayloadSchema.allow(null).optional(),
  idempotencyKey: Joi.string().trim().max(120).allow("", null).optional(),
  tags: Joi.array().items(Joi.string().trim().max(40)).max(15).default([]),
}).custom((value, helpers) => {
  if (!value.categoryId && !value.expenseAccountId) {
    return helpers.message("Either categoryId or expenseAccountId is required");
  }
  return value;
});

export const updateExpenseSchema = Joi.object({
  expenseDate: Joi.alternatives().try(Joi.date().iso(), Joi.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional(),
  branchId: objectId.allow(null, "").optional(),
  categoryId: objectId.allow(null, "").optional(),
  expenseAccountId: objectId.allow(null, "").optional(),
  title: Joi.string().trim().min(2).max(160).optional(),
  notes: Joi.string().trim().max(1000).allow("", null).optional(),
  payeeName: Joi.string().trim().max(120).allow("", null).optional(),
  payeePhone: Joi.string().trim().max(20).allow("", null).optional(),
  payeeGstin: Joi.string().trim().max(20).allow("", null).optional(),
  billReferenceNumber: Joi.string().trim().max(80).allow("", null).optional(),
  periodMeta: Joi.object({
    forMonth: Joi.string().trim().regex(/^$|^\d{4}-\d{2}$/).allow("", null).optional(),
    periodFrom: Joi.date().iso().allow(null, "").optional(),
    periodTo: Joi.date().iso().allow(null, "").optional(),
  }).optional(),
  baseAmount: Joi.number().positive().precision(2).optional(),
  isGstApplied: Joi.boolean().optional(),
  gstInclusive: Joi.boolean().optional(),
  gstRate: Joi.number().valid(...EXPENSE_GST_RATES).optional(),
  isInterState: Joi.boolean().optional(),
  roundOffAmount: Joi.number().min(-10).max(10).optional(),
  tags: Joi.array().items(Joi.string().trim().max(40)).max(15).optional(),
}).min(1);

export const postExpenseSchema = Joi.object({
  settlementMode: Joi.string().valid("FULL", "PARTIAL", "UNPAID").default("UNPAID"),
  initialPayment: paymentPayloadSchema.allow(null).optional(),
});

export const payExpenseSchema = paymentPayloadSchema;

export const cancelExpenseSchema = Joi.object({
  reason: Joi.string().trim().min(2).max(400).required().messages({
    "string.empty": "Cancellation reason is required",
  }),
});

export const listExpensesQuerySchema = Joi.object({
  search: Joi.string().trim().max(120).allow("").optional(),
  companyId: Joi.string().allow("", "all").optional(),
  branchId: Joi.string().allow("", "all").optional(),
  status: Joi.string().valid("all", ...Object.values(EXPENSE_STATUS)).optional(),
  paymentStatus: Joi.string().valid("all", ...Object.values(EXPENSE_PAYMENT_STATUS)).optional(),
  categoryId: Joi.string().allow("", "all").optional(),
  expenseAccountId: Joi.string().allow("", "all").optional(),
  paymentMode: Joi.string().valid("all", ...Object.values(EXPENSE_PAYMENT_MODE)).optional(),
  sourceType: Joi.string().valid("all", ...Object.values(EXPENSE_PAYMENT_SOURCE_TYPE)).optional(),
  gstOnly: Joi.alternatives().try(Joi.boolean(), Joi.string().valid("true", "false")).optional(),
  startDate: Joi.string().allow("").optional(),
  endDate: Joi.string().allow("").optional(),
  sortBy: Joi.string().valid("date", "amount", "number", "status", "updatedAt").optional(),
  sortOrder: Joi.string().valid("asc", "desc").optional(),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
});

export const expenseLedgerQuerySchema = Joi.object({
  search: Joi.string().trim().max(120).allow("").optional(),
  companyId: Joi.string().allow("", "all").optional(),
  branchId: Joi.string().allow("", "all").optional(),
  accountId: Joi.string().allow("", "all").optional(),
  categoryId: Joi.string().allow("", "all").optional(),
  startDate: Joi.string().allow("").optional(),
  endDate: Joi.string().allow("").optional(),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
});

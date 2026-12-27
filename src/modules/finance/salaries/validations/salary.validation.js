import Joi from "joi";
import {
  EXPENSE_CASH_PARTITION,
  EXPENSE_PAYMENT_MODE,
  EXPENSE_PAYMENT_SOURCE_TYPE,
  EXPENSE_STATUS,
  EXPENSE_PAYMENT_STATUS,
} from "../../expenses/constants/expense.constant.js";
import {
  SALARY_PAYMENT_NATURE,
  SALARY_PAYMENT_SPLIT_MODE,
  SALARY_SETTLEMENT_MODE,
  LEGACY_SALARY_NATURES,
} from "../constants/salary.constant.js";

const objectIdString = Joi.string().hex().length(24);
const monthPattern = /^\d{4}-(0[1-9]|1[0-2])$/;

const denominationSchema = Joi.object({
  denomination: Joi.number().positive().required(),
  quantity: Joi.number().integer().min(0).required(),
  subtotal: Joi.number().min(0).optional(),
});

export const cashPaymentSchema = Joi.object({
  amount: Joi.number().positive().max(50000000).optional(),
  sourceType: Joi.string()
    .valid(
      EXPENSE_PAYMENT_SOURCE_TYPE.CASH_COUNTER,
      EXPENSE_PAYMENT_SOURCE_TYPE.COMPANY_CASH
    )
    .optional(),
  cashPartition: Joi.string()
    .valid(...Object.values(EXPENSE_CASH_PARTITION))
    .allow(null)
    .default(EXPENSE_CASH_PARTITION.RUNNING),
  branchId: objectIdString.optional().allow(null, ""),
  denominations: Joi.array().items(denominationSchema).default([]),
  referenceNumber: Joi.string().trim().max(120).allow("", null).optional(),
  paidAt: Joi.date().iso().allow(null, "").optional(),
  note: Joi.string().trim().max(400).allow("", null).optional(),
});

export const bankPaymentSchema = Joi.object({
  amount: Joi.number().positive().max(50000000).optional(),
  bankAccountId: objectIdString.required().messages({
    "string.length": "Select a valid company Bank Account",
    "any.required": "Company Bank Account is required for bank payout",
  }),
  paymentMode: Joi.string()
    .valid(
      EXPENSE_PAYMENT_MODE.BANK_TRANSFER,
      EXPENSE_PAYMENT_MODE.UPI,
      EXPENSE_PAYMENT_MODE.NEFT,
      EXPENSE_PAYMENT_MODE.RTGS,
      EXPENSE_PAYMENT_MODE.IMPS,
      EXPENSE_PAYMENT_MODE.CHEQUE,
      EXPENSE_PAYMENT_MODE.CARD
    )
    .default(EXPENSE_PAYMENT_MODE.BANK_TRANSFER),
  referenceNumber: Joi.string().trim().max(120).allow("", null).optional(),
  chequeNumber: Joi.string().trim().max(40).allow("", null).optional(),
  chequeDate: Joi.date().iso().allow(null, "").optional(),
  paidAt: Joi.date().iso().allow(null, "").optional(),
  note: Joi.string().trim().max(400).allow("", null).optional(),
});

export const createSalarySchema = Joi.object({
  employeeId: objectIdString.required().messages({
    "string.length": "Valid employee is required",
  }),
  paymentNature: Joi.string()
    .valid(...Object.values(SALARY_PAYMENT_NATURE))
    .default(SALARY_PAYMENT_NATURE.SALARY),
  payPeriodMonth: Joi.when("paymentNature", {
    is: SALARY_PAYMENT_NATURE.ADVANCE,
    then: Joi.string().trim().pattern(monthPattern).allow("", null).optional().messages({
      "string.pattern.base": "Pay period month must be in YYYY-MM format",
    }),
    otherwise: Joi.string().trim().pattern(monthPattern).required().messages({
      "string.pattern.base": "Pay period month must be in YYYY-MM format",
      "any.required": "Pay period month is required",
    }),
  }),
  expenseDate: Joi.date().iso().optional(),
  salaryAmount: Joi.number().min(0.01).max(50000000).optional(),
  basePay: Joi.number().min(0.01).max(50000000).optional(),
  advanceRecoveredAmount: Joi.number().min(0).max(50000000).default(0),
  settlementMode: Joi.string()
    .valid(SALARY_SETTLEMENT_MODE.FULL)
    .default(SALARY_SETTLEMENT_MODE.FULL),
  paymentSplitMode: Joi.string()
    .valid(...Object.values(SALARY_PAYMENT_SPLIT_MODE))
    .default(SALARY_PAYMENT_SPLIT_MODE.CASH),
  cashPayment: cashPaymentSchema.allow(null).optional(),
  bankPayment: bankPaymentSchema.allow(null).optional(),
  notes: Joi.string().trim().max(800).allow("", null).optional(),
  billReferenceNumber: Joi.string().trim().max(80).allow("", null).optional(),
  idempotencyKey: Joi.string().trim().max(120).allow("", null).optional(),
}).or("salaryAmount", "basePay");

export const listSalariesQuerySchema = Joi.object({
  search: Joi.string().trim().max(120).allow("", null).optional(),
  companyId: Joi.string().trim().max(40).allow("", null).optional(),
  branchId: Joi.string().trim().max(40).allow("", null).optional(),
  employeeId: objectIdString.allow("", null).optional(),
  month: Joi.string().trim().max(20).allow("", null).optional(),
  paymentNature: Joi.string()
    .valid(...Object.values(SALARY_PAYMENT_NATURE), ...LEGACY_SALARY_NATURES, "all")
    .allow("", null)
    .optional(),
  status: Joi.string()
    .valid(...Object.values(EXPENSE_STATUS), "all")
    .allow("", null)
    .optional(),
  paymentStatus: Joi.string()
    .valid(...Object.values(EXPENSE_PAYMENT_STATUS), "all")
    .allow("", null)
    .optional(),
  sort: Joi.string()
    .valid("recent", "date_desc", "date_asc", "amount_desc", "amount_asc")
    .default("date_desc"),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(25),
});

export const salaryIdParamSchema = Joi.object({
  salaryId: objectIdString.required(),
});

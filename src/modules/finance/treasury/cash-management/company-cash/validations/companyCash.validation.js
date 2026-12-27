import Joi from "joi";
import { STANDARD_DENOMINATIONS } from "../../branch-cash/utils/denomination.util.js";
import {
  COMPANY_CASH_SOURCE_TYPE,
  COMPANY_CASH_TX_DIRECTION,
  COMPANY_CASH_TX_STATUS,
} from "../constants/companyCash.constant.js";

const objectIdPattern = /^[0-9a-fA-F]{24}$/;

const denominationItemSchema = Joi.object({
  denomination: Joi.number()
    .valid(...STANDARD_DENOMINATIONS)
    .required(),
  quantity: Joi.number().integer().min(0).optional(),
  count: Joi.number().integer().min(0).optional(),
  subtotal: Joi.number().min(0).optional(),
  amount: Joi.number().min(0).optional(),
}).or("quantity", "count");

export const initializeCompanyCashSchema = Joi.object({
  openingAmount: Joi.number().min(0).required(),
  openingDenominations: Joi.array().items(denominationItemSchema).default([]),
  narration: Joi.string().trim().max(500).allow("", null).optional(),
});

export const companyCashMovementSchema = Joi.object({
  amount: Joi.number().positive().required(),
  denominations: Joi.array().items(denominationItemSchema).min(1).required(),
  referenceNumber: Joi.string().trim().max(100).allow("", null).optional(),
  narration: Joi.string().trim().max(500).allow("", null).optional(),
  transactionDate: Joi.date().optional(),
});

export const listCompanyCashTxQuerySchema = Joi.object({
  search: Joi.string().trim().allow("", null).optional(),
  direction: Joi.string()
    .valid("all", ...Object.values(COMPANY_CASH_TX_DIRECTION))
    .optional(),
  sourceType: Joi.string()
    .valid("all", ...Object.values(COMPANY_CASH_SOURCE_TYPE))
    .optional(),
  status: Joi.string()
    .valid("all", ...Object.values(COMPANY_CASH_TX_STATUS))
    .optional(),
  branchId: Joi.string().pattern(objectIdPattern).allow("", null).optional(),
  startDate: Joi.string().trim().allow("", null).optional(),
  endDate: Joi.string().trim().allow("", null).optional(),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(25),
});

export const txIdParamSchema = Joi.object({
  transactionId: Joi.string().pattern(objectIdPattern).required(),
});

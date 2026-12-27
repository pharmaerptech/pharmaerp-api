import Joi from "joi";
import { STANDARD_DENOMINATIONS } from "../../cash-management/branch-cash/utils/denomination.util.js";
import { COMPANY_CASH_TRANSFER_STATUS } from "../constants/companyCashTransferSlip.constant.js";

const objectIdPattern = /^[0-9a-fA-F]{24}$/;

const denominationLineSchema = Joi.object({
  denomination: Joi.number()
    .valid(...STANDARD_DENOMINATIONS)
    .required(),
  quantity: Joi.number().integer().min(0).optional(),
  count: Joi.number().integer().min(0).optional(),
  subtotal: Joi.number().min(0).optional(),
  amount: Joi.number().min(0).optional(),
}).or("quantity", "count");

export const createCompanyCashTransferSlipSchema = Joi.object({
  fromBranchId: Joi.string().pattern(objectIdPattern).optional(),
  slipDate: Joi.date().required(),
  amount: Joi.number().positive().required(),
  denominations: Joi.array().items(denominationLineSchema).min(1).required(),
  carrierName: Joi.string().trim().max(120).allow("", null).optional(),
  bagSealReference: Joi.string().trim().max(100).allow("", null).optional(),
  narration: Joi.string().trim().max(500).allow("", null).optional(),
  idempotencyKey: Joi.string().trim().max(120).allow("", null).optional(),
});

export const confirmCompanyReceiptSchema = Joi.object({
  receivedDenominations: Joi.array().items(denominationLineSchema).min(1).optional(),
  receiptNote: Joi.string().trim().max(500).allow("", null).optional(),
});

export const rejectCompanyCashTransferSlipSchema = Joi.object({
  reason: Joi.string().trim().min(2).max(500).required(),
});

export const cancelCompanyCashTransferSlipSchema = Joi.object({
  reason: Joi.string().trim().max(500).allow("", null).optional(),
});

export const slipIdParamSchema = Joi.object({
  slipId: Joi.string().pattern(objectIdPattern).required(),
});

export const getCompanyCashTransferSlipsQuerySchema = Joi.object({
  search: Joi.string().trim().allow("", null).optional(),
  status: Joi.string()
    .valid("all", ...Object.values(COMPANY_CASH_TRANSFER_STATUS))
    .optional(),
  branchId: Joi.string().pattern(objectIdPattern).allow("all", "", null).optional(),
  fromBranchId: Joi.string().pattern(objectIdPattern).allow("all", "", null).optional(),
  companyId: Joi.string().pattern(objectIdPattern).allow("all", "", null).optional(),
  startDate: Joi.string().trim().allow("", null).optional(),
  endDate: Joi.string().trim().allow("", null).optional(),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(30),
  all: Joi.alternatives().try(Joi.boolean(), Joi.string().valid("true", "false")).optional(),
});

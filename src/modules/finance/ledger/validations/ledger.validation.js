import Joi from "joi";
import { ACCOUNT_NATURE } from "../../chart-of-accounts/constants/account.constant.js";
import { ACCOUNT_GROUP_STATUS } from "../../chart-of-accounts/constants/accountGroup.constant.js";

const objectId = Joi.string()
  .trim()
  .pattern(/^[0-9a-fA-F]{24}$/)
  .messages({
    "string.pattern.base": "Invalid id",
  });

const NATURE_VALUES = Object.values(ACCOUNT_NATURE);

export const pyramidNatureParamSchema = Joi.object({
  nature: Joi.string()
    .trim()
    .uppercase()
    .valid(...NATURE_VALUES)
    .required(),
});

export const pyramidGroupIdParamSchema = Joi.object({
  accountGroupId: objectId.required(),
});

export const pyramidTypesQuerySchema = Joi.object({
  search: Joi.string().trim().allow("").optional(),
  companyId: objectId.allow(null, "", "all").optional(),
  branchId: objectId.allow(null, "").optional(),
}).unknown(true);

export const pyramidGroupsQuerySchema = Joi.object({
  search: Joi.string().trim().allow("").optional(),
  status: Joi.string()
    .trim()
    .lowercase()
    .valid(...Object.values(ACCOUNT_GROUP_STATUS), "all", "")
    .optional(),
  parentGroupId: objectId.allow(null, "").optional(),
  companyId: objectId.allow(null, "", "all").optional(),
  branchId: objectId.allow(null, "").optional(),
  page: Joi.number().integer().min(1).default(1).optional(),
  limit: Joi.number().integer().min(1).max(200).default(100).optional(),
  all: Joi.boolean().default(true).optional(),
}).unknown(true);

export const pyramidGroupAccountsQuerySchema = Joi.object({
  search: Joi.string().trim().allow("").optional(),
  status: Joi.string()
    .trim()
    .lowercase()
    .valid(...Object.values(ACCOUNT_GROUP_STATUS), "all", "")
    .optional(),
  balanceType: Joi.string()
    .trim()
    .lowercase()
    .valid("dr", "cr", "all", "")
    .optional(),
  includeSubgroups: Joi.boolean().default(false).optional(),
  sortBy: Joi.string().trim().allow("").optional(),
  sortOrder: Joi.string().trim().lowercase().valid("asc", "desc", "").optional(),
  companyId: objectId.allow(null, "", "all").optional(),
  branchId: objectId.allow(null, "").optional(),
  page: Joi.number().integer().min(1).default(1).optional(),
  limit: Joi.number().integer().min(1).max(100).default(20).optional(),
}).unknown(true);

export const pyramidAllAccountsQuerySchema = Joi.object({
  search: Joi.string().trim().allow("").optional(),
  nature: Joi.string()
    .trim()
    .uppercase()
    .valid(...NATURE_VALUES, "ALL", "")
    .optional(),
  accountGroupId: objectId.allow(null, "", "all").optional(),
  accountCategory: Joi.string().trim().uppercase().allow("", "ALL").optional(),
  status: Joi.string()
    .trim()
    .lowercase()
    .valid(...Object.values(ACCOUNT_GROUP_STATUS), "all", "")
    .optional(),
  balanceType: Joi.string()
    .trim()
    .lowercase()
    .valid("dr", "cr", "all", "")
    .optional(),
  sortBy: Joi.string().trim().allow("").optional(),
  sortOrder: Joi.string().trim().lowercase().valid("asc", "desc", "").optional(),
  companyId: objectId.allow(null, "", "all").optional(),
  branchId: objectId.allow(null, "").optional(),
  page: Joi.number().integer().min(1).default(1).optional(),
  limit: Joi.number().integer().min(1).max(100).default(10).optional(),
}).unknown(true);

export const getLedgerQuerySchema = Joi.object({
  accountId: objectId.optional(),
  search: Joi.string().trim().allow("").optional(),
  startDate: Joi.date().iso().optional(),
  endDate: Joi.date().iso().optional(),
  page: Joi.number().integer().min(1).default(1).optional(),
  limit: Joi.number().integer().min(1).max(100).default(20).optional(),
  all: Joi.boolean().default(false).optional(),
  sort: Joi.string().trim().optional(),
  branchId: objectId.allow(null, "").optional(),
  companyId: objectId.allow(null, "", "all").optional(),
}).unknown(true);

export const recalculateLedgerSchema = Joi.object({
  accountId: objectId.required(),
});

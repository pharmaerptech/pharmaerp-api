import Joi from "joi";
import {
  EMPLOYEE_STATUS,
  EMPLOYMENT_TYPE,
  SALARY_CYCLE,
  SALARY_PAYMENT_PREFERENCE,
} from "../constants/employee.constant.js";

const objectIdString = Joi.string().hex().length(24);
const nullableObjectId = objectIdString.allow(null, "");
const nullablePhone = Joi.string()
  .trim()
  .pattern(/^[6-9][0-9]{9}$/)
  .allow(null, "")
  .messages({
    "string.pattern.base": "Phone must be a valid 10-digit Indian mobile number",
  });

const addressSchema = Joi.object({
  addressLine1: Joi.string().trim().max(200).allow("", null),
  addressLine2: Joi.string().trim().max(200).allow("", null),
  city: Joi.string().trim().max(80).allow("", null),
  state: Joi.string().trim().max(80).allow("", null),
  pincode: Joi.string().trim().max(12).allow("", null),
});

const bankDetailsSchema = Joi.object({
  accountHolderName: Joi.string().trim().max(140).allow("", null),
  bankName: Joi.string().trim().max(120).allow("", null),
  accountNumber: Joi.string().trim().max(40).allow("", null),
  ifscCode: Joi.string()
    .trim()
    .uppercase()
    .pattern(/^[A-Z]{4}0[A-Z0-9]{6}$/)
    .allow("", null)
    .messages({ "string.pattern.base": "Invalid IFSC code format" }),
  branchName: Joi.string().trim().max(120).allow("", null),
});

const salaryConfigSchema = Joi.object({
  salaryCycle: Joi.string()
    .valid(...Object.values(SALARY_CYCLE))
    .default(SALARY_CYCLE.MONTHLY),
  baseSalary: Joi.number().min(0).max(50000000).default(0),
  defaultPaymentPreference: Joi.string()
    .valid(...Object.values(SALARY_PAYMENT_PREFERENCE))
    .default(SALARY_PAYMENT_PREFERENCE.CASH),
  upiId: Joi.string().trim().max(120).allow("", null),
  bankDetails: bankDetailsSchema.optional(),
});

const panFieldSchema = Joi.string()
  .trim()
  .uppercase()
  .pattern(/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/)
  .allow(null, "")
  .optional()
  .messages({ "string.pattern.base": "Invalid PAN format (expected AAAAA9999A)" });

const aadhaarLast4FieldSchema = Joi.string()
  .trim()
  .pattern(/^[0-9]{4}$/)
  .allow(null, "")
  .optional()
  .messages({ "string.pattern.base": "Aadhaar last 4 digits must be 4 numeric digits" });

export const createEmployeeSchema = Joi.object({
  companyId: objectIdString.optional().allow(null, ""),
  branchId: objectIdString.optional().allow(null, ""),

  // Optional ERP software link (non-ERP workers omit both)
  workspaceMemberId: nullableObjectId.optional(),
  userId: nullableObjectId.optional(),
  hasErpAccess: Joi.boolean().optional(),

  fullName: Joi.string().trim().min(2).max(140).required().messages({
    "string.empty": "Employee full name is required",
    "string.min": "Employee full name must be at least 2 characters",
  }),
  gender: Joi.string().valid("male", "female", "other").allow(null, "").optional(),
  dateOfBirth: Joi.date().iso().allow(null, "").optional(),
  phone: nullablePhone.optional(),
  alternatePhone: nullablePhone.optional(),
  email: Joi.string().trim().lowercase().email().max(140).allow(null, "").optional(),
  address: addressSchema.optional(),

  designation: Joi.string().trim().lowercase().max(60).allow("", null).optional(),
  employmentType: Joi.string()
    .valid(...Object.values(EMPLOYMENT_TYPE))
    .optional(),

  panNumber: panFieldSchema,
  aadhaarLast4: aadhaarLast4FieldSchema,
  salaryConfig: salaryConfigSchema.optional(),
  openingBalance: Joi.number().min(0).max(50000000).default(0),
  openingBalanceType: Joi.string().valid("dr", "cr").default("dr"),

  notes: Joi.string().trim().max(800).allow("", null).optional(),
  status: Joi.string()
    .valid(...Object.values(EMPLOYEE_STATUS))
    .default(EMPLOYEE_STATUS.ACTIVE),
});

export const updateEmployeeSchema = Joi.object({
  branchId: objectIdString.optional(),
  workspaceMemberId: nullableObjectId.optional(),
  userId: nullableObjectId.optional(),
  hasErpAccess: Joi.boolean().optional(),

  fullName: Joi.string().trim().min(2).max(140).optional(),
  gender: Joi.string().valid("male", "female", "other").allow(null, "").optional(),
  dateOfBirth: Joi.date().iso().allow(null, "").optional(),
  phone: nullablePhone.optional(),
  alternatePhone: nullablePhone.optional(),
  email: Joi.string().trim().lowercase().email().max(140).allow(null, "").optional(),
  address: addressSchema.optional(),

  designation: Joi.string().trim().lowercase().max(60).allow("", null).optional(),
  employmentType: Joi.string()
    .valid(...Object.values(EMPLOYMENT_TYPE))
    .optional(),

  panNumber: panFieldSchema,
  aadhaarLast4: aadhaarLast4FieldSchema,
  salaryConfig: salaryConfigSchema.optional(),
  openingBalance: Joi.number().min(0).max(50000000).optional(),
  openingBalanceType: Joi.string().valid("dr", "cr").optional(),

  notes: Joi.string().trim().max(800).allow("", null).optional(),
  status: Joi.string()
    .valid(...Object.values(EMPLOYEE_STATUS))
    .optional(),
}).min(1);

export const listEmployeesQuerySchema = Joi.object({
  search: Joi.string().trim().max(120).allow("", null).optional(),
  companyId: Joi.string().trim().max(40).allow("", null).optional(),
  branchId: Joi.string().trim().max(40).allow("", null).optional(),
  status: Joi.string()
    .valid(...Object.values(EMPLOYEE_STATUS), "all")
    .allow("", null)
    .optional(),
  employmentType: Joi.string()
    .valid(...Object.values(EMPLOYMENT_TYPE), "all")
    .allow("", null)
    .optional(),
  designation: Joi.string().trim().max(60).allow("", null).optional(),
  hasErpAccess: Joi.string().valid("true", "false", "all").allow("", null).optional(),
  balanceType: Joi.string().valid("all", "dr", "cr", "settled").allow("", null).optional(),
  sort: Joi.string()
    .valid("recent", "name_asc", "name_desc", "salary_desc", "balance_desc", "code_asc")
    .default("recent"),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(200).default(25),
  all: Joi.alternatives().try(Joi.boolean(), Joi.string().valid("true", "false")).optional(),
});

export const linkableUsersQuerySchema = Joi.object({
  companyId: Joi.string().trim().max(40).allow("", null).optional(),
  branchId: Joi.string().trim().max(40).allow("", null).optional(),
  search: Joi.string().trim().max(120).allow("", null).optional(),
  excludeEmployeeId: nullableObjectId.optional(),
});

export const employeeIdParamSchema = Joi.object({
  employeeId: objectIdString.required().messages({
    "string.length": "Invalid employee ID",
  }),
});

export const updateEmployeeStatusSchema = Joi.object({
  status: Joi.string()
    .valid(...Object.values(EMPLOYEE_STATUS))
    .required(),
});

export const linkEmployeeUserSchema = Joi.object({
  workspaceMemberId: nullableObjectId.required(),
});

export const getEmployeeLedgerQuerySchema = Joi.object({
  search: Joi.string().trim().max(120).allow("", null).optional(),
  startDate: Joi.date().iso().allow("", null).optional(),
  endDate: Joi.date().iso().allow("", null).optional(),
  sort: Joi.string().trim().max(60).allow("", null).optional(),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(200).default(25),
  all: Joi.alternatives().try(Joi.boolean(), Joi.string().valid("true", "false")).optional(),
});

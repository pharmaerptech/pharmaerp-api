import Joi from "joi";

const objectId = Joi.string()
  .trim()
  .pattern(/^[0-9a-fA-F]{24}$/)
  .messages({ "string.pattern.base": "Invalid id" });

export const supplierLoginSchema = Joi.object({
  username: Joi.string().trim().min(3).max(200).required(),
  password: Joi.string().min(3).max(200).required(),
});

export const changePasswordSchema = Joi.object({
  currentPassword: Joi.string().min(3).max(200).required(),
  newPassword: Joi.string().min(6).max(200).required(),
});

export const connectionIdParamSchema = Joi.object({
  connectionId: objectId.required(),
});

export const respondConnectionSchema = Joi.object({
  action: Joi.string().valid("ACCEPT", "REJECT").required(),
});

export const updateConnectionSchema = Joi.object({
  aliasName: Joi.string().trim().max(200).allow("").optional(),
  contactPerson: Joi.string().trim().max(120).allow("").optional(),
  contactPhone: Joi.string().trim().max(30).allow("").optional(),
  creditLimit: Joi.number().min(0).optional(),
  creditDays: Joi.number().integer().min(0).optional(),
  defaultDiscountPct: Joi.number().min(0).max(100).optional(),
  note: Joi.string().trim().max(300).allow("").optional(),
}).min(1);


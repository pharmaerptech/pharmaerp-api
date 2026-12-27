import Joi from "joi";

const objectId = Joi.string()
  .trim()
  .pattern(/^[0-9a-fA-F]{24}$/)
  .messages({
    "string.pattern.base": "Invalid id",
  });

const itemSchema = Joi.object({
  productId: objectId.allow(null, "").optional(),
  name: Joi.string().trim().max(300).allow("").optional(),
  pack: Joi.string().trim().max(100).allow("").optional(),
  batch: Joi.string().trim().max(100).required(),
  expiry: Joi.string().trim().max(20).allow("").optional(),
  qty: Joi.number().min(1).required(),
  freeQty: Joi.number().min(0).default(0),
  schPct: Joi.number().min(0).max(100).default(0),
  disc: Joi.number().min(0).max(100).default(0),
  cRatePct: Joi.number().min(0).max(100).default(0),
  mrp: Joi.number().min(0.01).required(),
  hsn: Joi.alternatives().try(Joi.string().trim().max(50).allow("", null), Joi.number()).optional(),
  gst: Joi.number().min(0).max(100).default(0),
  rate: Joi.number().min(0.01).required(),
  amount: Joi.number().min(0).default(0),
  rateA: Joi.number().min(0).default(0),
  rateB: Joi.number().min(0).default(0),
  rateC: Joi.number().min(0).default(0),
  finalRateA: Joi.number().min(0).default(0),
  finalRateB: Joi.number().min(0).default(0),
  finalRateC: Joi.number().min(0).default(0),
  saleScheme: Joi.number().min(0).default(0),
  schemeDiscountPercent: Joi.number().min(0).default(0),
});

const gstSlabSchema = Joi.object({
  gstPct: Joi.number().min(0).default(0),
  taxable: Joi.number().min(0).default(0),
  cgstAmt: Joi.number().min(0).default(0),
  sgstAmt: Joi.number().min(0).default(0),
  totalTax: Joi.number().min(0).default(0),
});

export const createPurchaseBillSchema = Joi.object({
  branchId: objectId.allow(null).optional(),
  supplierId: objectId.required(),
  purchaseBillNo: Joi.string().trim().max(100).allow("").optional(),
  supplierInvoiceNo: Joi.string().trim().max(100).required(),
  invoiceDate: Joi.string().trim().max(20).allow("").optional(),
  rateBasis: Joi.string().trim().valid("PTS", "PTR").default("PTS"),

  items: Joi.array().items(itemSchema).min(1).required(),

  extraDiscountPct: Joi.number().min(-100).max(100).default(0),
  extraDiscountAmt: Joi.number().default(0),

  grossTotal: Joi.number().min(0).required(),
  schemeDiscount: Joi.number().min(0).default(0),
  tradeDiscount: Joi.number().min(0).default(0),
  taxableSubtotal: Joi.number().min(0).required(),
  taxableAfterExtraDisc: Joi.number().min(0).required(),
  totalGst: Joi.number().min(0).required(),
  grandTotal: Joi.number().min(0).required(),
  amountPaid: Joi.number().min(0).default(0),
  amountDue: Joi.number().min(0).default(0),
  paymentMode: Joi.string()
    .valid("CREDIT", "CASH", "COMPANY_CASH", "UPI", "BANK", "SPLIT")
    .default("CREDIT"),
  paymentSource: Joi.string()
    .valid("COMPANY_CASH", "BRANCH_CASH", "BANK", "UPI", "CREDIT")
    .optional(),
  bankAccountId: objectId.allow(null, "").optional(),
  paymentStatus: Joi.string()
    .valid("UNPAID", "PARTIAL", "PAID")
    .default("UNPAID"),
  paymentSplits: Joi.object({
    cash: Joi.number().min(0).default(0),
    companyCash: Joi.number().min(0).default(0),
    upi: Joi.number().min(0).default(0),
    bank: Joi.number().min(0).default(0),
    creditNote: Joi.number().min(0).default(0),
  })
    .allow(null)
    .optional(),
  cashDenominations: Joi.array()
    .items(
      Joi.object({
        denomination: Joi.number().min(1).required(),
        quantity: Joi.number().min(0).required(),
        subtotal: Joi.number().min(0).optional(),
      })
    )
    .default([]),
  changeDenominations: Joi.array()
    .items(
      Joi.object({
        denomination: Joi.number().min(1).required(),
        quantity: Joi.number().min(0).required(),
        subtotal: Joi.number().min(0).optional(),
      })
    )
    .default([]),

  gstSlabs: Joi.array().items(gstSlabSchema).default([]),

  isInterCompany: Joi.boolean().default(false),
  originSaleInvoiceId: objectId.allow(null).optional(),
  originCompanyId: objectId.allow(null).optional(),
});

export const updatePurchaseBillSchema = createPurchaseBillSchema;

export const purchaseBillIdParamSchema = Joi.object({
  billId: objectId.required(),
});

export const getPurchaseBillsQuerySchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(25),
  sort: Joi.string().trim().max(50).optional(),
  search: Joi.string().trim().max(100).allow("").optional(),
  supplierId: objectId.optional(),
  branchId: Joi.string().trim().allow("all", "", null).optional(),
  status: Joi.string().trim().optional(),
});

export const rejectIncomingConsignmentSchema = Joi.object({
  reason: Joi.string().trim().min(1).max(500).required().messages({
    "string.empty": "Rejection reason is required",
    "any.required": "Rejection reason is required",
  }),
});

export const purchaseOrderIdParamSchema = Joi.object({
  orderId: objectId.required(),
});

const purchaseOrderItemSchema = Joi.object({
  sku: Joi.string().trim().max(80).allow("").optional(),
  productName: Joi.string().trim().min(1).max(300).required(),
  hsn: Joi.string().trim().max(30).allow("").optional(),
  pack: Joi.string().trim().max(80).allow("").optional(),
  orderedQty: Joi.number().min(1).required(),
  rate: Joi.number().min(0).default(0),
  mrp: Joi.number().min(0).default(0),
  gstPercent: Joi.number().min(0).max(100).default(12),
});

export const createPurchaseOrderSchema = Joi.object({
  branchId: objectId.allow(null, "").optional(),
  supplierId: objectId.required(),
  expectedDelivery: Joi.string().trim().max(30).allow("").optional(),
  notes: Joi.string().trim().max(1000).allow("").optional(),
  items: Joi.array().items(purchaseOrderItemSchema).min(1).required(),
});

export const updatePurchaseOrderSchema = Joi.object({
  supplierId: objectId.optional(),
  expectedDelivery: Joi.string().trim().max(30).allow("").optional(),
  notes: Joi.string().trim().max(1000).allow("").optional(),
  items: Joi.array().items(purchaseOrderItemSchema).min(1).optional(),
}).min(1);

export const getPurchaseOrdersQuerySchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
  search: Joi.string().trim().max(100).allow("").optional(),
  supplierId: objectId.optional(),
  branchId: Joi.string().trim().allow("all", "", null).optional(),
  status: Joi.string()
    .trim()
    .valid("all", "ALL", "DRAFT", "PENDING", "ACCEPTED", "PARTIAL", "BILLED", "DISPATCHED", "CANCELLED")
    .optional(),
});

export const requestPoolIdParamSchema = Joi.object({
  requestId: objectId.required(),
});

export const getRequestPoolQuerySchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(40),
  search: Joi.string().trim().max(100).allow("").optional(),
  supplierId: Joi.string().trim().allow("all", "ALL", "UNASSIGNED", "", null).optional(),
  branchId: Joi.string().trim().allow("all", "", null).optional(),
  priority: Joi.string().trim().valid("all", "ALL", "NORMAL", "URGENT").optional(),
  source: Joi.string().trim().valid("all", "ALL", "MANUAL", "LOW_STOCK", "POS").optional(),
  status: Joi.string()
    .trim()
    .valid("all", "ALL", "OPEN", "PO_DRAFTED", "SENT", "TRANSFER_CREATED", "CANCELLED")
    .optional(),
});

export const createRequestPoolItemSchema = Joi.object({
  branchId: objectId.allow(null, "").optional(),
  productId: objectId.allow(null, "").optional(),
  sku: Joi.string().trim().max(80).allow("").optional(),
  productName: Joi.string().trim().min(1).max(300).required(),
  pack: Joi.string().trim().max(80).allow("").optional(),
  hsn: Joi.string().trim().max(30).allow("").optional(),
  requestedQty: Joi.number().integer().min(1).default(10),
  rate: Joi.number().min(0).default(0),
  mrp: Joi.number().min(0).default(0),
  preferredSupplierId: objectId.allow(null, "").optional(),
  priority: Joi.string().valid("NORMAL", "URGENT").default("NORMAL"),
  source: Joi.string().valid("MANUAL", "LOW_STOCK", "POS").default("MANUAL"),
  notes: Joi.string().trim().max(500).allow("").optional(),
});

export const updateRequestPoolItemSchema = Joi.object({
  requestedQty: Joi.number().integer().min(1).optional(),
  rate: Joi.number().min(0).optional(),
  pack: Joi.string().trim().max(80).allow("").optional(),
  preferredSupplierId: objectId.allow(null, "").optional(),
  priority: Joi.string().valid("NORMAL", "URGENT").optional(),
  notes: Joi.string().trim().max(500).allow("").optional(),
  status: Joi.string().valid("CANCELLED").optional(),
}).min(1);

export const convertRequestPoolSchema = Joi.object({
  requestIds: Joi.array().items(objectId).min(1).required(),
  supplierId: objectId.allow(null, "").optional(),
  sendImmediately: Joi.boolean().default(true),
  expectedDelivery: Joi.string().trim().max(30).allow("").optional(),
  notes: Joi.string().trim().max(1000).allow("").optional(),
});

export const previewRequestPoolTransferSchema = Joi.object({
  requestIds: Joi.array().items(objectId).min(1).required(),
  sourceBranchId: objectId.allow(null, "").optional(),
  fallbackDestinationBranchId: objectId.allow(null, "").optional(),
  itemQuantities: Joi.object().pattern(objectId, Joi.number().integer().min(1)).optional(),
});

export const convertRequestPoolTransferSchema = Joi.object({
  requestIds: Joi.array().items(objectId).min(1).required(),
  sourceBranchId: objectId.required(),
  fallbackDestinationBranchId: objectId.allow(null, "").optional(),
  remarks: Joi.string().trim().max(1000).allow("").optional(),
  itemQuantities: Joi.object().pattern(objectId, Joi.number().integer().min(1)).optional(),
  status: Joi.string().valid("DRAFT", "IN_TRANSIT").default("IN_TRANSIT").optional(),
});

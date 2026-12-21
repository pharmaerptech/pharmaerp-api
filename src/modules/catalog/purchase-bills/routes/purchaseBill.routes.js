import { Router } from "express";

import authMiddleware from "../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../../middlewares/companyContext.middleware.js";
import permissionMiddleware from "../../../../middlewares/permission.middleware.js";
import { requireMethodPermission } from "../../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../../core/access-control/constants/permission.constant.js";
import validate from "../../../../middlewares/validate.middleware.js";

import {
  createPurchaseBill,
  updatePurchaseBill,
  getPurchaseBills,
  getPurchaseBillById,
  ingestPurchaseBill,
  getPurchaseHistory,
  payPurchaseBill,
  bulkPayPurchaseBills,
  importLegacyBills,
  getIncomingConsignments,
  acceptIncomingConsignment,
  rejectIncomingConsignment,
  parsePurchaseBillImport,
  getPurchaseOrderSuppliers,
  getPurchaseOrders,
  createPurchaseOrder,
  updatePurchaseOrder,
  sendPurchaseOrder,
  cancelPurchaseOrder,
  getRequestPool,
  createRequestPoolItem,
  updateRequestPoolItem,
  deleteRequestPoolItem,
  importLowStockToPool,
  convertRequestPoolToPOs,
} from "../controllers/purchaseBill.controller.js";
import multer from "multer";

const upload = multer({ dest: "uploads/" });

import {
  createPurchaseBillSchema,
  updatePurchaseBillSchema,
  purchaseBillIdParamSchema,
  getPurchaseBillsQuerySchema,
  rejectIncomingConsignmentSchema,
  createPurchaseOrderSchema,
  updatePurchaseOrderSchema,
  getPurchaseOrdersQuerySchema,
  purchaseOrderIdParamSchema,
  requestPoolIdParamSchema,
  getRequestPoolQuerySchema,
  createRequestPoolItemSchema,
  updateRequestPoolItemSchema,
  convertRequestPoolSchema,
} from "../validations/purchaseBill.validation.js";

const router = Router();

// Middleware chain
router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);
router.use(
  requireMethodPermission({
    minLevel: "store",
    view: PERMISSIONS.PURCHASE_VIEW,
    create: [
      PERMISSIONS.PURCHASE_CREATE,
      PERMISSIONS.PURCHASE_UPDATE,
      PERMISSIONS.PAYMENT_CREATE,
    ],
    update: PERMISSIONS.PURCHASE_UPDATE,
    delete: PERMISSIONS.PURCHASE_DELETE,
  }),
);

// Create purchase bill
router.post(
  "/",
  permissionMiddleware(PERMISSIONS.PURCHASE_CREATE),
  validate(createPurchaseBillSchema),
  createPurchaseBill,
);

// Update purchase bill
router.put(
  "/:billId",
  validate(purchaseBillIdParamSchema, "params"),
  validate(updatePurchaseBillSchema),
  updatePurchaseBill
);

// List purchase bills
router.get(
  "/",
  validate(getPurchaseBillsQuerySchema, "query"),
  getPurchaseBills
);

// Incoming inter-company consignments (before /:billId)
router.get("/incoming-consignments", getIncomingConsignments);
router.post("/incoming-consignments/:invoiceId/accept", acceptIncomingConsignment);
router.post(
  "/incoming-consignments/:invoiceId/reject",
  validate(rejectIncomingConsignmentSchema),
  rejectIncomingConsignment
);

// Parse purchase bill import (PDF, raw text, or sample invoice)
router.post("/parse-import", upload.single("file"), parsePurchaseBillImport);

// Purchase Orders (synced directly with SupplierSalesOrder in Supplier Panel)
router.get("/orders/suppliers", getPurchaseOrderSuppliers);
router.get(
  "/orders",
  validate(getPurchaseOrdersQuerySchema, "query"),
  getPurchaseOrders
);
router.post(
  "/orders",
  validate(createPurchaseOrderSchema),
  createPurchaseOrder
);
router.patch(
  "/orders/:orderId",
  validate(purchaseOrderIdParamSchema, "params"),
  validate(updatePurchaseOrderSchema),
  updatePurchaseOrder
);
router.post(
  "/orders/:orderId/send",
  validate(purchaseOrderIdParamSchema, "params"),
  sendPurchaseOrder
);
router.patch(
  "/orders/:orderId/cancel",
  validate(purchaseOrderIdParamSchema, "params"),
  cancelPurchaseOrder
);

// Request Pool (staging shortage/requested items -> create & send Purchase Orders)
router.get(
  "/request-pool",
  validate(getRequestPoolQuerySchema, "query"),
  getRequestPool
);
router.post(
  "/request-pool",
  validate(createRequestPoolItemSchema),
  createRequestPoolItem
);
router.post("/request-pool/import-low-stock", importLowStockToPool);
router.post(
  "/request-pool/convert-to-po",
  validate(convertRequestPoolSchema),
  convertRequestPoolToPOs
);
router.patch(
  "/request-pool/:requestId",
  validate(requestPoolIdParamSchema, "params"),
  validate(updateRequestPoolItemSchema),
  updateRequestPoolItem
);
router.delete(
  "/request-pool/:requestId",
  validate(requestPoolIdParamSchema, "params"),
  deleteRequestPoolItem
);

// Get purchase bill by id
router.get(
  "/:billId",
  validate(purchaseBillIdParamSchema, "params"),
  getPurchaseBillById
);

// Get purchase history by product ID
// We can use a custom validation or just let the repository handle the ObjectId check
router.get(
  "/purchase-history/:productId",
  getPurchaseHistory
);

// Ingest stock from purchase bill
router.post(
  "/:billId/ingest",
  validate(purchaseBillIdParamSchema, "params"),
  ingestPurchaseBill
);

// Bulk pay purchase bills
router.post(
  "/bulk/pay",
  permissionMiddleware([PERMISSIONS.PURCHASE_UPDATE, PERMISSIONS.PAYMENT_CREATE]),
  bulkPayPurchaseBills
);

// Pay purchase bill
router.post(
  "/:billId/pay",
  permissionMiddleware([PERMISSIONS.PURCHASE_UPDATE, PERMISSIONS.PAYMENT_CREATE]),
  validate(purchaseBillIdParamSchema, "params"),
  payPurchaseBill
);

// Import legacy bills
router.post(
  "/import/legacy-bills",
  upload.single("file"),
  importLegacyBills
);

export default router;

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
} from "../controllers/purchaseBill.controller.js";
import multer from "multer";

const upload = multer({ dest: "uploads/" });

import {
  createPurchaseBillSchema,
  updatePurchaseBillSchema,
  purchaseBillIdParamSchema,
  getPurchaseBillsQuerySchema,
  rejectIncomingConsignmentSchema,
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

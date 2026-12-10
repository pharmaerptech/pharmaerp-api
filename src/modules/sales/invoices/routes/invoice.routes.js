import { Router } from "express";
import {
  recordCustomerSale,
  getCustomerSales,
  getAllCustomerSales,
  updateCustomerSale,
  cancelCustomerSale,
  getNextInvoiceNumber,
  getInvoiceById,
} from "../controllers/invoice.controller.js";

import authMiddleware from "../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../../middlewares/companyContext.middleware.js";
import permissionMiddleware from "../../../../middlewares/permission.middleware.js";
import { requireMethodPermission } from "../../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../../core/access-control/constants/permission.constant.js";

const router = Router();

// Apply standard middlewares
router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);
router.use(
  requireMethodPermission({
    minLevel: "store",
    view: [PERMISSIONS.SALE_VIEW, PERMISSIONS.BILL_VIEW],
    create: [PERMISSIONS.SALE_CREATE, PERMISSIONS.BILL_CREATE],
    update: [
      PERMISSIONS.SALE_UPDATE,
      PERMISSIONS.BILL_UPDATE,
      PERMISSIONS.SALE_DELETE,
      PERMISSIONS.BILL_DELETE,
    ],
    delete: [PERMISSIONS.SALE_DELETE, PERMISSIONS.BILL_DELETE],
  }),
);

// Routes
router.get("/next-number", getNextInvoiceNumber);
router.get("/", getAllCustomerSales);
router.get("/customer/:customerId", getCustomerSales);
router.get("/:invoiceId", getInvoiceById);
router.post("/customer/:customerId?", recordCustomerSale);
router.post("/", recordCustomerSale);
router.put("/customer/:invoiceId", updateCustomerSale);
router.put("/customer/:customerId/:invoiceId", updateCustomerSale);
router.put("/:invoiceId", updateCustomerSale);
router.put(
  "/:invoiceId/cancel",
  permissionMiddleware([
    PERMISSIONS.SALE_UPDATE,
    PERMISSIONS.BILL_UPDATE,
    PERMISSIONS.SALE_DELETE,
    PERMISSIONS.BILL_DELETE,
  ]),
  cancelCustomerSale,
);

export default router;

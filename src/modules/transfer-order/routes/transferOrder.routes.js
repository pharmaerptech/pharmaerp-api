import { Router } from "express";
import {
  createTransferOrder,
  receiveTransferOrder,
  cancelTransferOrder,
  updateTransferOrder,
  getTransferOrders,
  getTransferOrderById,
} from "../controllers/transferOrder.controller.js";
import authMiddleware from "../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../middlewares/workspaceContext.middleware.js";
import permissionMiddleware from "../../../middlewares/permission.middleware.js";
import { requireMethodPermission } from "../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../core/access-control/constants/permission.constant.js";

const router = Router();

router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(
  requireMethodPermission({
    resolveMinLevel: (req) =>
      req.method === "GET" || req.path.endsWith("/receive")
        ? "store"
        : "business",
    view: PERMISSIONS.TRANSFER_ORDER_VIEW,
    create: [
      PERMISSIONS.TRANSFER_ORDER_CREATE,
      PERMISSIONS.TRANSFER_ORDER_UPDATE,
      PERMISSIONS.STOCK_UPDATE,
    ],
    update: PERMISSIONS.TRANSFER_ORDER_UPDATE,
  }),
);

router.post(
  "/",
  permissionMiddleware(PERMISSIONS.TRANSFER_ORDER_CREATE),
  createTransferOrder,
);
router.get("/", getTransferOrders);
router.get("/:id", getTransferOrderById);
router.put("/:id", updateTransferOrder);
router.post("/:id/receive", receiveTransferOrder);
router.post("/:id/cancel", cancelTransferOrder);

export default router;

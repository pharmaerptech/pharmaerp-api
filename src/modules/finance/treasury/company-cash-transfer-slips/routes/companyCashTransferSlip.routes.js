import { Router } from "express";
import authMiddleware from "../../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../../../middlewares/companyContext.middleware.js";
import { requireMethodPermission, requireWorkAccess } from "../../../../../middlewares/workAccess.middleware.js";
import permissionMiddleware from "../../../../../middlewares/permission.middleware.js";
import validate from "../../../../../middlewares/validate.middleware.js";
import { PERMISSIONS } from "../../../../core/access-control/constants/permission.constant.js";
import {
  createSlip,
  listSlips,
  getSlipById,
  confirmReceipt,
  rejectSlip,
  cancelSlip,
  getCashInTransit,
  getPendingOutgoing,
} from "../controllers/companyCashTransferSlip.controller.js";
import {
  createCompanyCashTransferSlipSchema,
  confirmCompanyReceiptSchema,
  rejectCompanyCashTransferSlipSchema,
  cancelCompanyCashTransferSlipSchema,
  slipIdParamSchema,
  getCompanyCashTransferSlipsQuerySchema,
} from "../validations/companyCashTransferSlip.validation.js";

const router = Router();

router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);

const baseAccess = requireMethodPermission({
  minLevel: "store",
  view: PERMISSIONS.COMPANY_CASH_TRANSFER_VIEW,
  create: [
    PERMISSIONS.COMPANY_CASH_TRANSFER_CREATE,
    PERMISSIONS.COMPANY_CASH_TRANSFER_UPDATE,
  ],
  update: PERMISSIONS.COMPANY_CASH_TRANSFER_UPDATE,
});

// Static routes before /:slipId
router.get("/cash-in-transit", baseAccess, getCashInTransit);
router.get("/pending-outgoing", baseAccess, getPendingOutgoing);
router.post("/", baseAccess, validate(createCompanyCashTransferSlipSchema), createSlip);
router.get("/", baseAccess, validate(getCompanyCashTransferSlipsQuerySchema, "query"), listSlips);

router.get("/:slipId", baseAccess, validate(slipIdParamSchema, "params"), getSlipById);

// Confirm receipt & reject strictly at Company HQ (business level)
router.post(
  "/:slipId/confirm-receipt",
  requireWorkAccess({ minLevel: "business" }),
  permissionMiddleware(PERMISSIONS.COMPANY_CASH_TRANSFER_UPDATE),
  validate(slipIdParamSchema, "params"),
  validate(confirmCompanyReceiptSchema),
  confirmReceipt,
);

router.post(
  "/:slipId/reject",
  requireWorkAccess({ minLevel: "business" }),
  permissionMiddleware(PERMISSIONS.COMPANY_CASH_TRANSFER_UPDATE),
  validate(slipIdParamSchema, "params"),
  validate(rejectCompanyCashTransferSlipSchema),
  rejectSlip,
);

// Cancel allowed from source Store branch (for own PREPARED slips) OR Business HQ
router.post(
  "/:slipId/cancel",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware([
    PERMISSIONS.COMPANY_CASH_TRANSFER_CREATE,
    PERMISSIONS.COMPANY_CASH_TRANSFER_UPDATE,
  ]),
  validate(slipIdParamSchema, "params"),
  validate(cancelCompanyCashTransferSlipSchema),
  cancelSlip,
);

export default router;

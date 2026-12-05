import { Router } from "express";
import authMiddleware from "../../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../../../middlewares/companyContext.middleware.js";
import { requireMethodPermission } from "../../../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../../../core/access-control/constants/permission.constant.js";
import validate from "../../../../../middlewares/validate.middleware.js";

import {
  createFundTransfer,
  getFundTransfers,
  getFundTransferById,
  cancelFundTransfer,
} from "../controllers/fundTransfer.controller.js";

import {
  createFundTransferSchema,
  cancelFundTransferSchema,
  fundTransferIdParamSchema,
  getFundTransfersQuerySchema,
} from "../validations/fundTransfer.validation.js";

const router = Router();

// Middleware chain
router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);
router.use(
  requireMethodPermission({
    minLevel: "business",
    view: PERMISSIONS.FUND_TRANSFER_VIEW,
    create: [PERMISSIONS.FUND_TRANSFER_CREATE, PERMISSIONS.FUND_TRANSFER_UPDATE],
    update: PERMISSIONS.FUND_TRANSFER_UPDATE,
  }),
);

// Routes
router.post("/", validate(createFundTransferSchema), createFundTransfer);
router.get("/", validate(getFundTransfersQuerySchema, "query"), getFundTransfers);

router.get(
  "/:fundTransferId",
  validate(fundTransferIdParamSchema, "params"),
  getFundTransferById,
);

router.post(
  "/:fundTransferId/cancel",
  validate(fundTransferIdParamSchema, "params"),
  validate(cancelFundTransferSchema),
  cancelFundTransfer,
);

export default router;

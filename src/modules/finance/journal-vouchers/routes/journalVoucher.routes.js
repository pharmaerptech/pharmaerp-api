import { Router } from "express";

import authMiddleware from "../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../../middlewares/companyContext.middleware.js";
import permissionMiddleware from "../../../../middlewares/permission.middleware.js";
import { requireMethodPermission } from "../../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../../core/access-control/constants/permission.constant.js";
import validate from "../../../../middlewares/validate.middleware.js";

import {
  createVoucher,
  getVouchers,
  getVoucherById,
  updateVoucher,
  postVoucher,
  cancelVoucher,
  submitApproval,
  approveVoucher,
  reverseVoucher,
} from "../controllers/journalVoucher.controller.js";

import {
  createVoucherSchema,
  updateVoucherSchema,
  voucherIdParamSchema,
  getVouchersQuerySchema,
} from "../validations/journalVoucher.validation.js";

const router = Router();

// Middleware chain for all endpoints
router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);
router.use(
  requireMethodPermission({
    minLevel: "business",
    view: PERMISSIONS.JOURNAL_VOUCHER_VIEW,
    create: [
      PERMISSIONS.JOURNAL_VOUCHER_CREATE,
      PERMISSIONS.JOURNAL_VOUCHER_POST,
      PERMISSIONS.JOURNAL_VOUCHER_UPDATE,
    ],
    update: PERMISSIONS.JOURNAL_VOUCHER_UPDATE,
    delete: PERMISSIONS.JOURNAL_VOUCHER_DELETE,
  }),
);

// Routes
router.post(
  "/",
  permissionMiddleware(PERMISSIONS.JOURNAL_VOUCHER_CREATE),
  validate(createVoucherSchema),
  createVoucher,
);
router.get("/", validate(getVouchersQuerySchema, "query"), getVouchers);

router.get(
  "/:voucherId",
  validate(voucherIdParamSchema, "params"),
  getVoucherById,
);

router.patch(
  "/:voucherId",
  validate(voucherIdParamSchema, "params"),
  validate(updateVoucherSchema),
  updateVoucher,
);

router.post(
  "/:voucherId/post",
  permissionMiddleware(PERMISSIONS.JOURNAL_VOUCHER_POST),
  validate(voucherIdParamSchema, "params"),
  postVoucher,
);

router.post(
  "/:voucherId/cancel",
  permissionMiddleware([
    PERMISSIONS.JOURNAL_VOUCHER_UPDATE,
    PERMISSIONS.JOURNAL_VOUCHER_DELETE,
  ]),
  validate(voucherIdParamSchema, "params"),
  cancelVoucher,
);

router.post(
  "/:voucherId/submit-approval",
  permissionMiddleware([
    PERMISSIONS.JOURNAL_VOUCHER_CREATE,
    PERMISSIONS.JOURNAL_VOUCHER_UPDATE,
  ]),
  validate(voucherIdParamSchema, "params"),
  submitApproval,
);

router.post(
  "/:voucherId/approve",
  permissionMiddleware([
    PERMISSIONS.JOURNAL_VOUCHER_POST,
    PERMISSIONS.JOURNAL_VOUCHER_UPDATE,
  ]),
  validate(voucherIdParamSchema, "params"),
  approveVoucher,
);

router.post(
  "/:voucherId/reverse",
  permissionMiddleware([
    PERMISSIONS.JOURNAL_VOUCHER_POST,
    PERMISSIONS.JOURNAL_VOUCHER_UPDATE,
  ]),
  validate(voucherIdParamSchema, "params"),
  reverseVoucher,
);

export default router;

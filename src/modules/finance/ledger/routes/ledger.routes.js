import { Router } from "express";

import authMiddleware from "../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../../middlewares/companyContext.middleware.js";
import permissionMiddleware from "../../../../middlewares/permission.middleware.js";
import { requireMethodPermission } from "../../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../../core/access-control/constants/permission.constant.js";
import validate from "../../../../middlewares/validate.middleware.js";

import {
  getLedger,
  recalculateLedger,
  getPyramidTypes,
  getPyramidGroupsByNature,
  getPyramidGroupAccounts,
  getAllPyramidAccounts,
} from "../controllers/ledger.controller.js";

import {
  getLedgerQuerySchema,
  recalculateLedgerSchema,
  pyramidNatureParamSchema,
  pyramidGroupIdParamSchema,
  pyramidTypesQuerySchema,
  pyramidGroupsQuerySchema,
  pyramidGroupAccountsQuerySchema,
  pyramidAllAccountsQuerySchema,
} from "../validations/ledger.validation.js";

const router = Router();

// Middleware chain for all endpoints
router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);
router.use(
  requireMethodPermission({
    minLevel: "business",
    view: PERMISSIONS.LEDGER_VIEW,
    create: [
      PERMISSIONS.LEDGER_EXPORT,
      PERMISSIONS.ACCOUNT_UPDATE,
      PERMISSIONS.JOURNAL_VOUCHER_POST,
    ],
  }),
);

// Routes
router.get("/", validate(getLedgerQuerySchema, "query"), getLedger);
router.get(
  "/pyramid/accounts",
  validate(pyramidAllAccountsQuerySchema, "query"),
  getAllPyramidAccounts
);
router.get(
  "/pyramid/types",
  validate(pyramidTypesQuerySchema, "query"),
  getPyramidTypes
);
router.get(
  "/pyramid/types/:nature/groups",
  validate(pyramidNatureParamSchema, "params"),
  validate(pyramidGroupsQuerySchema, "query"),
  getPyramidGroupsByNature
);
router.get(
  "/pyramid/groups/:accountGroupId/accounts",
  validate(pyramidGroupIdParamSchema, "params"),
  validate(pyramidGroupAccountsQuerySchema, "query"),
  getPyramidGroupAccounts
);
router.post(
  "/recalculate",
  permissionMiddleware([
    PERMISSIONS.LEDGER_EXPORT,
    PERMISSIONS.ACCOUNT_UPDATE,
    PERMISSIONS.JOURNAL_VOUCHER_POST,
  ]),
  validate(recalculateLedgerSchema),
  recalculateLedger,
);

export default router;

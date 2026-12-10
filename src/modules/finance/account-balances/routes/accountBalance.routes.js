import { Router } from "express";

import authMiddleware from "../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../../middlewares/companyContext.middleware.js";
import { requireMethodPermission } from "../../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../../core/access-control/constants/permission.constant.js";
import validate from "../../../../middlewares/validate.middleware.js";

import {
  getBalances,
  getBalanceByAccountId,
  recalculateBalance,
} from "../controllers/accountBalance.controller.js";

import {
  accountIdParamSchema,
  getBalancesQuerySchema,
} from "../validations/accountBalance.validation.js";

const router = Router();

// Middleware chain for all account balance endpoints
router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);
router.use(
  requireMethodPermission({
    minLevel: "business",
    view: PERMISSIONS.ACCOUNT_BALANCE_VIEW,
    create: [PERMISSIONS.ACCOUNT_UPDATE, PERMISSIONS.JOURNAL_VOUCHER_POST],
  }),
);

router.get("/", validate(getBalancesQuerySchema, "query"), getBalances);

router.get(
  "/:accountId",
  validate(accountIdParamSchema, "params"),
  getBalanceByAccountId,
);

router.post(
  "/:accountId/recalculate",
  validate(accountIdParamSchema, "params"),
  recalculateBalance,
);

export default router;

import { Router } from "express";
import authMiddleware from "../../../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../../../../middlewares/companyContext.middleware.js";
import { requireMethodPermission } from "../../../../../../middlewares/workAccess.middleware.js";
import validate from "../../../../../../middlewares/validate.middleware.js";
import { PERMISSIONS } from "../../../../../core/access-control/constants/permission.constant.js";
import {
  getOverview,
  initialize,
  deposit,
  withdraw,
  listTransactions,
  getTransactionById,
} from "../controllers/companyCash.controller.js";
import {
  initializeCompanyCashSchema,
  companyCashMovementSchema,
  listCompanyCashTxQuerySchema,
  txIdParamSchema,
} from "../validations/companyCash.validation.js";

const router = Router();

router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);
router.use(
  requireMethodPermission({
    minLevel: "business",
    view: PERMISSIONS.COMPANY_CASH_VIEW,
    create: PERMISSIONS.COMPANY_CASH_UPDATE,
    update: PERMISSIONS.COMPANY_CASH_UPDATE,
  }),
);

router.get("/", getOverview);
router.post("/initialize", validate(initializeCompanyCashSchema), initialize);
router.post("/deposit", validate(companyCashMovementSchema), deposit);
router.post("/withdraw", validate(companyCashMovementSchema), withdraw);
router.get("/transactions", validate(listCompanyCashTxQuerySchema, "query"), listTransactions);
router.get(
  "/transactions/:transactionId",
  validate(txIdParamSchema, "params"),
  getTransactionById,
);

export default router;

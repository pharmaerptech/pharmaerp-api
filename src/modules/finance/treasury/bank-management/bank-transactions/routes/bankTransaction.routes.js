import { Router } from "express";
import authMiddleware from "../../../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../../../../middlewares/companyContext.middleware.js";
import { requireMethodPermission } from "../../../../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../../../../core/access-control/constants/permission.constant.js";
import validate from "../../../../../../middlewares/validate.middleware.js";

import {
  getBankTransactions,
  getBankTransactionById,
  cancelBankTransaction,
  depositBankTransaction,
  withdrawBankTransaction,
} from "../controllers/bankTransaction.controller.js";

import {
  cancelBankTransactionSchema,
  bankTransactionIdParamSchema,
  getBankTransactionsQuerySchema,
  directDepositSchema,
  directWithdrawSchema,
} from "../validations/bankTransaction.validation.js";

const router = Router();

// Middleware chain
router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);
router.use(
  requireMethodPermission({
    minLevel: "business",
    view: PERMISSIONS.BANK_TRANSACTION_VIEW,
    create: [PERMISSIONS.BANK_TRANSACTION_CREATE, PERMISSIONS.BANK_TRANSACTION_UPDATE],
    update: PERMISSIONS.BANK_TRANSACTION_UPDATE,
  }),
);

// Routes
router.get("/", validate(getBankTransactionsQuerySchema, "query"), getBankTransactions);

// Direct Deposit into Bank Account (Always Directly POSTED)
router.post(
  "/deposit",
  validate(directDepositSchema),
  depositBankTransaction,
);

// Direct Withdrawal from Bank Account (Always Directly POSTED)
router.post(
  "/withdraw",
  validate(directWithdrawSchema),
  withdrawBankTransaction,
);

router.get(
  "/:bankTransactionId",
  validate(bankTransactionIdParamSchema, "params"),
  getBankTransactionById,
);

router.post(
  "/:bankTransactionId/cancel",
  validate(bankTransactionIdParamSchema, "params"),
  validate(cancelBankTransactionSchema),
  cancelBankTransaction,
);

export default router;

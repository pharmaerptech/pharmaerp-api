import { Router } from "express";
import authMiddleware from "../../../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../../../../middlewares/companyContext.middleware.js";
import permissionMiddleware from "../../../../../../middlewares/permission.middleware.js";
import { requireMethodPermission } from "../../../../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../../../../core/access-control/constants/permission.constant.js";
import validate from "../../../../../../middlewares/validate.middleware.js";

import {
  createBankAccount,
  getBankAccounts,
  getBankAccountById,
  updateBankAccount,
  deleteBankAccount,
  setPrimary,
} from "../controllers/bankAccount.controller.js";

import {
  createBankAccountSchema,
  updateBankAccountSchema,
  bankAccountIdParamSchema,
  getBankAccountsQuerySchema,
} from "../validations/bankAccount.validation.js";

const router = Router();

// Middleware chain for context
router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);
router.use(
  requireMethodPermission({
    minLevel: "business",
    view: PERMISSIONS.BANK_ACCOUNT_VIEW,
    create: [PERMISSIONS.BANK_ACCOUNT_CREATE, PERMISSIONS.BANK_ACCOUNT_UPDATE],
    update: PERMISSIONS.BANK_ACCOUNT_UPDATE,
    delete: PERMISSIONS.BANK_ACCOUNT_DELETE,
  }),
);

// Routes
router.post(
  "/",
  permissionMiddleware(PERMISSIONS.BANK_ACCOUNT_CREATE),
  validate(createBankAccountSchema),
  createBankAccount,
);
router.get("/", validate(getBankAccountsQuerySchema, "query"), getBankAccounts);

router.get(
  "/:bankAccountId",
  validate(bankAccountIdParamSchema, "params"),
  getBankAccountById,
);

router.patch(
  "/:bankAccountId",
  validate(bankAccountIdParamSchema, "params"),
  validate(updateBankAccountSchema),
  updateBankAccount,
);

router.delete(
  "/:bankAccountId",
  validate(bankAccountIdParamSchema, "params"),
  deleteBankAccount,
);

router.post(
  "/:bankAccountId/set-primary",
  permissionMiddleware(PERMISSIONS.BANK_ACCOUNT_UPDATE),
  validate(bankAccountIdParamSchema, "params"),
  setPrimary,
);

export default router;

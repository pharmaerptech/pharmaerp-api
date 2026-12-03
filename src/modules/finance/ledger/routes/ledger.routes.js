import { Router } from "express";

import authMiddleware from "../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../../middlewares/companyContext.middleware.js";
import { requireMethodWorkAccess } from "../../../../middlewares/workAccess.middleware.js";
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
router.use(requireMethodWorkAccess({ minLevel: "company" }));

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
  validate(recalculateLedgerSchema),
  recalculateLedger,
);

export default router;

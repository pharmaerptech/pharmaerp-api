import { Router } from "express";

import validate from "../../../../middlewares/validate.middleware.js";
import authMiddleware from "../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../middlewares/workspaceContext.middleware.js";
import { requireMethodPermission } from "../../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../../core/access-control/constants/permission.constant.js";

import {
  getCatalogBankMasters,
  getCatalogBankMasterById,
  getCatalogBankMasterByName,
} from "../controllers/catalogBankMaster.controller.js";

import {
  getCatalogBankMastersQuerySchema,
  catalogBankMasterIdParamSchema,
  catalogBankMasterNameParamSchema,
} from "../validations/catalogBankMaster.validation.js";

const router = Router();

// All requests must come from an authenticated user inside an active workspace
router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(
  requireMethodPermission({
    resolveMinLevel: (req) => (req.method === "GET" ? "store" : "business"),
    view: [
      PERMISSIONS.BANK_MASTER_VIEW,
      PERMISSIONS.BANK_ACCOUNT_VIEW,
      PERMISSIONS.BANK_ACCOUNT_CREATE,
    ],
    create: PERMISSIONS.BANK_MASTER_CREATE,
    update: PERMISSIONS.BANK_MASTER_UPDATE,
    delete: PERMISSIONS.BANK_MASTER_DELETE,
  }),
);

// ---------------------
// GET /catalog/bank-master
// ---------------------
router.get(
  "/",
  validate(getCatalogBankMastersQuerySchema, "query"),
  getCatalogBankMasters,
);

// ---------------------
// GET /catalog/bank-master/name/:name
// ---------------------
router.get(
  "/name/:name",
  validate(catalogBankMasterNameParamSchema, "params"),
  getCatalogBankMasterByName,
);

// ---------------------
// GET /catalog/bank-master/:bankId
// ---------------------
router.get(
  "/:bankId",
  validate(catalogBankMasterIdParamSchema, "params"),
  getCatalogBankMasterById,
);

export default router;

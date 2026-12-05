import { Router } from "express";

import validate from "../../../../middlewares/validate.middleware.js";
import authMiddleware from "../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../middlewares/workspaceContext.middleware.js";
import { requireMethodPermission } from "../../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../../core/access-control/constants/permission.constant.js";

import {
  getCatalogHsnMasters,
  getCatalogHsnMasterByCode,
  getCatalogHsnMasterById,
} from "../controllers/catalogHsnMaster.controller.js";

import {
  getCatalogHsnMastersQuerySchema,
  catalogHsnMasterIdParamSchema,
  catalogHsnMasterCodeParamSchema,
} from "../validations/catalogHsnMaster.validation.js";

const router = Router();

// All requests must come from an authenticated user inside an active workspace
router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(
  requireMethodPermission({
    resolveMinLevel: (req) => (req.method === "GET" ? "store" : "business"),
    view: [
      PERMISSIONS.HSN_VIEW,
      PERMISSIONS.PRODUCT_VIEW,
      PERMISSIONS.PRODUCT_CREATE,
    ],
    create: PERMISSIONS.HSN_CREATE,
    update: PERMISSIONS.HSN_UPDATE,
    delete: PERMISSIONS.HSN_DELETE,
  }),
);

// ---------------------
// GET /catalog/hsn-master
// ---------------------
router.get(
  "/",
  validate(getCatalogHsnMastersQuerySchema, "query"),
  getCatalogHsnMasters,
);

// ---------------------
// GET /catalog/hsn-master/code/:hsnCode
// ---------------------
router.get(
  "/code/:hsnCode",
  validate(catalogHsnMasterCodeParamSchema, "params"),
  getCatalogHsnMasterByCode,
);

// ---------------------
// GET /catalog/hsn-master/:hsnId
// ---------------------
router.get(
  "/:hsnId",
  validate(catalogHsnMasterIdParamSchema, "params"),
  getCatalogHsnMasterById,
);

export default router;

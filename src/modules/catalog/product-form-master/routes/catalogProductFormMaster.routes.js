import { Router } from "express";

import validate from "../../../../middlewares/validate.middleware.js";
import authMiddleware from "../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../middlewares/workspaceContext.middleware.js";
import { requireMethodPermission } from "../../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../../core/access-control/constants/permission.constant.js";

import {
  getCatalogProductFormMasters,
  getCatalogProductFormMasterById,
} from "../controllers/catalogProductFormMaster.controller.js";

import {
  getCatalogProductFormMastersQuerySchema,
  catalogProductFormMasterIdParamSchema,
} from "../validations/catalogProductFormMaster.validation.js";

const router = Router();

// All requests must come from an authenticated user inside an active workspace
router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(
  requireMethodPermission({
    resolveMinLevel: (req) => (req.method === "GET" ? "store" : "business"),
    view: [
      PERMISSIONS.PRODUCT_FORM_VIEW,
      PERMISSIONS.PRODUCT_VIEW,
      PERMISSIONS.PRODUCT_CREATE,
    ],
    create: PERMISSIONS.PRODUCT_FORM_CREATE,
    update: PERMISSIONS.PRODUCT_FORM_UPDATE,
    delete: PERMISSIONS.PRODUCT_FORM_DELETE,
  }),
);

// ---------------------
// GET /catalog/product-form-master
// ---------------------
router.get(
  "/",
  validate(getCatalogProductFormMastersQuerySchema, "query"),
  getCatalogProductFormMasters,
);

// ---------------------
// GET /catalog/product-form-master/:formId
// ---------------------
router.get(
  "/:formId",
  validate(catalogProductFormMasterIdParamSchema, "params"),
  getCatalogProductFormMasterById,
);

export default router;

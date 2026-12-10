import { Router } from "express";

import validate from "../../../../middlewares/validate.middleware.js";
import authMiddleware from "../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../middlewares/workspaceContext.middleware.js";
import { requireMethodPermission } from "../../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../../core/access-control/constants/permission.constant.js";

import {
  getCatalogCategoryMasters,
  getCatalogCategoryMasterById,
  getCatalogCategoryMasterBySlug,
} from "../controllers/catalogCategoryMaster.controller.js";

import {
  getCatalogCategoryMastersQuerySchema,
  catalogCategoryMasterIdParamSchema,
  catalogCategoryMasterSlugParamSchema,
} from "../validations/catalogCategoryMaster.validation.js";

const router = Router();

// All requests must come from an authenticated user inside an active workspace
router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(
  requireMethodPermission({
    resolveMinLevel: (req) => (req.method === "GET" ? "store" : "business"),
    view: [
      PERMISSIONS.CATEGORY_VIEW,
      PERMISSIONS.PRODUCT_VIEW,
      PERMISSIONS.PRODUCT_CREATE,
    ],
    create: PERMISSIONS.CATEGORY_CREATE,
    update: PERMISSIONS.CATEGORY_UPDATE,
    delete: PERMISSIONS.CATEGORY_DELETE,
  }),
);

// ---------------------
// GET /catalog/category-master
// ---------------------
router.get(
  "/",
  validate(getCatalogCategoryMastersQuerySchema, "query"),
  getCatalogCategoryMasters,
);

// ---------------------
// GET /catalog/category-master/slug/:slug
// ---------------------
router.get(
  "/slug/:slug",
  validate(catalogCategoryMasterSlugParamSchema, "params"),
  getCatalogCategoryMasterBySlug,
);

// ---------------------
// GET /catalog/category-master/:categoryId
// ---------------------
router.get(
  "/:categoryId",
  validate(catalogCategoryMasterIdParamSchema, "params"),
  getCatalogCategoryMasterById,
);

export default router;

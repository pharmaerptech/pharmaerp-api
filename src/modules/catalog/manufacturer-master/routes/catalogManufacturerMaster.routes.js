import { Router } from "express";

import validate from "../../../../middlewares/validate.middleware.js";
import authMiddleware from "../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../middlewares/workspaceContext.middleware.js";
import { requireMethodPermission } from "../../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../../core/access-control/constants/permission.constant.js";

import {
  getCatalogManufacturerMasters,
  getCatalogManufacturerMasterById,
  getCatalogManufacturerMasterByName,
} from "../controllers/catalogManufacturerMaster.controller.js";

import {
  getCatalogManufacturerMastersQuerySchema,
  catalogManufacturerMasterIdParamSchema,
  catalogManufacturerMasterNameParamSchema,
} from "../validations/catalogManufacturerMaster.validation.js";

const router = Router();

// All requests must come from an authenticated user inside an active workspace
router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(
  requireMethodPermission({
    resolveMinLevel: (req) => (req.method === "GET" ? "store" : "business"),
    view: [
      PERMISSIONS.MANUFACTURER_VIEW,
      PERMISSIONS.PRODUCT_VIEW,
      PERMISSIONS.PRODUCT_CREATE,
    ],
    create: PERMISSIONS.MANUFACTURER_CREATE,
    update: PERMISSIONS.MANUFACTURER_UPDATE,
    delete: PERMISSIONS.MANUFACTURER_DELETE,
  }),
);

// ---------------------
// GET /catalog/manufacturer-master
// ---------------------
router.get(
  "/",
  validate(getCatalogManufacturerMastersQuerySchema, "query"),
  getCatalogManufacturerMasters,
);

// ---------------------
// GET /catalog/manufacturer-master/name/:name
// ---------------------
router.get(
  "/name/:name",
  validate(catalogManufacturerMasterNameParamSchema, "params"),
  getCatalogManufacturerMasterByName,
);

// ---------------------
// GET /catalog/manufacturer-master/:manufacturerId
// ---------------------
router.get(
  "/:manufacturerId",
  validate(catalogManufacturerMasterIdParamSchema, "params"),
  getCatalogManufacturerMasterById,
);

export default router;

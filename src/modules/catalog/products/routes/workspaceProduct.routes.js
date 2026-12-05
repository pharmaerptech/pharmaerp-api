import { Router } from "express";

import validate from "../../../../middlewares/validate.middleware.js";
import authMiddleware from "../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../middlewares/workspaceContext.middleware.js";
import permissionMiddleware from "../../../../middlewares/permission.middleware.js";

import {
  searchBeforeCreateWorkspaceProduct,
  createWorkspaceProduct,
  getWorkspaceProducts,
  getWorkspaceProductById,
  getWorkspaceProductByCode,
  updateWorkspaceProduct,
  deleteWorkspaceProduct,
  detectInventoryProducts,
  importWorkspaceProducts,
  importWorkspaceProductsGst,
  getProductFacilityBatchesByQueryV2,
  moveBatchesToScrapBin,
  addExpiredBrokenStock,
} from "../controllers/workspaceProduct.controller.js";

import {
  createWorkspaceProductSchema,
  updateWorkspaceProductSchema,
  workspaceProductIdParamSchema,
  workspaceProductCodeParamSchema,
  getWorkspaceProductsQuerySchema,
  searchBeforeCreateQuerySchema,
} from "../validations/workspaceProduct.validation.js";

import companyContextMiddleware from "../../../../middlewares/companyContext.middleware.js";
import workAccessMiddleware from "../../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../../core/access-control/constants/permission.constant.js";
import uploadFile from "../../../../middlewares/upload.middleware.js";

const router = Router();

// All workspace product routes require authentication + active workspace membership
router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);
router.use(
  workAccessMiddleware((req) => ({
    minLevel:
      req.method === "DELETE" ||
      req.path.startsWith("/import") ||
      req.path === "/detect"
        ? "business"
        : "store",
  })),
);

// ---------------------
// POST /catalog/products/detect
// Detect inventory file, parse rows, and match brand mappings
// ---------------------
router.post(
  "/detect",
  permissionMiddleware(PERMISSIONS.PRODUCT_CREATE),
  uploadFile.single("file"),
  detectInventoryProducts,
);

// ---------------------
// POST /catalog/products/import
// Bulk import workspace products, stock, and batch entries via file upload or JSON payload
// ---------------------
router.post(
  "/import",
  permissionMiddleware(PERMISSIONS.PRODUCT_CREATE),
  uploadFile.single("file"),
  importWorkspaceProducts,
);

// ---------------------
// POST /catalog/products/import-gst
// Bulk import GST and HSN mapping via file upload or JSON payload
// ---------------------
router.post(
  "/import-gst",
  permissionMiddleware(PERMISSIONS.PRODUCT_CREATE),
  uploadFile.single("file"),
  importWorkspaceProductsGst,
);

// ---------------------
// GET /catalog/products
// ---------------------
router.get(
  "/",
  permissionMiddleware([PERMISSIONS.PRODUCT_VIEW, PERMISSIONS.STOCK_VIEW]),
  validate(getWorkspaceProductsQuerySchema, "query"),
  getWorkspaceProducts,
);

// ---------------------
// GET /catalog/products/search?name=...&productType=...
// Search global catalog BEFORE creating a workspace product.
// Frontend calls this first to check for existing global products.
// ---------------------
router.get(
  "/search",
  permissionMiddleware([PERMISSIONS.PRODUCT_VIEW, PERMISSIONS.STOCK_VIEW]),
  validate(searchBeforeCreateQuerySchema, "query"),
  searchBeforeCreateWorkspaceProduct,
);

// ---------------------
// GET /catalog/products/code/:productCode
// ---------------------
router.get(
  "/code/:productCode",
  permissionMiddleware([PERMISSIONS.PRODUCT_VIEW, PERMISSIONS.STOCK_VIEW]),
  validate(workspaceProductCodeParamSchema, "params"),
  getWorkspaceProductByCode,
);

// ---------------------
// GET /catalog/products/:productId
// ---------------------
router.get(
  "/:productId",
  permissionMiddleware([PERMISSIONS.PRODUCT_VIEW, PERMISSIONS.STOCK_VIEW]),
  validate(workspaceProductIdParamSchema, "params"),
  getWorkspaceProductById,
);

// ---------------------
// POST /catalog/products
// ---------------------
router.post(
  "/",
  permissionMiddleware(PERMISSIONS.PRODUCT_CREATE),
  validate(createWorkspaceProductSchema),
  createWorkspaceProduct,
);

// ---------------------
// PATCH /catalog/products/:productId
// ---------------------
router.patch(
  "/:productId",
  permissionMiddleware(PERMISSIONS.PRODUCT_UPDATE),
  validate(workspaceProductIdParamSchema, "params"),
  validate(updateWorkspaceProductSchema),
  updateWorkspaceProduct,
);

// ---------------------
// DELETE /catalog/products/:productId
// ---------------------
router.delete(
  "/:productId",
  permissionMiddleware(PERMISSIONS.PRODUCT_DELETE),
  validate(workspaceProductIdParamSchema, "params"),
  deleteWorkspaceProduct,
);

// ---------------------
// POST /catalog/products/workspace-product/batches/query
// ---------------------
router.post(
  "/workspace-product/batches/query",
  permissionMiddleware([
    PERMISSIONS.PRODUCT_VIEW,
    PERMISSIONS.STOCK_VIEW,
    PERMISSIONS.SALE_CREATE,
    PERMISSIONS.BILL_CREATE,
  ]),
  getProductFacilityBatchesByQueryV2,
);

// ---------------------
// POST /catalog/products/workspace-product/batches/move-to-scrap-bin
// ---------------------
router.post(
  "/workspace-product/batches/move-to-scrap-bin",
  permissionMiddleware([
    PERMISSIONS.STOCK_UPDATE,
    PERMISSIONS.INVENTORY_UPDATE,
    PERMISSIONS.PRODUCT_UPDATE,
  ]),
  moveBatchesToScrapBin,
);

// ---------------------
// POST /catalog/products/workspace-product/stock-adjustments/expired-broken
// ---------------------
router.post(
  "/workspace-product/stock-adjustments/expired-broken",
  permissionMiddleware([
    PERMISSIONS.STOCK_UPDATE,
    PERMISSIONS.INVENTORY_UPDATE,
    PERMISSIONS.PRODUCT_UPDATE,
  ]),
  addExpiredBrokenStock,
);

export default router;

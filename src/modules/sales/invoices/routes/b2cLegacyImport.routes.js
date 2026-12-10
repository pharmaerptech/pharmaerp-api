import { Router } from "express";
import {
  uploadFileController,
  startImportController,
  pauseImportController,
  resumeImportController,
  getStatusController,
  getReportController,
} from "../controllers/b2cLegacyImport.controller.js";
import authMiddleware from "../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../../middlewares/companyContext.middleware.js";
import { uploadLegacyImportFile } from "../../../../middlewares/upload.middleware.js";
import { requireMethodPermission } from "../../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../../core/access-control/constants/permission.constant.js";

const router = Router();

// Apply auth and context middlewares
router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);
router.use(
  requireMethodPermission({
    minLevel: "business",
    view: [PERMISSIONS.SALE_VIEW, PERMISSIONS.BILL_VIEW],
    create: [PERMISSIONS.SALE_CREATE, PERMISSIONS.BILL_CREATE],
    update: [PERMISSIONS.SALE_UPDATE, PERMISSIONS.BILL_UPDATE],
  }),
);

// Upload endpoint with disk storage
router.post("/upload", uploadLegacyImportFile.single("file"), uploadFileController);

// Control endpoints
router.post("/:migrationId/start", startImportController);
router.post("/:migrationId/pause", pauseImportController);
router.post("/:migrationId/resume", resumeImportController);

// Status and reporting endpoints
router.get("/:migrationId/status", getStatusController);
router.get("/:migrationId/report", getReportController);

export default router;

import { Router } from "express";
import authMiddleware from "../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../middlewares/companyContext.middleware.js";
import permissionMiddleware from "../../../middlewares/permission.middleware.js";
import { requireWorkAccess } from "../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../core/access-control/constants/permission.constant.js";
import {
  getDashboardOverview,
  getBranchDashboard,
  getCompanyDashboard,
  getWorkspaceDashboard,
} from "../controllers/dashboard.controller.js";

const router = Router();

// Base middleware chain for all dashboard routes
router.use(authMiddleware);
router.use(workspaceContextMiddleware);

// GET /api/v1/dashboard/business (Unified Business dashboard: Company when scoped, Workspace otherwise)
router.get(
  "/business",
  companyContextMiddleware,
  requireWorkAccess({ minLevel: "business", strictActiveLevel: true }),
  permissionMiddleware(PERMISSIONS.DASHBOARD_VIEW),
  (req, res, next) =>
    req.companyId
      ? getCompanyDashboard(req, res, next)
      : getWorkspaceDashboard(req, res, next),
);

// GET /api/v1/dashboard/workspace (Legacy alias)
router.get(
  "/workspace",
  requireWorkAccess({ minLevel: "business", strictActiveLevel: true }),
  permissionMiddleware(PERMISSIONS.DASHBOARD_VIEW),
  getWorkspaceDashboard,
);

// GET /api/v1/dashboard/company (Requires company context - Legacy alias)
router.get(
  "/company",
  companyContextMiddleware,
  requireWorkAccess({ minLevel: "business", strictActiveLevel: true }),
  permissionMiddleware(PERMISSIONS.DASHBOARD_VIEW),
  getCompanyDashboard,
);

// GET /api/v1/dashboard/store (Scoped to branch/company)
router.get(
  "/store",
  requireWorkAccess({ minLevel: "store", strictActiveLevel: true }),
  permissionMiddleware(PERMISSIONS.DASHBOARD_VIEW),
  getBranchDashboard,
);

// GET /api/v1/dashboard/branch (Legacy alias)
router.get(
  "/branch",
  requireWorkAccess({ minLevel: "store", strictActiveLevel: true }),
  permissionMiddleware(PERMISSIONS.DASHBOARD_VIEW),
  getBranchDashboard,
);

// GET /api/v1/dashboard/overview
router.get(
  "/overview",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware(PERMISSIONS.DASHBOARD_VIEW),
  getDashboardOverview,
);

router.get(
  "/",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware(PERMISSIONS.DASHBOARD_VIEW),
  getDashboardOverview,
);

export default router;

import { Router } from "express";

import authMiddleware from "../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../middlewares/workspaceContext.middleware.js";
import permissionMiddleware from "../../../../middlewares/permission.middleware.js";
import workAccessMiddleware, {
  requireWorkAccess,
} from "../../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../../core/access-control/constants/permission.constant.js";

import validate from "../../../../middlewares/validate.middleware.js";

import {
  createCompany,
  getWorkspaceCompanies,
  getCompanyById,
  getCompanyMembers,
  updateCompany,
  deleteCompany,
} from "../controllers/company.controller.js";

import {
  createCompanySchema,
  updateCompanySchema,
} from "../validations/company.validation.js";

const router = Router();

router.use(authMiddleware);
router.use(workspaceContextMiddleware);

router.post(
  "/",
  requireWorkAccess({ minLevel: "business" }),
  permissionMiddleware(PERMISSIONS.COMPANY_CREATE),
  validate(createCompanySchema),
  createCompany,
);

// Boot hydration needs permitted company list regardless of level
router.get("/", workAccessMiddleware({ allowBootDiscovery: true }), getWorkspaceCompanies);

router.get(
  "/:companyId/members",
  requireWorkAccess({ minLevel: "business" }),
  permissionMiddleware([PERMISSIONS.COMPANY_VIEW, PERMISSIONS.WORKSPACE_MEMBER_VIEW]),
  getCompanyMembers,
);
router.get(
  "/:companyId/employees",
  requireWorkAccess({ minLevel: "business" }),
  permissionMiddleware([PERMISSIONS.COMPANY_VIEW, PERMISSIONS.WORKSPACE_MEMBER_VIEW]),
  getCompanyMembers,
);

// Single company lookup is allowed down to store level for branch headers/context
router.get(
  "/:companyId",
  requireWorkAccess({ minLevel: "store" }),
  getCompanyById,
);

router.patch(
  "/:companyId",
  requireWorkAccess({ minLevel: "business" }),
  permissionMiddleware(PERMISSIONS.COMPANY_UPDATE),
  validate(updateCompanySchema),
  updateCompany,
);

router.delete(
  "/:companyId",
  requireWorkAccess({ minLevel: "business" }),
  permissionMiddleware(PERMISSIONS.COMPANY_DELETE),
  deleteCompany,
);

export default router;

// src/modules/core/access-control/routes/access-control.routes.js

import { Router } from "express";

import authMiddleware from "../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../middlewares/workspaceContext.middleware.js";
import workAccessMiddleware, {
  requireWorkAccess,
} from "../../../../middlewares/workAccess.middleware.js";
import permissionMiddleware from "../../../../middlewares/permission.middleware.js";
import validate from "../../../../middlewares/validate.middleware.js";

import { PERMISSIONS } from "../constants/permission.constant.js";

import {
  createRole,
  getWorkspaceRoles,
  getRoleById,
  updateRole,
  deleteRole,
  assignRoleToMember,
  getAvailablePermissions,
} from "../controllers/role.controller.js";

import {
  getMemberAccess,
  getWorkspaceMemberAccessList,
  updateMemberAccess,
  checkCompanyAccess,
  checkBranchAccess,
} from "../controllers/memberAccess.controller.js";

import {
  createRoleSchema,
  updateRoleSchema,
  assignRoleToMemberParamsSchema,
  assignRoleToMemberBodySchema,
} from "../validations/role.validation.js";

import { updateMemberAccessSchema } from "../validations/memberAccess.validation.js";

const router = Router();

router.use(authMiddleware);
router.use(workspaceContextMiddleware);

const bootSafeDiscovery = workAccessMiddleware({ allowBootDiscovery: true });
const businessAccess = requireWorkAccess({ minLevel: "business" });

// Boot-safe discovery & own access checks
router.get("/permissions", bootSafeDiscovery, getAvailablePermissions);
router.get("/member-access/me", bootSafeDiscovery, getMemberAccess);
router.get("/check/company/:companyId", bootSafeDiscovery, checkCompanyAccess);
router.get("/check/branch/:branchId", bootSafeDiscovery, checkBranchAccess);

// Roles
router.post(
  "/roles",
  businessAccess,
  permissionMiddleware(PERMISSIONS.ROLE_CREATE),
  validate(createRoleSchema),
  createRole,
);

router.get(
  "/roles",
  businessAccess,
  permissionMiddleware([
    PERMISSIONS.ROLE_VIEW,
    PERMISSIONS.MEMBER_ACCESS_VIEW,
    PERMISSIONS.WORKSPACE_MEMBER_VIEW,
  ]),
  getWorkspaceRoles,
);

router.get(
  "/roles/:roleId",
  businessAccess,
  permissionMiddleware(PERMISSIONS.ROLE_VIEW),
  getRoleById,
);

router.patch(
  "/roles/:roleId",
  businessAccess,
  permissionMiddleware(PERMISSIONS.ROLE_UPDATE),
  validate(updateRoleSchema),
  updateRole,
);

router.delete(
  "/roles/:roleId",
  businessAccess,
  permissionMiddleware(PERMISSIONS.ROLE_DELETE),
  deleteRole,
);

// Member Role Assignment
router.patch(
  "/members/:memberUserId/role",
  businessAccess,
  permissionMiddleware([
    PERMISSIONS.ROLE_UPDATE,
    PERMISSIONS.MEMBER_ACCESS_UPDATE,
    PERMISSIONS.WORKSPACE_MEMBER_UPDATE,
  ]),
  validate(assignRoleToMemberParamsSchema, "params"),
  validate(assignRoleToMemberBodySchema, "body"),
  assignRoleToMember,
);

// Member Access Management
router.get(
  "/member-access",
  businessAccess,
  permissionMiddleware([
    PERMISSIONS.MEMBER_ACCESS_VIEW,
    PERMISSIONS.WORKSPACE_MEMBER_VIEW,
  ]),
  getWorkspaceMemberAccessList,
);

router.get(
  "/member-access/:memberUserId",
  businessAccess,
  permissionMiddleware([
    PERMISSIONS.MEMBER_ACCESS_VIEW,
    PERMISSIONS.WORKSPACE_MEMBER_VIEW,
  ]),
  getMemberAccess,
);

router.patch(
  "/member-access/:memberUserId",
  businessAccess,
  permissionMiddleware([
    PERMISSIONS.MEMBER_ACCESS_UPDATE,
    PERMISSIONS.WORKSPACE_MEMBER_UPDATE,
  ]),
  validate(updateMemberAccessSchema),
  updateMemberAccess,
);

export default router;

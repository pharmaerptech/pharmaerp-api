import { Router } from "express";

import validate from "../../../../middlewares/validate.middleware.js";
import authMiddleware from "../../../../middlewares/auth.middleware.js";
import permissionMiddleware from "../../../../middlewares/permission.middleware.js";
import workAccessMiddleware, {
  requireWorkAccess,
} from "../../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../../core/access-control/constants/permission.constant.js";

import {
  createWorkspace,
  getMyWorkspaces,
  getWorkspaceById,
  updateWorkspace,
  deleteWorkspace,
  getWorkspaceMembers,
  updateWorkspaceMemberStatus,
  removeWorkspaceMember,
  directCreateWorkspaceMember,
  resetMemberPassword,
  getWorkspaceSetupStatus,
} from "../controllers/workspace.controller.js";

import {
  inviteWorkspaceMember,
  getWorkspaceInvitations,
  cancelWorkspaceInvitation,
  resendWorkspaceInvitation,
  updateWorkspaceInvitation,
  getPublicInvitationDetails,
  acceptWorkspaceInvitation,
  acceptWorkspaceInvitationSignup,
  getIncomingUserInvitations,
} from "../controllers/workspaceInvitation.controller.js";

import {
  createWorkspaceSchema,
  updateWorkspaceSchema,
  updateWorkspaceMemberStatusSchema,
  directCreateWorkspaceMemberSchema,
  resetMemberPasswordSchema,
} from "../validations/workspace.validation.js";

import {
  inviteWorkspaceMemberSchema,
  updateWorkspaceInvitationSchema,
  cancelWorkspaceInvitationSchema,
  resendWorkspaceInvitationSchema,
  acceptWorkspaceInvitationSchema,
  acceptWorkspaceInvitationSignupSchema,
} from "../validations/workspaceInvitation.validation.js";

const router = Router();

// --- PUBLIC INVITATION ROUTES (No prior auth required) ---
router.get("/invitations/public/:token", getPublicInvitationDetails);
router.post(
  "/invitations/:token/accept-signup",
  validate(acceptWorkspaceInvitationSignupSchema),
  acceptWorkspaceInvitationSignup,
);

// --- PROTECTED ROUTES ---
router.use(authMiddleware);

const bootSafeWorkspaceRead = workAccessMiddleware({ allowBootDiscovery: true });
const businessAccess = requireWorkAccess({ minLevel: "business" });

router.post("/", validate(createWorkspaceSchema), createWorkspace);

router.get("/", getMyWorkspaces);

router.post(
  "/:workspaceId/invitations",
  businessAccess,
  permissionMiddleware(PERMISSIONS.WORKSPACE_MEMBER_CREATE),
  validate(inviteWorkspaceMemberSchema),
  inviteWorkspaceMember,
);

router.get("/user-inbox/invitations", getIncomingUserInvitations);

router.get(
  "/:workspaceId/invitations",
  businessAccess,
  permissionMiddleware(PERMISSIONS.WORKSPACE_MEMBER_VIEW),
  getWorkspaceInvitations,
);

router.patch(
  "/:workspaceId/invitations/:invitationId",
  businessAccess,
  permissionMiddleware(PERMISSIONS.WORKSPACE_MEMBER_UPDATE),
  validate(updateWorkspaceInvitationSchema),
  updateWorkspaceInvitation,
);

router.post(
  "/:workspaceId/invitations/:invitationId/resend",
  businessAccess,
  permissionMiddleware(PERMISSIONS.WORKSPACE_MEMBER_CREATE),
  validate(resendWorkspaceInvitationSchema),
  resendWorkspaceInvitation,
);

router.patch(
  "/:workspaceId/invitations/:invitationId/cancel",
  businessAccess,
  permissionMiddleware(PERMISSIONS.WORKSPACE_MEMBER_DELETE),
  validate(cancelWorkspaceInvitationSchema),
  cancelWorkspaceInvitation,
);

router.post(
  "/invitations/:token/accept",
  validate(acceptWorkspaceInvitationSchema),
  acceptWorkspaceInvitation,
);

// Setup Center & Boot-Safe Workspace Summary
router.get("/:workspaceId/setup-status", bootSafeWorkspaceRead, getWorkspaceSetupStatus);

router.get("/:workspaceId", bootSafeWorkspaceRead, getWorkspaceById);

router.patch(
  "/:workspaceId",
  businessAccess,
  permissionMiddleware(PERMISSIONS.WORKSPACE_UPDATE),
  validate(updateWorkspaceSchema),
  updateWorkspace,
);

router.delete(
  "/:workspaceId",
  businessAccess,
  permissionMiddleware(PERMISSIONS.WORKSPACE_DELETE),
  deleteWorkspace,
);

router.get(
  "/:workspaceId/members",
  businessAccess,
  permissionMiddleware(PERMISSIONS.WORKSPACE_MEMBER_VIEW),
  getWorkspaceMembers,
);

router.post(
  "/:workspaceId/members/direct-create",
  businessAccess,
  permissionMiddleware(PERMISSIONS.WORKSPACE_MEMBER_CREATE),
  validate(directCreateWorkspaceMemberSchema),
  directCreateWorkspaceMember,
);

router.post(
  "/:workspaceId/members/:memberUserId/reset-password",
  businessAccess,
  permissionMiddleware(PERMISSIONS.WORKSPACE_MEMBER_UPDATE),
  validate(resetMemberPasswordSchema),
  resetMemberPassword,
);

router.patch(
  "/:workspaceId/members/:memberUserId/status",
  businessAccess,
  permissionMiddleware(PERMISSIONS.WORKSPACE_MEMBER_UPDATE),
  validate(updateWorkspaceMemberStatusSchema),
  updateWorkspaceMemberStatus,
);

router.delete(
  "/:workspaceId/members/:memberUserId",
  businessAccess,
  permissionMiddleware(PERMISSIONS.WORKSPACE_MEMBER_DELETE),
  removeWorkspaceMember,
);

export default router;

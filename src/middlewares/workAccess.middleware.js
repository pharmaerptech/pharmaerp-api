// src/middlewares/workAccess.middleware.js

import ApiError from "../utils/ApiError.js";

import workspaceRepository from "../modules/organization/workspaces/repositories/workspace.repository.js";
import roleRepository from "../modules/core/access-control/repositories/role.repository.js";

import { WORKSPACE_MEMBER_STATUS } from "../modules/organization/workspaces/constants/workspace.constant.js";
import { ROLE_STATUS } from "../modules/core/access-control/constants/role.constant.js";
import {
  WORK_LEVELS,
  isRequestedWorkContextCompatible,
  normalizeWorkLevel,
  resolveEffectiveWorkAccess,
} from "../modules/core/access-control/utils/workAccess.helper.js";
import permissionMiddleware from "./permission.middleware.js";

const getScopedId = (req, headerName, key) =>
  req.headers?.[headerName] ||
  req.params?.[key] ||
  req.query?.[key] ||
  req.body?.[key] ||
  null;

const createLevelForbiddenError = (requestedLevel, policy) => {
  const error = new ApiError(
    403,
    `Your role does not permit "${requestedLevel || policy?.minLevel || "requested"}" level access`,
  );
  error.code = "WORK_LEVEL_DENIED";
  return error;
};

const workAccessMiddleware = (optionsOrResolver = {}) => {
  return async (req, res, next) => {
    try {
      if (!req.user?._id) {
        throw new ApiError(401, "Authentication required");
      }

      const workspaceId =
        req.workspaceId ||
        req.params?.workspaceId ||
        req.headers?.["x-workspace-id"] ||
        req.body?.workspaceId ||
        null;

      if (!workspaceId) {
        throw new ApiError(400, "Workspace context is required");
      }

      req.workspaceId = workspaceId;

      const policy =
        typeof optionsOrResolver === "function"
          ? optionsOrResolver(req) || {}
          : optionsOrResolver || {};

      let member = req.workspaceMember;
      if (!member || !member.roleId?.permissions) {
        member = await workspaceRepository.findWorkspaceMember(
          req.workspaceId,
          req.user._id,
          { populate: "roleId" },
        );
      }

      if (!member) {
        throw new ApiError(403, "You are not a member of this workspace");
      }

      if (member.status !== WORKSPACE_MEMBER_STATUS.ACTIVE) {
        throw new ApiError(403, "Workspace member is not active");
      }

      req.workspaceMember = member;

      if (member.isOwner) {
        req.workAccess = resolveEffectiveWorkAccess({ isOwner: true });
        req.workLevel =
          normalizeWorkLevel(req.headers?.["x-work-level"]) ||
          WORK_LEVELS.BUSINESS;
        return next();
      }

      let primaryRole = member.roleId;
      if (primaryRole && !primaryRole.permissions) {
        primaryRole = await roleRepository.findRoleByIdAndWorkspace(
          primaryRole,
          req.workspaceId,
        );
      }

      if (!primaryRole) {
        throw new ApiError(403, "Role is not assigned to this member");
      }

      if (primaryRole.status && primaryRole.status !== ROLE_STATUS.ACTIVE) {
        throw new ApiError(403, "Role is not active");
      }

      const workAccess = resolveEffectiveWorkAccess({
        role: primaryRole,
        permissions: primaryRole.permissions || [],
        isOwner: false,
      });

      req.workAccess = workAccess;

      if (policy.allowBootDiscovery === true) {
        return next();
      }

      const rawRequestedLevel = req.headers?.["x-work-level"] || null;
      const requestedLevel = rawRequestedLevel
        ? normalizeWorkLevel(rawRequestedLevel)
        : null;

      if (rawRequestedLevel && !requestedLevel) {
        throw createLevelForbiddenError(rawRequestedLevel, policy);
      }

      const check = isRequestedWorkContextCompatible({
        workAccess,
        requestedLevel,
        minLevel: policy.minLevel || null,
        strictActiveLevel: policy.strictActiveLevel === true,
      });

      if (!check.allowed) {
        throw createLevelForbiddenError(requestedLevel, policy);
      }

      req.workLevel = requestedLevel || workAccess.highestWorkLevel;

      return next();
    } catch (error) {
      return next(error);
    }
  };
};

export const requireWorkAccess = (policy) => workAccessMiddleware(policy);

export const requireWorkLevel = (minLevel, extra = {}) =>
  workAccessMiddleware({ minLevel, ...extra });

/**
 * Enforces BOTH workLevel hierarchy ("business" > "store") AND explicit
 * method-aware RBAC permissions via permissionMiddleware.
 */
export const requireMethodPermission = ({
  minLevel = null,
  strictActiveLevel = false,
  view = null,
  create = null,
  update = null,
  delete: del = null,
  resolveMinLevel = null,
} = {}) => {
  const levelGuard = workAccessMiddleware((req) => ({
    minLevel:
      typeof resolveMinLevel === "function" ? resolveMinLevel(req) : minLevel,
    strictActiveLevel,
  }));

  return (req, res, next) => {
    levelGuard(req, res, (err) => {
      if (err) return next(err);

      const method = String(req.method || "GET").toUpperCase();
      let required = view;

      if (method === "POST") {
        required = create || update || view;
      } else if (method === "PUT" || method === "PATCH") {
        required = update || create;
      } else if (method === "DELETE") {
        required = del || update;
      }

      if (!required || (Array.isArray(required) && required.length === 0)) {
        return next();
      }

      return permissionMiddleware(required)(req, res, next);
    });
  };
};

export default workAccessMiddleware;

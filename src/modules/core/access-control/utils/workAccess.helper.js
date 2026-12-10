// src/modules/core/access-control/utils/workAccess.helper.js

import { SYSTEM_ROLES } from "../constants/role.constant.js";
import {
  ALL_PERMISSIONS,
  DEFAULT_ROLE_WORK_ACCESS,
  LEGACY_WORK_ACCESS_PERMISSIONS,
  PERMISSIONS,
  WORK_LEVEL_PERMISSIONS,
} from "../constants/permission.constant.js";

export const WORK_LEVELS = Object.freeze({
  BUSINESS: "business",
  STORE: "store",
});

export const WORK_LEVEL_RANK = Object.freeze({
  [WORK_LEVELS.STORE]: 1,
  [WORK_LEVELS.BUSINESS]: 2,
});

const LEGACY_LEVEL_ALIASES = Object.freeze({
  workspace: WORK_LEVELS.BUSINESS,
  company: WORK_LEVELS.BUSINESS,
  business: WORK_LEVELS.BUSINESS,
  branch: WORK_LEVELS.STORE,
  store: WORK_LEVELS.STORE,
});

export const WORK_LEVEL_TO_PERMISSION = Object.freeze({
  [WORK_LEVELS.BUSINESS]: PERMISSIONS.WORK_LEVEL_BUSINESS,
  [WORK_LEVELS.STORE]: PERMISSIONS.WORK_LEVEL_STORE,
});

export const PERMISSION_TO_WORK_LEVEL = Object.freeze({
  [PERMISSIONS.WORK_LEVEL_BUSINESS]: WORK_LEVELS.BUSINESS,
  [PERMISSIONS.WORK_LEVEL_STORE]: WORK_LEVELS.STORE,
  "work-level:workspace": WORK_LEVELS.BUSINESS,
  "work-level:company": WORK_LEVELS.BUSINESS,
  "work-level:branch": WORK_LEVELS.STORE,
});

const ALL_PERMISSION_SET = new Set(ALL_PERMISSIONS);
const WORK_ACCESS_PERMISSION_SET = new Set([
  ...WORK_LEVEL_PERMISSIONS,
  ...LEGACY_WORK_ACCESS_PERMISSIONS,
]);

const BUSINESS_SCOPED_MODULES = new Set([
  "workspace",
  "role",
  "member-access",
  "subscription",
  "company",
  "branch",
  "workspace-member",
  "supplier",
  "account-group",
  "account",
  "account-balance",
  "opening-balance",
  "financial-period",
  "journal-voucher",
  "ledger",
  "expense",
  "payment",
  "bank-account",
  "bank-transaction",
  "fund-transfer",
  "cheque",
]);

export const isValidWorkLevel = (level) => {
  const clean = String(level || "").trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(LEGACY_LEVEL_ALIASES, clean);
};

export const normalizeWorkLevel = (level) => {
  const normalized = String(level || "").trim().toLowerCase();
  return LEGACY_LEVEL_ALIASES[normalized] || null;
};

export const getHighestWorkLevel = (levels = []) => {
  const raw = Array.isArray(levels) ? levels : levels ? [levels] : [];
  let best = null;
  let bestRank = 0;

  for (const candidate of raw) {
    const level = normalizeWorkLevel(candidate);
    if (!level) continue;
    const rank = WORK_LEVEL_RANK[level];
    if (rank > bestRank) {
      bestRank = rank;
      best = level;
    }
  }

  return best;
};

export const expandWorkLevelHierarchy = (highestLevel) => {
  const level = normalizeWorkLevel(highestLevel);
  if (!level) return [];
  const rank = WORK_LEVEL_RANK[level];
  return [WORK_LEVELS.BUSINESS, WORK_LEVELS.STORE].filter(
    (candidate) => WORK_LEVEL_RANK[candidate] <= rank,
  );
};

export const sanitizePermissions = (permissions = []) => {
  const list = Array.isArray(permissions) ? permissions : [];
  const seen = new Set();
  const result = [];

  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const clean = entry.trim();
    if (!clean) continue;
    const isValid =
      ALL_PERMISSION_SET.has(clean) || WORK_ACCESS_PERMISSION_SET.has(clean);
    if (!isValid || seen.has(clean)) continue;
    seen.add(clean);
    result.push(clean);
  }

  return result;
};

export const stripWorkAccessPermissions = (permissions = []) =>
  sanitizePermissions(permissions).filter(
    (permission) => !WORK_ACCESS_PERMISSION_SET.has(permission),
  );

export const extractWorkLevelFromPermissions = (permissions = []) => {
  const foundLevels = [];
  for (const permission of Array.isArray(permissions) ? permissions : []) {
    if (typeof permission !== "string") continue;
    const level = PERMISSION_TO_WORK_LEVEL[permission];
    if (level) {
      foundLevels.push(level);
    }
  }
  return getHighestWorkLevel(foundLevels);
};

export const inferLegacyCustomRoleWorkAccess = (
  permissions = [],
  roleCode = null,
) => {
  const code = String(roleCode || "").trim().toLowerCase();
  if (code && DEFAULT_ROLE_WORK_ACCESS[code]) {
    return {
      workLevel: DEFAULT_ROLE_WORK_ACCESS[code].workLevel,
    };
  }

  const clean = stripWorkAccessPermissions(permissions);
  let inferredLevel = WORK_LEVELS.STORE;

  for (const perm of clean) {
    const [mod] = perm.split(":");
    if (BUSINESS_SCOPED_MODULES.has(mod)) {
      inferredLevel = WORK_LEVELS.BUSINESS;
      break;
    }
  }

  return {
    workLevel: inferredLevel,
  };
};

export const normalizeRoleWorkAccess = ({
  permissions = [],
  workLevel,
  roleCode = null,
  useLegacyInference = false,
} = {}) => {
  const normalizedCode = String(roleCode || "").trim().toLowerCase();

  if (normalizedCode === SYSTEM_ROLES.OWNER) {
    const base = stripWorkAccessPermissions(permissions);
    const syncedPermissions = [
      WORK_LEVEL_TO_PERMISSION[WORK_LEVELS.BUSINESS],
      ...base,
    ];
    return {
      workLevel: WORK_LEVELS.BUSINESS,
      syncedPermissions,
    };
  }

  const explicitLevel = normalizeWorkLevel(workLevel);
  const permLevel = extractWorkLevelFromPermissions(permissions);

  const systemDefault =
    normalizedCode && DEFAULT_ROLE_WORK_ACCESS[normalizedCode]
      ? DEFAULT_ROLE_WORK_ACCESS[normalizedCode]
      : null;

  const legacyFallback = useLegacyInference
    ? inferLegacyCustomRoleWorkAccess(permissions, normalizedCode)
    : null;

  let resolvedLevel = explicitLevel || permLevel;
  if (!resolvedLevel) {
    if (systemDefault) {
      resolvedLevel = systemDefault.workLevel;
    } else if (legacyFallback) {
      resolvedLevel = legacyFallback.workLevel;
    } else {
      resolvedLevel = WORK_LEVELS.STORE;
    }
  }

  const basePermissions = stripWorkAccessPermissions(permissions);
  const syncedPermissions = Array.from(
    new Set([WORK_LEVEL_TO_PERMISSION[resolvedLevel], ...basePermissions]),
  );

  return {
    workLevel: resolvedLevel,
    syncedPermissions,
  };
};

export const resolveEffectiveWorkAccess = ({
  role = null,
  permissions = [],
  isOwner = false,
} = {}) => {
  const roleCode = String(role?.code || "").trim().toLowerCase();

  if (isOwner || roleCode === SYSTEM_ROLES.OWNER) {
    return {
      highestWorkLevel: WORK_LEVELS.BUSINESS,
      allowedWorkLevels: expandWorkLevelHierarchy(WORK_LEVELS.BUSINESS),
      defaultWorkLevel: WORK_LEVELS.BUSINESS,
      isOwner: true,
    };
  }

  const effectivePermissions =
    Array.isArray(role?.permissions) && role.permissions.length > 0
      ? role.permissions
      : Array.isArray(permissions)
        ? permissions
        : [];

  const systemDefault =
    roleCode && DEFAULT_ROLE_WORK_ACCESS[roleCode]
      ? DEFAULT_ROLE_WORK_ACCESS[roleCode]
      : null;

  const explicitLevel = normalizeWorkLevel(role?.workLevel);
  const permLevel = extractWorkLevelFromPermissions(effectivePermissions);
  const highestWorkLevel =
    explicitLevel ||
    permLevel ||
    systemDefault?.workLevel ||
    WORK_LEVELS.STORE;

  const allowedWorkLevels = expandWorkLevelHierarchy(highestWorkLevel);

  return {
    highestWorkLevel,
    allowedWorkLevels,
    defaultWorkLevel: highestWorkLevel,
    isOwner: false,
  };
};

export const isWorkLevelAllowed = (workAccess, minLevel) => {
  const normalizedMin = normalizeWorkLevel(minLevel);
  if (!normalizedMin) return true;
  const highest = normalizeWorkLevel(workAccess?.highestWorkLevel);
  if (!highest) return false;
  return WORK_LEVEL_RANK[highest] >= WORK_LEVEL_RANK[normalizedMin];
};

export const isRequestedWorkContextCompatible = ({
  workAccess,
  requestedLevel = null,
  minLevel = null,
  strictActiveLevel = false,
} = {}) => {
  const levelDeniedResult = { allowed: false, reason: "WORK_LEVEL_DENIED" };

  if (workAccess?.isOwner) {
    return { allowed: true, reason: null };
  }

  const normalizedMin = normalizeWorkLevel(minLevel);
  if (normalizedMin && !isWorkLevelAllowed(workAccess, normalizedMin)) {
    return levelDeniedResult;
  }

  if (requestedLevel) {
    const cleanReqLevel = normalizeWorkLevel(requestedLevel);
    if (!cleanReqLevel) {
      return levelDeniedResult;
    }
    if (!workAccess?.allowedWorkLevels?.includes(cleanReqLevel)) {
      return levelDeniedResult;
    }
    if (
      strictActiveLevel &&
      normalizedMin &&
      WORK_LEVEL_RANK[cleanReqLevel] < WORK_LEVEL_RANK[normalizedMin]
    ) {
      return levelDeniedResult;
    }
  }

  return { allowed: true, reason: null };
};

export const canActorManageRoleSpec = ({
  actorIsOwner = false,
  actorWorkAccess,
  actorPermissions = [],
  targetWorkLevel = WORK_LEVELS.STORE,
  targetPermissions = [],
  targetRoleCode = null,
}) => {
  const normalizedTargetCode = String(targetRoleCode || "").trim().toLowerCase();
  if (actorIsOwner) {
    return { allowed: true, message: null };
  }

  if (normalizedTargetCode === SYSTEM_ROLES.OWNER) {
    return {
      allowed: false,
      message: "Only the workspace owner can manage or assign the Owner role",
    };
  }

  const normalizedTargetLevel = normalizeWorkLevel(targetWorkLevel);
  const actorRank =
    WORK_LEVEL_RANK[normalizeWorkLevel(actorWorkAccess?.highestWorkLevel)] || 0;
  const targetRank = WORK_LEVEL_RANK[normalizedTargetLevel] || 0;

  if (targetRank > actorRank) {
    return {
      allowed: false,
      message: `You cannot grant "${normalizedTargetLevel}" level access higher than your own "${actorWorkAccess?.highestWorkLevel}" level`,
    };
  }

  const actorPermSet = new Set(actorPermissions || []);
  if (!actorPermSet.has("*")) {
    const cleanTargetPerms = stripWorkAccessPermissions(targetPermissions);
    const escalatedPerms = cleanTargetPerms.filter((p) => !actorPermSet.has(p));
    if (escalatedPerms.length > 0) {
      return {
        allowed: false,
        message: "You cannot grant permissions that you do not possess",
      };
    }
  }

  return { allowed: true, message: null };
};

export default {
  WORK_LEVELS,
  WORK_LEVEL_RANK,
  WORK_LEVEL_TO_PERMISSION,
  PERMISSION_TO_WORK_LEVEL,
  isValidWorkLevel,
  normalizeWorkLevel,
  getHighestWorkLevel,
  expandWorkLevelHierarchy,
  sanitizePermissions,
  stripWorkAccessPermissions,
  extractWorkLevelFromPermissions,
  inferLegacyCustomRoleWorkAccess,
  normalizeRoleWorkAccess,
  resolveEffectiveWorkAccess,
  isWorkLevelAllowed,
  isRequestedWorkContextCompatible,
  canActorManageRoleSpec,
};

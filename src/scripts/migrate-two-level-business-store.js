/**
 * Database Migration Script: Option B — Two-Level ("business" | "store"), No Modes
 *
 * Idempotently normalizes every workspace's roles:
 * 1. Seeds any missing default SYSTEM_ROLES with canonical `business` / `store` workLevel and no `workModes`.
 * 2. Maps `workspace` and `company` -> `business`, and `branch` -> `store`.
 * 3. Strips `workModes` field from all Role documents (`$unset: { workModes: "" }`)
 *    and strips `work-mode:*` and legacy `work-level:workspace|company|branch` keys from `permissions`.
 * 4. Ensures system counter roles (`pharmacist`, `cashier`, `salesman`, `staff`) receive `dashboard:view`
 *    so Store Dashboard works immediately without 403 errors.
 *
 * Usage:
 *   node src/scripts/migrate-two-level-business-store.js --dry-run
 *   node src/scripts/migrate-two-level-business-store.js
 *   node src/scripts/migrate-two-level-business-store.js --force-default-matrix
 */

import mongoose from "mongoose";
import env from "../config/env.js";

import Role from "../modules/core/access-control/models/role.model.js";
import Workspace from "../modules/organization/workspaces/models/workspace.model.js";
import {
  ROLE_STATUS,
  SYSTEM_ROLES,
  SYSTEM_ROLE_DESCRIPTIONS,
  SYSTEM_ROLE_LABELS,
} from "../modules/core/access-control/constants/role.constant.js";
import {
  DEFAULT_ROLE_PERMISSIONS,
  DEFAULT_ROLE_WORK_ACCESS,
  PERMISSIONS,
} from "../modules/core/access-control/constants/permission.constant.js";
import {
  WORK_LEVELS,
  extractWorkLevelFromPermissions,
  normalizeWorkLevel,
  normalizeRoleWorkAccess,
} from "../modules/core/access-control/utils/workAccess.helper.js";
import { WORKSPACE_STATUS } from "../modules/organization/workspaces/constants/workspace.constant.js";

const parseFlags = () => {
  const args = new Set(process.argv.slice(2));
  return {
    dryRun: args.has("--dry-run"),
    forceDefaultMatrix: args.has("--force-default-matrix"),
  };
};

const arraysEqual = (a = [], b = []) => {
  const sortedA = [...new Set(a)].sort();
  const sortedB = [...new Set(b)].sort();
  if (sortedA.length !== sortedB.length) return false;
  return sortedA.every((val, idx) => val === sortedB[idx]);
};

const STORE_DASHBOARD_SYSTEM_ROLES = new Set([
  SYSTEM_ROLES.PHARMACIST,
  SYSTEM_ROLES.CASHIER,
  SYSTEM_ROLES.SALESMAN,
  SYSTEM_ROLES.STAFF,
]);

export async function runMigration({
  dryRun = false,
  forceDefaultMatrix = false,
  RoleModel = Role,
  WorkspaceModel = Workspace,
} = {}) {
  const workspaces = await WorkspaceModel.find({
    status: { $ne: WORKSPACE_STATUS.DELETED },
  })
    .select("_id name ownerId")
    .lean();

  let totalSeeded = 0;
  let totalUpdated = 0;
  let totalUnchanged = 0;
  const summaryRows = [];

  for (const ws of workspaces) {
    const workspaceId = ws._id;
    const workspaceName = ws.name || String(workspaceId);
    const existingRoles = await RoleModel.find({
      workspaceId,
      isDeleted: false,
    }).lean();

    const byCode = new Map(
      existingRoles.map((r) => [String(r.code || "").trim().toLowerCase(), r]),
    );

    let wsSeeded = 0;
    let wsUpdated = 0;
    let wsUnchanged = 0;

    // 1. Seed or normalize all 9 system roles
    for (const roleCode of Object.values(SYSTEM_ROLES)) {
      const existing = byCode.get(roleCode);
      const defaultSpec = DEFAULT_ROLE_WORK_ACCESS[roleCode];
      const defaultPerms = DEFAULT_ROLE_PERMISSIONS[roleCode] || [];

      if (!existing) {
        const normalized = normalizeRoleWorkAccess({
          permissions: defaultPerms,
          workLevel: defaultSpec?.workLevel,
          roleCode,
        });

        wsSeeded += 1;
        totalSeeded += 1;

        if (!dryRun) {
          await RoleModel.create({
            workspaceId,
            name: SYSTEM_ROLE_LABELS[roleCode],
            code: roleCode,
            description: SYSTEM_ROLE_DESCRIPTIONS[roleCode],
            workLevel: normalized.workLevel,
            permissions: normalized.syncedPermissions,
            isSystem: true,
            isEditable: roleCode !== SYSTEM_ROLES.OWNER,
            status: ROLE_STATUS.ACTIVE,
            createdBy: ws.ownerId || null,
          });
        }
        continue;
      }

      const currentLevel = existing.workLevel || null;
      const currentPerms = Array.isArray(existing.permissions)
        ? existing.permissions
        : [];
      const permLevel = extractWorkLevelFromPermissions(currentPerms);
      const hasLegacyWorkModesField = Object.prototype.hasOwnProperty.call(
        existing,
        "workModes",
      );

      let seedPerms =
        forceDefaultMatrix || roleCode === SYSTEM_ROLES.OWNER
          ? [...defaultPerms]
          : [...currentPerms];
      if (
        STORE_DASHBOARD_SYSTEM_ROLES.has(roleCode) &&
        !seedPerms.includes("*") &&
        !seedPerms.includes(PERMISSIONS.DASHBOARD_VIEW)
      ) {
        seedPerms.push(PERMISSIONS.DASHBOARD_VIEW);
      }

      const normalizedLevel =
        forceDefaultMatrix || (!currentLevel && !permLevel)
          ? defaultSpec?.workLevel
          : normalizeWorkLevel(currentLevel || permLevel) ||
            defaultSpec?.workLevel;

      const normalized = normalizeRoleWorkAccess({
        permissions: seedPerms,
        workLevel: normalizedLevel,
        roleCode,
      });

      const expectedEditable =
        roleCode === SYSTEM_ROLES.OWNER ? false : existing.isEditable !== false;

      const needsUpdate =
        hasLegacyWorkModesField ||
        currentLevel !== normalized.workLevel ||
        !arraysEqual(currentPerms, normalized.syncedPermissions) ||
        existing.isEditable !== expectedEditable ||
        existing.isSystem !== true;

      if (needsUpdate) {
        wsUpdated += 1;
        totalUpdated += 1;
        if (!dryRun) {
          await RoleModel.updateOne(
            { _id: existing._id },
            {
              $set: {
                workLevel: normalized.workLevel,
                permissions: normalized.syncedPermissions,
                isEditable: expectedEditable,
                isSystem: true,
              },
              $unset: { workModes: "" },
            },
          );
        }
      } else {
        wsUnchanged += 1;
        totalUnchanged += 1;
      }
    }

    // 2. Normalize custom roles (isSystem: false or non-system codes)
    for (const customRole of existingRoles) {
      const code = String(customRole.code || "")
        .trim()
        .toLowerCase();
      if (Object.values(SYSTEM_ROLES).includes(code)) continue;

      const currentLevel = customRole.workLevel || null;
      const currentPerms = Array.isArray(customRole.permissions)
        ? customRole.permissions
        : [];
      const hasLegacyWorkModesField = Object.prototype.hasOwnProperty.call(
        customRole,
        "workModes",
      );

      const normalized = normalizeRoleWorkAccess({
        permissions: currentPerms,
        workLevel: currentLevel || undefined,
        roleCode: null,
        useLegacyInference: true,
      });

      const needsUpdate =
        hasLegacyWorkModesField ||
        currentLevel !== normalized.workLevel ||
        !arraysEqual(currentPerms, normalized.syncedPermissions);

      if (needsUpdate) {
        wsUpdated += 1;
        totalUpdated += 1;
        if (!dryRun) {
          await RoleModel.updateOne(
            { _id: customRole._id },
            {
              $set: {
                workLevel: normalized.workLevel,
                permissions: normalized.syncedPermissions,
              },
              $unset: { workModes: "" },
            },
          );
        }
      } else {
        wsUnchanged += 1;
        totalUnchanged += 1;
      }
    }

    summaryRows.push({
      workspaceId: String(workspaceId),
      workspaceName,
      seededMissing: wsSeeded,
      updated: wsUpdated,
      unchanged: wsUnchanged,
    });
  }

  let incompleteCount = 0;
  if (!dryRun) {
    incompleteCount = await RoleModel.countDocuments({
      isDeleted: false,
      $or: [
        { workModes: { $exists: true } },
        { workLevel: { $nin: Object.values(WORK_LEVELS) } },
      ],
    });
  }

  return {
    dryRun,
    forceDefaultMatrix,
    workspaceCount: workspaces.length,
    totalSeeded,
    totalUpdated,
    totalUnchanged,
    incompleteCount,
    summaryRows,
  };
}

async function main() {
  const { dryRun, forceDefaultMatrix } = parseFlags();
  const mongoUri = env.DB_URI || process.env.DB_URI || process.env.MONGODB_URI;

  if (!mongoUri) {
    console.error("MongoDB connection string (DB_URI) not configured.");
    process.exit(1);
  }

  console.log(
    `\n🚀 Starting Two-Level (business|store) No-Mode Role Migration (${dryRun ? "DRY RUN" : "LIVE"}${forceDefaultMatrix ? " + FORCE DEFAULTS" : ""})...`,
  );

  await mongoose.connect(mongoUri);
  try {
    const result = await runMigration({ dryRun, forceDefaultMatrix });
    console.log(`\n📋 Workspaces scanned: ${result.workspaceCount}`);
    if (result.summaryRows.length > 0) {
      console.table(result.summaryRows);
    }
    console.log(
      `\n✅ Done (${dryRun ? "DRY RUN — no DB writes made" : "LIVE DB UPDATED"}): seeded=${result.totalSeeded}, updated=${result.totalUpdated}, unchanged=${result.totalUnchanged}, incompleteRemaining=${result.incompleteCount}`,
    );

    if (!dryRun && result.incompleteCount > 0) {
      throw new Error(
        `Verification failed: ${result.incompleteCount} roles still have workModes or invalid workLevel`,
      );
    }
  } finally {
    await mongoose.disconnect();
  }
}

const isDirectExecution =
  process.argv[1] &&
  import.meta.url.endsWith(
    process.argv[1].replace(/\\/g, "/").split("/").pop(),
  );

if (isDirectExecution) {
  main().catch((err) => {
    console.error("❌ Migration failed:", err);
    process.exit(1);
  });
}

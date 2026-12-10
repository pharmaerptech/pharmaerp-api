// tests/unit/workAccessHelper.test.js

import * as workAccessHelper from "../../src/modules/core/access-control/utils/workAccess.helper.js";
import {
  DEFAULT_ROLE_PERMISSIONS,
  PERMISSIONS,
} from "../../src/modules/core/access-control/constants/permission.constant.js";
import { SYSTEM_ROLES } from "../../src/modules/core/access-control/constants/role.constant.js";

const {
  WORK_LEVELS,
  normalizeWorkLevel,
  expandWorkLevelHierarchy,
  normalizeRoleWorkAccess,
  resolveEffectiveWorkAccess,
  isWorkLevelAllowed,
  isRequestedWorkContextCompatible,
  canActorManageRoleSpec,
} = workAccessHelper;

describe("workAccess.helper (2-level Business & Store, zero modes)", () => {
  test("WORK_MODES is removed and WORK_LEVELS exposes business and store", () => {
    expect(workAccessHelper.WORK_MODES).toBeUndefined();
    expect(WORK_LEVELS).toEqual({
      BUSINESS: "business",
      STORE: "store",
    });
  });

  test("normalizeWorkLevel maps legacy levels cleanly", () => {
    expect(normalizeWorkLevel("workspace")).toBe("business");
    expect(normalizeWorkLevel("company")).toBe("business");
    expect(normalizeWorkLevel("business")).toBe("business");
    expect(normalizeWorkLevel("branch")).toBe("store");
    expect(normalizeWorkLevel("store")).toBe("store");
    expect(normalizeWorkLevel("unknown")).toBeNull();
  });

  test("expandWorkLevelHierarchy follows strict 2-level hierarchy", () => {
    expect(expandWorkLevelHierarchy(WORK_LEVELS.BUSINESS)).toEqual([
      "business",
      "store",
    ]);
    expect(expandWorkLevelHierarchy(WORK_LEVELS.STORE)).toEqual(["store"]);
    expect(expandWorkLevelHierarchy("workspace")).toEqual(["business", "store"]);
    expect(expandWorkLevelHierarchy("branch")).toEqual(["store"]);
    expect(expandWorkLevelHierarchy("unknown")).toEqual([]);
  });

  test("business role inherits store level without any mode restrictions", () => {
    const auditorAccess = resolveEffectiveWorkAccess({
      role: {
        code: "auditor",
        workLevel: "workspace",
        permissions: ["work-level:workspace", PERMISSIONS.DASHBOARD_VIEW],
      },
      isOwner: false,
    });

    expect(auditorAccess.highestWorkLevel).toBe("business");
    expect(auditorAccess.allowedWorkLevels).toEqual(["business", "store"]);
    expect(auditorAccess.allowedWorkModes).toBeUndefined();

    expect(isWorkLevelAllowed(auditorAccess, "business")).toBe(true);
    expect(isWorkLevelAllowed(auditorAccess, "store")).toBe(true);
    expect(
      isRequestedWorkContextCompatible({
        workAccess: auditorAccess,
        requestedLevel: "business",
        minLevel: "business",
      }),
    ).toEqual({ allowed: true, reason: null });
  });

  test("store-only role cannot ascend to business level", () => {
    const cashierAccess = resolveEffectiveWorkAccess({
      role: {
        code: SYSTEM_ROLES.CASHIER,
        permissions: DEFAULT_ROLE_PERMISSIONS[SYSTEM_ROLES.CASHIER],
      },
      isOwner: false,
    });

    expect(cashierAccess.highestWorkLevel).toBe("store");
    expect(cashierAccess.allowedWorkLevels).toEqual(["store"]);
    expect(isWorkLevelAllowed(cashierAccess, "store")).toBe(true);
    expect(isWorkLevelAllowed(cashierAccess, "business")).toBe(false);

    expect(
      isRequestedWorkContextCompatible({
        workAccess: cashierAccess,
        requestedLevel: "business",
        minLevel: "store",
      }),
    ).toEqual({ allowed: false, reason: "WORK_LEVEL_DENIED" });
  });

  test("normalizeRoleWorkAccess strips work-mode & legacy work-level keys and syncs canonical level", () => {
    const res = normalizeRoleWorkAccess({
      permissions: [
        PERMISSIONS.SALE_VIEW,
        "work-mode:operation",
        "work-mode:view",
        "work-level:branch",
        "work-level:workspace",
        "nonexistent:permission",
      ],
      workLevel: "company",
    });

    expect(res.workLevel).toBe("business");
    expect(res.workModes).toBeUndefined();
    expect(res.syncedPermissions).toContain(PERMISSIONS.WORK_LEVEL_BUSINESS);
    expect(res.syncedPermissions).not.toContain(PERMISSIONS.WORK_LEVEL_STORE);
    expect(res.syncedPermissions).not.toContain("work-mode:operation");
    expect(res.syncedPermissions).not.toContain("work-mode:view");
    expect(res.syncedPermissions).not.toContain("work-level:branch");
    expect(res.syncedPermissions).not.toContain("work-level:workspace");
    expect(res.syncedPermissions).toContain(PERMISSIONS.SALE_VIEW);
    expect(res.syncedPermissions).not.toContain("nonexistent:permission");
  });

  test("canActorManageRoleSpec enforces level ceiling and permission anti-escalation", () => {
    const storeActor = {
      highestWorkLevel: "store",
      allowedWorkLevels: ["store"],
    };

    const escalateLevel = canActorManageRoleSpec({
      actorIsOwner: false,
      actorWorkAccess: storeActor,
      actorPermissions: [PERMISSIONS.ROLE_CREATE, PERMISSIONS.SALE_VIEW],
      targetWorkLevel: "business",
      targetPermissions: [PERMISSIONS.SALE_VIEW],
      targetRoleCode: "custom_biz",
    });
    expect(escalateLevel.allowed).toBe(false);

    const ownerRoleTarget = canActorManageRoleSpec({
      actorIsOwner: false,
      actorWorkAccess: { highestWorkLevel: "business" },
      actorPermissions: ["*"],
      targetWorkLevel: "business",
      targetPermissions: [],
      targetRoleCode: SYSTEM_ROLES.OWNER,
    });
    expect(ownerRoleTarget.allowed).toBe(false);
  });

  test("default role permissions contain valid entries, no work-mode keys, and include dashboard:view for counter roles", () => {
    for (const roleCode of Object.values(SYSTEM_ROLES)) {
      const perms = DEFAULT_ROLE_PERMISSIONS[roleCode];
      expect(Array.isArray(perms)).toBe(true);
      expect(perms.every((p) => typeof p === "string" && p.includes(":"))).toBe(true);
      expect(perms.some((p) => p.startsWith("work-mode:"))).toBe(false);
      const normalized = resolveEffectiveWorkAccess({
        role: { code: roleCode, permissions: perms },
      });
      expect(Object.values(WORK_LEVELS)).toContain(normalized.highestWorkLevel);
    }

    expect(DEFAULT_ROLE_PERMISSIONS[SYSTEM_ROLES.CASHIER]).toContain(
      PERMISSIONS.DASHBOARD_VIEW,
    );
    expect(DEFAULT_ROLE_PERMISSIONS[SYSTEM_ROLES.SALESMAN]).toContain(
      PERMISSIONS.DASHBOARD_VIEW,
    );
  });
});

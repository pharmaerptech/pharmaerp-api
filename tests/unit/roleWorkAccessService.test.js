// tests/unit/roleWorkAccessService.test.js

import { jest } from "@jest/globals";

import Role from "../../src/modules/core/access-control/models/role.model.js";
import roleService from "../../src/modules/core/access-control/services/role.service.js";
import roleRepository from "../../src/modules/core/access-control/repositories/role.repository.js";
import workspaceRepository from "../../src/modules/organization/workspaces/repositories/workspace.repository.js";
import { SYSTEM_ROLES } from "../../src/modules/core/access-control/constants/role.constant.js";
import {
  DEFAULT_ROLE_PERMISSIONS,
  PERMISSIONS,
} from "../../src/modules/core/access-control/constants/permission.constant.js";
import {
  WORKSPACE_MEMBER_STATUS,
  WORKSPACE_STATUS,
} from "../../src/modules/organization/workspaces/constants/workspace.constant.js";

describe("role.service 2-level Business & Store enforcement", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("blocks store-level actor from escalating to business level, allows business actor to create store role", async () => {
    const workspaceId = "660000000000000000000001";
    const userId = "660000000000000000000002";

    jest.spyOn(workspaceRepository, "findWorkspaceById").mockResolvedValue({
      _id: workspaceId,
      status: WORKSPACE_STATUS.ACTIVE,
    });

    jest.spyOn(workspaceRepository, "findWorkspaceMember").mockResolvedValue({
      _id: "660000000000000000000003",
      workspaceId,
      userId,
      status: WORKSPACE_MEMBER_STATUS.ACTIVE,
      isOwner: false,
      roleId: {
        _id: "660000000000000000000004",
        code: SYSTEM_ROLES.PHARMACIST,
        workLevel: "store",
        permissions: [
          ...DEFAULT_ROLE_PERMISSIONS[SYSTEM_ROLES.PHARMACIST],
          PERMISSIONS.ROLE_CREATE,
          PERMISSIONS.ROLE_UPDATE,
        ],
      },
    });

    jest.spyOn(roleRepository, "findRoleByCode").mockResolvedValue(null);
    jest.spyOn(roleRepository, "createRole").mockImplementation(async (doc) => ({
      ...doc,
      _id: "660000000000000000000099",
      toSafeObject() {
        return { ...this };
      },
    }));

    // Store actor escalating to business level should throw 403
    await expect(
      roleService.createRole(workspaceId, userId, {
        name: "Illegal Business Escalation",
        workLevel: "business",
        permissions: [PERMISSIONS.DASHBOARD_VIEW],
      }),
    ).rejects.toMatchObject({ statusCode: 403 });

    // Store role inside store actor's level ceiling should succeed with synced permissions
    const created = await roleService.createRole(workspaceId, userId, {
      name: "Counter Operator",
      workLevel: "store",
      permissions: [PERMISSIONS.SALE_CREATE, PERMISSIONS.DASHBOARD_VIEW],
    });

    expect(created.workLevel).toBe("store");
    expect(created.allowedWorkLevels).toEqual(["store"]);
    expect(created.workModes).toBeUndefined();
    expect(created.permissions).toContain(PERMISSIONS.WORK_LEVEL_STORE);
  });

  test("createDefaultRolesForWorkspace seeds all 9 system roles with business or store workLevel and no workModes", async () => {
    const workspaceId = "660000000000000000000001";
    const userId = "660000000000000000000002";

    jest.spyOn(roleRepository, "findRoleByCode").mockResolvedValue(null);
    const createSpy = jest
      .spyOn(roleRepository, "createRole")
      .mockImplementation(async (doc) => ({
        ...doc,
        _id: `role_${doc.code}`,
        toSafeObject() {
          return { ...this };
        },
      }));

    const seeded = await roleService.createDefaultRolesForWorkspace(
      workspaceId,
      userId,
    );

    expect(seeded).toHaveLength(Object.values(SYSTEM_ROLES).length);
    const byCode = Object.fromEntries(seeded.map((r) => [r.code, r]));

    expect(byCode.owner.isEditable).toBe(false);
    expect(byCode.owner.workLevel).toBe("business");
    expect(byCode.admin.isEditable).toBe(true);
    expect(byCode.admin.workLevel).toBe("business");
    expect(byCode.manager.workLevel).toBe("business");
    expect(byCode.accountant.workLevel).toBe("business");
    expect(byCode.inventory_manager.workLevel).toBe("business");
    expect(byCode.pharmacist.workLevel).toBe("store");
    expect(byCode.cashier.workLevel).toBe("store");
    expect(byCode.salesman.workLevel).toBe("store");
    expect(byCode.staff.workLevel).toBe("store");
    expect(byCode.cashier.workModes).toBeUndefined();
    expect(createSpy).toHaveBeenCalledTimes(9);
  });

  test("Role model pre-validate hook normalizes legacy workLevel and strips work-mode keys", async () => {
    const doc = new Role({
      workspaceId: "660000000000000000000001",
      name: "Branch Operator",
      code: "branch_operator",
      workLevel: "branch",
      permissions: [PERMISSIONS.SALE_CREATE, "work-mode:operation"],
    });

    await expect(doc.validate()).resolves.toBeUndefined();
    expect(doc.workLevel).toBe("store");
    expect(doc.permissions).toContain(PERMISSIONS.WORK_LEVEL_STORE);
    expect(doc.permissions).not.toContain("work-mode:operation");
  });
});

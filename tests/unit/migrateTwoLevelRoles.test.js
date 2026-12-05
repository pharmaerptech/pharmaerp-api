import { jest } from "@jest/globals";
import { runMigration } from "../../src/scripts/migrate-two-level-business-store.js";
import { SYSTEM_ROLES } from "../../src/modules/core/access-control/constants/role.constant.js";
import { PERMISSIONS } from "../../src/modules/core/access-control/constants/permission.constant.js";

const buildMockQuery = (docs) => ({
  select() {
    return this;
  },
  lean: async () => docs,
});

describe("migrate-two-level-business-store", () => {
  test("converts workspace/company -> business, branch -> store, unsets workModes, strips work-mode:* and seeds counter dashboard:view", async () => {
    const workspaces = [
      { _id: "ws-1", name: "Apollo Pharmacy", ownerId: "owner-1" },
    ];

    const existingRoles = [
      {
        _id: "role-owner",
        workspaceId: "ws-1",
        code: SYSTEM_ROLES.OWNER,
        workLevel: "workspace",
        workModes: ["view", "operation"],
        permissions: ["*", "work-mode:view", "work-mode:operation", "work-level:workspace"],
        isSystem: true,
        isEditable: false,
      },
      {
        _id: "role-admin",
        workspaceId: "ws-1",
        code: SYSTEM_ROLES.ADMIN,
        workLevel: "company",
        workModes: ["view", "operation"],
        permissions: [
          PERMISSIONS.COMPANY_VIEW,
          "work-level:company",
          "work-mode:operation",
        ],
        isSystem: true,
        isEditable: true,
      },
      {
        _id: "role-cashier",
        workspaceId: "ws-1",
        code: SYSTEM_ROLES.CASHIER,
        workLevel: "branch",
        workModes: ["operation"],
        permissions: [
          PERMISSIONS.SALE_CREATE,
          "work-level:branch",
          "work-mode:operation",
        ],
        isSystem: true,
        isEditable: true,
      },
      {
        _id: "role-custom",
        workspaceId: "ws-1",
        code: "senior_cashier",
        workLevel: "branch",
        workModes: ["view"],
        permissions: [
          PERMISSIONS.SALE_VIEW,
          "work-level:branch",
          "work-mode:view",
        ],
        isSystem: false,
        isEditable: true,
      },
    ];

    const created = [];
    const updated = [];

    const WorkspaceModel = {
      find: jest.fn(() => buildMockQuery(workspaces)),
    };

    const RoleModel = {
      find: jest.fn(() => buildMockQuery(existingRoles)),
      create: jest.fn(async (doc) => {
        created.push(doc);
        return doc;
      }),
      updateOne: jest.fn(async (filter, update) => {
        updated.push({ filter, update });
        return { modifiedCount: 1 };
      }),
      countDocuments: jest.fn(async () => 0),
    };

    const result = await runMigration({
      dryRun: false,
      WorkspaceModel,
      RoleModel,
    });

    // 7 remaining system roles seeded (9 total - owner, admin, cashier already present)
    expect(created).toHaveLength(6);
    expect(result.totalSeeded).toBe(6);
    expect(result.incompleteCount).toBe(0);

    for (const c of created) {
      expect(["business", "store"]).toContain(c.workLevel);
      expect(c.workModes).toBeUndefined();
      expect(c.permissions.some((p) => p.startsWith("work-mode:"))).toBe(false);
    }

    const byId = Object.fromEntries(
      updated.map((u) => [u.filter._id, u.update]),
    );

    // Owner: workspace -> business
    expect(byId["role-owner"].$set.workLevel).toBe("business");
    expect(byId["role-owner"].$unset).toEqual({ workModes: "" });
    expect(byId["role-owner"].$set.permissions).toContain("work-level:business");
    expect(byId["role-owner"].$set.permissions).toContain(PERMISSIONS.DASHBOARD_VIEW);
    expect(byId["role-owner"].$set.permissions).toContain(PERMISSIONS.SALE_CREATE);
    expect(
      byId["role-owner"].$set.permissions.some((p) => p.startsWith("work-mode:")),
    ).toBe(false);

    // Admin: company -> business
    expect(byId["role-admin"].$set.workLevel).toBe("business");
    expect(byId["role-admin"].$set.permissions).toContain("work-level:business");
    expect(byId["role-admin"].$set.permissions).not.toContain("work-level:company");
    expect(byId["role-admin"].$set.permissions).not.toContain("work-mode:operation");

    // Cashier: branch -> store + gets dashboard:view
    expect(byId["role-cashier"].$set.workLevel).toBe("store");
    expect(byId["role-cashier"].$set.permissions).toContain("work-level:store");
    expect(byId["role-cashier"].$set.permissions).toContain(PERMISSIONS.DASHBOARD_VIEW);
    expect(byId["role-cashier"].$set.permissions).not.toContain("work-level:branch");
    expect(byId["role-cashier"].$set.permissions).not.toContain("work-mode:operation");

    // Custom role: branch -> store
    expect(byId["role-custom"].$set.workLevel).toBe("store");
    expect(byId["role-custom"].$set.permissions).toContain("work-level:store");
    expect(byId["role-custom"].$set.permissions).not.toContain("work-mode:view");
    expect(byId["role-custom"].$unset).toEqual({ workModes: "" });
  });

  test("dryRun leaves DB untouched while reporting seeded/updated counts", async () => {
    const WorkspaceModel = {
      find: jest.fn(() =>
        buildMockQuery([{ _id: "ws-1", name: "DryRun WS", ownerId: "u-1" }]),
      ),
    };
    const RoleModel = {
      find: jest.fn(() =>
        buildMockQuery([
          {
            _id: "r-1",
            workspaceId: "ws-1",
            code: SYSTEM_ROLES.MANAGER,
            workLevel: "company",
            workModes: ["operation"],
            permissions: ["work-mode:operation"],
            isSystem: true,
            isEditable: true,
          },
        ]),
      ),
      create: jest.fn(),
      updateOne: jest.fn(),
      countDocuments: jest.fn(),
    };

    const result = await runMigration({
      dryRun: true,
      WorkspaceModel,
      RoleModel,
    });

    expect(result.dryRun).toBe(true);
    expect(result.totalSeeded).toBe(8);
    expect(result.totalUpdated).toBe(1);
    expect(RoleModel.create).not.toHaveBeenCalled();
    expect(RoleModel.updateOne).not.toHaveBeenCalled();
    expect(RoleModel.countDocuments).not.toHaveBeenCalled();
  });
});

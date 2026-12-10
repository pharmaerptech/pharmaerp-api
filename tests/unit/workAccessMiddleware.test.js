// tests/unit/workAccessMiddleware.test.js

import { jest } from "@jest/globals";

import workAccessMiddleware, {
  requireWorkAccess,
  requireMethodPermission,
} from "../../src/middlewares/workAccess.middleware.js";
import workspaceRepository from "../../src/modules/organization/workspaces/repositories/workspace.repository.js";
import memberAccessRepository from "../../src/modules/core/access-control/repositories/memberAccess.repository.js";
import {
  ROLE_STATUS,
  SYSTEM_ROLES,
} from "../../src/modules/core/access-control/constants/role.constant.js";
import { PERMISSIONS } from "../../src/modules/core/access-control/constants/permission.constant.js";
import { WORKSPACE_MEMBER_STATUS } from "../../src/modules/organization/workspaces/constants/workspace.constant.js";

const mockNext = () => jest.fn();

const createReq = ({
  method = "GET",
  headers = {},
  workspaceId = "ws1",
  userId = "user1",
} = {}) => ({
  method,
  headers,
  workspaceId,
  user: { _id: userId },
  params: {},
  query: {},
  body: {},
});

const mockMemberWithRole = ({
  isOwner = false,
  code = SYSTEM_ROLES.STAFF,
  workLevel = "store",
  permissions = [PERMISSIONS.DASHBOARD_VIEW],
} = {}) => {
  jest.spyOn(workspaceRepository, "findWorkspaceMember").mockResolvedValue({
    _id: "mem1",
    workspaceId: "ws1",
    userId: "user1",
    status: WORKSPACE_MEMBER_STATUS.ACTIVE,
    isOwner,
    roleId: {
      _id: "role1",
      code,
      status: ROLE_STATUS.ACTIVE,
      workLevel,
      permissions,
    },
  });
};

describe("workAccess.middleware (2-level Business & Store + method RBAC)", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("Owner bypasses work level and permission restrictions", async () => {
    mockMemberWithRole({ isOwner: true, code: SYSTEM_ROLES.OWNER });
    const req = createReq({
      method: "POST",
      headers: { "x-work-level": "business" },
    });
    const next = mockNext();

    await requireWorkAccess({ minLevel: "business" })(req, {}, next);

    expect(next).toHaveBeenCalledWith();
    expect(req.workAccess.isOwner).toBe(true);
    expect(req.workAccess.allowedWorkLevels).toEqual(["business", "store"]);
  });

  test("store-only role is allowed at store regardless of read/write and blocked at business", async () => {
    mockMemberWithRole({
      code: SYSTEM_ROLES.CASHIER,
      workLevel: "store",
      permissions: [
        PERMISSIONS.WORK_LEVEL_STORE,
        PERMISSIONS.DASHBOARD_VIEW,
        PERMISSIONS.BILL_CREATE,
      ],
    });
    jest
      .spyOn(memberAccessRepository, "findMemberAccessByUserAndWorkspace")
      .mockResolvedValue(null);

    const nextGet = mockNext();
    await requireWorkAccess({ minLevel: "store" })(
      createReq({ method: "GET", headers: { "x-work-level": "store" } }),
      {},
      nextGet,
    );
    expect(nextGet).toHaveBeenCalledWith();

    const nextBizErr = mockNext();
    await requireWorkAccess({ minLevel: "business" })(
      createReq({ method: "GET", headers: { "x-work-level": "store" } }),
      {},
      nextBizErr,
    );
    expect(nextBizErr.mock.calls[0][0]).toMatchObject({
      statusCode: 403,
      code: "WORK_LEVEL_DENIED",
    });
  });

  test("legacy headers (workspace/company -> business, branch -> store) normalize cleanly", async () => {
    mockMemberWithRole({
      code: SYSTEM_ROLES.ADMIN,
      workLevel: "business",
      permissions: [PERMISSIONS.WORK_LEVEL_BUSINESS],
    });

    const req = createReq({
      method: "GET",
      headers: { "x-work-level": "company" },
    });
    const next = mockNext();

    await requireWorkAccess({ minLevel: "business", strictActiveLevel: true })(
      req,
      {},
      next,
    );
    expect(next).toHaveBeenCalledWith();
    expect(req.workLevel).toBe("business");
  });

  test("requireMethodPermission enforces level AND HTTP-method RBAC permissions", async () => {
    mockMemberWithRole({
      code: SYSTEM_ROLES.STAFF,
      workLevel: "store",
      permissions: [PERMISSIONS.WORK_LEVEL_STORE, PERMISSIONS.BILL_VIEW],
    });
    jest
      .spyOn(memberAccessRepository, "findMemberAccessByUserAndWorkspace")
      .mockResolvedValue(null);

    const guard = requireMethodPermission({
      minLevel: "store",
      view: [PERMISSIONS.BILL_VIEW, PERMISSIONS.SALE_VIEW],
      create: [PERMISSIONS.BILL_CREATE, PERMISSIONS.SALE_CREATE],
    });

    const nextRead = mockNext();
    await guard(
      createReq({ method: "GET", headers: { "x-work-level": "store" } }),
      {},
      nextRead,
    );
    expect(nextRead).toHaveBeenCalledWith();

    const nextWrite = mockNext();
    await guard(
      createReq({ method: "POST", headers: { "x-work-level": "store" } }),
      {},
      nextWrite,
    );
    expect(nextWrite.mock.calls[0][0]).toMatchObject({
      statusCode: 403,
    });
  });

  test("allowBootDiscovery attaches workAccess without rejecting stale headers on boot", async () => {
    mockMemberWithRole({
      code: SYSTEM_ROLES.STAFF,
      workLevel: "store",
      permissions: [PERMISSIONS.WORK_LEVEL_STORE],
    });

    const req = createReq({
      method: "GET",
      headers: { "x-work-level": "business" },
    });
    const next = mockNext();

    await workAccessMiddleware({ allowBootDiscovery: true })(req, {}, next);
    expect(next).toHaveBeenCalledWith();
    expect(req.workAccess.highestWorkLevel).toBe("store");
  });
});

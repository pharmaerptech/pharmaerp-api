import { Router } from "express";
import authMiddleware from "../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../middlewares/companyContext.middleware.js";
import { requireWorkAccess } from "../../../middlewares/workAccess.middleware.js";
import permissionMiddleware from "../../../middlewares/permission.middleware.js";
import validate from "../../../middlewares/validate.middleware.js";
import { PERMISSIONS } from "../../core/access-control/constants/permission.constant.js";

import {
  getLinkableUsers,
  createEmployee,
  listEmployees,
  getEmployeeById,
  updateEmployee,
  updateEmployeeStatus,
  deleteEmployee,
  getEmployeeLedger,
  getEmployeeOutstanding,
  recalculateEmployeeLedger,
} from "../controllers/employee.controller.js";

import {
  createEmployeeSchema,
  updateEmployeeSchema,
  listEmployeesQuerySchema,
  linkableUsersQuerySchema,
  employeeIdParamSchema,
  updateEmployeeStatusSchema,
  getEmployeeLedgerQuerySchema,
} from "../validations/employee.validation.js";

const router = Router();

router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);

// Static route BEFORE /:employeeId
router.get(
  "/linkable-users",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware([
    PERMISSIONS.EMPLOYEE_VIEW,
    PERMISSIONS.EMPLOYEE_CREATE,
    PERMISSIONS.EMPLOYEE_UPDATE,
  ]),
  validate(linkableUsersQuerySchema, "query"),
  getLinkableUsers
);

router.get(
  "/",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware([
    PERMISSIONS.EMPLOYEE_VIEW,
    PERMISSIONS.EMPLOYEE_CREATE,
    PERMISSIONS.EMPLOYEE_UPDATE,
    PERMISSIONS.SALARY_VIEW,
    PERMISSIONS.SALARY_CREATE,
  ]),
  validate(listEmployeesQuerySchema, "query"),
  listEmployees
);

router.post(
  "/",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware([PERMISSIONS.EMPLOYEE_CREATE]),
  validate(createEmployeeSchema, "body"),
  createEmployee
);

router.get(
  "/:employeeId",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware([
    PERMISSIONS.EMPLOYEE_VIEW,
    PERMISSIONS.EMPLOYEE_UPDATE,
    PERMISSIONS.SALARY_VIEW,
    PERMISSIONS.SALARY_CREATE,
  ]),
  validate(employeeIdParamSchema, "params"),
  getEmployeeById
);

router.patch(
  "/:employeeId",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware([PERMISSIONS.EMPLOYEE_UPDATE]),
  validate(employeeIdParamSchema, "params"),
  validate(updateEmployeeSchema, "body"),
  updateEmployee
);

router.patch(
  "/:employeeId/status",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware([PERMISSIONS.EMPLOYEE_UPDATE]),
  validate(employeeIdParamSchema, "params"),
  validate(updateEmployeeStatusSchema, "body"),
  updateEmployeeStatus
);

router.get(
  "/:employeeId/ledger",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware([
    PERMISSIONS.EMPLOYEE_VIEW,
    PERMISSIONS.EMPLOYEE_UPDATE,
    PERMISSIONS.SALARY_VIEW,
    PERMISSIONS.SALARY_CREATE,
  ]),
  validate(employeeIdParamSchema, "params"),
  validate(getEmployeeLedgerQuerySchema, "query"),
  getEmployeeLedger
);

router.get(
  "/:employeeId/outstanding",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware([
    PERMISSIONS.EMPLOYEE_VIEW,
    PERMISSIONS.EMPLOYEE_UPDATE,
    PERMISSIONS.SALARY_VIEW,
    PERMISSIONS.SALARY_CREATE,
  ]),
  validate(employeeIdParamSchema, "params"),
  getEmployeeOutstanding
);

router.post(
  "/:employeeId/ledger/recalculate",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware([
    PERMISSIONS.EMPLOYEE_UPDATE,
    PERMISSIONS.SALARY_CREATE,
  ]),
  validate(employeeIdParamSchema, "params"),
  recalculateEmployeeLedger
);

router.delete(
  "/:employeeId",
  requireWorkAccess({ minLevel: "business" }),
  permissionMiddleware([PERMISSIONS.EMPLOYEE_DELETE]),
  validate(employeeIdParamSchema, "params"),
  deleteEmployee
);

export default router;

import { Router } from "express";
import authMiddleware from "../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../../middlewares/companyContext.middleware.js";
import { requireWorkAccess } from "../../../../middlewares/workAccess.middleware.js";
import permissionMiddleware from "../../../../middlewares/permission.middleware.js";
import validate from "../../../../middlewares/validate.middleware.js";
import { PERMISSIONS } from "../../../core/access-control/constants/permission.constant.js";
import { cancelExpenseSchema } from "../../expenses/validations/expense.validation.js";
import {
  createSalarySchema,
  listSalariesQuerySchema,
  salaryIdParamSchema,
} from "../validations/salary.validation.js";
import {
  listSalaries,
  recordSalary,
  getSalaryById,
  cancelSalary,
} from "../controllers/salary.controller.js";

const router = Router();

router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);

router.get(
  "/",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware([PERMISSIONS.SALARY_VIEW, PERMISSIONS.SALARY_CREATE]),
  validate(listSalariesQuerySchema, "query"),
  listSalaries
);

router.post(
  "/",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware([PERMISSIONS.SALARY_CREATE]),
  validate(createSalarySchema, "body"),
  recordSalary
);

router.get(
  "/:salaryId",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware([PERMISSIONS.SALARY_VIEW, PERMISSIONS.SALARY_CREATE]),
  validate(salaryIdParamSchema, "params"),
  getSalaryById
);

router.post(
  "/:salaryId/cancel",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware([PERMISSIONS.SALARY_DELETE, PERMISSIONS.SALARY_UPDATE]),
  validate(salaryIdParamSchema, "params"),
  validate(cancelExpenseSchema, "body"),
  cancelSalary
);

export default router;

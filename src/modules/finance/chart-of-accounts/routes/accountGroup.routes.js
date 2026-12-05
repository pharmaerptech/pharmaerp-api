import { Router } from "express";

import authMiddleware from "../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../../middlewares/companyContext.middleware.js";
import { requireMethodPermission } from "../../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../../core/access-control/constants/permission.constant.js";
import validate from "../../../../middlewares/validate.middleware.js";

import {
  createAccountGroup,
  getAccountGroups,
  getAccountGroupById,
  updateAccountGroup,
  deleteAccountGroup,
} from "../controllers/accountGroup.controller.js";

import {
  createAccountGroupSchema,
  updateAccountGroupSchema,
  accountGroupIdParamSchema,
  getAccountGroupsQuerySchema,
} from "../validations/accountGroup.validation.js";

const router = Router();

// Middleware chain for all account group endpoints
router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);
router.use(
  requireMethodPermission({
    minLevel: "business",
    view: PERMISSIONS.ACCOUNT_GROUP_VIEW,
    create: PERMISSIONS.ACCOUNT_GROUP_CREATE,
    update: PERMISSIONS.ACCOUNT_GROUP_UPDATE,
    delete: PERMISSIONS.ACCOUNT_GROUP_DELETE,
  }),
);

// CRUD
router.post("/", validate(createAccountGroupSchema), createAccountGroup);
router.get(
  "/",
  validate(getAccountGroupsQuerySchema, "query"),
  getAccountGroups,
);
router.get(
  "/:accountGroupId",
  validate(accountGroupIdParamSchema, "params"),
  getAccountGroupById,
);
router.patch(
  "/:accountGroupId",
  validate(accountGroupIdParamSchema, "params"),
  validate(updateAccountGroupSchema),
  updateAccountGroup,
);
router.delete(
  "/:accountGroupId",
  validate(accountGroupIdParamSchema, "params"),
  deleteAccountGroup,
);

export default router;

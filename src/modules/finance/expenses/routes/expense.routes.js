import { Router } from "express";
import authMiddleware from "../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../../middlewares/companyContext.middleware.js";
import { requireWorkAccess } from "../../../../middlewares/workAccess.middleware.js";
import permissionMiddleware from "../../../../middlewares/permission.middleware.js";
import validate from "../../../../middlewares/validate.middleware.js";
import { PERMISSIONS } from "../../../core/access-control/constants/permission.constant.js";

import {
  getPaymentSources,
  getCategories,
  createCategory,
  updateCategory,
  deleteCategory,
  getExpenseLedger,
  listExpenses,
  createExpense,
  getExpenseById,
  updateExpense,
  postExpense,
  payExpense,
  cancelExpense,
  deleteDraftExpense,
} from "../controllers/expense.controller.js";

import {
  expenseIdParamSchema,
  categoryIdParamSchema,
  createExpenseCategorySchema,
  updateExpenseCategorySchema,
  listCategoriesQuerySchema,
  createExpenseSchema,
  updateExpenseSchema,
  postExpenseSchema,
  payExpenseSchema,
  cancelExpenseSchema,
  listExpensesQuerySchema,
  expenseLedgerQuerySchema,
} from "../validations/expense.validation.js";

const router = Router();

// Base auth & tenant context
router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);

// ─────────────────────────────────────────────────────────────────────────────
// STATIC ROUTES (must be registered BEFORE /:expenseId)
// ─────────────────────────────────────────────────────────────────────────────

// Read-only payment sources (Store + Business): masked Bank Accounts + Store Cash Counter status
router.get(
  "/payment-sources",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware([
    PERMISSIONS.EXPENSE_VIEW,
    PERMISSIONS.EXPENSE_CREATE,
    PERMISSIONS.EXPENSE_UPDATE,
  ]),
  getPaymentSources
);

// Categories (reads open to Store + Business; mutations restricted to Business HQ)
router.get(
  "/categories",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware([PERMISSIONS.EXPENSE_VIEW, PERMISSIONS.EXPENSE_CREATE]),
  validate(listCategoriesQuerySchema, "query"),
  getCategories
);

router.post(
  "/categories",
  requireWorkAccess({ minLevel: "business" }),
  permissionMiddleware(PERMISSIONS.EXPENSE_CREATE),
  validate(createExpenseCategorySchema),
  createCategory
);

router.patch(
  "/categories/:categoryId",
  requireWorkAccess({ minLevel: "business" }),
  permissionMiddleware(PERMISSIONS.EXPENSE_UPDATE),
  validate(categoryIdParamSchema, "params"),
  validate(updateExpenseCategorySchema),
  updateCategory
);

router.delete(
  "/categories/:categoryId",
  requireWorkAccess({ minLevel: "business" }),
  permissionMiddleware(PERMISSIONS.EXPENSE_DELETE),
  validate(categoryIdParamSchema, "params"),
  deleteCategory
);

// Expense Ledger view (operating EXPENSE accounts only — excludes COGS/PURCHASE)
router.get(
  "/ledger",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware(PERMISSIONS.EXPENSE_VIEW),
  validate(expenseLedgerQuerySchema, "query"),
  getExpenseLedger
);

// List & create expenses (Store + Business)
router.get(
  "/",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware(PERMISSIONS.EXPENSE_VIEW),
  validate(listExpensesQuerySchema, "query"),
  listExpenses
);

router.post(
  "/",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware(PERMISSIONS.EXPENSE_CREATE),
  validate(createExpenseSchema),
  createExpense
);

// ─────────────────────────────────────────────────────────────────────────────
// DYNAMIC EXPENSE ROUTES
// ─────────────────────────────────────────────────────────────────────────────
router.get(
  "/:expenseId",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware(PERMISSIONS.EXPENSE_VIEW),
  validate(expenseIdParamSchema, "params"),
  getExpenseById
);

router.patch(
  "/:expenseId",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware(PERMISSIONS.EXPENSE_UPDATE),
  validate(expenseIdParamSchema, "params"),
  validate(updateExpenseSchema),
  updateExpense
);

router.post(
  "/:expenseId/post",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware([PERMISSIONS.EXPENSE_UPDATE, PERMISSIONS.EXPENSE_CREATE]),
  validate(expenseIdParamSchema, "params"),
  validate(postExpenseSchema),
  postExpense
);

router.post(
  "/:expenseId/pay",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware([PERMISSIONS.EXPENSE_UPDATE, PERMISSIONS.EXPENSE_CREATE]),
  validate(expenseIdParamSchema, "params"),
  validate(payExpenseSchema),
  payExpense
);

router.post(
  "/:expenseId/cancel",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware([PERMISSIONS.EXPENSE_UPDATE, PERMISSIONS.EXPENSE_DELETE]),
  validate(expenseIdParamSchema, "params"),
  validate(cancelExpenseSchema),
  cancelExpense
);

router.delete(
  "/:expenseId",
  requireWorkAccess({ minLevel: "store" }),
  permissionMiddleware(PERMISSIONS.EXPENSE_DELETE),
  validate(expenseIdParamSchema, "params"),
  deleteDraftExpense
);

export default router;

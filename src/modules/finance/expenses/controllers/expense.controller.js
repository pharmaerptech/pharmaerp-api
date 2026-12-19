import asyncHandler from "../../../../utils/asyncHandler.js";
import ApiResponse from "../../../../utils/ApiResponse.js";
import { PERMISSIONS } from "../../../core/access-control/constants/permission.constant.js";
import expenseService from "../services/expense.service.js";
import expenseCategoryService from "../services/expenseCategory.service.js";
import expensePaymentSourceService from "../services/expensePaymentSource.service.js";

const normalizeId = (value) => {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  if (!trimmed || trimmed === "all" || trimmed === "undefined" || trimmed === "null") {
    return null;
  }
  return trimmed;
};

const getRequestContext = (req) => {
  const workLevel = String(req.workLevel || req.headers?.["x-work-level"] || "business")
    .trim()
    .toLowerCase();
  const isStoreLevel = workLevel === "store";
  const isBusinessLevel = !isStoreLevel;

  // For store-level requests, prefer the active branch header/context over arbitrary query params
  const rawBranchId = isStoreLevel
    ? req.headers?.["x-branch-id"] || req.branchId || req.query?.branchId || req.body?.branchId
    : req.query?.branchId !== undefined
      ? req.query.branchId
      : req.body?.branchId !== undefined
        ? req.body.branchId
        : req.headers?.["x-branch-id"] || req.branchId;

  const branchId = normalizeId(rawBranchId);
  const perms = req.permissions || req.workspaceMember?.roleId?.permissions || [];
  const isOwner = Boolean(req.workspaceMember?.isOwner);
  const hasPerm = (perm) => isOwner || perms.includes("*") || perms.includes(perm);

  return {
    workLevel,
    isStoreLevel,
    isBusinessLevel,
    branchId,
    canViewBankBalance:
      isBusinessLevel ||
      hasPerm(PERMISSIONS.BANK_ACCOUNT_VIEW) ||
      hasPerm(PERMISSIONS.EXPENSE_CREATE),
  };
};

// ─────────────────────────────────────────────────────────────────────────────
// PAYMENT SOURCES (Masked Bank Accounts + Store Cash Counter Session State)
// ─────────────────────────────────────────────────────────────────────────────
export const getPaymentSources = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const result = await expensePaymentSourceService.getPaymentSources(
    req.workspaceId,
    req.companyId,
    {
      branchId: ctx.branchId,
      isBusinessLevel: ctx.isBusinessLevel,
      canViewBankBalance: ctx.canViewBankBalance,
    }
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Expense payment sources fetched successfully", result));
});

// ─────────────────────────────────────────────────────────────────────────────
// EXPENSE CATEGORIES
// ─────────────────────────────────────────────────────────────────────────────
export const getCategories = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const result = await expenseCategoryService.getCategories(
    req.workspaceId,
    req.companyId,
    req.user._id,
    { ...req.query, branchId: ctx.branchId || req.query.branchId },
    { isStoreLevel: ctx.isStoreLevel }
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Expense categories fetched successfully", result));
});

export const createCategory = asyncHandler(async (req, res) => {
  const category = await expenseCategoryService.createCategory(
    req.workspaceId,
    req.companyId,
    req.user._id,
    req.body
  );
  return res
    .status(201)
    .json(new ApiResponse(201, "Expense category created successfully", category));
});

export const updateCategory = asyncHandler(async (req, res) => {
  const category = await expenseCategoryService.updateCategory(
    req.params.categoryId,
    req.workspaceId,
    req.companyId,
    req.user._id,
    req.body
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Expense category updated successfully", category));
});

export const deleteCategory = asyncHandler(async (req, res) => {
  const result = await expenseCategoryService.deleteCategory(
    req.params.categoryId,
    req.workspaceId,
    req.companyId,
    req.user._id
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Expense category deleted successfully", result));
});

// ─────────────────────────────────────────────────────────────────────────────
// EXPENSE LEDGER (Authoritative General Ledger for Operating EXPENSE Accounts)
// ─────────────────────────────────────────────────────────────────────────────
export const getExpenseLedger = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const result = await expenseService.getExpenseLedger(
    req.workspaceId,
    req.companyId,
    { ...req.query, branchId: ctx.branchId || undefined },
    { branchId: ctx.branchId, isStoreLevel: ctx.isStoreLevel }
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Expense ledger fetched successfully", result));
});

// ─────────────────────────────────────────────────────────────────────────────
// EXPENSES CRUD, POST, PAY, CANCEL
// ─────────────────────────────────────────────────────────────────────────────
export const listExpenses = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const result = await expenseService.listExpenses(
    req.workspaceId,
    req.companyId,
    { ...req.query, branchId: ctx.branchId || undefined },
    { branchId: ctx.branchId, isStoreLevel: ctx.isStoreLevel }
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Expenses fetched successfully", result));
});

export const createExpense = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const expense = await expenseService.createExpense(
    req.workspaceId,
    req.companyId,
    req.user,
    req.body,
    { branchId: ctx.branchId, isStoreLevel: ctx.isStoreLevel }
  );
  return res
    .status(201)
    .json(new ApiResponse(201, "Expense recorded successfully", expense));
});

export const getExpenseById = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const expense = await expenseService.getExpenseById(
    req.params.expenseId,
    req.workspaceId,
    req.companyId,
    { branchId: ctx.branchId, isStoreLevel: ctx.isStoreLevel }
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Expense fetched successfully", expense));
});

export const updateExpense = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const expense = await expenseService.updateExpense(
    req.params.expenseId,
    req.workspaceId,
    req.companyId,
    req.user,
    req.body,
    { branchId: ctx.branchId, isStoreLevel: ctx.isStoreLevel }
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Expense updated successfully", expense));
});

export const postExpense = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const expense = await expenseService.postDraftExpense(
    req.params.expenseId,
    req.workspaceId,
    req.companyId,
    req.user,
    req.body,
    { branchId: ctx.branchId, isStoreLevel: ctx.isStoreLevel }
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Expense posted successfully", expense));
});

export const payExpense = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const expense = await expenseService.payExpense(
    req.params.expenseId,
    req.workspaceId,
    req.companyId,
    req.user,
    req.body,
    { branchId: ctx.branchId, isStoreLevel: ctx.isStoreLevel }
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Expense payment recorded successfully", expense));
});

export const cancelExpense = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const expense = await expenseService.cancelExpense(
    req.params.expenseId,
    req.workspaceId,
    req.companyId,
    req.user,
    req.body.reason,
    { branchId: ctx.branchId, isStoreLevel: ctx.isStoreLevel }
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Expense cancelled and reversed successfully", expense));
});

export const deleteDraftExpense = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const result = await expenseService.deleteDraftExpense(
    req.params.expenseId,
    req.workspaceId,
    req.companyId,
    req.user,
    { branchId: ctx.branchId, isStoreLevel: ctx.isStoreLevel }
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Draft expense deleted successfully", result));
});

import asyncHandler from "../../../utils/asyncHandler.js";
import ApiResponse from "../../../utils/ApiResponse.js";
import { PERMISSIONS } from "../../core/access-control/constants/permission.constant.js";
import employeeService from "../services/employee.service.js";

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

  // Store-level requests must bind strictly to active branch context (header / middleware)
  const rawBranchId = isStoreLevel
    ? req.branchId || req.headers?.["x-branch-id"]
    : req.query?.branchId !== undefined
      ? req.query.branchId
      : req.body?.branchId !== undefined
        ? req.body.branchId
        : req.headers?.["x-branch-id"] || req.branchId;

  const perms = req.permissions || req.workspaceMember?.roleId?.permissions || [];
  const isOwner = Boolean(req.workspaceMember?.isOwner);
  const hasPerm = (perm) => isOwner || perms.includes("*") || perms.includes(perm);

  return {
    workLevel,
    isStoreLevel,
    isBusinessLevel,
    userId: req.user?._id || null,
    branchId: normalizeId(rawBranchId),
    canViewSensitivePayout:
      isBusinessLevel ||
      hasPerm(PERMISSIONS.BANK_ACCOUNT_VIEW) ||
      hasPerm(PERMISSIONS.SALARY_UPDATE),
  };
};

export const getLinkableUsers = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const users = await employeeService.getLinkableUsers(
    req.workspaceId,
    req.companyId,
    req.query,
    ctx
  );

  return res
    .status(200)
    .json(new ApiResponse(200, "Linkable ERP users fetched successfully", users));
});

export const createEmployee = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const employee = await employeeService.createEmployee(
    req.workspaceId,
    req.companyId,
    req.user._id,
    req.body,
    ctx
  );

  return res
    .status(201)
    .json(new ApiResponse(201, "Employee created successfully", employee));
});

export const listEmployees = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const result = await employeeService.listEmployees(
    req.workspaceId,
    req.companyId,
    req.query,
    ctx
  );

  return res
    .status(200)
    .json(new ApiResponse(200, "Employees fetched successfully", result));
});

export const getEmployeeById = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const employee = await employeeService.getEmployeeById(
    req.params.employeeId,
    req.workspaceId,
    req.companyId,
    ctx
  );

  return res
    .status(200)
    .json(new ApiResponse(200, "Employee fetched successfully", employee));
});

export const updateEmployee = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const employee = await employeeService.updateEmployee(
    req.params.employeeId,
    req.workspaceId,
    req.companyId,
    req.user._id,
    req.body,
    ctx
  );

  return res
    .status(200)
    .json(new ApiResponse(200, "Employee updated successfully", employee));
});

export const updateEmployeeStatus = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const employee = await employeeService.updateEmployeeStatus(
    req.params.employeeId,
    req.workspaceId,
    req.companyId,
    req.user._id,
    req.body,
    ctx
  );

  return res
    .status(200)
    .json(new ApiResponse(200, "Employee status updated successfully", employee));
});

export const deleteEmployee = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const result = await employeeService.deleteEmployee(
    req.params.employeeId,
    req.workspaceId,
    req.companyId,
    req.user._id,
    ctx
  );

  return res
    .status(200)
    .json(new ApiResponse(200, "Employee deleted successfully", result));
});

export const getEmployeeLedger = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const result = await employeeService.getEmployeeLedger(
    req.params.employeeId,
    req.workspaceId,
    req.companyId,
    req.query,
    ctx
  );

  return res
    .status(200)
    .json(new ApiResponse(200, "Employee ledger fetched successfully", result));
});

export const getEmployeeOutstanding = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const result = await employeeService.getEmployeeOutstanding(
    req.params.employeeId,
    req.workspaceId,
    req.companyId,
    ctx
  );

  return res
    .status(200)
    .json(new ApiResponse(200, "Employee outstanding balance fetched successfully", result));
});

export const recalculateEmployeeLedger = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const result = await employeeService.recalculateEmployeeLedger(
    req.params.employeeId,
    req.workspaceId,
    req.companyId,
    req.user._id,
    ctx
  );

  return res
    .status(200)
    .json(new ApiResponse(200, "Employee ledger recalculated successfully", result));
});

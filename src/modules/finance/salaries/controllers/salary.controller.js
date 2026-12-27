import asyncHandler from "../../../../utils/asyncHandler.js";
import ApiResponse from "../../../../utils/ApiResponse.js";
import salaryService from "../services/salary.service.js";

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

  const rawBranchId = isStoreLevel
    ? req.branchId || req.headers?.["x-branch-id"]
    : req.query?.branchId !== undefined
      ? req.query.branchId
      : req.body?.branchId !== undefined
        ? req.body.branchId
        : req.headers?.["x-branch-id"] || req.branchId;

  return {
    workLevel,
    isStoreLevel,
    isBusinessLevel,
    branchId: normalizeId(rawBranchId),
  };
};

export const listSalaries = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const result = await salaryService.listSalaries(
    req.workspaceId,
    req.companyId,
    req.query,
    ctx
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Salary records fetched successfully", result));
});

export const recordSalary = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const created = await salaryService.recordSalary(
    req.workspaceId,
    req.user,
    req.body,
    ctx
  );
  return res
    .status(201)
    .json(new ApiResponse(201, "Salary payment recorded successfully", created));
});

export const getSalaryById = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const result = await salaryService.getSalaryById(
    req.params.salaryId,
    req.workspaceId,
    req.companyId,
    ctx
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Salary voucher fetched successfully", result));
});

export const cancelSalary = asyncHandler(async (req, res) => {
  const ctx = getRequestContext(req);
  const result = await salaryService.cancelSalary(
    req.params.salaryId,
    req.workspaceId,
    req.companyId,
    req.user,
    req.body.reason,
    ctx
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Salary voucher cancelled and ledger entries reversed", result));
});

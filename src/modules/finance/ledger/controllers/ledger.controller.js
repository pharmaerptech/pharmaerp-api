import asyncHandler from "../../../../utils/asyncHandler.js";
import ApiResponse from "../../../../utils/ApiResponse.js";
import ledgerService from "../services/ledger.service.js";
import ledgerPyramidService from "../services/ledgerPyramid.service.js";

export const getLedger = asyncHandler(async (req, res) => {
  const result = await ledgerService.getLedger(
    req.workspaceId,
    req.companyId,
    req.query
  );

  return res
    .status(200)
    .json(new ApiResponse(200, "Ledger entries fetched successfully", result));
});

export const recalculateLedger = asyncHandler(async (req, res) => {
  const result = await ledgerService.recalculateLedger(
    req.body.accountId,
    req.companyId,
    req.workspaceId
  );

  return res
    .status(200)
    .json(new ApiResponse(200, "Ledger running balances recalculated successfully", result));
});

export const getPyramidTypes = asyncHandler(async (req, res) => {
  const result = await ledgerPyramidService.getPyramidTypes(
    req.workspaceId,
    req.companyId,
    req.query
  );

  return res
    .status(200)
    .json(new ApiResponse(200, "Account types summary fetched successfully", result));
});

export const getPyramidGroupsByNature = asyncHandler(async (req, res) => {
  const result = await ledgerPyramidService.getPyramidGroupsByNature(
    req.workspaceId,
    req.companyId,
    req.params.nature,
    req.query
  );

  return res
    .status(200)
    .json(new ApiResponse(200, "Account groups pyramid summary fetched successfully", result));
});

export const getPyramidGroupAccounts = asyncHandler(async (req, res) => {
  const result = await ledgerPyramidService.getPyramidGroupAccounts(
    req.workspaceId,
    req.companyId,
    req.params.accountGroupId,
    req.query
  );

  return res
    .status(200)
    .json(new ApiResponse(200, "Group accounts with balances fetched successfully", result));
});

export const getAllPyramidAccounts = asyncHandler(async (req, res) => {
  const result = await ledgerPyramidService.getAllAccountsDirectory(
    req.workspaceId,
    req.companyId,
    req.query
  );

  return res
    .status(200)
    .json(new ApiResponse(200, "All ledger accounts directory fetched successfully", result));
});

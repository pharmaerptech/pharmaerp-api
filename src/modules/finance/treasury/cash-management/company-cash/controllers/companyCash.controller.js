import asyncHandler from "../../../../../../utils/asyncHandler.js";
import ApiResponse from "../../../../../../utils/ApiResponse.js";
import companyCashService from "../services/companyCash.service.js";

export const getOverview = asyncHandler(async (req, res) => {
  const companyId = req.query.companyId || req.companyId;
  const data = await companyCashService.getCompanyCashOverview(req.workspaceId, companyId);
  return res.status(200).json(new ApiResponse(200, "Company cash overview fetched successfully", data));
});

export const initialize = asyncHandler(async (req, res) => {
  const data = await companyCashService.initializeCompanyCashWithOpeningBalance(
    req.workspaceId,
    req.companyId,
    req.user._id,
    req.body,
  );
  return res.status(201).json(new ApiResponse(201, "Company cash initialized successfully", data));
});

export const deposit = asyncHandler(async (req, res) => {
  const data = await companyCashService.depositToCompanyCash(
    req.workspaceId,
    req.companyId,
    req.user._id,
    req.body,
  );
  return res.status(201).json(new ApiResponse(201, "Cash deposited to Company Cash successfully", data));
});

export const withdraw = asyncHandler(async (req, res) => {
  const data = await companyCashService.withdrawFromCompanyCash(
    req.workspaceId,
    req.companyId,
    req.user._id,
    req.body,
  );
  return res.status(201).json(new ApiResponse(201, "Cash withdrawn from Company Cash successfully", data));
});

export const listTransactions = asyncHandler(async (req, res) => {
  const companyId = req.query.companyId || req.companyId;
  const data = await companyCashService.getCompanyCashTransactions(
    req.workspaceId,
    companyId,
    req.query,
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Company cash transactions fetched successfully", data));
});

export const getTransactionById = asyncHandler(async (req, res) => {
  const data = await companyCashService.getCompanyCashTransactionById(
    req.params.transactionId,
    req.workspaceId,
    req.companyId,
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Company cash transaction fetched successfully", data));
});

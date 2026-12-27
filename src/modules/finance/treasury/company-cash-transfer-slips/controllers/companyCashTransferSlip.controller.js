import asyncHandler from "../../../../../utils/asyncHandler.js";
import ApiResponse from "../../../../../utils/ApiResponse.js";
import companyCashTransferSlipService from "../services/companyCashTransferSlip.service.js";

const buildReqContext = (req) => ({
  workLevel: req.workLevel,
  branchId: req.branchId || req.headers["x-branch-id"] || null,
  userId: req.user?._id,
});

export const createSlip = asyncHandler(async (req, res) => {
  const slip = await companyCashTransferSlipService.createSlip(
    req.workspaceId,
    req.companyId,
    req.user._id,
    req.body,
    buildReqContext(req),
  );
  return res
    .status(201)
    .json(new ApiResponse(201, "Company Cash Transfer Slip created and cash moved to transit", slip));
});

export const listSlips = asyncHandler(async (req, res) => {
  const data = await companyCashTransferSlipService.getSlips(
    req.workspaceId,
    req.companyId,
    req.query,
    buildReqContext(req),
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Company Cash Transfer Slips fetched successfully", data));
});

export const getSlipById = asyncHandler(async (req, res) => {
  const slip = await companyCashTransferSlipService.getSlipById(
    req.params.slipId,
    req.companyId,
    req.workspaceId,
    buildReqContext(req),
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Company Cash Transfer Slip fetched successfully", slip));
});

export const confirmReceipt = asyncHandler(async (req, res) => {
  const slip = await companyCashTransferSlipService.confirmReceipt(
    req.params.slipId,
    req.workspaceId,
    req.companyId,
    req.user._id,
    req.body,
    buildReqContext(req),
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Receipt confirmed and cash added to Company Cash", slip));
});

export const rejectSlip = asyncHandler(async (req, res) => {
  const slip = await companyCashTransferSlipService.rejectSlip(
    req.params.slipId,
    req.workspaceId,
    req.companyId,
    req.user._id,
    req.body,
    buildReqContext(req),
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Transfer slip rejected and cash returned to branch reserve", slip));
});

export const cancelSlip = asyncHandler(async (req, res) => {
  const slip = await companyCashTransferSlipService.cancelSlip(
    req.params.slipId,
    req.workspaceId,
    req.companyId,
    req.user._id,
    req.body,
    buildReqContext(req),
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Transfer slip cancelled and cash returned to branch reserve", slip));
});

export const getCashInTransit = asyncHandler(async (req, res) => {
  const data = await companyCashTransferSlipService.getCashInTransit(
    req.workspaceId,
    req.companyId,
    req.query,
    buildReqContext(req),
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Company cash in transit fetched successfully", data));
});

export const getPendingOutgoing = asyncHandler(async (req, res) => {
  const data = await companyCashTransferSlipService.getPendingOutgoing(
    req.workspaceId,
    req.companyId,
    req.query,
    buildReqContext(req),
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Pending outgoing company cash transfers fetched", data));
});

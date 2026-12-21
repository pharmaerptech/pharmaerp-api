import asyncHandler from "../../../../utils/asyncHandler.js";
import ApiResponse from "../../../../utils/ApiResponse.js";
import supplierAuthService from "../services/supplierAuth.service.js";

export const login = asyncHandler(async (req, res) => {
  const result = await supplierAuthService.login(req.body);
  return res
    .status(200)
    .json(new ApiResponse(200, "Logged in to Supplier Panel", result));
});

export const getMe = asyncHandler(async (req, res) => {
  const result = await supplierAuthService.getMe(req.supplierUserId);
  return res
    .status(200)
    .json(new ApiResponse(200, "Supplier profile fetched", result));
});

export const changePassword = asyncHandler(async (req, res) => {
  const user = await supplierAuthService.changePassword(
    req.supplierUserId,
    req.body,
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Password updated successfully", user));
});

export const getConnections = asyncHandler(async (req, res) => {
  const connections = await supplierAuthService.getConnections(
    req.supplierUserId,
    req.query,
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Buyer connections fetched", connections));
});

export const respondToConnection = asyncHandler(async (req, res) => {
  const connection = await supplierAuthService.respondToConnection(
    req.supplierUserId,
    req.params.connectionId,
    req.body.action,
  );
  return res
    .status(200)
    .json(
      new ApiResponse(
        200,
        `Connection request ${connection.status.toLowerCase()}`,
        connection,
      ),
    );
});

export const updateConnection = asyncHandler(async (req, res) => {
  const connection = await supplierAuthService.updateConnection(
    req.supplierUserId,
    req.params.connectionId,
    req.body,
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Customer details updated", connection));
});


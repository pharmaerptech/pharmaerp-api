import ApiError from "../utils/ApiError.js";
import asyncHandler from "../utils/asyncHandler.js";
import { verifySupplierAccessToken } from "../utils/supplier/supplierJwt.js";
import supplierAuthRepository from "../apps/supplier/auth/repositories/supplierAuth.repository.js";
import {
  SUPPLIER_USER_STATUS,
  SUPPLIER_CONNECTION_STATUS,
} from "../apps/supplier/auth/constants/supplierAuth.constant.js";

const getTokenFromRequest = (req) => {
  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith("Bearer ")
  ) {
    return req.headers.authorization.split(" ")[1];
  }
  if (req.cookies?.supplier_access_token) {
    return req.cookies.supplier_access_token;
  }
  return null;
};

/**
 * Isolated auth guard for /api/v1/supplier/* endpoints.
 * Strictly enforces appScope = "supplier", blocks migrated PharmaERP suppliers,
 * and attaches only ACCEPTED buyer connections onto req.activeConnections.
 */
const supplierAuthMiddleware = asyncHandler(async (req, res, next) => {
  const token = getTokenFromRequest(req);
  if (!token) {
    throw new ApiError(401, "Supplier authentication token missing");
  }

  let decoded;
  try {
    decoded = verifySupplierAccessToken(token);
  } catch {
    throw new ApiError(401, "Invalid or expired supplier token");
  }

  if (!decoded?.supplierUserId) {
    throw new ApiError(401, "Invalid supplier token payload");
  }

  const supplierUser = await supplierAuthRepository.findUserById(
    decoded.supplierUserId,
  );

  if (!supplierUser) {
    throw new ApiError(401, "Supplier account not found");
  }

  if (
    supplierUser.isUsingPharmaErp ||
    supplierUser.status === SUPPLIER_USER_STATUS.DISABLED_ON_ERP_MIGRATION
  ) {
    throw new ApiError(
      403,
      "Your business has migrated to PharmaERP software. Supplier Panel services are disabled.",
    );
  }

  if (supplierUser.status !== SUPPLIER_USER_STATUS.ACTIVE) {
    throw new ApiError(403, "Supplier Panel account is suspended");
  }

  const acceptedConnections =
    await supplierAuthRepository.getConnectionsForUser(supplierUser._id, {
      status: SUPPLIER_CONNECTION_STATUS.ACCEPTED,
    });

  req.supplierUser = supplierUser;
  req.supplierUserId = String(supplierUser._id);
  req.activeConnections = acceptedConnections;
  req.supplierPartyIds = acceptedConnections.map((c) => String(c.supplierId));
  req.buyerCompanyIds = acceptedConnections.map((c) =>
    String(c.buyerCompanyId?._id || c.buyerCompanyId),
  );

  next();
});

export default supplierAuthMiddleware;


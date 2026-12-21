import ApiError from "../../../../utils/ApiError.js";
import env from "../../../../config/env.js";
import { hashPassword, comparePassword } from "../../../../utils/hash.js";
import {
  buildSupplierAuthPayload,
  generateSupplierAccessToken,
} from "../../../../utils/supplier/supplierJwt.js";
import supplierAuthRepository from "../repositories/supplierAuth.repository.js";
import SupplierSalesOrder from "../../orders/models/supplierOrder.model.js";
import {
  SUPPLIER_USER_STATUS,
  SUPPLIER_CONNECTION_STATUS,
  SUPPLIER_INVITE_ACTION,
} from "../constants/supplierAuth.constant.js";
import {
  toSupplierUserDto,
  toSupplierConnectionDto,
} from "../dtos/supplierUser.dto.js";

/**
 * Find an existing global SupplierUser matching the ERP Supplier record.
 * Match priority: exact GSTIN first, then email/mobile.
 * Throws 409 if GSTIN and email/mobile resolve to two different accounts.
 */
const resolveExistingSupplierUser = async ({ gstNumber, email, mobile }) => {
  const byGst = gstNumber
    ? await supplierAuthRepository.findUserByGstNumber(gstNumber)
    : null;
  const byContact =
    email || mobile
      ? await supplierAuthRepository.findUserByEmailOrMobile({ email, mobile })
      : null;

  if (byGst && byContact && String(byGst._id) !== String(byContact._id)) {
    throw new ApiError(
      409,
      "Conflicting Supplier Panel accounts found for this GSTIN and email/mobile. Please verify supplier details before linking.",
    );
  }

  return byGst || byContact || null;
};

/**
 * Single-account Create-or-Connect orchestration called by ERP buyers when
 * clicking "Email Panel Link" / "Send Panel Link" on a Supplier Profile.
 *
 * - First ERP buyer ever  -> creates 1 global SupplierUser + ACCEPTED connection.
 * - Second/later ERP buyer -> reuses the SAME SupplierUser (never resets password!)
 *                             and creates a PENDING SupplierConnection for supplier consent.
 */
const provisionOrConnectSupplier = async (supplier, requestedByUserId) => {
  const cleanEmail = (supplier.email || "").trim().toLowerCase() || null;
  const cleanMobile = (supplier.mobile || "").trim() || null;
  const cleanGst = (supplier.gstNumber || "").trim().toUpperCase() || null;

  const desiredUsername = cleanEmail || cleanMobile;
  if (!desiredUsername) {
    throw new ApiError(
      400,
      "Supplier must have an email address or mobile number to generate Supplier Panel access.",
    );
  }

  const panelUrl = `${env.SUPPLIER_PANEL_URL}/login`;

  const existingUser = await resolveExistingSupplierUser({
    gstNumber: cleanGst,
    email: cleanEmail,
    mobile: cleanMobile,
  });

  // ── Case 1: Brand-new distributor (first ERP buyer) ─────────────────────────
  if (!existingUser) {
    // Temporary password matches username until real invite/reset flow is enabled.
    const temporaryPassword = desiredUsername;
    const passwordHash = await hashPassword(temporaryPassword);

    const newUser = await supplierAuthRepository.createUser({
      username: desiredUsername,
      passwordHash,
      mustChangePassword: true,
      businessName: supplier.businessName,
      contactPerson: supplier.contactPerson || null,
      email: cleanEmail,
      mobile: cleanMobile,
      gstNumber: cleanGst,
      drugLicenseNumber: supplier.drugLicenseNumber || null,
      createdByUserId: requestedByUserId || null,
      createdByCompanyId: supplier.companyId,
    });

    const connection = await supplierAuthRepository.createConnection({
      supplierUserId: newUser._id,
      buyerWorkspaceId: supplier.workspaceId,
      buyerCompanyId: supplier.companyId,
      supplierId: supplier._id,
      status: SUPPLIER_CONNECTION_STATUS.ACCEPTED,
      requestedByUserId: requestedByUserId || null,
      respondedAt: new Date(),
    });

    return {
      action: SUPPLIER_INVITE_ACTION.CREATED,
      isNewAccount: true,
      isDummy: true,
      supplierUserId: newUser._id,
      connectionId: connection._id,
      connectionStatus: connection.status,
      sentTo: desiredUsername,
      username: newUser.username,
      password: temporaryPassword,
      panelUrl,
    };
  }

  // ── Case 2: Distributor already has a global Supplier Panel account ─────────
  if (
    existingUser.isUsingPharmaErp ||
    existingUser.status === SUPPLIER_USER_STATUS.DISABLED_ON_ERP_MIGRATION
  ) {
    throw new ApiError(
      400,
      "This supplier has migrated to PharmaERP software. Use Inter-Company connection instead.",
    );
  }

  const existingConnection =
    await supplierAuthRepository.findConnectionByUserAndCompany(
      existingUser._id,
      supplier.companyId,
    );

  if (existingConnection) {
    if (existingConnection.status === SUPPLIER_CONNECTION_STATUS.ACCEPTED) {
      return {
        action: SUPPLIER_INVITE_ACTION.ALREADY_CONNECTED,
        isNewAccount: false,
        isDummy: true,
        supplierUserId: existingUser._id,
        connectionId: existingConnection._id,
        connectionStatus: existingConnection.status,
        sentTo: existingUser.email || existingUser.mobile || desiredUsername,
        username: existingUser.username,
        panelUrl,
      };
    }

    if (existingConnection.status === SUPPLIER_CONNECTION_STATUS.PENDING) {
      return {
        action: SUPPLIER_INVITE_ACTION.PENDING_ALREADY_SENT,
        isNewAccount: false,
        isDummy: true,
        supplierUserId: existingUser._id,
        connectionId: existingConnection._id,
        connectionStatus: existingConnection.status,
        sentTo: existingUser.email || existingUser.mobile || desiredUsername,
        username: existingUser.username,
        panelUrl,
      };
    }

    // Re-open previously rejected/revoked request without resetting password
    existingConnection.status = SUPPLIER_CONNECTION_STATUS.PENDING;
    existingConnection.supplierId = supplier._id;
    existingConnection.requestedByUserId = requestedByUserId || null;
    existingConnection.respondedAt = null;
    await supplierAuthRepository.saveConnection(existingConnection);

    return {
      action: SUPPLIER_INVITE_ACTION.CONNECTION_REQUESTED,
      isNewAccount: false,
      isDummy: true,
      supplierUserId: existingUser._id,
      connectionId: existingConnection._id,
      connectionStatus: existingConnection.status,
      sentTo: existingUser.email || existingUser.mobile || desiredUsername,
      username: existingUser.username,
      panelUrl,
    };
  }

  const newConnection = await supplierAuthRepository.createConnection({
    supplierUserId: existingUser._id,
    buyerWorkspaceId: supplier.workspaceId,
    buyerCompanyId: supplier.companyId,
    supplierId: supplier._id,
    status: SUPPLIER_CONNECTION_STATUS.PENDING,
    requestedByUserId: requestedByUserId || null,
  });

  return {
    action: SUPPLIER_INVITE_ACTION.CONNECTION_REQUESTED,
    isNewAccount: false,
    isDummy: true,
    supplierUserId: existingUser._id,
    connectionId: newConnection._id,
    connectionStatus: newConnection.status,
    sentTo: existingUser.email || existingUser.mobile || desiredUsername,
    username: existingUser.username,
    panelUrl,
  };
};

const login = async ({ username, password }) => {
  const user = await supplierAuthRepository.findUserByUsername(username, {
    includePassword: true,
  });

  if (!user) {
    throw new ApiError(401, "Invalid username or password");
  }

  if (
    user.isUsingPharmaErp ||
    user.status === SUPPLIER_USER_STATUS.DISABLED_ON_ERP_MIGRATION
  ) {
    throw new ApiError(
      403,
      "Your business has migrated to PharmaERP software. Supplier Panel access is disabled.",
    );
  }

  if (user.status !== SUPPLIER_USER_STATUS.ACTIVE) {
    throw new ApiError(403, "Supplier Panel account is suspended");
  }

  const isMatch = await comparePassword(password, user.passwordHash);
  if (!isMatch) {
    throw new ApiError(401, "Invalid username or password");
  }

  user.lastLoginAt = new Date();
  await supplierAuthRepository.saveUser(user);

  const token = generateSupplierAccessToken(
    buildSupplierAuthPayload({
      supplierUserId: user._id,
      username: user.username,
    }),
  );

  const connections = await supplierAuthRepository.getConnectionsForUser(user._id);

  return {
    token,
    user: toSupplierUserDto(user),
    connections: connections.map(toSupplierConnectionDto),
  };
};

const getMe = async (supplierUserId) => {
  const user = await supplierAuthRepository.findUserById(supplierUserId);
  if (!user) throw new ApiError(404, "Supplier account not found");

  const connections = await supplierAuthRepository.getConnectionsForUser(supplierUserId);
  return {
    user: toSupplierUserDto(user),
    connections: connections.map(toSupplierConnectionDto),
  };
};

const changePassword = async (supplierUserId, { currentPassword, newPassword }) => {
  const user = await supplierAuthRepository.findUserById(supplierUserId, {
    includePassword: true,
  });
  if (!user) throw new ApiError(404, "Supplier account not found");

  const isMatch = await comparePassword(currentPassword, user.passwordHash);
  if (!isMatch) {
    throw new ApiError(400, "Current password is incorrect");
  }

  user.passwordHash = await hashPassword(newPassword);
  user.mustChangePassword = false;
  await supplierAuthRepository.saveUser(user);

  return toSupplierUserDto(user);
};

const getConnections = async (supplierUserId, { status } = {}) => {
  const connections = await supplierAuthRepository.getConnectionsForUser(
    supplierUserId,
    { status },
  );
  return connections.map(toSupplierConnectionDto);
};

const respondToConnection = async (supplierUserId, connectionId, action) => {
  const connection = await supplierAuthRepository.findConnectionByIdAndUser(
    connectionId,
    supplierUserId,
  );

  if (!connection) {
    throw new ApiError(404, "Connection request not found");
  }

  if (connection.status !== SUPPLIER_CONNECTION_STATUS.PENDING) {
    throw new ApiError(
      400,
      `Connection request is already ${connection.status.toLowerCase()}`,
    );
  }

  connection.status =
    action === "ACCEPT"
      ? SUPPLIER_CONNECTION_STATUS.ACCEPTED
      : SUPPLIER_CONNECTION_STATUS.REJECTED;
  connection.respondedAt = new Date();
  await supplierAuthRepository.saveConnection(connection);

  // Backfill any ERP purchase orders raised before this supplier accepted the invite
  if (action === "ACCEPT") {
    await SupplierSalesOrder.updateMany(
      {
        buyerCompanyId: connection.buyerCompanyId,
        supplierId: connection.supplierId,
        supplierUserId: null,
        status: { $ne: "DRAFT" },
      },
      { $set: { supplierUserId } },
    );
  }

  return toSupplierConnectionDto(connection);
};

const updateConnection = async (supplierUserId, connectionId, payload = {}) => {
  const connection = await supplierAuthRepository.findConnectionByIdAndUser(
    connectionId,
    supplierUserId,
  );
  if (!connection) {
    throw new ApiError(404, "Customer connection not found");
  }

  const fields = [
    "aliasName",
    "contactPerson",
    "contactPhone",
    "creditLimit",
    "creditDays",
    "defaultDiscountPct",
    "note",
  ];
  for (const field of fields) {
    if (payload[field] !== undefined) {
      connection[field] = payload[field];
    }
  }

  await supplierAuthRepository.saveConnection(connection);
  return toSupplierConnectionDto(connection);
};

export default {
  resolveExistingSupplierUser,
  provisionOrConnectSupplier,
  login,
  getMe,
  changePassword,
  getConnections,
  respondToConnection,
  updateConnection,
};


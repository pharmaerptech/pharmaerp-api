import SupplierUser from "../models/supplierUser.model.js";
import SupplierConnection from "../models/supplierConnection.model.js";

const findUserById = (id, { includePassword = false } = {}) => {
  const query = SupplierUser.findById(id);
  if (includePassword) query.select("+passwordHash");
  return query;
};

const findUserByUsername = (username, { includePassword = false } = {}) => {
  if (!username) return null;
  const query = SupplierUser.findOne({
    username: String(username).trim().toLowerCase(),
  });
  if (includePassword) query.select("+passwordHash");
  return query;
};

const findUserByGstNumber = (gstNumber) => {
  if (!gstNumber) return null;
  return SupplierUser.findOne({
    gstNumber: String(gstNumber).trim().toUpperCase(),
  });
};

const findUserByEmailOrMobile = ({ email, mobile }) => {
  const clauses = [];
  if (email) {
    const cleanEmail = String(email).trim().toLowerCase();
    clauses.push({ email: cleanEmail }, { username: cleanEmail });
  }
  if (mobile) {
    const cleanMobile = String(mobile).trim();
    clauses.push({ mobile: cleanMobile }, { username: cleanMobile });
  }
  if (clauses.length === 0) return null;
  return SupplierUser.findOne({ $or: clauses });
};

const createUser = (payload) => SupplierUser.create(payload);

const saveUser = (user) => user.save();

const findConnectionByUserAndCompany = (supplierUserId, buyerCompanyId) => {
  return SupplierConnection.findOne({ supplierUserId, buyerCompanyId });
};

const findConnectionByIdAndUser = (connectionId, supplierUserId) => {
  return SupplierConnection.findOne({
    _id: connectionId,
    supplierUserId,
  }).populate("buyerCompanyId", "name legalName code");
};

const getConnectionsForUser = (supplierUserId, { status } = {}) => {
  const filter = { supplierUserId };
  if (status) filter.status = status;
  return SupplierConnection.find(filter)
    .populate("buyerCompanyId", "name legalName code")
    .sort({ createdAt: -1 });
};

const createConnection = (payload) => SupplierConnection.create(payload);

const saveConnection = (conn) => conn.save();

const disableConnectionsOnErpMigration = (supplierUserId) => {
  return SupplierConnection.updateMany(
    { supplierUserId },
    { status: "MIGRATED_TO_ERP", respondedAt: new Date() },
  );
};

export default {
  findUserById,
  findUserByUsername,
  findUserByGstNumber,
  findUserByEmailOrMobile,
  createUser,
  saveUser,
  findConnectionByUserAndCompany,
  findConnectionByIdAndUser,
  getConnectionsForUser,
  createConnection,
  saveConnection,
  disableConnectionsOnErpMigration,
};


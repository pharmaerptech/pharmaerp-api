import mongoose from "mongoose";

import Company from "../models/company.model.js";

import { COMPANY_STATUS } from "../constants/company.constant.js";

const findCompanyById = async (companyId, options = {}) => {
  if (!mongoose.Types.ObjectId.isValid(companyId)) {
    return null;
  }

  return Company.findOne({
    _id: companyId,
    isDeleted: false,
  }).select(options.select || "");
};

const findCompanyByIdAndWorkspace = async (
  companyId,
  workspaceId,
  options = {},
) => {
  if (
    !mongoose.Types.ObjectId.isValid(companyId) ||
    !mongoose.Types.ObjectId.isValid(workspaceId)
  ) {
    return null;
  }

  return Company.findOne({
    _id: companyId,
    workspaceId,
    isDeleted: false,
  }).select(options.select || "");
};

const findCompanyBySlug = async (workspaceId, slug, options = {}) => {
  if (!mongoose.Types.ObjectId.isValid(workspaceId)) {
    return null;
  }

  return Company.findOne({
    workspaceId,
    slug: String(slug).trim().toLowerCase(),
    isDeleted: false,
  }).select(options.select || "");
};

const findCompanyByCode = async (companyCode, options = {}) => {
  if (!companyCode) {
    return null;
  }

  return Company.findOne({
    companyCode: String(companyCode).trim().toUpperCase(),
    isDeleted: false,
  }).select(options.select || "");
};

const findActiveCompanyByField = async (field, value, options = {}) => {
  if (!value) {
    return null;
  }

  const query = {
    [field]: value,
    isDeleted: false,
  };

  if (options.excludeCompanyId && mongoose.Types.ObjectId.isValid(options.excludeCompanyId)) {
    query._id = { $ne: options.excludeCompanyId };
  }

  return Company.findOne(query).select(options.select || "");
};

const findCompanyByEmail = async (email, options = {}) => {
  const normalized = email ? String(email).trim().toLowerCase() : "";
  if (!normalized) {
    return null;
  }

  return findActiveCompanyByField("email", normalized, options);
};

const findCompanyByMobile = async (mobile, options = {}) => {
  const normalized = mobile ? String(mobile).trim() : "";
  if (!normalized) {
    return null;
  }

  return findActiveCompanyByField("phones.mobile", normalized, options);
};

const findCompanyByGstin = async (gstin, options = {}) => {
  const normalized = gstin ? String(gstin).trim().toUpperCase() : "";
  if (!normalized) {
    return null;
  }

  return findActiveCompanyByField("gstin", normalized, options);
};

const createCompany = async (payload, options = {}) => {
  if (options.session) {
    const [company] = await Company.create([payload], { session: options.session });
    return company;
  }
  return Company.create(payload);
};

const saveCompany = async (company) => {
  return company.save();
};

const getWorkspaceCompanies = async (workspaceId, options = {}) => {
  if (!mongoose.Types.ObjectId.isValid(workspaceId)) {
    return [];
  }

  return Company.find({
    workspaceId,
    isDeleted: false,
  })
    .sort(options.sort || { createdAt: -1 })
    .select(options.select || "");
};

const deleteCompanyById = async (companyId, workspaceId, deletedBy) => {
  if (
    !mongoose.Types.ObjectId.isValid(companyId) ||
    !mongoose.Types.ObjectId.isValid(workspaceId)
  ) {
    return null;
  }

  return Company.findOneAndUpdate(
    {
      _id: companyId,
      workspaceId,
      isDeleted: false,
    },
    {
      isDeleted: true,
      status: COMPANY_STATUS.DELETED,
      deletedAt: new Date(),
      deletedBy,
    },
    {
      new: true,
      runValidators: true,
    },
  );
};

const countWorkspaceCompanies = async (workspaceId) => {
  if (!mongoose.Types.ObjectId.isValid(workspaceId)) {
    return 0;
  }

  return Company.countDocuments({
    workspaceId,
    isDeleted: false,
  });
};

export default {
  findCompanyById,
  findCompanyByIdAndWorkspace,
  findCompanyBySlug,
  findCompanyByCode,
  findCompanyByEmail,
  findCompanyByMobile,
  findCompanyByGstin,
  createCompany,
  saveCompany,
  getWorkspaceCompanies,
  deleteCompanyById,
  countWorkspaceCompanies,
};

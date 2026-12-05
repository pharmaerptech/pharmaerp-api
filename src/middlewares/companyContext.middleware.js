import ApiError from "../utils/ApiError.js";
import asyncHandler from "../utils/asyncHandler.js";

import companyRepository from "../modules/organization/companies/repositories/company.repository.js";
import memberAccessService from "../modules/core/access-control/services/memberAccess.service.js";

import { COMPANY_STATUS } from "../modules/organization/companies/constants/company.constant.js";

const getCompanyIdFromRequest = (req) => {
  return (
    req.params.companyId ||
    req.query.companyId ||
    req.body.companyId ||
    req.headers["x-company-id"] ||
    null
  );
};

const companyContextMiddleware = asyncHandler(async (req, res, next) => {
  const companyId = getCompanyIdFromRequest(req);

  if (!req.workspaceId) {
    throw new ApiError(400, "Workspace context is required");
  }

  // In Business scope (or legacy workspace scope), allow multi-company queries when companyId is omitted or "all"
  const workLevelHeader = String(req.headers["x-work-level"] || "").toLowerCase();
  const scopeQuery = String(req.query.scope || "").toLowerCase();
  const isBusinessLevel =
    workLevelHeader === "business" ||
    workLevelHeader === "workspace" ||
    scopeQuery === "business" ||
    scopeQuery === "workspace";

  if (!companyId || companyId === "all" || companyId === "undefined" || companyId === "null") {
    if (isBusinessLevel) {
      req.company = null;
      req.companyId = null;
      return next();
    }
    throw new ApiError(400, "Company id is required");
  }

  const company = await companyRepository.findCompanyByIdAndWorkspace(
    companyId,
    req.workspaceId,
  );

  if (!company) {
    throw new ApiError(404, "Company not found");
  }

  if (company.status !== COMPANY_STATUS.ACTIVE) {
    throw new ApiError(403, "Company is not active");
  }

  const hasCompanyAccess = await memberAccessService.hasCompanyAccess(
    req.workspaceId,
    req.user._id,
    company._id,
  );

  if (!hasCompanyAccess) {
    throw new ApiError(403, "You do not have access to this company");
  }

  req.company = company;
  req.companyId = company._id.toString();

  next();
});

export default companyContextMiddleware;

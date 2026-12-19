import mongoose from "mongoose";
import FinancialPeriod from "../models/financialPeriod.model.js";
import ApiError from "../../../../utils/ApiError.js";
import { IST_OFFSET_MS, getISTDateString, getISTParts } from "../../../../utils/istDate.js";

const createPeriod = async (payload, options = {}) => {
  const [period] = await FinancialPeriod.create([payload], {
    session: options.session || null,
  });
  return period;
};

const findPeriodByIdCompanyAndWorkspace = async (
  periodId,
  companyId,
  workspaceId,
  options = {}
) => {
  if (
    !mongoose.Types.ObjectId.isValid(periodId) ||
    !mongoose.Types.ObjectId.isValid(companyId) ||
    !mongoose.Types.ObjectId.isValid(workspaceId)
  ) {
    return null;
  }

  return FinancialPeriod.findOne({
    _id: periodId,
    companyId,
    workspaceId,
  }).session(options.session || null);
};

const findOverlapPeriod = async (
  companyId,
  periodType,
  startDate,
  endDate,
  options = {},
  workspaceId = null
) => {
  if (!mongoose.Types.ObjectId.isValid(companyId)) {
    return null;
  }

  const query = {
    companyId,
    periodType,
    startDate: { $lte: new Date(endDate) },
    endDate: { $gte: new Date(startDate) },
  };
  if (workspaceId && mongoose.Types.ObjectId.isValid(workspaceId)) {
    query.workspaceId = workspaceId;
  }

  return FinancialPeriod.findOne(query).session(options.session || null);
};

const findClosedOrLockedPeriodByDate = async (
  companyId,
  workspaceId,
  date,
  options = {}
) => {
  if (
    !mongoose.Types.ObjectId.isValid(companyId) ||
    !mongoose.Types.ObjectId.isValid(workspaceId)
  ) {
    return null;
  }

  const queryDate = new Date(date);
  if (Number.isNaN(queryDate.getTime())) {
    throw new ApiError(400, "Invalid date supplied for financial period lookup");
  }

  return FinancialPeriod.findOne({
    companyId,
    workspaceId,
    periodType: { $in: ["YEAR", "QUARTER", "MONTH", "ADJUSTMENT"] },
    status: { $ne: "OPEN" },
    startDate: { $lte: queryDate },
    endDate: { $gte: queryDate },
  }).session(options.session || null);
};

const findPeriodByDate = async (
  companyId,
  workspaceId,
  date,
  periodType = "YEAR",
  options = {}
) => {
  if (
    !mongoose.Types.ObjectId.isValid(companyId) ||
    !mongoose.Types.ObjectId.isValid(workspaceId)
  ) {
    return null;
  }

  const queryDate = new Date(date);
  if (Number.isNaN(queryDate.getTime())) {
    throw new ApiError(400, "Invalid date supplied for financial period lookup");
  }

  const session = options.session || null;

  let period = await FinancialPeriod.findOne({
    companyId,
    workspaceId,
    periodType,
    startDate: { $lte: queryDate },
    endDate: { $gte: queryDate },
  }).session(session);

  if (!period && periodType === "YEAR") {
    // Auto-provision standard Indian financial year (April 1 00:00 IST to March 31 23:59:59.999 IST)
    const { year, month } = getISTParts(queryDate);
    const startYear = month >= 4 ? year : year - 1;
    const endYear = startYear + 1;
    const startDate = new Date(Date.UTC(startYear, 3, 1, 0, 0, 0, 0) - IST_OFFSET_MS);
    const endDate = new Date(Date.UTC(endYear, 2, 31, 23, 59, 59, 999) - IST_OFFSET_MS);
    const periodCode = `FY-${startYear}-${String(endYear).slice(-2)}`;

    // Auto-provision outside the caller's write transaction when possible so concurrent E11000
    // cannot abort an active multi-document transaction.
    const provisionSession =
      session && typeof session.inTransaction === "function" && session.inTransaction()
        ? null
        : session;

    try {
      const [newPeriod] = await FinancialPeriod.create(
        [
          {
            workspaceId,
            companyId,
            periodCode,
            periodType: "YEAR",
            startDate,
            endDate,
            status: "OPEN",
            isCurrent: true,
          },
        ],
        provisionSession ? { session: provisionSession } : undefined
      );
      period = newPeriod;
    } catch (err) {
      if (err?.code !== 11000) {
        throw err;
      }
      period = await FinancialPeriod.findOne({
        companyId,
        workspaceId,
        periodType,
        startDate: { $lte: queryDate },
        endDate: { $gte: queryDate },
      }).session(provisionSession);
    }
  }

  return period;
};

/**
 * Ensures the date sits inside an OPEN YEAR period AND is NOT blocked by any
 * overlapping CLOSED or LOCKED YEAR / QUARTER / MONTH / ADJUSTMENT period.
 */
const assertPeriodOpen = async (companyId, workspaceId, date, options = {}) => {
  const queryDate = new Date(date);
  if (Number.isNaN(queryDate.getTime())) {
    throw new ApiError(400, "Invalid date supplied for financial period validation");
  }

  const closedSubPeriod = await findClosedOrLockedPeriodByDate(
    companyId,
    workspaceId,
    queryDate,
    options
  );
  if (closedSubPeriod) {
    throw new ApiError(
      400,
      `Cannot write transactions to Financial Period (${closedSubPeriod.periodCode}, ${closedSubPeriod.periodType}) because it is ${closedSubPeriod.status}`
    );
  }

  const yearPeriod = await findPeriodByDate(
    companyId,
    workspaceId,
    queryDate,
    "YEAR",
    options
  );

  if (!yearPeriod) {
    throw new ApiError(
      400,
      `Voucher date (${getISTDateString(queryDate)}) does not fall within any configured Financial Period`
    );
  }

  if (yearPeriod.status !== "OPEN") {
    throw new ApiError(
      400,
      `Cannot write transactions to Financial Period (${yearPeriod.periodCode}) because it is ${yearPeriod.status}`
    );
  }

  return yearPeriod;
};

const getPeriods = async (
  workspaceId,
  companyId,
  filters = {},
  options = {}
) => {
  if (
    !mongoose.Types.ObjectId.isValid(workspaceId) ||
    !mongoose.Types.ObjectId.isValid(companyId)
  ) {
    return { periods: [], total: 0, page: 1, limit: 20 };
  }

  const query = {
    workspaceId,
    companyId,
  };

  if (filters.periodType) {
    query.periodType = filters.periodType;
  }

  if (filters.status) {
    query.status = filters.status;
  }

  if (filters.isCurrent !== undefined) {
    query.isCurrent = filters.isCurrent === "true" || filters.isCurrent === true;
  }

  const sort = options.sort || { startDate: -1 };
  const session = options.session || null;

  if (options.all === true) {
    const periods = await FinancialPeriod.find(query)
      .sort(sort)
      .session(session);
    return { periods, total: periods.length };
  }

  const page = Math.max(1, parseInt(options.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(options.limit) || 20));
  const skip = (page - 1) * limit;

  // Run sequentially when an active ClientSession is supplied (Mongoose 9 / MongoDB driver rule).
  let periods;
  let total;
  if (session) {
    periods = await FinancialPeriod.find(query)
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .session(session);
    total = await FinancialPeriod.countDocuments(query).session(session);
  } else {
    [periods, total] = await Promise.all([
      FinancialPeriod.find(query).sort(sort).skip(skip).limit(limit),
      FinancialPeriod.countDocuments(query),
    ]);
  }

  return { periods, total, page, limit };
};

export default {
  createPeriod,
  findPeriodByIdCompanyAndWorkspace,
  findOverlapPeriod,
  findClosedOrLockedPeriodByDate,
  findPeriodByDate,
  assertPeriodOpen,
  getPeriods,
};

import mongoose from "mongoose";
import CompanyCashTransferSlip from "../models/companyCashTransferSlip.model.js";
import sequenceCounterService from "../../../shared/sequenceCounter.service.js";
import { getISTDayBounds, getISTParts } from "../../../../../utils/istDate.js";
import {
  COMPANY_CASH_TRANSFER_NUMBER_PREFIX,
  COMPANY_CASH_TRANSFER_STATUS,
} from "../constants/companyCashTransferSlip.constant.js";

const escapeRegex = (v) => String(v || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const populateSlip = (query) =>
  query
    .populate("companyId", "name legalName companyCode")
    .populate("fromBranchId", "name code branchCode")
    .populate("dispatchJournalVoucherId", "voucherNumber voucherDate voucherType status")
    .populate("receiptJournalVoucherId", "voucherNumber voucherDate voucherType status")
    .populate("reversalJournalVoucherId", "voucherNumber voucherDate voucherType status")
    .populate("dispatchCashTransactionId", "transactionNumber amount status cashPartition")
    .populate("receiptCompanyCashTransactionId", "transactionNumber amount status direction")
    .populate("reversalCashTransactionId", "transactionNumber amount status cashPartition")
    .populate("createdBy", "fullName name email")
    .populate("receivedBy", "fullName name email")
    .populate("rejectedBy", "fullName name email")
    .populate("cancelledBy", "fullName name email");

const getNextSlipNumber = async (companyId, workspaceId, { session = null } = {}) => {
  const year = getISTParts(new Date()).year;
  return sequenceCounterService.generateFormattedNumber(
    companyId,
    "CCS",
    COMPANY_CASH_TRANSFER_NUMBER_PREFIX,
    { year, padLength: 5, session },
  );
};

const findById = async (id, companyId, workspaceId, { session = null } = {}) => {
  const filter = {
    _id: id,
    workspaceId,
    isDeleted: false,
  };
  if (companyId) filter.companyId = companyId;
  let query = populateSlip(CompanyCashTransferSlip.findOne(filter));
  if (session) query = query.session(session);
  return query;
};

const findByIdempotencyKey = async (
  companyId,
  workspaceId,
  idempotencyKey,
  { session = null } = {},
) => {
  if (!idempotencyKey) return null;
  let query = populateSlip(
    CompanyCashTransferSlip.findOne({
      companyId,
      workspaceId,
      idempotencyKey: String(idempotencyKey).trim(),
      isDeleted: false,
    }),
  );
  if (session) query = query.session(session);
  return query;
};

const createSlip = async (payload, { session = null } = {}) => {
  const [slip] = await CompanyCashTransferSlip.create([payload], { session });
  return slip;
};

const claimPreparedSlip = async (
  id,
  companyId,
  workspaceId,
  updateFields,
  { session = null } = {},
) =>
  CompanyCashTransferSlip.findOneAndUpdate(
    {
      _id: id,
      companyId,
      workspaceId,
      status: COMPANY_CASH_TRANSFER_STATUS.PREPARED,
      isDeleted: false,
    },
    { $set: updateFields },
    { returnDocument: "after", session },
  );

const buildBaseMatch = (workspaceId, companyId, filters = {}) => {
  const match = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    isDeleted: false,
  };
  if (companyId && companyId !== "all" && mongoose.Types.ObjectId.isValid(companyId)) {
    match.companyId = new mongoose.Types.ObjectId(companyId);
  }
  const branchFilter = filters.fromBranchId || filters.branchId;
  if (branchFilter && branchFilter !== "all" && mongoose.Types.ObjectId.isValid(branchFilter)) {
    match.fromBranchId = new mongoose.Types.ObjectId(branchFilter);
  }
  if (filters.startDate || filters.endDate) {
    match.slipDate = {};
    if (filters.startDate) {
      match.slipDate.$gte = String(filters.startDate).includes("T")
        ? new Date(filters.startDate)
        : getISTDayBounds(String(filters.startDate).trim()).startOfDay;
    }
    if (filters.endDate) {
      match.slipDate.$lte = String(filters.endDate).includes("T")
        ? new Date(filters.endDate)
        : getISTDayBounds(String(filters.endDate).trim()).endOfDay;
    }
  }
  if (filters.search && String(filters.search).trim()) {
    const rx = new RegExp(escapeRegex(String(filters.search).trim()), "i");
    match.$or = [
      { slipNumber: rx },
      { carrierName: rx },
      { bagSealReference: rx },
      { narration: rx },
    ];
  }
  return match;
};

const getSlips = async (workspaceId, companyId, filters = {}, options = {}) => {
  const page = Math.max(1, Number(options.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(options.limit) || 30));
  const skip = (page - 1) * limit;

  const summaryMatch = buildBaseMatch(workspaceId, companyId, filters);
  const listMatch = { ...summaryMatch };
  if (filters.status && filters.status !== "all") {
    listMatch.status = filters.status;
  }

  const [summaryRows, countTotal, orderedDocs] = await Promise.all([
    CompanyCashTransferSlip.aggregate([
      { $match: summaryMatch },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          amount: { $sum: "$amount" },
        },
      },
    ]),
    CompanyCashTransferSlip.countDocuments(listMatch),
    populateSlip(
      CompanyCashTransferSlip.find(listMatch)
        .sort({ slipDate: -1, createdAt: -1, _id: -1 })
        .skip(options.all ? 0 : skip)
        .limit(options.all ? 200 : limit),
    ),
  ]);

  const summary = {
    totalSlips: 0,
    totalAmount: 0,
    preparedCount: 0,
    preparedAmount: 0,
    receivedCount: 0,
    receivedAmount: 0,
    rejectedCount: 0,
    rejectedAmount: 0,
    cancelledCount: 0,
    cancelledAmount: 0,
  };
  for (const row of summaryRows || []) {
    const count = Number(row.count) || 0;
    const amt = Math.round((Number(row.amount) || 0) * 100) / 100;
    summary.totalSlips += count;
    summary.totalAmount = Math.round((summary.totalAmount + amt) * 100) / 100;
    if (row._id === COMPANY_CASH_TRANSFER_STATUS.PREPARED) {
      summary.preparedCount = count;
      summary.preparedAmount = amt;
    } else if (row._id === COMPANY_CASH_TRANSFER_STATUS.RECEIVED) {
      summary.receivedCount = count;
      summary.receivedAmount = amt;
    } else if (row._id === COMPANY_CASH_TRANSFER_STATUS.REJECTED) {
      summary.rejectedCount = count;
      summary.rejectedAmount = amt;
    } else if (row._id === COMPANY_CASH_TRANSFER_STATUS.CANCELLED) {
      summary.cancelledCount = count;
      summary.cancelledAmount = amt;
    }
  }

  return {
    slips: orderedDocs,
    total: countTotal,
    page,
    limit,
    hasMore: options.all ? false : skip + orderedDocs.length < countTotal,
    summary,
  };
};

const getCashInTransitSlips = async (
  workspaceId,
  companyId,
  { branchId = null, page = 1, limit = 50 } = {},
) => {
  const filter = {
    workspaceId,
    status: COMPANY_CASH_TRANSFER_STATUS.PREPARED,
    isDeleted: false,
  };
  if (companyId && companyId !== "all" && mongoose.Types.ObjectId.isValid(companyId)) {
    filter.companyId = companyId;
  }
  if (branchId && branchId !== "all" && mongoose.Types.ObjectId.isValid(branchId)) {
    filter.fromBranchId = branchId;
  }
  const pg = Math.max(1, Number(page) || 1);
  const lim = Math.min(100, Math.max(1, Number(limit) || 50));
  const skip = (pg - 1) * lim;

  const [slips, total, totalAgg] = await Promise.all([
    populateSlip(
      CompanyCashTransferSlip.find(filter)
        .sort({ slipDate: -1, createdAt: -1 })
        .skip(skip)
        .limit(lim),
    ),
    CompanyCashTransferSlip.countDocuments(filter),
    CompanyCashTransferSlip.aggregate([
      {
        $match: {
          workspaceId: new mongoose.Types.ObjectId(workspaceId),
          status: COMPANY_CASH_TRANSFER_STATUS.PREPARED,
          isDeleted: false,
          ...(filter.companyId
            ? { companyId: new mongoose.Types.ObjectId(filter.companyId) }
            : {}),
          ...(filter.fromBranchId
            ? { fromBranchId: new mongoose.Types.ObjectId(filter.fromBranchId) }
            : {}),
        },
      },
      { $group: { _id: null, totalAmount: { $sum: "$amount" } } },
    ]),
  ]);

  return {
    cashInTransit: slips.map((s) => s.toSafeObject()),
    totalInTransit: Math.round((Number(totalAgg?.[0]?.totalAmount) || 0) * 100) / 100,
    total,
    page: pg,
    limit: lim,
  };
};

const getPendingOutgoingSummary = async (workspaceId, companyId, branchId = null) => {
  const filter = {
    workspaceId,
    status: COMPANY_CASH_TRANSFER_STATUS.PREPARED,
    isDeleted: false,
  };
  if (companyId && companyId !== "all" && mongoose.Types.ObjectId.isValid(companyId)) {
    filter.companyId = companyId;
  }
  if (branchId && branchId !== "all" && mongoose.Types.ObjectId.isValid(branchId)) {
    filter.fromBranchId = branchId;
  }
  const [slips, aggRows] = await Promise.all([
    populateSlip(
      CompanyCashTransferSlip.find(filter).sort({ slipDate: -1, createdAt: -1 }).limit(10),
    ),
    CompanyCashTransferSlip.aggregate([
      {
        $match: {
          workspaceId: new mongoose.Types.ObjectId(workspaceId),
          status: COMPANY_CASH_TRANSFER_STATUS.PREPARED,
          isDeleted: false,
          ...(filter.companyId
            ? { companyId: new mongoose.Types.ObjectId(filter.companyId) }
            : {}),
          ...(filter.fromBranchId
            ? { fromBranchId: new mongoose.Types.ObjectId(filter.fromBranchId) }
            : {}),
        },
      },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          totalAmount: { $sum: "$amount" },
        },
      },
    ]),
  ]);

  return {
    count: Number(aggRows?.[0]?.count) || 0,
    totalAmount: Math.round((Number(aggRows?.[0]?.totalAmount) || 0) * 100) / 100,
    slips: slips.map((s) => s.toSafeObject()),
  };
};

export default {
  getNextSlipNumber,
  findById,
  findByIdempotencyKey,
  createSlip,
  claimPreparedSlip,
  getSlips,
  getCashInTransitSlips,
  getPendingOutgoingSummary,
};

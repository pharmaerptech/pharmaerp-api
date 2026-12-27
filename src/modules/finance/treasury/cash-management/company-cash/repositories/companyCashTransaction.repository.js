import mongoose from "mongoose";
import CompanyCashTransaction from "../models/companyCashTransaction.model.js";
import sequenceCounterService from "../../../../shared/sequenceCounter.service.js";
import { getISTDayBounds, getISTParts } from "../../../../../../utils/istDate.js";
import {
  COMPANY_CASH_TX_DIRECTION,
  COMPANY_CASH_TX_STATUS,
} from "../constants/companyCash.constant.js";

const escapeRegex = (v) => String(v || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const populateTransaction = (query) =>
  query
    .populate("companyId", "name legalName companyCode")
    .populate("branchId", "name branchCode")
    .populate("counterpartyAccountId", "accountName accountCode accountNature")
    .populate("cashLedgerAccountId", "accountName accountCode")
    .populate("journalVoucherId", "voucherNumber voucherDate voucherType status")
    .populate("createdBy", "fullName name email")
    .populate("cancelledBy", "fullName name email");

const getNextTransactionNumber = async (
  companyId,
  workspaceId,
  { session = null } = {},
) => {
  const year = getISTParts(new Date()).year;
  return sequenceCounterService.generateFormattedNumber(companyId, "CCT", "CCT", {
    year,
    padLength: 5,
    session,
  });
};

const createTransaction = async (payload, { session = null } = {}) => {
  const [doc] = await CompanyCashTransaction.create([payload], { session });
  return doc;
};

const findById = async (txId, workspaceId, companyId = null, { session = null } = {}) => {
  const filter = {
    _id: txId,
    workspaceId,
    isDeleted: false,
  };
  if (companyId) filter.companyId = companyId;
  let query = populateTransaction(CompanyCashTransaction.findOne(filter));
  if (session) query = query.session(session);
  return query;
};

const listTransactions = async (
  workspaceId,
  companyId,
  filters = {},
  options = {},
) => {
  const page = Math.max(1, Number(options.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(options.limit) || 25));
  const skip = (page - 1) * limit;

  const baseMatch = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    isDeleted: false,
  };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    baseMatch.companyId = new mongoose.Types.ObjectId(companyId);
  }
  if (filters.branchId && mongoose.Types.ObjectId.isValid(filters.branchId)) {
    baseMatch.branchId = new mongoose.Types.ObjectId(filters.branchId);
  }
  if (filters.direction && filters.direction !== "all") {
    baseMatch.direction = filters.direction;
  }
  if (filters.sourceType && filters.sourceType !== "all") {
    baseMatch.sourceType = filters.sourceType;
  }
  if (filters.status && filters.status !== "all") {
    baseMatch.status = filters.status;
  }
  if (filters.startDate || filters.endDate) {
    baseMatch.transactionDate = {};
    if (filters.startDate) {
      baseMatch.transactionDate.$gte = String(filters.startDate).includes("T")
        ? new Date(filters.startDate)
        : getISTDayBounds(String(filters.startDate).trim()).startOfDay;
    }
    if (filters.endDate) {
      baseMatch.transactionDate.$lte = String(filters.endDate).includes("T")
        ? new Date(filters.endDate)
        : getISTDayBounds(String(filters.endDate).trim()).endOfDay;
    }
  }
  if (filters.search && String(filters.search).trim()) {
    const rx = new RegExp(escapeRegex(String(filters.search).trim()), "i");
    baseMatch.$or = [
      { transactionNumber: rx },
      { referenceNumber: rx },
      { narration: rx },
    ];
  }

  const sort = { updatedAt: -1, createdAt: -1, _id: -1 };

  const [facetResult] = await CompanyCashTransaction.aggregate([
    { $match: baseMatch },
    {
      $facet: {
        summary: [
          { $match: { status: COMPANY_CASH_TX_STATUS.POSTED } },
          {
            $group: {
              _id: null,
              totalCredits: {
                $sum: {
                  $cond: [
                    { $eq: ["$direction", COMPANY_CASH_TX_DIRECTION.CREDIT] },
                    "$amount",
                    0,
                  ],
                },
              },
              totalDebits: {
                $sum: {
                  $cond: [
                    { $eq: ["$direction", COMPANY_CASH_TX_DIRECTION.DEBIT] },
                    "$amount",
                    0,
                  ],
                },
              },
              txCount: { $sum: 1 },
            },
          },
        ],
        count: [{ $count: "total" }],
        ids: [
          { $sort: sort },
          { $skip: skip },
          { $limit: limit },
          { $project: { _id: 1 } },
        ],
      },
    },
  ]);

  const total = facetResult?.count?.[0]?.total || 0;
  const rawSummary = facetResult?.summary?.[0] || {
    totalCredits: 0,
    totalDebits: 0,
    txCount: 0,
  };
  const totalCredits = Math.round((Number(rawSummary.totalCredits) || 0) * 100) / 100;
  const totalDebits = Math.round((Number(rawSummary.totalDebits) || 0) * 100) / 100;
  const orderedIds = (facetResult?.ids || []).map((r) => r._id);

  let transactions = [];
  if (orderedIds.length > 0) {
    const docs = await populateTransaction(
      CompanyCashTransaction.find({ _id: { $in: orderedIds } }),
    );
    const byId = new Map(docs.map((d) => [String(d._id), d.toSafeObject()]));
    transactions = orderedIds.map((id) => byId.get(String(id))).filter(Boolean);
  }

  return {
    transactions,
    total,
    page,
    limit,
    hasMore: skip + transactions.length < total,
    summary: {
      totalCredits,
      totalDebits,
      netFlow: Math.round((totalCredits - totalDebits) * 100) / 100,
      txCount: Number(rawSummary.txCount) || 0,
    },
  };
};

export default {
  getNextTransactionNumber,
  createTransaction,
  findById,
  listTransactions,
};

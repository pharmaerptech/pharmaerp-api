import mongoose from "mongoose";
import Expense from "../models/expense.model.js";
import { getISTDayBounds } from "../../../../utils/istDate.js";
import { EXPENSE_STATUS } from "../constants/expense.constant.js";

const escapeRegex = (s) => String(s || "").trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const buildISTDateFilter = (startDate, endDate) => {
  if (!startDate && !endDate) return null;
  const f = {};
  if (startDate) {
    const raw = String(startDate).trim();
    f.$gte = raw.includes("T") ? new Date(raw) : getISTDayBounds(raw).startOfDay;
  }
  if (endDate) {
    const raw = String(endDate).trim();
    f.$lte = raw.includes("T") ? new Date(raw) : getISTDayBounds(raw).endOfDay;
  }
  return f;
};

const POPULATE_FIELDS = [
  { path: "categoryId", select: "categoryCode categoryName categoryKind iconKey isStoreAllowed" },
  { path: "expenseAccountId", select: "accountCode accountName accountNature accountCategory accountGroupId" },
  { path: "payableAccountId", select: "accountCode accountName" },
  { path: "branchId", select: "name branchCode" },
  { path: "companyId", select: "name companyCode" },
  { path: "employeeId", select: "employeeCode fullName designation department branchId advanceBalance" },
];

const createExpense = async (payload, options = {}) => {
  const [doc] = await Expense.create([payload], {
    session: options.session || null,
  });
  return doc;
};

const findById = async (expenseId, workspaceId, companyId = null, options = {}) => {
  if (
    !mongoose.Types.ObjectId.isValid(expenseId) ||
    !mongoose.Types.ObjectId.isValid(workspaceId)
  ) {
    return null;
  }
  const query = {
    _id: expenseId,
    workspaceId,
    isDeleted: false,
  };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    query.companyId = companyId;
  }
  return Expense.findOne(query)
    .populate(POPULATE_FIELDS)
    .session(options.session || null);
};

const findByIdempotencyKey = async (companyId, idempotencyKey, options = {}) => {
  if (!idempotencyKey || !mongoose.Types.ObjectId.isValid(companyId)) return null;
  return Expense.findOne({
    companyId,
    idempotencyKey: String(idempotencyKey).trim(),
    isDeleted: false,
  }).session(options.session || null);
};

const buildListMatch = (workspaceId, companyId, filters = {}) => {
  const match = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    isDeleted: false,
  };

  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    match.companyId = new mongoose.Types.ObjectId(companyId);
  }
  if (filters.branchId && filters.branchId !== "all" && mongoose.Types.ObjectId.isValid(filters.branchId)) {
    match.branchId = new mongoose.Types.ObjectId(filters.branchId);
  }
  if (filters.status && filters.status !== "all") {
    match.status = filters.status;
  }
  if (filters.paymentStatus && filters.paymentStatus !== "all") {
    match.paymentStatus = filters.paymentStatus;
  }
  if (filters.categoryId && filters.categoryId !== "all" && mongoose.Types.ObjectId.isValid(filters.categoryId)) {
    match.categoryId = new mongoose.Types.ObjectId(filters.categoryId);
  }
  if (filters.expenseAccountId && filters.expenseAccountId !== "all" && mongoose.Types.ObjectId.isValid(filters.expenseAccountId)) {
    match.expenseAccountId = new mongoose.Types.ObjectId(filters.expenseAccountId);
  }
  if (filters.paymentMode && filters.paymentMode !== "all") {
    match["payments.paymentMode"] = filters.paymentMode;
  }
  if (filters.sourceType && filters.sourceType !== "all") {
    match["payments.sourceType"] = filters.sourceType;
  }
  if (filters.gstOnly === true || filters.gstOnly === "true") {
    match.isGstApplied = true;
  }
  const dateFilter = buildISTDateFilter(filters.startDate, filters.endDate);
  if (dateFilter) {
    match.expenseDate = dateFilter;
  }
  if (filters.search && String(filters.search).trim()) {
    const rx = new RegExp(escapeRegex(filters.search), "i");
    match.$or = [
      { expenseNumber: rx },
      { title: rx },
      { payeeName: rx },
      { billReferenceNumber: rx },
      { categoryNameSnapshot: rx },
      { expenseAccountNameSnapshot: rx },
      { journalVoucherNumber: rx },
    ];
  }
  return match;
};

const listExpenses = async (workspaceId, companyId, filters = {}, options = {}) => {
  const match = buildListMatch(workspaceId, companyId, filters);
  const page = Math.max(1, parseInt(options.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(options.limit, 10) || 20));
  const skip = (page - 1) * limit;

  let sort = { updatedAt: -1, createdAt: -1, _id: -1 };
  if (options.sortBy) {
    const dir = options.sortOrder === "asc" ? 1 : -1;
    if (options.sortBy === "date") sort = { expenseDate: dir, createdAt: dir, _id: dir };
    else if (options.sortBy === "amount") sort = { totalAmount: dir, _id: dir };
    else if (options.sortBy === "number") sort = { expenseNumber: dir, _id: dir };
    else if (options.sortBy === "status") sort = { status: dir, createdAt: -1 };
  }

  // Summary excludes CANCELLED expenses (unless caller specifically filters status=CANCELLED)
  const summaryMatch = { ...match };
  if (!filters.status || filters.status === "all") {
    summaryMatch.status = { $ne: EXPENSE_STATUS.CANCELLED };
  }

  const [expenses, total, summaryAgg] = await Promise.all([
    Expense.find(match)
      .populate(POPULATE_FIELDS)
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .lean(),
    Expense.countDocuments(match),
    Expense.aggregate([
      { $match: summaryMatch },
      {
        $facet: {
          totals: [
            {
              $group: {
                _id: null,
                count: { $sum: 1 },
                totalAmount: { $sum: "$totalAmount" },
                taxableAmount: { $sum: "$taxableAmount" },
                gstAmount: { $sum: "$gstAmount" },
                paidAmount: { $sum: "$paidAmount" },
                dueAmount: { $sum: "$dueAmount" },
                draftCount: {
                  $sum: { $cond: [{ $eq: ["$status", EXPENSE_STATUS.DRAFT] }, 1, 0] },
                },
                unpaidCount: {
                  $sum: { $cond: [{ $eq: ["$paymentStatus", "UNPAID"] }, 1, 0] },
                },
                partialCount: {
                  $sum: { $cond: [{ $eq: ["$paymentStatus", "PARTIAL"] }, 1, 0] },
                },
              },
            },
          ],
          paymentSplit: [
            { $unwind: "$payments" },
            { $match: { "payments.status": "POSTED" } },
            {
              $group: {
                _id: "$payments.sourceType",
                total: { $sum: "$payments.amount" },
              },
            },
          ],
        },
      },
    ]),
  ]);

  const totals = summaryAgg?.[0]?.totals?.[0] || {};
  const splitRows = summaryAgg?.[0]?.paymentSplit || [];
  let cashPaid = 0;
  let bankPaid = 0;
  for (const r of splitRows) {
    if (r._id === "CASH_COUNTER") cashPaid = round2(r.total);
    else if (r._id === "BANK_ACCOUNT") bankPaid = round2(r.total);
  }

  return {
    expenses,
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit) || 1,
    hasMore: page * limit < total,
    summary: {
      count: totals.count || 0,
      totalAmount: round2(totals.totalAmount || 0),
      taxableAmount: round2(totals.taxableAmount || 0),
      gstAmount: round2(totals.gstAmount || 0),
      paidAmount: round2(totals.paidAmount || 0),
      dueAmount: round2(totals.dueAmount || 0),
      cashPaid,
      bankPaid,
      draftCount: totals.draftCount || 0,
      unpaidCount: totals.unpaidCount || 0,
      partialCount: totals.partialCount || 0,
    },
  };
};

export default {
  createExpense,
  findById,
  findByIdempotencyKey,
  listExpenses,
};

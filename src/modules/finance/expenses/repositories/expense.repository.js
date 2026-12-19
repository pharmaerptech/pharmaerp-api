import mongoose from "mongoose";
import Expense from "../models/expense.model.js";
import Ledger from "../../ledger/models/ledger.model.js";
import Account from "../../chart-of-accounts/models/account.model.js";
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

/**
 * Queries the authoritative General Ledger strictly for Operating EXPENSE accounts
 * (excluding COGS/PURCHASE accounts). Orders descending { updatedAt: -1, createdAt: -1, _id: -1 }
 * per Phase 41 standard.
 */
const getExpenseLedger = async (workspaceId, companyId, filters = {}, options = {}) => {
  const accountMatch = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    accountNature: "EXPENSE",
    accountCategory: { $ne: "PURCHASE" },
    accountCode: { $nin: ["COGS", "PURCHASE-DISCOUNT"] },
    isDeleted: false,
  };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    accountMatch.companyId = new mongoose.Types.ObjectId(companyId);
  }

  const accounts = await Account.find(accountMatch)
    .select("_id accountCode accountName accountNature accountCategory accountGroupId")
    .sort({ accountName: 1 })
    .lean();

  if (accounts.length === 0) {
    return {
      entries: [],
      total: 0,
      page: 1,
      limit: 20,
      totalPages: 1,
      hasMore: false,
      summary: { totalDebit: 0, totalCredit: 0, netExpense: 0, entryCount: 0, byCategory: [] },
      accounts: [],
    };
  }

  let selectedAccountIds = accounts.map((a) => a._id);
  if (filters.accountId && filters.accountId !== "all" && mongoose.Types.ObjectId.isValid(filters.accountId)) {
    const reqId = String(filters.accountId);
    selectedAccountIds = selectedAccountIds.filter((id) => String(id) === reqId);
    if (selectedAccountIds.length === 0) {
      return {
        entries: [],
        total: 0,
        page: 1,
        limit: 20,
        totalPages: 1,
        hasMore: false,
        summary: { totalDebit: 0, totalCredit: 0, netExpense: 0, entryCount: 0, byCategory: [] },
        accounts,
      };
    }
  }

  const ledgerMatch = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    accountId: { $in: selectedAccountIds },
  };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    ledgerMatch.companyId = new mongoose.Types.ObjectId(companyId);
  }

  const dateFilter = buildISTDateFilter(filters.startDate, filters.endDate);
  if (dateFilter) {
    ledgerMatch.voucherDate = dateFilter;
  }

  // Optional branch filter: match voucherIds tied to branch expenses
  if (filters.branchId && filters.branchId !== "all" && mongoose.Types.ObjectId.isValid(filters.branchId)) {
    const branchExpenses = await Expense.find({
      workspaceId,
      ...(companyId ? { companyId } : {}),
      branchId: filters.branchId,
      isDeleted: false,
      journalVoucherId: { $ne: null },
    })
      .select("journalVoucherId")
      .lean();
    const voucherIds = branchExpenses.map((e) => e.journalVoucherId).filter(Boolean);
    ledgerMatch.voucherId = { $in: voucherIds };
  }

  if (filters.search && String(filters.search).trim()) {
    const rx = new RegExp(escapeRegex(filters.search), "i");
    ledgerMatch.$or = [{ voucherNumber: rx }, { narration: rx }];
  }

  const page = Math.max(1, parseInt(options.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(options.limit, 10) || 20));
  const skip = (page - 1) * limit;
  const sort = { updatedAt: -1, createdAt: -1, _id: -1 };

  const [entries, total, agg] = await Promise.all([
    Ledger.find(ledgerMatch)
      .populate("accountId", "accountCode accountName accountNature accountCategory accountGroupId")
      .populate("voucherId", "voucherNumber voucherType referenceNumber narration status")
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .lean(),
    Ledger.countDocuments(ledgerMatch),
    Ledger.aggregate([
      { $match: ledgerMatch },
      {
        $facet: {
          totals: [
            {
              $group: {
                _id: null,
                totalDebit: { $sum: "$debit" },
                totalCredit: { $sum: "$credit" },
                entryCount: { $sum: 1 },
              },
            },
          ],
          byAccount: [
            {
              $group: {
                _id: "$accountId",
                debit: { $sum: "$debit" },
                credit: { $sum: "$credit" },
                count: { $sum: 1 },
              },
            },
            {
              $project: {
                netExpense: { $subtract: ["$debit", "$credit"] },
                debit: 1,
                credit: 1,
                count: 1,
              },
            },
            { $sort: { netExpense: -1 } },
            { $limit: 10 },
          ],
        },
      },
    ]),
  ]);

  const accountNameMap = new Map(accounts.map((a) => [String(a._id), a]));
  const totals = agg?.[0]?.totals?.[0] || {};
  const totalDebit = round2(totals.totalDebit || 0);
  const totalCredit = round2(totals.totalCredit || 0);
  const byCategory = (agg?.[0]?.byAccount || []).map((row) => {
    const acc = accountNameMap.get(String(row._id));
    return {
      accountId: row._id,
      accountCode: acc?.accountCode || "",
      accountName: acc?.accountName || "Expense Account",
      accountGroupId: acc?.accountGroupId || null,
      debit: round2(row.debit),
      credit: round2(row.credit),
      netExpense: round2(row.netExpense),
      count: row.count,
    };
  });

  // Attach owning expense metadata (for 1-click drilldown from Expense Ledger -> Expense Details!)
  const voucherIds = [...new Set(entries.map((e) => e.voucherId?._id || e.voucherId).filter(Boolean))];
  const expenseByVoucher = new Map();
  if (voucherIds.length > 0) {
    const linkedExpenses = await Expense.find({
      workspaceId,
      ...(companyId ? { companyId } : {}),
      journalVoucherId: { $in: voucherIds },
      isDeleted: false,
    })
      .select("_id expenseNumber title categoryNameSnapshot branchId payeeName")
      .populate("branchId", "name branchCode")
      .lean();
    for (const ex of linkedExpenses) {
      expenseByVoucher.set(String(ex.journalVoucherId), ex);
    }
  }

  const enrichedEntries = entries.map((e) => {
    const vId = e.voucherId?._id || e.voucherId;
    const ex = vId ? expenseByVoucher.get(String(vId)) : null;
    return {
      ...e,
      expense: ex || null,
    };
  });

  return {
    entries: enrichedEntries,
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit) || 1,
    hasMore: page * limit < total,
    summary: {
      totalDebit,
      totalCredit,
      netExpense: round2(totalDebit - totalCredit),
      entryCount: totals.entryCount || total,
      byCategory,
    },
    accounts,
  };
};

export default {
  createExpense,
  findById,
  findByIdempotencyKey,
  listExpenses,
  getExpenseLedger,
};

import mongoose from "mongoose";
import Ledger from "../models/ledger.model.js";

const createLedgerEntry = async (payload, options = {}) => {
  const [entry] = await Ledger.create([payload], {
    session: options.session || null,
  });
  return entry;
};

export const DEFAULT_LEDGER_SORT = { updatedAt: -1, createdAt: -1, _id: -1 };

const normalizeLedgerSort = (rawSort) => {
  if (!rawSort) return { ...DEFAULT_LEDGER_SORT };

  let sortObj = {};
  if (typeof rawSort === "string") {
    const tokens = rawSort.trim().split(/[\s,]+/).filter(Boolean);
    for (const token of tokens) {
      if (token.startsWith("-")) {
        const key = token.slice(1);
        if (key) sortObj[key] = -1;
      } else if (token.startsWith("+")) {
        const key = token.slice(1);
        if (key) sortObj[key] = 1;
      } else {
        sortObj[token] = 1;
      }
    }
  } else if (typeof rawSort === "object" && !Array.isArray(rawSort)) {
    for (const [k, v] of Object.entries(rawSort)) {
      if (k) sortObj[k] = Number(v) === 1 ? 1 : -1;
    }
  }

  const keys = Object.keys(sortObj);
  if (keys.length === 0) return { ...DEFAULT_LEDGER_SORT };

  const primaryDir = sortObj[keys[0]] === 1 ? 1 : -1;
  if (sortObj._id === undefined) {
    sortObj._id = primaryDir;
  }
  return sortObj;
};

const buildStrictlyOlderCondition = (pivotEntry, sortObj) => {
  if (!pivotEntry) return null;
  const sortEntries = Object.entries(sortObj).filter(
    ([key]) => pivotEntry[key] !== undefined && pivotEntry[key] !== null
  );
  if (sortEntries.length === 0) return null;

  const orClauses = [];
  for (let i = 0; i < sortEntries.length; i++) {
    const [key] = sortEntries[i];
    const clause = {};
    for (let j = 0; j < i; j++) {
      const [prevKey] = sortEntries[j];
      clause[prevKey] = pivotEntry[prevKey];
    }
    clause[key] = { $lt: pivotEntry[key] };
    orClauses.push(clause);
  }

  return orClauses.length === 1 ? orClauses[0] : { $or: orClauses };
};

const computeOpeningBaseline = (account, hasOB) => {
  const isAssetOrExpense = ["ASSET", "EXPENSE"].includes(account.accountNature);
  const opBal = hasOB ? 0 : account.openingBalance || 0;
  if (isAssetOrExpense) {
    return account.openingBalanceType === "dr" ? opBal : -opBal;
  }
  return account.openingBalanceType === "cr" ? opBal : -opBal;
};

const entryBalanceDelta = (entry, isAssetOrExpense) =>
  isAssetOrExpense
    ? (entry.debit || 0) - (entry.credit || 0)
    : (entry.credit || 0) - (entry.debit || 0);

const findLastLedgerEntry = async (
  workspaceId,
  companyId,
  accountId,
  options = {}
) => {
  if (
    !mongoose.Types.ObjectId.isValid(workspaceId) ||
    !mongoose.Types.ObjectId.isValid(companyId) ||
    !mongoose.Types.ObjectId.isValid(accountId)
  ) {
    return null;
  }

  const res = await Ledger.findOne({
    workspaceId,
    companyId,
    accountId,
  })
    .sort({ createdAt: -1, _id: -1 })
    .session(options.session || null);
  
  return res;
};

const deleteLedgerEntriesByVoucherId = async (voucherId, options = {}) => {
  if (!mongoose.Types.ObjectId.isValid(voucherId)) {
    return null;
  }

  return Ledger.deleteMany(
    { voucherId },
    {
      session: options.session || null,
    }
  );
};

const getLedgerEntries = async (
  workspaceId,
  companyId,
  accountId,
  filters = {},
  options = {}
) => {
  const Account = mongoose.model("Account");
  if (
    !mongoose.Types.ObjectId.isValid(workspaceId) ||
    (companyId && !mongoose.Types.ObjectId.isValid(companyId))
  ) {
    return { entries: [], total: 0, page: 1, limit: 20 };
  }

  const query = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
  };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    query.companyId = new mongoose.Types.ObjectId(companyId);
  }
  
  if (accountId) {
    if (mongoose.Types.ObjectId.isValid(accountId)) {
      query.accountId = new mongoose.Types.ObjectId(accountId);
    } else {
      return { entries: [], total: 0, page: 1, limit: 20 };
    }
  }

  if (filters.startDate || filters.endDate) {
    query.voucherDate = {};
    if (filters.startDate) {
      query.voucherDate.$gte = new Date(filters.startDate);
    }
    if (filters.endDate) {
      query.voucherDate.$lte = new Date(filters.endDate);
    }
  }

  if (filters.search && String(filters.search).trim()) {
    const escaped = String(filters.search)
      .trim()
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const searchRegex = new RegExp(escaped, "i");
    query.$or = [
      { voucherNumber: searchRegex },
      { narration: searchRegex },
    ];
  }

  // Branch isolation for Cash Accounts: STRICT whitelist approach
  if (filters.branchId) {
    const Account = mongoose.model("Account");
    const accountFilter = {
      isDeleted: false,
      accountCategory: "CASH",
      accountCode: {
        $nin: [
          "SYS-COUNTER-CASH",
          "SYS-CASH-IN-TRANSIT",
          "SYS-COMPANY-CASH-TRANSIT",
        ],
      },
    };
    if (query.companyId) {
      accountFilter.companyId = query.companyId;
    }
    const allCashAccounts = await Account.find(accountFilter)
      .select("_id")
      .session(options.session || null);
    const allCashAccountIds = allCashAccounts.map(a => a._id.toString());

    const BranchCash = mongoose.model("BranchCash");
    const targetBranchId = new mongoose.Types.ObjectId(filters.branchId);
    const branchCashFilter = {
      isActive: true,
      branchId: targetBranchId,
    };
    if (query.companyId) {
      branchCashFilter.companyId = query.companyId;
    }
    const validBranchCashAccounts = await BranchCash.find(branchCashFilter)
      .select("ledgerAccountId")
      .session(options.session || null);
    const validLedgerIds = validBranchCashAccounts
      .map(c => c.ledgerAccountId?.toString())
      .filter(Boolean);

    const invalidLedgerIds = allCashAccountIds
      .filter(id => !validLedgerIds.includes(id))
      .map(id => new mongoose.Types.ObjectId(id));

    if (invalidLedgerIds.length > 0) {
      if (query.accountId) {
        // If accountId is already requested, but it belongs to another branch, return empty!
        const requestedId = query.accountId.toString();
        if (invalidLedgerIds.some(id => id.toString() === requestedId)) {
          return { entries: [], total: 0, page: 1, limit: 20, totalDebit: 0, totalCredit: 0 };
        }
      } else {
        query.accountId = { $nin: invalidLedgerIds };
      }
    }
  }

  // Latest updated/created first (descending) is default for all ledger tables
  const sort = normalizeLedgerSort(options.sort);
  const sortEntries = Object.entries(sort);
  const isDescending = sortEntries[0]?.[1] === -1;

  if (options.all === true) {
    const entries = await Ledger.find(query)
      .populate("accountId", "accountName accountCode accountNature accountCategory accountGroupId")
      .populate("voucherId", "voucherType referenceNumber narration status totalDebit totalCredit postedAt cancelledAt")
      .populate("companyId", "name code")
      .sort(sort)
      .session(options.session || null);
    const aggAll = Ledger.aggregate([
      { $match: query },
      { $group: { _id: null, totalDebit: { $sum: "$debit" }, totalCredit: { $sum: "$credit" } } }
    ]);
    const aggregate = options.session && typeof aggAll.session === "function"
      ? await aggAll.session(options.session)
      : await aggAll;
    const totalDebit = aggregate[0]?.totalDebit || 0;
    const totalCredit = aggregate[0]?.totalCredit || 0;
    
    if (entries.length > 0 && query.accountId && !filters.search) {
      const account = await Account.findById(query.accountId).session(options.session || null);
      if (account) {
        const isAssetOrExpense = ["ASSET", "EXPENSE"].includes(account.accountNature);
        const hasOB = entries.some(e => e.voucherNumber && e.voucherNumber.startsWith("OB-"));
        let currentBalance = computeOpeningBaseline(account, hasOB);
        
        const orderedForBalance = isDescending ? [...entries].reverse() : entries;
        for (const entry of orderedForBalance) {
          currentBalance += entryBalanceDelta(entry, isAssetOrExpense);
          entry.runningBalance = currentBalance;
        }
      }
    }

    return { entries, total: entries.length, totalDebit, totalCredit };
  }

  const page = Math.max(1, parseInt(options.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(options.limit) || 20));
  const skip = (page - 1) * limit;

  let entries;
  let total;
  let aggregate;
  if (options.session) {
    entries = await Ledger.find(query)
      .populate("accountId", "accountName accountCode accountNature accountCategory accountGroupId")
      .populate("voucherId", "voucherType referenceNumber narration status totalDebit totalCredit postedAt cancelledAt")
      .populate("companyId", "name code")
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .session(options.session);
    total = await Ledger.countDocuments(query).session(options.session);
    const aggQuery = Ledger.aggregate([
      { $match: query },
      { $group: { _id: null, totalDebit: { $sum: "$debit" }, totalCredit: { $sum: "$credit" } } }
    ]);
    aggregate = typeof aggQuery.session === "function"
      ? await aggQuery.session(options.session)
      : await aggQuery;
  } else {
    [entries, total, aggregate] = await Promise.all([
      Ledger.find(query)
        .populate("accountId", "accountName accountCode accountNature accountCategory accountGroupId")
        .populate("voucherId", "voucherType referenceNumber narration status totalDebit totalCredit postedAt cancelledAt")
        .populate("companyId", "name code")
        .sort(sort)
        .skip(skip)
        .limit(limit)
        .session(null),
      Ledger.countDocuments(query).session(null),
      Ledger.aggregate([
        { $match: query },
        { $group: { _id: null, totalDebit: { $sum: "$debit" }, totalCredit: { $sum: "$credit" } } }
      ])
    ]);
  }

  const totalDebit = aggregate[0]?.totalDebit || 0;
  const totalCredit = aggregate[0]?.totalCredit || 0;

  if (entries.length > 0 && query.accountId && !filters.search) {
    // Use account-wide scope (ignoring search/date filters) to compute true cumulative running balance
    const accountScopeQuery = {
      workspaceId: query.workspaceId,
      ...(query.companyId ? { companyId: query.companyId } : {}),
      accountId: query.accountId,
    };

    const pivotEntry = isDescending ? entries[entries.length - 1] : entries[0];
    const olderCondition = buildStrictlyOlderCondition(pivotEntry, sort);
    const beforeQuery = olderCondition
      ? { ...accountScopeQuery, ...olderCondition }
      : accountScopeQuery;

    let beforeAgg;
    let account;
    let obEntry;
    if (options.session) {
      beforeAgg = olderCondition
        ? await Ledger.aggregate([
            { $match: beforeQuery },
            { $group: { _id: null, totalDebit: { $sum: "$debit" }, totalCredit: { $sum: "$credit" } } }
          ]).session(options.session)
        : [];
      account = await Account.findById(query.accountId).session(options.session);
      obEntry = await Ledger.findOne({ ...accountScopeQuery, voucherNumber: { $regex: /^OB-/ } }).session(options.session);
    } else {
      [beforeAgg, account, obEntry] = await Promise.all([
        olderCondition
          ? Ledger.aggregate([
              { $match: beforeQuery },
              { $group: { _id: null, totalDebit: { $sum: "$debit" }, totalCredit: { $sum: "$credit" } } }
            ]).session(null)
          : Promise.resolve([]),
        Account.findById(query.accountId).session(null),
        Ledger.findOne({ ...accountScopeQuery, voucherNumber: { $regex: /^OB-/ } }).session(null),
      ]);
    }
    if (account) {
      const isAssetOrExpense = ["ASSET", "EXPENSE"].includes(account.accountNature);
      let currentBalance = computeOpeningBaseline(account, Boolean(obEntry));

      if (beforeAgg.length > 0) {
        currentBalance += entryBalanceDelta(
          { debit: beforeAgg[0].totalDebit || 0, credit: beforeAgg[0].totalCredit || 0 },
          isAssetOrExpense
        );
      }
      if (isDescending) {
        for (let i = entries.length - 1; i >= 0; i--) {
          currentBalance += entryBalanceDelta(entries[i], isAssetOrExpense);
          entries[i].runningBalance = currentBalance;
        }
      } else {
        for (const entry of entries) {
          currentBalance += entryBalanceDelta(entry, isAssetOrExpense);
          entry.runningBalance = currentBalance;
        }
      }
    }
  }

  return { entries, total, page, limit, totalDebit, totalCredit };
};

export default {
  createLedgerEntry,
  findLastLedgerEntry,
  deleteLedgerEntriesByVoucherId,
  getLedgerEntries,
};

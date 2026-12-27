import mongoose from "mongoose";
import AccountBalance from "../models/accountBalance.model.js";
import Account from "../../chart-of-accounts/models/account.model.js";

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const findBalanceByAccountId = async (accountId, companyId, workspaceId, options = {}) => {
  if (
    !mongoose.Types.ObjectId.isValid(accountId) ||
    !mongoose.Types.ObjectId.isValid(companyId) ||
    !mongoose.Types.ObjectId.isValid(workspaceId)
  ) {
    return null;
  }

  return AccountBalance.findOne({
    accountId,
    companyId,
    workspaceId,
  })
    .session(options.session || null)
    .populate("companyId", "name code")
    .populate({
      path: "accountId",
      select:
        "accountName accountCode accountNature accountCategory accountGroupId openingBalance openingBalanceType isSystemAccount status createdBy createdAt updatedAt",
      populate: [
        { path: "accountGroupId", select: "groupName groupCode nature" },
        { path: "createdBy", select: "name email" },
      ],
    });
};

const upsertBalance = async (
  accountId,
  companyId,
  workspaceId,
  debitTotal,
  creditTotal,
  lastTransactionAt = undefined,
  options = {}
) => {
  if (
    !mongoose.Types.ObjectId.isValid(accountId) ||
    !mongoose.Types.ObjectId.isValid(companyId) ||
    !mongoose.Types.ObjectId.isValid(workspaceId)
  ) {
    return null;
  }

  const session = options.session || null;
  const hasDebit = debitTotal !== undefined && debitTotal !== null;
  const hasCredit = creditTotal !== undefined && creditTotal !== null;
  const nextDebit = hasDebit ? Math.max(0, round2(debitTotal)) : undefined;
  const nextCredit = hasCredit ? Math.max(0, round2(creditTotal)) : undefined;

  const setStage = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    companyId: new mongoose.Types.ObjectId(companyId),
    accountId: new mongoose.Types.ObjectId(accountId),
    debitTotal: hasDebit ? nextDebit : { $ifNull: ["$debitTotal", 0] },
    creditTotal: hasCredit ? nextCredit : { $ifNull: ["$creditTotal", 0] },
  };

  if (lastTransactionAt !== undefined) {
    setStage.lastTransactionAt = lastTransactionAt;
  } else {
    setStage.lastTransactionAt = { $ifNull: ["$lastTransactionAt", null] };
  }

  return AccountBalance.findOneAndUpdate(
    { accountId: new mongoose.Types.ObjectId(accountId) },
    [
      { $set: setStage },
      {
        $set: {
          balance: {
            $round: [{ $abs: { $subtract: ["$debitTotal", "$creditTotal"] } }, 2],
          },
          balanceType: {
            $cond: [{ $gte: ["$debitTotal", "$creditTotal"] }, "dr", "cr"],
          },
        },
      },
    ],
    {
      upsert: true,
      new: true,
      updatePipeline: true,
      session,
    }
  );
};

/**
 * Atomically increments/decrements AccountBalance totals via MongoDB aggregation pipeline:
 * - rounds to 2 decimals
 * - clamps negative floating residue to 0
 * - recomputes derived balance & balanceType in the same write
 * - uses $max so backdated/reversed postings never regress lastTransactionAt
 */
const accumulateBalance = async (
  accountId,
  companyId,
  workspaceId,
  debitChange = 0,
  creditChange = 0,
  lastTransactionAt = new Date(),
  options = {}
) => {
  if (
    !mongoose.Types.ObjectId.isValid(accountId) ||
    !mongoose.Types.ObjectId.isValid(companyId) ||
    !mongoose.Types.ObjectId.isValid(workspaceId)
  ) {
    return null;
  }

  const session = options.session || null;
  const d = round2(debitChange);
  const c = round2(creditChange);
  const txDate = lastTransactionAt ? new Date(lastTransactionAt) : null;

  return AccountBalance.findOneAndUpdate(
    { accountId: new mongoose.Types.ObjectId(accountId) },
    [
      {
        $set: {
          workspaceId: {
            $ifNull: ["$workspaceId", new mongoose.Types.ObjectId(workspaceId)],
          },
          companyId: {
            $ifNull: ["$companyId", new mongoose.Types.ObjectId(companyId)],
          },
          accountId: {
            $ifNull: ["$accountId", new mongoose.Types.ObjectId(accountId)],
          },
          debitTotal: {
            $max: [0, { $round: [{ $add: [{ $ifNull: ["$debitTotal", 0] }, d] }, 2] }],
          },
          creditTotal: {
            $max: [0, { $round: [{ $add: [{ $ifNull: ["$creditTotal", 0] }, c] }, 2] }],
          },
          lastTransactionAt: txDate
            ? { $max: [{ $ifNull: ["$lastTransactionAt", txDate] }, txDate] }
            : { $ifNull: ["$lastTransactionAt", null] },
        },
      },
      {
        $set: {
          balance: {
            $round: [{ $abs: { $subtract: ["$debitTotal", "$creditTotal"] } }, 2],
          },
          balanceType: {
            $cond: [{ $gte: ["$debitTotal", "$creditTotal"] }, "dr", "cr"],
          },
        },
      },
    ],
    {
      upsert: true,
      new: true,
      updatePipeline: true,
      session,
    }
  );
};

const getBalances = async (workspaceId, companyId, filters = {}, options = {}) => {
  if (
    !mongoose.Types.ObjectId.isValid(workspaceId) ||
    !mongoose.Types.ObjectId.isValid(companyId)
  ) {
    return { balances: [], total: 0, page: 1, limit: 20 };
  }

  const query = {
    workspaceId,
    companyId,
  };

  if (filters.balanceType && filters.balanceType !== "all") {
    query.balanceType = String(filters.balanceType).toLowerCase();
  }

  const accountFilter = {
    workspaceId,
    companyId,
    isDeleted: false,
  };
  let shouldFilterAccounts = false;

  // 1. Account Scope Filter (company/general default, customer, supplier, employee, all)
  const scope = (filters.accountScope || "company").toLowerCase();
  if (scope === "company" || scope === "general") {
    accountFilter.accountCategory = { $nin: ["CUSTOMER", "SUPPLIER", "EMPLOYEE"] };
    shouldFilterAccounts = true;
  } else if (scope === "customer") {
    accountFilter.accountCategory = "CUSTOMER";
    shouldFilterAccounts = true;
  } else if (scope === "supplier") {
    accountFilter.accountCategory = "SUPPLIER";
    shouldFilterAccounts = true;
  } else if (scope === "employee") {
    accountFilter.accountCategory = "EMPLOYEE";
    shouldFilterAccounts = true;
  }

  // 2. Explicit Account Category override
  if (filters.accountCategory && filters.accountCategory !== "all") {
    accountFilter.accountCategory = filters.accountCategory;
    shouldFilterAccounts = true;
  }

  // 3. Search (escaped regex to prevent ReDoS/SyntaxError)
  if (filters.search) {
    const escaped = String(filters.search).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const searchRegex = new RegExp(escaped, "i");
    accountFilter.$or = [
      { accountName: searchRegex },
      { accountCode: searchRegex },
    ];
    shouldFilterAccounts = true;
  }

  // 4. Account Nature
  if (filters.accountNature && filters.accountNature !== "all") {
    accountFilter.accountNature = filters.accountNature;
    shouldFilterAccounts = true;
  }

  if (shouldFilterAccounts) {
    const matchingAccounts = await Account.find(accountFilter).select("_id");
    const matchingAccountIds = matchingAccounts.map((a) => a._id);
    query.accountId = { $in: matchingAccountIds };
  }

  // Branch isolation for Cash Accounts: STRICT whitelist approach, exempting shared transit clearing accounts
  if (filters.branchId && mongoose.Types.ObjectId.isValid(filters.branchId)) {
    const AccountModel = mongoose.model("Account");
    const allCashAccounts = await AccountModel.find({
      companyId,
      isDeleted: false,
      accountCategory: "CASH",
      accountCode: {
        $nin: ["SYS-COUNTER-CASH", "SYS-CASH-IN-TRANSIT", "CHEQ_IN_TRANSIT"],
      },
    }).select("_id");
    const allCashAccountIds = allCashAccounts.map((a) => a._id.toString());

    const BranchCash = mongoose.model("BranchCash");
    const targetBranchId = new mongoose.Types.ObjectId(filters.branchId);
    const validBranchCashAccounts = await BranchCash.find({
      companyId,
      isActive: true,
      branchId: targetBranchId,
    }).select("ledgerAccountId");
    const validLedgerIds = validBranchCashAccounts
      .map((c) => c.ledgerAccountId?.toString())
      .filter(Boolean);

    const invalidLedgerIds = allCashAccountIds
      .filter((id) => !validLedgerIds.includes(id))
      .map((id) => new mongoose.Types.ObjectId(id));

    if (invalidLedgerIds.length > 0) {
      if (query.accountId && Array.isArray(query.accountId.$in)) {
        query.accountId.$in = query.accountId.$in.filter(
          (id) => !invalidLedgerIds.some((inv) => inv.equals(id))
        );
      } else {
        query.accountId = { $nin: invalidLedgerIds };
      }
    }
  }

  const sort = options.sort || { lastTransactionAt: -1, createdAt: -1 };

  if (options.all === true) {
    const balances = await AccountBalance.find(query)
      .populate("accountId", "accountName accountCode accountNature accountCategory")
      .sort(sort);
    return { balances, total: balances.length };
  }

  const page = Math.max(1, parseInt(options.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(options.limit) || 10));
  const skip = (page - 1) * limit;

  // Build match query for aggregation statistics
  const aggMatch = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    companyId: new mongoose.Types.ObjectId(companyId),
  };
  if (query.balanceType) {
    aggMatch.balanceType = query.balanceType;
  }
  if (query.accountId) {
    aggMatch.accountId = query.accountId;
  }

  const [balances, total, statsAgg] = await Promise.all([
    AccountBalance.find(query)
      .populate("accountId", "accountName accountCode accountNature accountCategory")
      .sort(sort)
      .skip(skip)
      .limit(limit),
    AccountBalance.countDocuments(query),
    AccountBalance.aggregate([
      { $match: aggMatch },
      {
        $group: {
          _id: null,
          totalAccounts: { $sum: 1 },
          totalDebit: { $sum: "$debitTotal" },
          totalCredit: { $sum: "$creditTotal" },
          drCount: { $sum: { $cond: [{ $eq: ["$balanceType", "dr"] }, 1, 0] } },
          crCount: { $sum: { $cond: [{ $eq: ["$balanceType", "cr"] }, 1, 0] } },
        },
      },
    ]),
  ]);

  // Handle post-sorting by account name if requested
  if (options.sort && (options.sort.name || options.sort.accountName)) {
    const order = (options.sort.name || options.sort.accountName) === 1 ? 1 : -1;
    balances.sort((a, b) => {
      const nameA = a.accountId?.accountName || "";
      const nameB = b.accountId?.accountName || "";
      return order * nameA.localeCompare(nameB);
    });
  }

  const summary = statsAgg[0] || {
    totalAccounts: total,
    totalDebit: 0,
    totalCredit: 0,
    drCount: 0,
    crCount: 0,
  };

  return { balances, total, page, limit, summary };
};

const resolveDefaultBalanceType = (account = {}) => {
  if (account.openingBalanceType) {
    return String(account.openingBalanceType).toLowerCase() === "cr" ? "cr" : "dr";
  }
  const nature = String(account.accountNature || "").toUpperCase();
  return ["LIABILITY", "INCOME", "EQUITY"].includes(nature) ? "cr" : "dr";
};

const ensureInitialAccountBalances = async (accounts = [], options = {}) => {
  const list = Array.isArray(accounts) ? accounts : [accounts];
  const validAccounts = list.filter(
    (acc) =>
      acc &&
      mongoose.Types.ObjectId.isValid(acc._id) &&
      mongoose.Types.ObjectId.isValid(acc.workspaceId) &&
      mongoose.Types.ObjectId.isValid(acc.companyId),
  );

  if (validAccounts.length === 0) {
    return null;
  }

  const operations = validAccounts.map((acc) => ({
    updateOne: {
      filter: { accountId: acc._id },
      update: {
        $setOnInsert: {
          workspaceId: acc.workspaceId,
          companyId: acc.companyId,
          accountId: acc._id,
          debitTotal: 0,
          creditTotal: 0,
          balance: 0,
          balanceType: resolveDefaultBalanceType(acc),
          lastTransactionAt: null,
        },
      },
      upsert: true,
    },
  }));

  return AccountBalance.bulkWrite(operations, {
    ordered: false,
    session: options.session || undefined,
  });
};

export default {
  findBalanceByAccountId,
  upsertBalance,
  accumulateBalance,
  ensureInitialAccountBalances,
  getBalances,
};

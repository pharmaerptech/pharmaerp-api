import mongoose from "mongoose";
import AccountBalance from "../../account-balances/models/accountBalance.model.js";
import Account from "../../chart-of-accounts/models/account.model.js";
import Ledger from "../../ledger/models/ledger.model.js";
import Employee from "../../../employees/models/employee.model.js";
import employeeLedgerService from "../../../employees/services/employeeLedger.service.js";
import { getISTDayBounds } from "../../../../utils/istDate.js";

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Robust IST (Asia/Kolkata) date-range builder so date-only YYYY-MM-DD strings
 * cover 00:00:00.000 IST to 23:59:59.999 IST without the 05:30 AM UTC shift bug.
 */
export const buildDateRangeFilter = (startDate, endDate) => {
  if (!startDate && !endDate) return null;
  const dateFilter = {};
  if (startDate) {
    const raw = String(startDate).trim();
    dateFilter.$gte = raw.includes("T") ? new Date(raw) : getISTDayBounds(raw).startOfDay;
  }
  if (endDate) {
    const raw = String(endDate).trim();
    dateFilter.$lte = raw.includes("T") ? new Date(raw) : getISTDayBounds(raw).endOfDay;
  }
  return dateFilter;
};

// ────────────────────────────────────────────────────────────────
// TRIAL BALANCE
// ────────────────────────────────────────────────────────────────

/**
 * Fetch all account balances and group them into a Trial Balance.
 * Each row: accountCode, accountName, nature, debitTotal, creditTotal, closingBalance, balanceType
 */
const getTrialBalance = async (workspaceId, companyId, filters = {}) => {
  if (
    !mongoose.Types.ObjectId.isValid(workspaceId) ||
    (companyId && !mongoose.Types.ObjectId.isValid(companyId))
  ) {
    return { rows: [], totalDebit: 0, totalCredit: 0, isBalanced: true };
  }

  const query = { workspaceId };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    query.companyId = companyId;
  }

  const balances = await AccountBalance.find(query)
    .populate({
      path: "accountId",
      select: "accountName accountCode accountNature accountCategory isDeleted status",
      match: { isDeleted: false },
    })
    .lean();

  const rows = [];
  let totalDebit = 0;
  let totalCredit = 0;

  for (const b of balances) {
    // Skip if account was deleted or populate returned null
    if (!b.accountId) continue;

    const { includeZeroBalances } = filters;
    if (!includeZeroBalances && b.debitTotal === 0 && b.creditTotal === 0) continue;

    rows.push({
      accountId: b.accountId._id,
      accountCode: b.accountId.accountCode,
      accountName: b.accountId.accountName,
      accountNature: b.accountId.accountNature,
      accountCategory: b.accountId.accountCategory,
      debitTotal: b.debitTotal,
      creditTotal: b.creditTotal,
      closingBalance: b.balance,
      balanceType: b.balanceType,
    });

    totalDebit += b.debitTotal;
    totalCredit += b.creditTotal;
  }

  // Sort by accountCode for readability
  rows.sort((a, b) => a.accountCode.localeCompare(b.accountCode));

  const isBalanced = Math.abs(totalDebit - totalCredit) < 0.01;

  return { rows, totalDebit, totalCredit, isBalanced };
};

// ────────────────────────────────────────────────────────────────
// GENERAL LEDGER
// ────────────────────────────────────────────────────────────────

/**
 * Full transaction history across all accounts (or a single account).
 * Returns paginated ledger entries with running balance.
 */
const getGeneralLedger = async (workspaceId, companyId, query = {}) => {
  if (
    !mongoose.Types.ObjectId.isValid(workspaceId) ||
    (companyId && !mongoose.Types.ObjectId.isValid(companyId))
  ) {
    return { entries: [], total: 0, page: 1, limit: 50 };
  }

  const { accountId, startDate, endDate, page, limit, all } = query;

  const filter = { workspaceId };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    filter.companyId = companyId;
  }

  if (accountId && mongoose.Types.ObjectId.isValid(accountId)) {
    filter.accountId = accountId;
  }

  const dateRange = buildDateRangeFilter(startDate, endDate);
  if (dateRange) {
    filter.voucherDate = dateRange;
  }

  const sort = { updatedAt: -1, createdAt: -1, _id: -1 };

  if (all === true || all === "true") {
    const entries = await Ledger.find(filter)
      .populate("accountId", "accountName accountCode accountNature accountCategory")
      .populate("voucherId", "voucherType referenceNumber narration status")
      .sort(sort)
      .lean();
    return { entries, total: entries.length };
  }

  const pg = Math.max(1, parseInt(page) || 1);
  const lim = Math.min(200, Math.max(1, parseInt(limit) || 50));
  const skip = (pg - 1) * lim;

  const [entries, total] = await Promise.all([
    Ledger.find(filter)
      .populate("accountId", "accountName accountCode accountNature accountCategory")
      .populate("voucherId", "voucherType referenceNumber narration status")
      .sort(sort)
      .skip(skip)
      .limit(lim)
      .lean(),
    Ledger.countDocuments(filter),
  ]);

  return { entries, total, page: pg, limit: lim };
};

// ────────────────────────────────────────────────────────────────
// CUSTOMER LEDGER
// ────────────────────────────────────────────────────────────────

/**
 * Statement of a specific customer account (or all customers).
 * Filters ledger entries by accountCategory = CUSTOMER.
 */
const getCustomerLedger = async (workspaceId, companyId, query = {}) => {
  if (
    !mongoose.Types.ObjectId.isValid(workspaceId) ||
    (companyId && !mongoose.Types.ObjectId.isValid(companyId))
  ) {
    return { entries: [], total: 0, page: 1, limit: 50 };
  }

  const { accountId, startDate, endDate, page, limit, all } = query;

  // Find all CUSTOMER accounts in this company/workspace
  const accountFilter = {
    workspaceId,
    accountCategory: "CUSTOMER",
    isDeleted: false,
  };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    accountFilter.companyId = companyId;
  }

  if (accountId && mongoose.Types.ObjectId.isValid(accountId)) {
    accountFilter._id = accountId;
  }

  const customerAccounts = await Account.find(accountFilter).select("_id").lean();
  const customerAccountIds = customerAccounts.map((a) => a._id);

  if (customerAccountIds.length === 0) {
    return { entries: [], total: 0, page: 1, limit: 50 };
  }

  const filter = { workspaceId, accountId: { $in: customerAccountIds } };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    filter.companyId = companyId;
  }

  const dateRange = buildDateRangeFilter(startDate, endDate);
  if (dateRange) {
    filter.voucherDate = dateRange;
  }

  const sort = { updatedAt: -1, createdAt: -1, _id: -1 };

  if (all === true || all === "true") {
    const entries = await Ledger.find(filter)
      .populate("accountId", "accountName accountCode accountNature accountCategory")
      .populate("voucherId", "voucherType referenceNumber narration status")
      .sort(sort)
      .lean();
    return { entries, total: entries.length };
  }

  const pg = Math.max(1, parseInt(page) || 1);
  const lim = Math.min(200, Math.max(1, parseInt(limit) || 50));
  const skip = (pg - 1) * lim;

  const [entries, total] = await Promise.all([
    Ledger.find(filter)
      .populate("accountId", "accountName accountCode accountNature accountCategory")
      .populate("voucherId", "voucherType referenceNumber narration status")
      .sort(sort)
      .skip(skip)
      .limit(lim)
      .lean(),
    Ledger.countDocuments(filter),
  ]);

  return { entries, total, page: pg, limit: lim };
};

// ────────────────────────────────────────────────────────────────
// SUPPLIER LEDGER
// ────────────────────────────────────────────────────────────────

/**
 * Statement of a specific supplier account (or all suppliers).
 * Filters ledger entries by accountCategory = SUPPLIER.
 */
const getSupplierLedger = async (workspaceId, companyId, query = {}) => {
  if (
    !mongoose.Types.ObjectId.isValid(workspaceId) ||
    (companyId && !mongoose.Types.ObjectId.isValid(companyId))
  ) {
    return { entries: [], total: 0, page: 1, limit: 50 };
  }

  const { accountId, supplierId, startDate, endDate, page, limit, all } = query;

  let targetAccountId = accountId;
  let openingBalance = 0;
  let openingBalanceType = "CR";

  if (!targetAccountId && supplierId && mongoose.Types.ObjectId.isValid(supplierId)) {
    try {
      const Supplier = mongoose.model("Supplier");
      const supplier = await Supplier.findById(supplierId);
      if (supplier) {
        openingBalance = Number(supplier.openingBalance) || 0;
        openingBalanceType = (supplier.openingBalanceType || "cr").toUpperCase();

        if (!supplier.ledgerAccountId) {
          const { ensureSupplierLedgerAccount } = await import(
            "../../../parties/suppliers/services/supplier.service.js"
          );
          await ensureSupplierLedgerAccount(supplier, companyId, workspaceId);
        }
        if (supplier.ledgerAccountId) {
          targetAccountId = supplier.ledgerAccountId;
        }
      }
    } catch (sErr) {
      console.warn("Failed to resolve supplier ledger account in report:", sErr?.message);
    }
  } else if (targetAccountId && mongoose.Types.ObjectId.isValid(targetAccountId)) {
    try {
      const Supplier = mongoose.model("Supplier");
      const supplier = await Supplier.findOne({ ledgerAccountId: targetAccountId }).lean();
      if (supplier) {
        openingBalance = Number(supplier.openingBalance) || 0;
        openingBalanceType = (supplier.openingBalanceType || "cr").toUpperCase();
      }
    } catch {}
  }

  let supplierAccountIds = [];
  if (targetAccountId && mongoose.Types.ObjectId.isValid(targetAccountId)) {
    supplierAccountIds = [new mongoose.Types.ObjectId(targetAccountId)];
  } else {
    const accountFilter = {
      workspaceId,
      accountCategory: "SUPPLIER",
      isDeleted: false,
    };
    if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
      accountFilter.companyId = companyId;
    }
    const supplierAccounts = await Account.find(accountFilter).select("_id").lean();
    supplierAccountIds = supplierAccounts.map((a) => a._id);
  }

  if (supplierAccountIds.length === 0) {
    return {
      entries: [],
      total: 0,
      page: 1,
      limit: 50,
      openingBalance,
      openingBalanceType,
      totals: { debit: 0, credit: 0, closingBalance: openingBalance, closingBalanceType: openingBalanceType },
    };
  }

  const filter = { workspaceId, accountId: { $in: supplierAccountIds } };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    filter.companyId = companyId;
  }

  const dateRange = buildDateRangeFilter(startDate, endDate);
  if (dateRange) {
    filter.voucherDate = dateRange;
  }

  // Calculate totals across all matching ledger lines
  let totalDebit = 0;
  let totalCredit = 0;
  try {
    const aggMatch = {
      workspaceId: new mongoose.Types.ObjectId(workspaceId),
      accountId: {
        $in: supplierAccountIds.map((id) =>
          id instanceof mongoose.Types.ObjectId ? id : new mongoose.Types.ObjectId(id)
        ),
      },
    };
    if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
      aggMatch.companyId = new mongoose.Types.ObjectId(companyId);
    }
    if (filter.voucherDate) {
      aggMatch.voucherDate = filter.voucherDate;
    }

    const totalAgg = await Ledger.aggregate([
      { $match: aggMatch },
      {
        $group: {
          _id: null,
          totalDebit: { $sum: "$debit" },
          totalCredit: { $sum: "$credit" },
        },
      },
    ]);
    totalDebit = totalAgg[0]?.totalDebit || 0;
    totalCredit = totalAgg[0]?.totalCredit || 0;
  } catch (aggErr) {
    console.warn("Failed to aggregate supplier ledger totals:", aggErr?.message);
  }

  const isCr = openingBalanceType === "CR";
  const effectiveDebit = totalDebit + (!isCr ? openingBalance : 0);
  const effectiveCredit = totalCredit + (isCr ? openingBalance : 0);
  const closingBalance = Math.abs(effectiveCredit - effectiveDebit);
  const closingBalanceType = effectiveCredit >= effectiveDebit ? "CR" : "DR";

  const totals = {
    debit: totalDebit,
    credit: totalCredit,
    closingBalance,
    closingBalanceType,
  };

  const sort = { updatedAt: -1, createdAt: -1, _id: -1 };

  if (all === true || all === "true") {
    const entries = await Ledger.find(filter)
      .populate("accountId", "accountName accountCode accountNature accountCategory")
      .populate("voucherId", "voucherType referenceNumber narration status")
      .sort(sort)
      .lean();
    return {
      entries,
      total: entries.length,
      openingBalance,
      openingBalanceType,
      totals,
    };
  }

  const pg = Math.max(1, parseInt(page) || 1);
  const lim = Math.min(200, Math.max(1, parseInt(limit) || 50));
  const skip = (pg - 1) * lim;

  const [entries, total] = await Promise.all([
    Ledger.find(filter)
      .populate("accountId", "accountName accountCode accountNature accountCategory")
      .populate("voucherId", "voucherType referenceNumber narration status")
      .sort(sort)
      .skip(skip)
      .limit(lim)
      .lean(),
    Ledger.countDocuments(filter),
  ]);

  return {
    entries,
    total,
    page: pg,
    limit: lim,
    openingBalance,
    openingBalanceType,
    totals,
  };
};

// ────────────────────────────────────────────────────────────────
// EMPLOYEE LEDGER
// ────────────────────────────────────────────────────────────────

/**
 * Employee Ledger — fetches ledger entries for a specific employee or all employee accounts,
 * computing opening/closing Dr (Advance) vs Cr (Payable) balances.
 */
const getEmployeeLedger = async (workspaceId, companyId, query = {}) => {
  if (
    !mongoose.Types.ObjectId.isValid(workspaceId) ||
    (companyId && !mongoose.Types.ObjectId.isValid(companyId))
  ) {
    return { entries: [], total: 0, page: 1, limit: 50 };
  }

  const { accountId, employeeId, branchId, startDate, endDate, page, limit, all } = query;

  let targetAccountId = accountId;
  let targetEmployee = null;
  let openingBalance = 0;
  let openingBalanceType = "CR";

  if (!targetAccountId && employeeId && mongoose.Types.ObjectId.isValid(employeeId)) {
    const empQuery = { _id: employeeId, workspaceId, isDeleted: false };
    if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
      empQuery.companyId = companyId;
    }
    targetEmployee = await Employee.findOne(empQuery).lean();
    if (targetEmployee) {
      openingBalance = Number(targetEmployee.openingBalance) || 0;
      openingBalanceType = String(targetEmployee.openingBalanceType || "cr").toUpperCase();
      if (!targetEmployee.ledgerAccountId) {
        const provisioned = await employeeLedgerService.ensureEmployeeLedgerAccount(
          targetEmployee,
          workspaceId,
          targetEmployee.companyId || companyId
        );
        targetEmployee.ledgerAccountId = provisioned?._id || targetEmployee.ledgerAccountId;
      }
      if (targetEmployee.ledgerAccountId) {
        targetAccountId = targetEmployee.ledgerAccountId;
      }
    }
  } else if (targetAccountId && mongoose.Types.ObjectId.isValid(targetAccountId)) {
    targetEmployee = await Employee.findOne({
      workspaceId,
      ledgerAccountId: targetAccountId,
      isDeleted: false,
    }).lean();
    if (targetEmployee) {
      openingBalance = Number(targetEmployee.openingBalance) || 0;
      openingBalanceType = String(targetEmployee.openingBalanceType || "cr").toUpperCase();
    }
  }

  let employeeAccountIds = [];
  if (targetAccountId && mongoose.Types.ObjectId.isValid(targetAccountId)) {
    employeeAccountIds = [new mongoose.Types.ObjectId(targetAccountId)];
  } else if (branchId && mongoose.Types.ObjectId.isValid(branchId)) {
    const empFilter = {
      workspaceId,
      branchId,
      isDeleted: false,
      ledgerAccountId: { $ne: null },
    };
    if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
      empFilter.companyId = companyId;
    }
    const branchEmployees = await Employee.find(empFilter).select("ledgerAccountId").lean();
    employeeAccountIds = branchEmployees
      .map((e) => e.ledgerAccountId)
      .filter(Boolean);
  } else {
    const accFilter = {
      workspaceId,
      accountCategory: "EMPLOYEE",
      isDeleted: false,
    };
    if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
      accFilter.companyId = companyId;
    }
    const empAccounts = await Account.find(accFilter).select("_id").lean();
    employeeAccountIds = empAccounts.map((a) => a._id);
  }

  if (employeeAccountIds.length === 0) {
    return {
      entries: [],
      total: 0,
      page: 1,
      limit: 50,
      openingBalance,
      openingBalanceType,
      totals: {
        debit: 0,
        credit: 0,
        closingBalance: openingBalance,
        closingBalanceType: openingBalanceType,
      },
      employee: targetEmployee
        ? {
            _id: targetEmployee._id,
            employeeCode: targetEmployee.employeeCode,
            fullName: targetEmployee.fullName,
            designation: targetEmployee.designation,
            ledgerAccountId: targetAccountId || null,
          }
        : null,
    };
  }

  const filter = { workspaceId, accountId: { $in: employeeAccountIds } };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    filter.companyId = companyId;
  }

  const dateRange = buildDateRangeFilter(startDate, endDate);
  if (dateRange) {
    filter.voucherDate = dateRange;
  }

  const aggMatch = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    accountId: {
      $in: employeeAccountIds.map((id) =>
        id instanceof mongoose.Types.ObjectId ? id : new mongoose.Types.ObjectId(id)
      ),
    },
  };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    aggMatch.companyId = new mongoose.Types.ObjectId(companyId);
  }
  if (filter.voucherDate) {
    aggMatch.voucherDate = filter.voucherDate;
  }

  let totalDebit = 0;
  let totalCredit = 0;
  try {
    const totalAgg = await Ledger.aggregate([
      { $match: aggMatch },
      {
        $group: {
          _id: null,
          totalDebit: { $sum: "$debit" },
          totalCredit: { $sum: "$credit" },
        },
      },
    ]);
    totalDebit = round2(totalAgg[0]?.totalDebit || 0);
    totalCredit = round2(totalAgg[0]?.totalCredit || 0);
  } catch (aggErr) {
    console.warn("Failed to aggregate employee ledger totals:", aggErr?.message);
  }

  const hasObInLedger = Boolean(
    await Ledger.exists({ ...aggMatch, voucherNumber: /^OB-/ })
  );
  const effectiveOB = hasObInLedger ? 0 : openingBalance;
  const isCr = openingBalanceType === "CR";
  const effectiveDebit = round2(totalDebit + (!isCr ? effectiveOB : 0));
  const effectiveCredit = round2(totalCredit + (isCr ? effectiveOB : 0));
  const closingBalance = round2(Math.abs(effectiveCredit - effectiveDebit));
  const closingBalanceType =
    closingBalance <= 0.005 ? "SETTLED" : effectiveCredit >= effectiveDebit ? "CR" : "DR";

  const totals = {
    debit: totalDebit,
    credit: totalCredit,
    closingBalance,
    closingBalanceType,
  };

  const sort = { updatedAt: -1, createdAt: -1, _id: -1 };
  const empSummary = targetEmployee
    ? {
        _id: targetEmployee._id,
        employeeCode: targetEmployee.employeeCode,
        fullName: targetEmployee.fullName,
        designation: targetEmployee.designation,
        ledgerAccountId: targetAccountId || targetEmployee.ledgerAccountId || null,
      }
    : null;

  if (all === true || all === "true") {
    const entries = await Ledger.find(filter)
      .populate("accountId", "accountName accountCode accountNature accountCategory")
      .populate("voucherId", "voucherType referenceNumber narration status")
      .sort(sort)
      .lean();
    return {
      entries,
      total: entries.length,
      openingBalance,
      openingBalanceType,
      totals,
      employee: empSummary,
    };
  }

  const pg = Math.max(1, parseInt(page) || 1);
  const lim = Math.min(200, Math.max(1, parseInt(limit) || 50));
  const skip = (pg - 1) * lim;

  const [entries, total] = await Promise.all([
    Ledger.find(filter)
      .populate("accountId", "accountName accountCode accountNature accountCategory")
      .populate("voucherId", "voucherType referenceNumber narration status")
      .sort(sort)
      .skip(skip)
      .limit(lim)
      .lean(),
    Ledger.countDocuments(filter),
  ]);

  return {
    entries,
    total,
    page: pg,
    limit: lim,
    openingBalance,
    openingBalanceType,
    totals,
    employee: empSummary,
  };
};

// ────────────────────────────────────────────────────────────────
// CASH BOOK
// ────────────────────────────────────────────────────────────────

/**
 * All cash inflows and outflows.
 * Filters ledger entries by accountCategory = CASH.
 */
const getCashBook = async (workspaceId, companyId, query = {}) => {
  if (
    !mongoose.Types.ObjectId.isValid(workspaceId) ||
    (companyId && !mongoose.Types.ObjectId.isValid(companyId))
  ) {
    return { entries: [], total: 0, page: 1, limit: 50, cashAccounts: [] };
  }

  const { accountId, branchId, startDate, endDate, page, limit, all } = query;

  // Exclude non-vault clearing/cheque transit accounts from real Cash Book
  const accountFilter = {
    workspaceId,
    accountCategory: "CASH",
    accountCode: {
      $nin: [
        "CHEQ_IN_TRANSIT",
        "SYS-CASH-IN-TRANSIT",
        "SYS-COUNTER-CASH",
        "SYS-COMPANY-CASH-TRANSIT",
      ],
    },
    isDeleted: false,
  };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    accountFilter.companyId = companyId;
  }

  // Strict branch isolation when branchId is provided
  if (branchId && mongoose.Types.ObjectId.isValid(branchId)) {
    const BranchCash = mongoose.model("BranchCash");
    const branchCashDocs = await BranchCash.find({
      ...(companyId && mongoose.Types.ObjectId.isValid(companyId) ? { companyId } : {}),
      branchId: new mongoose.Types.ObjectId(branchId),
      isActive: true,
    })
      .select("ledgerAccountId")
      .lean();
    const validIds = branchCashDocs.map((c) => c.ledgerAccountId).filter(Boolean);
    if (validIds.length === 0) {
      return { entries: [], total: 0, page: 1, limit: 50, cashAccounts: [] };
    }
    if (accountId && mongoose.Types.ObjectId.isValid(accountId)) {
      if (!validIds.some((id) => String(id) === String(accountId))) {
        return { entries: [], total: 0, page: 1, limit: 50, cashAccounts: [] };
      }
      accountFilter._id = accountId;
    } else {
      accountFilter._id = { $in: validIds };
    }
  } else if (accountId && mongoose.Types.ObjectId.isValid(accountId)) {
    accountFilter._id = accountId;
  }

  const cashAccounts = await Account.find(accountFilter)
    .select("_id accountName accountCode")
    .lean();
  const cashAccountIds = cashAccounts.map((a) => a._id);

  if (cashAccountIds.length === 0) {
    return { entries: [], total: 0, page: 1, limit: 50, cashAccounts: [] };
  }

  const filter = { workspaceId, accountId: { $in: cashAccountIds } };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    filter.companyId = companyId;
  }

  const dateRange = buildDateRangeFilter(startDate, endDate);
  if (dateRange) {
    filter.voucherDate = dateRange;
  }

  const sort = { updatedAt: -1, createdAt: -1, _id: -1 };

  if (all === true || all === "true") {
    const entries = await Ledger.find(filter)
      .populate("accountId", "accountName accountCode accountNature accountCategory")
      .populate("voucherId", "voucherType referenceNumber narration status")
      .sort(sort)
      .lean();
    return { entries, total: entries.length, cashAccounts };
  }

  const pg = Math.max(1, parseInt(page) || 1);
  const lim = Math.min(200, Math.max(1, parseInt(limit) || 50));
  const skip = (pg - 1) * lim;

  const [entries, total] = await Promise.all([
    Ledger.find(filter)
      .populate("accountId", "accountName accountCode accountNature accountCategory")
      .populate("voucherId", "voucherType referenceNumber narration status")
      .sort(sort)
      .skip(skip)
      .limit(lim)
      .lean(),
    Ledger.countDocuments(filter),
  ]);

  return { entries, total, page: pg, limit: lim, cashAccounts };
};

// ────────────────────────────────────────────────────────────────
// BANK BOOK
// ────────────────────────────────────────────────────────────────

/**
 * All bank transactions.
 * Filters ledger entries by accountCategory = BANK.
 */
const getBankBook = async (workspaceId, companyId, query = {}) => {
  if (
    !mongoose.Types.ObjectId.isValid(workspaceId) ||
    (companyId && !mongoose.Types.ObjectId.isValid(companyId))
  ) {
    return { entries: [], total: 0, page: 1, limit: 50, bankAccounts: [] };
  }

  const { accountId, startDate, endDate, page, limit, all } = query;

  const accountFilter = {
    workspaceId,
    accountCategory: "BANK",
    accountCode: { $nin: ["SYS-UPI-CLEARING"] },
    isDeleted: false,
  };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    accountFilter.companyId = companyId;
  }

  if (accountId && mongoose.Types.ObjectId.isValid(accountId)) {
    accountFilter._id = accountId;
  }

  const bankAccounts = await Account.find(accountFilter)
    .select("_id accountName accountCode")
    .lean();
  const bankAccountIds = bankAccounts.map((a) => a._id);

  if (bankAccountIds.length === 0) {
    return { entries: [], total: 0, page: 1, limit: 50, bankAccounts: [] };
  }

  const filter = { workspaceId, accountId: { $in: bankAccountIds } };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    filter.companyId = companyId;
  }

  const dateRange = buildDateRangeFilter(startDate, endDate);
  if (dateRange) {
    filter.voucherDate = dateRange;
  }

  const sort = { updatedAt: -1, createdAt: -1, _id: -1 };

  if (all === true || all === "true") {
    const entries = await Ledger.find(filter)
      .populate("accountId", "accountName accountCode accountNature accountCategory")
      .populate("voucherId", "voucherType referenceNumber narration status")
      .sort(sort)
      .lean();
    return { entries, total: entries.length, bankAccounts };
  }

  const pg = Math.max(1, parseInt(page) || 1);
  const lim = Math.min(200, Math.max(1, parseInt(limit) || 50));
  const skip = (pg - 1) * lim;

  const [entries, total] = await Promise.all([
    Ledger.find(filter)
      .populate("accountId", "accountName accountCode accountNature accountCategory")
      .populate("voucherId", "voucherType referenceNumber narration status")
      .sort(sort)
      .skip(skip)
      .limit(lim)
      .lean(),
    Ledger.countDocuments(filter),
  ]);

  return { entries, total, page: pg, limit: lim, bankAccounts };
};

// ────────────────────────────────────────────────────────────────
// PROFIT & LOSS STATEMENT
// ────────────────────────────────────────────────────────────────

/**
 * Revenue minus Expenses = Net Profit or Net Loss.
 * Reads AccountBalance for INCOME and EXPENSE nature accounts.
 * If a date range is provided, sums ledger entries within the range instead.
 */
const getProfitLoss = async (workspaceId, companyId, filters = {}) => {
  if (
    !mongoose.Types.ObjectId.isValid(workspaceId) ||
    (companyId && !mongoose.Types.ObjectId.isValid(companyId))
  ) {
    return { income: [], expenses: [], totalIncome: 0, totalExpenses: 0, netProfit: 0 };
  }

  const { startDate, endDate } = filters;

  // Fetch INCOME and EXPENSE accounts
  const accountQuery = {
    workspaceId,
    accountNature: { $in: ["INCOME", "EXPENSE"] },
    isDeleted: false,
  };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    accountQuery.companyId = companyId;
  }
  const accounts = await Account.find(accountQuery)
    .select("_id accountName accountCode accountNature accountCategory")
    .lean();

  const accountIds = accounts.map((a) => a._id);

  if (accountIds.length === 0) {
    return {
      income: [],
      expenses: [],
      cogsAccounts: [],
      operatingExpenses: [],
      salesIncome: [],
      otherIncome: [],
      totalIncome: 0,
      totalExpenses: 0,
      netSales: 0,
      totalCogs: 0,
      totalOperatingExpenses: 0,
      grossProfit: 0,
      grossMarginPct: 0,
      netProfit: 0,
      isProfit: true,
    };
  }

  let amountMap = {};

  if (startDate || endDate) {
    // Date-range mode: aggregate from Ledger
    const dateFilter = buildDateRangeFilter(startDate, endDate) || {};

    const matchQuery = {
      workspaceId: new mongoose.Types.ObjectId(workspaceId),
      accountId: { $in: accountIds },
      ...(Object.keys(dateFilter).length ? { voucherDate: dateFilter } : {}),
    };
    if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
      matchQuery.companyId = new mongoose.Types.ObjectId(companyId);
    }

    const aggregation = await Ledger.aggregate([
      {
        $match: matchQuery,
      },
      {
        $group: {
          _id: "$accountId",
          totalDebit: { $sum: "$debit" },
          totalCredit: { $sum: "$credit" },
        },
      },
    ]);

    for (const row of aggregation) {
      amountMap[row._id.toString()] = {
        debitTotal: row.totalDebit,
        creditTotal: row.totalCredit,
      };
    }
  } else {
    // No date range: use account balances (lifetime totals)
    const balanceQuery = {
      workspaceId,
      accountId: { $in: accountIds },
    };
    if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
      balanceQuery.companyId = companyId;
    }
    const balances = await AccountBalance.find(balanceQuery)
      .select("accountId debitTotal creditTotal")
      .lean();

    for (const b of balances) {
      amountMap[b.accountId.toString()] = {
        debitTotal: b.debitTotal,
        creditTotal: b.creditTotal,
      };
    }
  }

  const round2 = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;
  const isSalesAccount = (acc) =>
    acc?.accountCategory === "SALES" ||
    ["SALES-REVENUE", "SALES-RETURNS", "SALES-DISCOUNT"].includes(String(acc?.accountCode || "").toUpperCase());
  const isCogsAccount = (acc) =>
    acc?.accountCategory === "PURCHASE" ||
    ["COGS", "PURCHASE-DISCOUNT"].includes(String(acc?.accountCode || "").toUpperCase());

  const income = [];
  const expenses = [];
  const salesIncome = [];
  const otherIncome = [];
  const cogsAccounts = [];
  const operatingExpenses = [];
  let totalIncome = 0;
  let totalExpenses = 0;
  let netSales = 0;
  let totalCogs = 0;
  let totalOperatingExpenses = 0;

  for (const account of accounts) {
    const amounts = amountMap[account._id.toString()] || { debitTotal: 0, creditTotal: 0 };
    // INCOME accounts: credit-nature → net = creditTotal - debitTotal
    // EXPENSE accounts: debit-nature → net = debitTotal - creditTotal
    let netAmount = 0;

    if (account.accountNature === "INCOME") {
      netAmount = round2(amounts.creditTotal - amounts.debitTotal);
      const entry = {
        accountId: account._id,
        accountCode: account.accountCode,
        accountName: account.accountName,
        accountCategory: account.accountCategory,
        amount: netAmount,
      };
      income.push(entry);
      totalIncome += netAmount;
      if (isSalesAccount(account)) {
        salesIncome.push(entry);
        netSales += netAmount;
      } else {
        otherIncome.push(entry);
      }
    } else if (account.accountNature === "EXPENSE") {
      netAmount = round2(amounts.debitTotal - amounts.creditTotal);
      const entry = {
        accountId: account._id,
        accountCode: account.accountCode,
        accountName: account.accountName,
        accountCategory: account.accountCategory,
        amount: netAmount,
      };
      expenses.push(entry);
      totalExpenses += netAmount;
      if (isCogsAccount(account)) {
        cogsAccounts.push(entry);
        totalCogs += netAmount;
      } else {
        operatingExpenses.push(entry);
        totalOperatingExpenses += netAmount;
      }
    }
  }

  income.sort((a, b) => a.accountCode.localeCompare(b.accountCode));
  expenses.sort((a, b) => a.accountCode.localeCompare(b.accountCode));
  salesIncome.sort((a, b) => a.accountCode.localeCompare(b.accountCode));
  otherIncome.sort((a, b) => a.accountCode.localeCompare(b.accountCode));
  cogsAccounts.sort((a, b) => a.accountCode.localeCompare(b.accountCode));
  operatingExpenses.sort((a, b) => a.accountCode.localeCompare(b.accountCode));

  totalIncome = round2(totalIncome);
  totalExpenses = round2(totalExpenses);
  netSales = round2(netSales);
  totalCogs = round2(totalCogs);
  totalOperatingExpenses = round2(totalOperatingExpenses);

  const grossProfit = round2(netSales - totalCogs);
  const grossMarginPct = netSales > 0 ? round2((grossProfit / netSales) * 100) : 0;
  const netProfit = round2(totalIncome - totalExpenses);

  return {
    income,
    expenses,
    salesIncome,
    otherIncome,
    cogsAccounts,
    operatingExpenses,
    totalIncome,
    totalExpenses,
    netSales,
    totalCogs,
    totalOperatingExpenses,
    grossProfit,
    grossMarginPct,
    netProfit,
    isProfit: netProfit >= 0,
  };
};

// ────────────────────────────────────────────────────────────────
// BALANCE SHEET
// ────────────────────────────────────────────────────────────────

/**
 * Snapshot of Assets, Liabilities, and Equity as of a given date.
 * Assets = Liabilities + Equity + Retained Earnings (Net Profit)
 */
const getBalanceSheet = async (workspaceId, companyId, filters = {}) => {
  if (
    !mongoose.Types.ObjectId.isValid(workspaceId) ||
    (companyId && !mongoose.Types.ObjectId.isValid(companyId))
  ) {
    return { assets: [], liabilities: [], equity: [], totalAssets: 0, totalLiabilitiesAndEquity: 0 };
  }

  // Fetch ASSET, LIABILITY, EQUITY accounts
  const accountQuery = {
    workspaceId,
    accountNature: { $in: ["ASSET", "LIABILITY", "EQUITY"] },
    isDeleted: false,
  };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    accountQuery.companyId = companyId;
  }
  const accounts = await Account.find(accountQuery)
    .select("_id accountName accountCode accountNature accountCategory")
    .lean();

  const accountIds = accounts.map((a) => a._id);

  const asOfTarget = filters.asOfDate || filters.endDate || null;
  let balanceMap = {};

  if (asOfTarget) {
    // Cumulative snapshot as of end-of-day IST for Balance Sheet accounts (matches P&L endDate!)
    const asOfEnd = String(asOfTarget).includes("T")
      ? new Date(asOfTarget)
      : getISTDayBounds(String(asOfTarget).trim()).endOfDay;
    const aggMatch = {
      workspaceId: new mongoose.Types.ObjectId(workspaceId),
      accountId: { $in: accountIds },
      voucherDate: { $lte: asOfEnd },
    };
    if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
      aggMatch.companyId = new mongoose.Types.ObjectId(companyId);
    }
    const ledgerTotals = await Ledger.aggregate([
      { $match: aggMatch },
      {
        $group: {
          _id: "$accountId",
          debitTotal: { $sum: "$debit" },
          creditTotal: { $sum: "$credit" },
        },
      },
    ]);
    for (const row of ledgerTotals) {
      balanceMap[row._id.toString()] = {
        debitTotal: round2(row.debitTotal),
        creditTotal: round2(row.creditTotal),
      };
    }
  } else {
    const balanceQuery = {
      workspaceId,
      accountId: { $in: accountIds },
    };
    if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
      balanceQuery.companyId = companyId;
    }
    const balances = await AccountBalance.find(balanceQuery)
      .select("accountId debitTotal creditTotal balance balanceType")
      .lean();

    for (const b of balances) {
      balanceMap[b.accountId.toString()] = b;
    }
  }

  const assets = [];
  const liabilities = [];
  const equity = [];
  let totalAssets = 0;
  let totalLiabilitiesAndEquity = 0;

  for (const account of accounts) {
    const b = balanceMap[account._id.toString()] || { debitTotal: 0, creditTotal: 0, balance: 0, balanceType: "dr" };

    let netAmount = 0;

    if (account.accountNature === "ASSET") {
      // Assets are debit-nature: debitTotal - creditTotal
      netAmount = round2(b.debitTotal - b.creditTotal);
      assets.push({
        accountId: account._id,
        accountCode: account.accountCode,
        accountName: account.accountName,
        accountCategory: account.accountCategory,
        amount: netAmount,
      });
      totalAssets = round2(totalAssets + netAmount);
    } else if (account.accountNature === "LIABILITY") {
      // Liabilities are credit-nature: creditTotal - debitTotal
      netAmount = round2(b.creditTotal - b.debitTotal);
      liabilities.push({
        accountId: account._id,
        accountCode: account.accountCode,
        accountName: account.accountName,
        accountCategory: account.accountCategory,
        amount: netAmount,
      });
      totalLiabilitiesAndEquity = round2(totalLiabilitiesAndEquity + netAmount);
    } else if (account.accountNature === "EQUITY") {
      // Equity accounts: credit-nature
      netAmount = round2(b.creditTotal - b.debitTotal);
      equity.push({
        accountId: account._id,
        accountCode: account.accountCode,
        accountName: account.accountName,
        accountCategory: account.accountCategory,
        amount: netAmount,
      });
      totalLiabilitiesAndEquity = round2(totalLiabilitiesAndEquity + netAmount);
    }
  }

  // Add Retained Earnings (Net Profit) using the EXACT same cumulative date bound as BS accounts
  const plResult = await getProfitLoss(
    workspaceId,
    companyId,
    asOfTarget ? { endDate: asOfTarget } : {}
  );
  const retainedEarnings = round2(plResult.netProfit || 0);
  totalLiabilitiesAndEquity = round2(totalLiabilitiesAndEquity + retainedEarnings);

  assets.sort((a, b) => a.accountCode.localeCompare(b.accountCode));
  liabilities.sort((a, b) => a.accountCode.localeCompare(b.accountCode));
  equity.sort((a, b) => a.accountCode.localeCompare(b.accountCode));

  const isBalanced = Math.abs(totalAssets - totalLiabilitiesAndEquity) < 0.01;

  return {
    assets,
    liabilities,
    equity,
    retainedEarnings,
    totalAssets,
    totalLiabilitiesAndEquity,
    isBalanced,
  };
};

// ────────────────────────────────────────────────────────────────
// GST REPORT
// ────────────────────────────────────────────────────────────────

/**
 * GST summary from ledger entries on GST accounts.
 * GSTR1 = Output GST (Sales side)
 * GSTR2 = Input GST (Purchase side)
 * SUMMARY = Both combined
 */
const getGstReport = async (workspaceId, companyId, filters = {}) => {
  if (
    !mongoose.Types.ObjectId.isValid(workspaceId) ||
    (companyId && !mongoose.Types.ObjectId.isValid(companyId))
  ) {
    return { outputGst: [], inputGst: [], totalOutputGst: 0, totalInputGst: 0, netGstPayable: 0 };
  }

  const { startDate, endDate, type = "SUMMARY" } = filters;

  // Find all GST category accounts
  const accountQuery = {
    workspaceId,
    accountCategory: "GST",
    isDeleted: false,
  };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    accountQuery.companyId = companyId;
  }
  const gstAccounts = await Account.find(accountQuery)
    .select("_id accountName accountCode accountNature")
    .lean();

  if (gstAccounts.length === 0) {
    return { outputGst: [], inputGst: [], totalOutputGst: 0, totalInputGst: 0, netGstPayable: 0 };
  }

  const gstAccountIds = gstAccounts.map((a) => a._id);

  const dateFilter = buildDateRangeFilter(startDate, endDate);

  const ledgerFilter = {
    workspaceId,
    accountId: { $in: gstAccountIds },
  };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    ledgerFilter.companyId = companyId;
  }

  if (dateFilter) {
    ledgerFilter.voucherDate = dateFilter;
  }

  const gstEntries = await Ledger.find(ledgerFilter)
    .populate("accountId", "accountName accountCode accountNature")
    .populate("voucherId", "voucherType referenceNumber narration status voucherDate voucherNumber")
    .sort({ updatedAt: -1, createdAt: -1, _id: -1 })
    .lean();

  const outputGst = []; // creditTotal > debitTotal → liability (collected from customer)
  const inputGst = [];  // debitTotal > creditTotal → asset (paid to supplier)

  // Aggregate per account
  const accountSummary = {};
  for (const entry of gstEntries) {
    const accId = entry.accountId._id.toString();
    if (!accountSummary[accId]) {
      accountSummary[accId] = {
        accountId: entry.accountId._id,
        accountCode: entry.accountId.accountCode,
        accountName: entry.accountId.accountName,
        accountNature: entry.accountId.accountNature,
        totalDebit: 0,
        totalCredit: 0,
        entries: [],
      };
    }
    accountSummary[accId].totalDebit += entry.debit || 0;
    accountSummary[accId].totalCredit += entry.credit || 0;
    accountSummary[accId].entries.push(entry);
  }

  let totalOutputGst = 0;
  let totalInputGst = 0;

  for (const summary of Object.values(accountSummary)) {
    const netCredit = summary.totalCredit - summary.totalDebit;

    if (netCredit >= 0) {
      // Output GST: credit-side dominant (LIABILITY)
      outputGst.push({ ...summary, netAmount: netCredit });
      totalOutputGst += netCredit;
    } else {
      // Input GST: debit-side dominant (ASSET / recoverable)
      const netDebit = summary.totalDebit - summary.totalCredit;
      inputGst.push({ ...summary, netAmount: netDebit });
      totalInputGst += netDebit;
    }
  }

  const netGstPayable = totalOutputGst - totalInputGst;

  const result = {
    totalOutputGst,
    totalInputGst,
    netGstPayable,
    netGstPayableType: netGstPayable >= 0 ? "PAYABLE" : "REFUNDABLE",
  };

  if (type === "GSTR1") {
    return { ...result, outputGst };
  } else if (type === "GSTR2") {
    return { ...result, inputGst };
  }

  return { ...result, outputGst, inputGst };
};

// ────────────────────────────────────────────────────────────────
export default {
  getTrialBalance,
  getGeneralLedger,
  getCustomerLedger,
  getSupplierLedger,
  getEmployeeLedger,
  getCashBook,
  getBankBook,
  getProfitLoss,
  getBalanceSheet,
  getGstReport,
};

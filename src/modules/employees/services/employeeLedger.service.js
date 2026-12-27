import crypto from "crypto";
import accountRepository from "../../finance/chart-of-accounts/repositories/account.repository.js";
import accountGroupRepository from "../../finance/chart-of-accounts/repositories/accountGroup.repository.js";
import accountBalanceRepository from "../../finance/account-balances/repositories/accountBalance.repository.js";
import AccountBalance from "../../finance/account-balances/models/accountBalance.model.js";
import Employee from "../models/employee.model.js";

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export const EMPLOYEE_LEDGERS_GROUP_CODE = "EMPLOYEE_LEDGERS";
export const EMPLOYEE_LEDGERS_GROUP_NAME = "Employee Ledgers";

const isDuplicateKeyError = (err) =>
  err?.code === 11000 ||
  err?.name === "MongoServerError" ||
  String(err?.message || "").includes("E11000");

/**
 * Ensures the `CURRENT_LIABILITIES -> EMPLOYEE_LEDGERS` COA group exists for a company.
 */
export const ensureEmployeeLedgersGroup = async (
  workspaceId,
  companyId,
  userId = null,
  session = null
) => {
  let empGroup =
    (await accountGroupRepository.findGroupByCode(
      companyId,
      EMPLOYEE_LEDGERS_GROUP_CODE,
      { session }
    )) ||
    (await accountGroupRepository.findGroupByName(
      companyId,
      EMPLOYEE_LEDGERS_GROUP_NAME,
      { session }
    ));

  if (empGroup) return empGroup;

  let currentLiabilities =
    (await accountGroupRepository.findGroupByCode(
      companyId,
      "CURRENT_LIABILITIES",
      { session }
    )) ||
    (await accountGroupRepository.findGroupByName(
      companyId,
      "Current Liabilities",
      { session }
    ));

  if (!currentLiabilities) {
    try {
      currentLiabilities = await accountGroupRepository.createGroup(
        {
          workspaceId,
          companyId,
          groupCode: "CURRENT_LIABILITIES",
          groupName: "Current Liabilities",
          parentGroupId: null,
          nature: "LIABILITY",
          isSystemGroup: true,
          createdBy: userId,
        },
        { session }
      );
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        currentLiabilities =
          (await accountGroupRepository.findGroupByCode(
            companyId,
            "CURRENT_LIABILITIES",
            { session }
          )) ||
          (await accountGroupRepository.findGroupByName(
            companyId,
            "Current Liabilities",
            { session }
          ));
      }
      if (!currentLiabilities) throw err;
    }
  }

  try {
    empGroup = await accountGroupRepository.createGroup(
      {
        workspaceId,
        companyId,
        groupCode: EMPLOYEE_LEDGERS_GROUP_CODE,
        groupName: EMPLOYEE_LEDGERS_GROUP_NAME,
        parentGroupId: currentLiabilities._id,
        nature: "LIABILITY",
        isSystemGroup: true,
        createdBy: userId,
      },
      { session }
    );
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      empGroup =
        (await accountGroupRepository.findGroupByCode(
          companyId,
          EMPLOYEE_LEDGERS_GROUP_CODE,
          { session }
        )) ||
        (await accountGroupRepository.findGroupByName(
          companyId,
          EMPLOYEE_LEDGERS_GROUP_NAME,
          { session }
        ));
    }
    if (!empGroup) throw err;
  }

  return empGroup;
};

/**
 * Formats the display name for an employee's personal COA ledger account (<= 120 chars).
 */
export const buildEmployeeAccountName = (employee = {}) => {
  const fullName = String(employee.fullName || "Employee").trim() || "Employee";
  const code = String(employee.employeeCode || "").trim().toUpperCase();
  const suffix = code ? ` (${code}) - Employee` : " - Employee";
  const maxNameLen = Math.max(2, 120 - suffix.length);
  return `${fullName.slice(0, maxNameLen).trim()}${suffix}`.slice(0, 120);
};

/**
 * Resolves a unique accountCode for an employee account (`EMP-2026-00001`, with fallback suffix on collision).
 */
export const buildEmployeeAccountCode = async (
  employee = {},
  companyId,
  session = null
) => {
  const rawCode = String(employee.employeeCode || "").trim().toUpperCase();
  const baseCode = rawCode
    ? rawCode.startsWith("EMP-")
      ? rawCode
      : `EMP-${rawCode}`
    : `EMP-${String(employee._id || Date.now()).slice(-6).toUpperCase()}`;

  const existing = await accountRepository.findAccountByCode(companyId, baseCode, {
    session,
  });
  if (!existing) return baseCode;

  return `${baseCode}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
};

/**
 * Ensures an Employee has a dedicated personal COA Account under EMPLOYEE_LEDGERS (`LIABILITY`).
 * Lazily provisions and links it if missing.
 */
export const ensureEmployeeLedgerAccount = async (
  employee,
  workspaceId,
  companyId,
  userId = null,
  session = null
) => {
  if (!employee) return null;

  const resolvedWorkspaceId = workspaceId || employee.workspaceId;
  const resolvedCompanyId =
    companyId || employee.companyId?._id || employee.companyId;

  if (employee.ledgerAccountId) {
    const existing = await accountRepository.findAccountByIdCompanyAndWorkspace(
      employee.ledgerAccountId,
      resolvedCompanyId,
      resolvedWorkspaceId,
      { session }
    );
    if (existing) return existing;
  }

  const empGroup = await ensureEmployeeLedgersGroup(
    resolvedWorkspaceId,
    resolvedCompanyId,
    userId,
    session
  );

  const accountCode = await buildEmployeeAccountCode(
    employee,
    resolvedCompanyId,
    session
  );
  const accountName = buildEmployeeAccountName(employee);
  const isInactive =
    employee.status === "inactive" || employee.status === "resigned";

  const ledgerAccount = await accountRepository.createAccount(
    {
      workspaceId: resolvedWorkspaceId,
      companyId: resolvedCompanyId,
      accountCode,
      accountName,
      accountGroupId: empGroup._id,
      accountNature: "LIABILITY",
      accountCategory: "EMPLOYEE",
      openingBalance: Number(employee.openingBalance || 0),
      openingBalanceType: employee.openingBalanceType || "cr",
      status: isInactive ? "inactive" : "active",
      isSystemAccount: false,
      createdBy: userId || employee.createdBy || null,
    },
    { session }
  );

  await accountBalanceRepository.ensureInitialAccountBalances([ledgerAccount], {
    session,
  });

  employee.ledgerAccountId = ledgerAccount._id;
  if (employee._id) {
    await Employee.findByIdAndUpdate(
      employee._id,
      { ledgerAccountId: ledgerAccount._id },
      { session }
    );
  }

  return ledgerAccount;
};

/**
 * Computes net Dr/Cr standing for an employee directly from AccountBalance (or opening fallback).
 * Credit > Debit => `cr` (Payable owed to employee)
 * Debit > Credit => `dr` (Advance held by employee)
 */
export const computeEmployeeLedgerStanding = async (
  employee,
  { session = null } = {}
) => {
  let totalDebit = 0;
  let totalCredit = 0;

  if (employee?.ledgerAccountId) {
    const ledgerId = employee.ledgerAccountId?._id || employee.ledgerAccountId;
    const bal = await AccountBalance.findOne({ accountId: ledgerId })
      .select("debitTotal creditTotal")
      .session(session || null)
      .lean();

    if (bal) {
      totalDebit = round2(bal.debitTotal || 0);
      totalCredit = round2(bal.creditTotal || 0);
    } else {
      const op = round2(employee.openingBalance || 0);
      const opType = String(employee.openingBalanceType || "cr").toLowerCase();
      totalDebit = opType === "dr" ? op : 0;
      totalCredit = opType === "cr" ? op : 0;
    }
  } else if (employee) {
    const op = round2(employee.openingBalance || 0);
    const opType = String(employee.openingBalanceType || "cr").toLowerCase();
    totalDebit = opType === "dr" ? op : 0;
    totalCredit = opType === "cr" ? op : 0;
  }

  const diff = round2(totalCredit - totalDebit);
  const outstandingAmount = round2(Math.abs(diff));
  const balanceType =
    outstandingAmount <= 0.005 ? "settled" : diff > 0 ? "cr" : "dr";

  return {
    totalDebit,
    totalCredit,
    outstandingAmount,
    balanceType,
    payableBalance: diff > 0.005 ? round2(diff) : 0,
    advanceBalance: diff < -0.005 ? round2(Math.abs(diff)) : 0,
  };
};

/**
 * Syncs `employee.advanceBalance` from the employee's live personal ledger standing.
 */
export const syncEmployeeAdvanceBalanceFromLedger = async (
  employee,
  { session = null, persist = true } = {}
) => {
  if (!employee) return null;
  const standing = await computeEmployeeLedgerStanding(employee, { session });
  employee.advanceBalance = standing.advanceBalance;
  if (persist && employee._id) {
    await Employee.findByIdAndUpdate(
      employee._id,
      { advanceBalance: standing.advanceBalance },
      { session }
    );
  }
  return standing;
};

export default {
  EMPLOYEE_LEDGERS_GROUP_CODE,
  EMPLOYEE_LEDGERS_GROUP_NAME,
  ensureEmployeeLedgersGroup,
  buildEmployeeAccountName,
  buildEmployeeAccountCode,
  ensureEmployeeLedgerAccount,
  computeEmployeeLedgerStanding,
  syncEmployeeAdvanceBalanceFromLedger,
};

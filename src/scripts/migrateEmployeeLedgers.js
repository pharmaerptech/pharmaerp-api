/**
 * Database Migration Script — Employee Personal Ledger Accounts:
 *   1. Ensures `CURRENT_LIABILITIES -> EMPLOYEE_LEDGERS` COA group exists for each company.
 *   2. Provisions personal COA Account (`EMP-...`, category `EMPLOYEE`, nature `LIABILITY`) for every
 *      active employee missing `ledgerAccountId` and initializes `AccountBalance`.
 *   3. Backfills `payableAccountId` on historical `Expense` salary/advance vouchers where missing.
 *   4. Migrates pre-existing `employee.advanceBalance > 0` into `OB-` journal entry (`openingBalanceType: "dr"`)
 *      ONLY if the employee ledger has 0 prior Ledger entries (safe & idempotent on repeated runs).
 *   5. Recalculates AccountBalance and syncs `employee.advanceBalance`.
 *
 * Safe by default: runs in `--dry-run` mode unless `--apply` is explicitly passed.
 *
 * Usage:
 *   node src/scripts/migrateEmployeeLedgers.js --dry-run
 *   node src/scripts/migrateEmployeeLedgers.js --apply
 *   node src/scripts/migrateEmployeeLedgers.js --apply --company-id=<objectId>
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import mongoose from "mongoose";
import dotenv from "dotenv";

import Company from "../modules/organization/companies/models/company.model.js";
import Employee from "../modules/employees/models/employee.model.js";
import employeeLedgerService from "../modules/employees/services/employeeLedger.service.js";
import Expense from "../modules/finance/expenses/models/expense.model.js";
import Ledger from "../modules/finance/ledger/models/ledger.model.js";
import openingBalanceService from "../modules/finance/opening-balances/services/openingBalance.service.js";
import accountBalanceService from "../modules/finance/account-balances/services/accountBalance.service.js";

dotenv.config();

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export const parseEmployeeLedgerMigrationArgs = (argv = []) => {
  let dryRun = true;
  let companyId = null;

  for (const arg of argv) {
    if (arg === "--apply") dryRun = false;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg.startsWith("--company-id=")) {
      companyId = arg.split("=")[1]?.trim() || null;
    }
  }

  return { dryRun, companyId };
};

export const migrateCompanyEmployeeLedgers = async ({
  workspaceId,
  companyId,
  dryRun = true,
}) => {
  const summary = {
    workspaceId: String(workspaceId),
    companyId: String(companyId),
    dryRun,
    scannedEmployees: 0,
    employeesNeedingAccount: 0,
    accountsProvisioned: 0,
    vouchersNeedingBackfill: 0,
    vouchersBackfilled: 0,
    legacyAdvancesNeedingMigration: 0,
    legacyAdvancesMigrated: 0,
    skippedAlreadyLinked: 0,
  };

  const employees = await Employee.find({
    workspaceId,
    companyId,
    isDeleted: false,
  });

  summary.scannedEmployees = employees.length;

  if (dryRun) {
    summary.vouchersNeedingBackfill = await Expense.countDocuments({
      workspaceId,
      companyId,
      employeeId: { $ne: null },
      isDeleted: false,
      $or: [{ payableAccountId: null }, { payableAccountId: { $exists: false } }],
    });

    for (const emp of employees) {
      if (!emp.ledgerAccountId) {
        summary.employeesNeedingAccount += 1;
        if (Number(emp.advanceBalance || 0) > 0.005) {
          summary.legacyAdvancesNeedingMigration += 1;
        }
      } else {
        summary.skippedAlreadyLinked += 1;
      }
    }

    return summary;
  }

  if (employees.length > 0) {
    await employeeLedgerService.ensureEmployeeLedgersGroup(
      workspaceId,
      companyId,
      null,
      null
    );
  }

  for (const emp of employees) {
    if (!emp.ledgerAccountId) {
      summary.employeesNeedingAccount += 1;
      await employeeLedgerService.ensureEmployeeLedgerAccount(
        emp,
        workspaceId,
        companyId,
        emp.createdBy || null,
        null
      );
      summary.accountsProvisioned += 1;
    } else {
      summary.skippedAlreadyLinked += 1;
    }

    const ledgerId = emp.ledgerAccountId?._id || emp.ledgerAccountId;
    if (!ledgerId) continue;

    const updVouchers = await Expense.updateMany(
      {
        workspaceId,
        companyId,
        employeeId: emp._id,
        isDeleted: false,
        $or: [{ payableAccountId: null }, { payableAccountId: { $exists: false } }],
      },
      { $set: { payableAccountId: ledgerId } }
    );
    summary.vouchersBackfilled += Number(updVouchers?.modifiedCount || 0);

    const hasExistingLedger = await Ledger.exists({
      workspaceId,
      companyId,
      accountId: ledgerId,
    });

    const legacyAdv = round2(emp.advanceBalance || 0);
    if (!hasExistingLedger && legacyAdv > 0.005 && round2(emp.openingBalance || 0) === 0) {
      await openingBalanceService.postOpeningBalanceJournal(
        workspaceId,
        companyId,
        emp.createdBy || null,
        ledgerId,
        legacyAdv,
        "dr"
      );
      emp.openingBalance = legacyAdv;
      emp.openingBalanceType = "dr";
      await emp.save();
      summary.legacyAdvancesMigrated += 1;
    }

    await accountBalanceService.recalculateBalance(ledgerId, companyId, workspaceId);
    await employeeLedgerService.syncEmployeeAdvanceBalanceFromLedger(emp);
  }

  return summary;
};

export const runEmployeeLedgerMigration = async (argv = process.argv.slice(2)) => {
  const opts = parseEmployeeLedgerMigrationArgs(argv);
  const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!mongoUri) {
    throw new Error("MONGODB_URI not set in environment.");
  }

  await mongoose.connect(mongoUri);
  console.log(`Connected to MongoDB (dryRun=${opts.dryRun})`);

  try {
    const companyQuery = { isDeleted: { $ne: true } };
    if (opts.companyId) companyQuery._id = opts.companyId;
    const companies = await Company.find(companyQuery).lean();

    const companyResults = [];
    for (const company of companies) {
      const res = await migrateCompanyEmployeeLedgers({
        workspaceId: company.workspaceId,
        companyId: company._id,
        dryRun: opts.dryRun,
      });
      companyResults.push(res);
    }

    const report = { opts, companyResults };
    console.log("Employee Ledger Migration Summary:", JSON.stringify(report, null, 2));
    return report;
  } finally {
    await mongoose.disconnect();
  }
};

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  runEmployeeLedgerMigration().catch((err) => {
    console.error("Employee ledger migration failed:", err);
    process.exit(1);
  });
}

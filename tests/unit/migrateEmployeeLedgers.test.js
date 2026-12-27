import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";

import Employee from "../../src/modules/employees/models/employee.model.js";
import Expense from "../../src/modules/finance/expenses/models/expense.model.js";
import Ledger from "../../src/modules/finance/ledger/models/ledger.model.js";
import employeeLedgerService from "../../src/modules/employees/services/employeeLedger.service.js";
import openingBalanceService from "../../src/modules/finance/opening-balances/services/openingBalance.service.js";
import accountBalanceService from "../../src/modules/finance/account-balances/services/accountBalance.service.js";
import {
  parseEmployeeLedgerMigrationArgs,
  migrateCompanyEmployeeLedgers,
} from "../../src/scripts/migrateEmployeeLedgers.js";

describe("Employee Personal Ledger Migration Script (Task 2.4)", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("parses --dry-run (default), --apply, and --company-id flags", () => {
    expect(parseEmployeeLedgerMigrationArgs([])).toEqual({
      dryRun: true,
      companyId: null,
    });
    expect(parseEmployeeLedgerMigrationArgs(["--apply", `--company-id=${companyId}`])).toEqual({
      dryRun: false,
      companyId,
    });
  });

  it("reports counts in --dry-run mode without mutating database or posting journals", async () => {
    const emp1 = {
      _id: new mongoose.Types.ObjectId(),
      workspaceId,
      companyId,
      employeeCode: "EMP-2026-00001",
      fullName: "Ramesh Helper",
      ledgerAccountId: null,
      advanceBalance: 5000,
    };
    const emp2 = {
      _id: new mongoose.Types.ObjectId(),
      workspaceId,
      companyId,
      employeeCode: "EMP-2026-00002",
      fullName: "Sita Tech",
      ledgerAccountId: new mongoose.Types.ObjectId(),
      advanceBalance: 0,
    };

    jest.spyOn(Employee, "find").mockResolvedValue([emp1, emp2]);
    jest.spyOn(Expense, "countDocuments").mockResolvedValue(2);
    const ensureGroupSpy = jest.spyOn(employeeLedgerService, "ensureEmployeeLedgersGroup");
    const ensureAccSpy = jest.spyOn(employeeLedgerService, "ensureEmployeeLedgerAccount");
    const postObSpy = jest.spyOn(openingBalanceService, "postOpeningBalanceJournal");

    const summary = await migrateCompanyEmployeeLedgers({
      workspaceId,
      companyId,
      dryRun: true,
    });

    expect(ensureGroupSpy).not.toHaveBeenCalled();
    expect(ensureAccSpy).not.toHaveBeenCalled();
    expect(postObSpy).not.toHaveBeenCalled();
    expect(summary).toMatchObject({
      dryRun: true,
      scannedEmployees: 2,
      employeesNeedingAccount: 1,
      accountsProvisioned: 0,
      vouchersNeedingBackfill: 2,
      vouchersBackfilled: 0,
      legacyAdvancesNeedingMigration: 1,
      legacyAdvancesMigrated: 0,
      skippedAlreadyLinked: 1,
    });
  });

  it("idempotently provisions accounts, backfills unpaid vouchers, and migrates legacy advance in --apply mode", async () => {
    const emp1Id = new mongoose.Types.ObjectId();
    const emp1AccId = new mongoose.Types.ObjectId();
    const emp2Id = new mongoose.Types.ObjectId();
    const emp2AccId = new mongoose.Types.ObjectId();

    const emp1 = {
      _id: emp1Id,
      workspaceId,
      companyId,
      employeeCode: "EMP-2026-00001",
      fullName: "Ramesh Helper",
      ledgerAccountId: null,
      advanceBalance: 5000,
      openingBalance: 0,
      openingBalanceType: "cr",
      createdBy: new mongoose.Types.ObjectId(),
      save: jest.fn().mockResolvedValue(true),
    };
    const emp2 = {
      _id: emp2Id,
      workspaceId,
      companyId,
      employeeCode: "EMP-2026-00002",
      fullName: "Sita Tech",
      ledgerAccountId: emp2AccId,
      advanceBalance: 1000,
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Employee, "find").mockResolvedValue([emp1, emp2]);
    jest.spyOn(employeeLedgerService, "ensureEmployeeLedgersGroup").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      groupCode: "EMPLOYEE_LEDGERS",
    });
    const ensureAccSpy = jest
      .spyOn(employeeLedgerService, "ensureEmployeeLedgerAccount")
      .mockImplementation(async (emp) => {
        emp.ledgerAccountId = emp1AccId;
        return { _id: emp1AccId };
      });
    const expenseUpdateSpy = jest
      .spyOn(Expense, "updateMany")
      .mockResolvedValueOnce({ modifiedCount: 2 })
      .mockResolvedValueOnce({ modifiedCount: 0 });
    jest
      .spyOn(Ledger, "exists")
      .mockResolvedValueOnce(null) // emp1 has 0 ledger history -> migrate legacy 5000 advance as OB dr
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() }); // emp2 already has ledger history -> do NOT double migrate!
    const postObSpy = jest
      .spyOn(openingBalanceService, "postOpeningBalanceJournal")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId() });
    const recalcSpy = jest
      .spyOn(accountBalanceService, "recalculateBalance")
      .mockResolvedValue({ debitTotal: 5000, creditTotal: 0 });
    const syncSpy = jest
      .spyOn(employeeLedgerService, "syncEmployeeAdvanceBalanceFromLedger")
      .mockResolvedValue({ advanceBalance: 5000 });

    const summary = await migrateCompanyEmployeeLedgers({
      workspaceId,
      companyId,
      dryRun: false,
    });

    expect(ensureAccSpy).toHaveBeenCalledTimes(1);
    expect(expenseUpdateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId,
        companyId,
        employeeId: emp1Id,
      }),
      { $set: { payableAccountId: emp1AccId } }
    );
    expect(postObSpy).toHaveBeenCalledTimes(1);
    expect(postObSpy).toHaveBeenCalledWith(
      workspaceId,
      companyId,
      emp1.createdBy,
      emp1AccId,
      5000,
      "dr"
    );
    expect(emp1.openingBalance).toBe(5000);
    expect(emp1.openingBalanceType).toBe("dr");
    expect(recalcSpy).toHaveBeenCalledTimes(2);
    expect(syncSpy).toHaveBeenCalledTimes(2);
    expect(summary).toMatchObject({
      dryRun: false,
      scannedEmployees: 2,
      accountsProvisioned: 1,
      vouchersBackfilled: 2,
      legacyAdvancesMigrated: 1,
      skippedAlreadyLinked: 1,
    });
  });
});

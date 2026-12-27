import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";
import app from "../../src/app.js";
import env from "../../src/config/env.js";
import logger from "../../src/config/logger.js";
import { generateAccessToken } from "../../src/utils/jwt.js";
import authRepository from "../../src/modules/core/auth/repositories/auth.repository.js";
import workspaceRepository from "../../src/modules/organization/workspaces/repositories/workspace.repository.js";
import companyRepository from "../../src/modules/organization/companies/repositories/company.repository.js";
import memberAccessService from "../../src/modules/core/access-control/services/memberAccess.service.js";
import memberAccessRepository from "../../src/modules/core/access-control/repositories/memberAccess.repository.js";

import { ACCOUNT_CATEGORY } from "../../src/modules/finance/chart-of-accounts/constants/account.constant.js";
import { DEFAULT_GROUPS } from "../../src/modules/finance/chart-of-accounts/constants/defaultCOATemplate.constant.js";
import accountService from "../../src/modules/finance/chart-of-accounts/services/account.service.js";
import accountRepository from "../../src/modules/finance/chart-of-accounts/repositories/account.repository.js";
import accountGroupRepository from "../../src/modules/finance/chart-of-accounts/repositories/accountGroup.repository.js";
import accountBalanceRepository from "../../src/modules/finance/account-balances/repositories/accountBalance.repository.js";
import AccountBalance from "../../src/modules/finance/account-balances/models/accountBalance.model.js";
import Customer from "../../src/modules/parties/customers/models/customer.model.js";
import Supplier from "../../src/modules/parties/suppliers/models/supplier.model.js";
import Employee from "../../src/modules/employees/models/employee.model.js";
import employeeLedgerService from "../../src/modules/employees/services/employeeLedger.service.js";
import employeeService from "../../src/modules/employees/services/employee.service.js";
import employeeRepository from "../../src/modules/employees/repositories/employee.repository.js";
import branchRepository from "../../src/modules/organization/branches/repositories/branch.repository.js";
import sequenceCounterService from "../../src/modules/finance/shared/sequenceCounter.service.js";
import openingBalanceService from "../../src/modules/finance/opening-balances/services/openingBalance.service.js";
import ledgerService from "../../src/modules/finance/ledger/services/ledger.service.js";
import accountBalanceService from "../../src/modules/finance/account-balances/services/accountBalance.service.js";
import Account from "../../src/modules/finance/chart-of-accounts/models/account.model.js";
import Ledger from "../../src/modules/finance/ledger/models/ledger.model.js";
import JournalVoucher from "../../src/modules/finance/journal-vouchers/models/journalVoucher.model.js";
import JournalLine from "../../src/modules/finance/journal-vouchers/models/journalLine.model.js";
import Expense from "../../src/modules/finance/expenses/models/expense.model.js";
import ExpenseCategory from "../../src/modules/finance/expenses/models/expenseCategory.model.js";
import expenseCategoryService from "../../src/modules/finance/expenses/services/expenseCategory.service.js";
import expenseAccountingService from "../../src/modules/finance/expenses/services/expenseAccounting.service.js";
import expenseRepository from "../../src/modules/finance/expenses/repositories/expense.repository.js";
import journalVoucherService from "../../src/modules/finance/journal-vouchers/services/journalVoucher.service.js";
import journalCancellationService from "../../src/modules/finance/journal-vouchers/services/journalCancellation.service.js";
import financialPeriodRepository from "../../src/modules/finance/financial-periods/repositories/financialPeriod.repository.js";
import expenseService from "../../src/modules/finance/expenses/services/expense.service.js";
import salaryService from "../../src/modules/finance/salaries/services/salary.service.js";
import expensePaymentSourceService from "../../src/modules/finance/expenses/services/expensePaymentSource.service.js";
import BankAccount from "../../src/modules/finance/treasury/bank-management/bank-accounts/models/bankAccount.model.js";
import BranchCash from "../../src/modules/finance/treasury/cash-management/branch-cash/models/branchCash.model.js";
import BranchCashBalance from "../../src/modules/finance/treasury/cash-management/branch-cash/models/branchCashBalance.model.js";
import CompanyCash from "../../src/modules/finance/treasury/cash-management/company-cash/models/companyCash.model.js";
import CompanyCashBalance from "../../src/modules/finance/treasury/cash-management/company-cash/models/companyCashBalance.model.js";
import { BusinessDay } from "../../src/modules/operations/business-days/businessDay.model.js";
import { Shift } from "../../src/modules/operations/shifts/shift.model.js";
import { createSalarySchema } from "../../src/modules/finance/salaries/validations/salary.validation.js";
import * as salaryConstants from "../../src/modules/finance/salaries/constants/salary.constant.js";
import {
  createEmployeeSchema,
  listEmployeesQuerySchema,
  getEmployeeLedgerQuerySchema,
} from "../../src/modules/employees/validations/employee.validation.js";

describe("Employee Personal Ledger — COA Category, Group & Delete Protection (Task 1.1)", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("registers ACCOUNT_CATEGORY.EMPLOYEE and EMPLOYEE_LEDGERS default group under CURRENT_LIABILITIES", () => {
    expect(ACCOUNT_CATEGORY.EMPLOYEE).toBe("EMPLOYEE");
    const empGroup = DEFAULT_GROUPS.find((g) => g.groupCode === "EMPLOYEE_LEDGERS");
    expect(empGroup).toEqual({
      groupCode: "EMPLOYEE_LEDGERS",
      groupName: "Employee Ledgers",
      nature: "LIABILITY",
      parentGroupCode: "CURRENT_LIABILITIES",
    });
  });

  it("blocks deleting a Chart of Accounts ledger account linked to an active Employee", async () => {
    const accountId = new mongoose.Types.ObjectId().toString();

    jest
      .spyOn(accountRepository, "findAccountByIdCompanyAndWorkspace")
      .mockResolvedValue({
        _id: accountId,
        isSystemAccount: false,
      });
    jest.spyOn(Customer, "exists").mockResolvedValue(null);
    jest.spyOn(Supplier, "exists").mockResolvedValue(null);
    jest.spyOn(Employee, "exists").mockResolvedValue({ _id: new mongoose.Types.ObjectId() });

    await expect(
      accountService.deleteAccount(accountId, companyId, workspaceId, userId)
    ).rejects.toThrow(/active employee ledger/i);
  });
});

describe("Employee Personal Ledger — Schema, Validation & Provisioning Service (Task 1.2)", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("exposes ledgerAccountId, openingBalance, and openingBalanceType on Employee schema and validations", async () => {
    expect(Employee.schema.path("ledgerAccountId")).toBeDefined();
    expect(Employee.schema.path("openingBalance")).toBeDefined();
    expect(Employee.schema.path("openingBalanceType")).toBeDefined();

    const parsed = await createEmployeeSchema.validateAsync({
      fullName: "Ramesh Helper",
      openingBalance: 5000,
      openingBalanceType: "dr",
    });
    expect(parsed.openingBalance).toBe(5000);
    expect(parsed.openingBalanceType).toBe("dr");

    const listQ = await listEmployeesQuerySchema.validateAsync({
      balanceType: "cr",
    });
    expect(listQ.balanceType).toBe("cr");

    const parsedDefault = await createEmployeeSchema.validateAsync({
      fullName: "Default Advance Staff",
    });
    expect(parsedDefault.openingBalanceType).toBe("dr");

    const ledgerQ = await getEmployeeLedgerQuerySchema.validateAsync({
      page: 1,
      limit: 25,
      search: "SAL",
    });
    expect(ledgerQ.search).toBe("SAL");
  });

  it("ensureEmployeeLedgersGroup creates CURRENT_LIABILITIES and EMPLOYEE_LEDGERS idempotently", async () => {
    const liabGroupId = new mongoose.Types.ObjectId();
    const empGroupId = new mongoose.Types.ObjectId();

    jest
      .spyOn(accountGroupRepository, "findGroupByCode")
      .mockResolvedValueOnce(null) // EMPLOYEE_LEDGERS missing
      .mockResolvedValueOnce(null); // CURRENT_LIABILITIES missing
    jest.spyOn(accountGroupRepository, "findGroupByName").mockResolvedValue(null);

    const createGroupSpy = jest
      .spyOn(accountGroupRepository, "createGroup")
      .mockResolvedValueOnce({ _id: liabGroupId, groupCode: "CURRENT_LIABILITIES", nature: "LIABILITY" })
      .mockResolvedValueOnce({
        _id: empGroupId,
        groupCode: "EMPLOYEE_LEDGERS",
        parentGroupId: liabGroupId,
        nature: "LIABILITY",
      });

    const grp = await employeeLedgerService.ensureEmployeeLedgersGroup(
      workspaceId,
      companyId,
      userId,
      null
    );

    expect(createGroupSpy).toHaveBeenCalledTimes(2);
    expect(grp._id).toBe(empGroupId);
    expect(createGroupSpy.mock.calls[1][0]).toMatchObject({
      groupCode: "EMPLOYEE_LEDGERS",
      groupName: "Employee Ledgers",
      parentGroupId: liabGroupId,
      nature: "LIABILITY",
      isSystemGroup: true,
    });
  });

  it("ensureEmployeeLedgerAccount creates personal EMP account, initializes balance, and updates employee.ledgerAccountId", async () => {
    const empId = new mongoose.Types.ObjectId();
    const groupId = new mongoose.Types.ObjectId();
    const accId = new mongoose.Types.ObjectId();
    const employeeDoc = {
      _id: empId,
      workspaceId,
      companyId,
      employeeCode: "EMP-2026-00001",
      fullName: "Ramesh Helper",
      status: "active",
      openingBalance: 0,
      openingBalanceType: "cr",
      ledgerAccountId: null,
    };

    jest.spyOn(accountGroupRepository, "findGroupByCode").mockResolvedValue({
      _id: groupId,
      groupCode: "EMPLOYEE_LEDGERS",
      nature: "LIABILITY",
    });
    jest.spyOn(accountRepository, "findAccountByCode").mockResolvedValue(null);
    const createAccSpy = jest.spyOn(accountRepository, "createAccount").mockResolvedValue({
      _id: accId,
      accountCode: "EMP-2026-00001",
      accountName: "Ramesh Helper (EMP-2026-00001) - Employee",
      accountGroupId: groupId,
      accountNature: "LIABILITY",
      accountCategory: "EMPLOYEE",
    });
    const initBalSpy = jest
      .spyOn(accountBalanceRepository, "ensureInitialAccountBalances")
      .mockResolvedValue({ ok: 1 });
    const updateEmpSpy = jest.spyOn(Employee, "findByIdAndUpdate").mockResolvedValue(employeeDoc);

    const acc = await employeeLedgerService.ensureEmployeeLedgerAccount(
      employeeDoc,
      workspaceId,
      companyId,
      userId,
      null
    );

    expect(createAccSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        accountCode: "EMP-2026-00001",
        accountName: "Ramesh Helper (EMP-2026-00001) - Employee",
        accountGroupId: groupId,
        accountNature: "LIABILITY",
        accountCategory: "EMPLOYEE",
        isSystemAccount: false,
      }),
      { session: null }
    );
    expect(initBalSpy).toHaveBeenCalledTimes(1);
    expect(updateEmpSpy).toHaveBeenCalledWith(
      empId,
      { ledgerAccountId: accId },
      { session: null }
    );
    expect(String(employeeDoc.ledgerAccountId)).toBe(String(accId));
    expect(acc._id).toBe(accId);
  });

  it("computeEmployeeLedgerStanding computes exact DR advance, CR payable, and settled standings", async () => {
    const accId = new mongoose.Types.ObjectId();

    jest.spyOn(AccountBalance, "findOne").mockReturnValue({
      select: () => ({
        session: () => ({
          lean: jest.fn().mockResolvedValue({ debitTotal: 5000, creditTotal: 12000 }),
        }),
        lean: jest.fn().mockResolvedValue({ debitTotal: 5000, creditTotal: 12000 }),
      }),
    });

    const payable = await employeeLedgerService.computeEmployeeLedgerStanding({
      ledgerAccountId: accId,
      openingBalance: 0,
      openingBalanceType: "cr",
    });
    expect(payable).toEqual({
      totalDebit: 5000,
      totalCredit: 12000,
      outstandingAmount: 7000,
      balanceType: "cr",
      payableBalance: 7000,
      advanceBalance: 0,
    });

    jest.spyOn(AccountBalance, "findOne").mockReturnValue({
      select: () => ({
        session: () => ({
          lean: jest.fn().mockResolvedValue({ debitTotal: 5000, creditTotal: 0 }),
        }),
        lean: jest.fn().mockResolvedValue({ debitTotal: 5000, creditTotal: 0 }),
      }),
    });

    const advance = await employeeLedgerService.computeEmployeeLedgerStanding({
      ledgerAccountId: accId,
      openingBalance: 0,
      openingBalanceType: "cr",
    });
    expect(advance).toEqual({
      totalDebit: 5000,
      totalCredit: 0,
      outstandingAmount: 5000,
      balanceType: "dr",
      payableBalance: 0,
      advanceBalance: 5000,
    });
  });
});

describe("Employee Personal Ledger — CRUD, Endpoints & Aggregation (Task 1.3)", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const branchA = new mongoose.Types.ObjectId().toString();
  const branchB = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();

  const makeMockSession = () => ({
    startTransaction: jest.fn(),
    commitTransaction: jest.fn().mockResolvedValue(undefined),
    abortTransaction: jest.fn().mockResolvedValue(undefined),
    endSession: jest.fn(),
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("createEmployee provisions personal COA account and posts opening balance journal when openingBalance > 0", async () => {
    const empId = new mongoose.Types.ObjectId();
    const ledgerAccountId = new mongoose.Types.ObjectId();
    const mockSession = makeMockSession();

    jest.spyOn(mongoose, "startSession").mockResolvedValue(mockSession);
    jest.spyOn(branchRepository, "findBranchById").mockResolvedValue({
      _id: branchA,
      workspaceId,
      companyId,
      name: "Main Branch",
    });
    jest
      .spyOn(sequenceCounterService, "generateFormattedNumber")
      .mockResolvedValue("EMP-2026-00011");

    let createdDoc = null;
    jest.spyOn(employeeRepository, "createEmployee").mockImplementation(async (doc) => {
      createdDoc = { _id: empId, ...doc };
      return createdDoc;
    });
    jest
      .spyOn(employeeLedgerService, "ensureEmployeeLedgerAccount")
      .mockImplementation(async (emp) => {
        emp.ledgerAccountId = ledgerAccountId;
        return { _id: ledgerAccountId, accountCode: "EMP-2026-00011" };
      });
    const postOBSpy = jest
      .spyOn(openingBalanceService, "postOpeningBalanceJournal")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), voucherNumber: "OB-0001" });
    const syncSpy = jest
      .spyOn(employeeLedgerService, "syncEmployeeAdvanceBalanceFromLedger")
      .mockResolvedValue({
        totalDebit: 5000,
        totalCredit: 0,
        outstandingAmount: 5000,
        balanceType: "dr",
        payableBalance: 0,
        advanceBalance: 5000,
      });
    jest.spyOn(employeeRepository, "findById").mockImplementation(async () => ({
      ...createdDoc,
      ledgerAccountId,
      openingBalance: 5000,
      openingBalanceType: "dr",
      advanceBalance: 5000,
    }));
    jest.spyOn(employeeLedgerService, "computeEmployeeLedgerStanding").mockResolvedValue({
      totalDebit: 5000,
      totalCredit: 0,
      outstandingAmount: 5000,
      balanceType: "dr",
      payableBalance: 0,
      advanceBalance: 5000,
    });
    jest.spyOn(Ledger, "exists").mockResolvedValue(null);

    const res = await employeeService.createEmployee(
      workspaceId,
      companyId,
      userId,
      {
        branchId: branchA,
        fullName: "Raju Helper",
        openingBalance: 5000,
        openingBalanceType: "dr",
      },
      { isBusinessLevel: true, isStoreLevel: false, canViewSensitivePayout: true }
    );

    expect(postOBSpy).toHaveBeenCalledWith(
      workspaceId,
      companyId,
      userId,
      ledgerAccountId,
      5000,
      "dr",
      { session: mockSession }
    );
    expect(syncSpy).toHaveBeenCalled();
    expect(mockSession.commitTransaction).toHaveBeenCalled();
    expect(res.ledgerAccountId).toBe(ledgerAccountId);
    expect(res.balanceType).toBe("dr");
    expect(res.outstandingAmount).toBe(5000);
  });

  it("updateEmployee syncs personal accountName on rename and blocks openingBalance edits after non-OB ledger entries", async () => {
    const empId = new mongoose.Types.ObjectId();
    const accId = new mongoose.Types.ObjectId();
    const mockEmp = {
      _id: empId,
      workspaceId,
      companyId,
      branchId: branchA,
      employeeCode: "EMP-2026-00012",
      fullName: "Old Name",
      status: "active",
      openingBalance: 0,
      openingBalanceType: "cr",
      ledgerAccountId: accId,
      salaryConfig: {},
      address: {},
    };

    jest.spyOn(employeeRepository, "findById").mockResolvedValue(mockEmp);
    jest.spyOn(employeeRepository, "saveEmployee").mockResolvedValue(mockEmp);
    jest.spyOn(employeeRepository, "getEmployeeSalaryStats").mockResolvedValue({});
    jest.spyOn(employeeLedgerService, "computeEmployeeLedgerStanding").mockResolvedValue({
      totalDebit: 0,
      totalCredit: 12000,
      outstandingAmount: 12000,
      balanceType: "cr",
      payableBalance: 12000,
      advanceBalance: 0,
    });
    const accUpdateSpy = jest.spyOn(Account, "findByIdAndUpdate").mockResolvedValue({});

    // Block opening balance change when non-OB ledger entries exist
    jest.spyOn(Ledger, "exists").mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() });
    await expect(
      employeeService.updateEmployee(
        empId.toString(),
        workspaceId,
        companyId,
        userId,
        { openingBalance: 2500, openingBalanceType: "dr" },
        { isBusinessLevel: true }
      )
    ).rejects.toThrow(/opening balance.*after.*ledger/i);

    // Rename without opening balance change succeeds and updates COA Account name
    jest.spyOn(Ledger, "exists").mockResolvedValue({ _id: new mongoose.Types.ObjectId() });
    await employeeService.updateEmployee(
      empId.toString(),
      workspaceId,
      companyId,
      userId,
      { fullName: "New Name" },
      { isBusinessLevel: true }
    );

    expect(accUpdateSpy).toHaveBeenCalledWith(
      accId,
      expect.objectContaining({
        accountName: "New Name (EMP-2026-00012) - Employee",
      })
    );
  });

  it("deleteEmployee blocks non-zero CR payable balance and cleans up unused COA account", async () => {
    const empId = new mongoose.Types.ObjectId();
    const accId = new mongoose.Types.ObjectId();

    // Case 1: Outstanding CR payable balance
    jest.spyOn(employeeRepository, "findById").mockResolvedValueOnce({
      _id: empId,
      workspaceId,
      companyId,
      fullName: "Kiran Tech",
      advanceBalance: 0,
      ledgerAccountId: accId,
    });
    jest.spyOn(employeeLedgerService, "computeEmployeeLedgerStanding").mockResolvedValueOnce({
      totalDebit: 0,
      totalCredit: 7000,
      outstandingAmount: 7000,
      balanceType: "cr",
      payableBalance: 7000,
      advanceBalance: 0,
    });

    await expect(
      employeeService.deleteEmployee(empId.toString(), workspaceId, companyId, userId, {
        isBusinessLevel: true,
        isStoreLevel: false,
      })
    ).rejects.toThrow(/payable balance/i);

    // Case 2: Zero balance & no ledger activity -> deletes employee & cleans up unused COA account
    const deletableEmp = {
      _id: empId,
      workspaceId,
      companyId,
      employeeCode: "EMP-2026-00013",
      fullName: "Zero Staff",
      advanceBalance: 0,
      ledgerAccountId: accId,
      isDeleted: false,
    };
    jest.spyOn(employeeRepository, "findById").mockResolvedValueOnce(deletableEmp);
    jest.spyOn(employeeLedgerService, "computeEmployeeLedgerStanding").mockResolvedValueOnce({
      totalDebit: 0,
      totalCredit: 0,
      outstandingAmount: 0,
      balanceType: "settled",
      payableBalance: 0,
      advanceBalance: 0,
    });
    jest.spyOn(employeeRepository, "findUnpaidSalaryExpenseCount").mockResolvedValueOnce(0);
    jest.spyOn(employeeRepository, "saveEmployee").mockResolvedValueOnce(deletableEmp);
    jest.spyOn(Ledger, "exists").mockResolvedValueOnce(null);
    const deleteAccRepoSpy = jest
      .spyOn(accountRepository, "deleteAccountById")
      .mockResolvedValueOnce({ _id: accId });

    await employeeService.deleteEmployee(empId.toString(), workspaceId, companyId, userId, {
      isBusinessLevel: true,
      isStoreLevel: false,
    });

    expect(deletableEmp.isDeleted).toBe(true);
    expect(deleteAccRepoSpy).toHaveBeenCalledWith(accId, companyId, workspaceId, userId);
  });

  it("getEmployeeLedger, getEmployeeOutstanding, and recalculateEmployeeLedger enforce Store isolation and return standing", async () => {
    const empId = new mongoose.Types.ObjectId();
    const accId = new mongoose.Types.ObjectId();
    const storeEmp = {
      _id: empId,
      workspaceId,
      companyId,
      branchId: { _id: branchB, name: "Branch B" },
      employeeCode: "EMP-2026-00014",
      fullName: "Store B Staff",
      openingBalance: 0,
      openingBalanceType: "cr",
      ledgerAccountId: null,
    };

    jest.spyOn(employeeRepository, "findById").mockResolvedValue(storeEmp);

    await expect(
      employeeService.getEmployeeLedger(empId.toString(), workspaceId, companyId, {}, {
        isStoreLevel: true,
        branchId: branchA,
      })
    ).rejects.toThrow(/another branch/i);

    // Same branch succeeds & lazy-provisions ledgerAccountId
    jest
      .spyOn(employeeLedgerService, "ensureEmployeeLedgerAccount")
      .mockImplementation(async (emp) => {
        emp.ledgerAccountId = accId;
        return { _id: accId, accountCode: "EMP-2026-00014", accountName: "Store B Staff (EMP-2026-00014) - Employee" };
      });
    jest.spyOn(Account, "findById").mockReturnValue({
      select: () => ({
        lean: jest.fn().mockResolvedValue({
          _id: accId,
          accountCode: "EMP-2026-00014",
          accountName: "Store B Staff (EMP-2026-00014) - Employee",
        }),
      }),
    });
    jest.spyOn(ledgerService, "getLedger").mockResolvedValue({
      entries: [{ _id: "l1", debit: 0, credit: 12000, voucherNumber: "SAL-001" }],
      total: 1,
      page: 1,
      limit: 25,
      meta: { totalDebit: 0, totalCredit: 12000 },
    });
    jest.spyOn(employeeLedgerService, "computeEmployeeLedgerStanding").mockResolvedValue({
      totalDebit: 0,
      totalCredit: 12000,
      outstandingAmount: 12000,
      balanceType: "cr",
      payableBalance: 12000,
      advanceBalance: 0,
    });

    const ledgerRes = await employeeService.getEmployeeLedger(
      empId.toString(),
      workspaceId,
      companyId,
      { page: 1, limit: 25 },
      { isStoreLevel: true, branchId: branchB }
    );
    expect(ledgerRes.entries).toHaveLength(1);
    expect(ledgerRes.standing.payableBalance).toBe(12000);
    expect(ledgerRes.employee.accountCode).toBe("EMP-2026-00014");

    const outRes = await employeeService.getEmployeeOutstanding(
      empId.toString(),
      workspaceId,
      companyId,
      { isStoreLevel: true, branchId: branchB }
    );
    expect(outRes.payableBalance).toBe(12000);
    expect(outRes.balanceType).toBe("cr");

    const recalcBalSpy = jest
      .spyOn(accountBalanceService, "recalculateBalance")
      .mockResolvedValue({ debitTotal: 0, creditTotal: 12000 });
    const syncSpy = jest
      .spyOn(employeeLedgerService, "syncEmployeeAdvanceBalanceFromLedger")
      .mockResolvedValue({
        totalDebit: 0,
        totalCredit: 12000,
        outstandingAmount: 12000,
        balanceType: "cr",
        payableBalance: 12000,
        advanceBalance: 0,
      });

    const recalcRes = await employeeService.recalculateEmployeeLedger(
      empId.toString(),
      workspaceId,
      companyId,
      userId,
      { isStoreLevel: true, branchId: branchB }
    );
    expect(recalcBalSpy).toHaveBeenCalledWith(accId, companyId, workspaceId);
    expect(syncSpy).toHaveBeenCalled();
    expect(recalcRes.standing.payableBalance).toBe(12000);
  });

  it("employeeRepository.listEmployees joins accountbalances, filters by balanceType, and computes netPayrollBalance summary", async () => {
    let capturedPipeline = null;
    jest.spyOn(Employee, "aggregate").mockImplementation(async (pipeline) => {
      capturedPipeline = pipeline;
      return [
        {
          summary: [
            {
              totalEmployees: 2,
              activeCount: 2,
              inactiveCount: 0,
              erpLinkedCount: 1,
              nonErpCount: 1,
              estimatedMonthlyPayroll: 24000,
              totalAdvanceHeld: 5000,
              totalPayableCr: 12000,
              totalAdvanceDr: 5000,
            },
          ],
          rows: [
            {
              _id: "1",
              fullName: "Ramesh",
              totalDebit: 5000,
              totalCredit: 12000,
              outstandingAmount: 7000,
              balanceType: "cr",
              payableBalance: 7000,
              advanceBalance: 0,
            },
          ],
        },
      ];
    });

    const res = await employeeRepository.listEmployees(workspaceId, companyId, {
      branchId: branchA,
      balanceType: "cr",
      page: 1,
      limit: 25,
    });

    expect(capturedPipeline[0].$match.workspaceId).toBeInstanceOf(mongoose.Types.ObjectId);
    const hasLookup = capturedPipeline.some(
      (s) => s.$lookup && s.$lookup.from === "accountbalances"
    );
    const hasBalFilter = capturedPipeline.some(
      (s) => s.$match && s.$match.balanceType === "cr"
    );
    expect(hasLookup).toBe(true);
    expect(hasBalFilter).toBe(true);
    expect(res.summary.totalPayableCr).toBe(12000);
    expect(res.summary.totalAdvanceDr).toBe(5000);
    expect(res.summary.netPayrollBalance).toBe(7000);
    expect(res.summary.netPayrollBalanceType).toBe("cr");
  });
});

describe("Employee Personal Ledger — Salary Recording & Settlement Modes (Task 2.1)", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const branchId = new mongoose.Types.ObjectId().toString();
  const employeeId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();
  const bankAccountId = new mongoose.Types.ObjectId().toString();
  const mockUser = { _id: userId, fullName: "Owner Admin", email: "owner@pharma.test" };

  const makeMockSession = () => ({
    startTransaction: jest.fn(),
    commitTransaction: jest.fn().mockResolvedValue(undefined),
    abortTransaction: jest.fn().mockResolvedValue(undefined),
    endSession: jest.fn(),
    inTransaction: jest.fn().mockReturnValue(true),
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("allows direct FULL salary payout, allows ADVANCE without payPeriodMonth, and rejects UNPAID or PARTIAL modes", async () => {
    const fullSalary = await createSalarySchema.validateAsync({
      employeeId,
      paymentNature: "SALARY",
      payPeriodMonth: "2026-12",
      salaryAmount: 12000,
      advanceRecoveredAmount: 5000,
      paymentSplitMode: "CASH",
      cashPayment: {
        amount: 7000,
        cashPartition: "running",
        denominations: [{ denomination: 500, quantity: 14 }],
      },
    });
    expect(fullSalary.settlementMode).toBe("FULL");

    const advanceWithoutMonth = await createSalarySchema.validateAsync({
      employeeId,
      paymentNature: "ADVANCE",
      salaryAmount: 5000,
      paymentSplitMode: "CASH",
    });
    expect(advanceWithoutMonth.paymentNature).toBe("ADVANCE");

    const advanceBlankMonth = await createSalarySchema.validateAsync({
      employeeId,
      paymentNature: "ADVANCE",
      payPeriodMonth: "",
      salaryAmount: 2500,
    });
    expect(advanceBlankMonth.payPeriodMonth).toBe("");

    await expect(
      createSalarySchema.validateAsync({
        employeeId,
        paymentNature: "SALARY",
        salaryAmount: 12000,
      })
    ).rejects.toThrow();

    await expect(
      createSalarySchema.validateAsync({
        employeeId,
        paymentNature: "SALARY",
        payPeriodMonth: "2026-12",
        salaryAmount: 12000,
        settlementMode: "UNPAID",
      })
    ).rejects.toThrow();

    await expect(
      createSalarySchema.validateAsync({
        employeeId,
        paymentNature: "SALARY",
        payPeriodMonth: "2026-12",
        salaryAmount: 12000,
        settlementMode: "PARTIAL",
      })
    ).rejects.toThrow();
  });

  it("posts ADVANCE directly to Dr Employee Personal Ledger / Cr Cash and syncs advanceBalance from ledger", async () => {
    const fakeSession = makeMockSession();
    const empLedgerAccId = new mongoose.Types.ObjectId();
    const cashAccId = new mongoose.Types.ObjectId();
    const jvId = new mongoose.Types.ObjectId();
    const salDocId = new mongoose.Types.ObjectId();

    const employeeDoc = {
      _id: employeeId,
      workspaceId,
      companyId,
      branchId,
      employeeCode: "EMP-2026-00021",
      fullName: "Ramesh Helper",
      designation: "helper",
      employmentType: "full_time",
      advanceBalance: 0,
      ledgerAccountId: empLedgerAccId,
      salaryConfig: { salaryCycle: "MONTHLY", baseSalary: 12000 },
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);
    jest.spyOn(Employee, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(employeeDoc),
    });
    jest.spyOn(financialPeriodRepository, "assertPeriodOpen").mockResolvedValue({ _id: new mongoose.Types.ObjectId() });
    jest.spyOn(expenseCategoryService, "ensureDefaultCategories").mockResolvedValue([]);
    jest.spyOn(ExpenseCategory, "findOne").mockReturnValue({
      sort: () => ({ session: jest.fn().mockResolvedValue({ _id: new mongoose.Types.ObjectId() }) }),
    });
    jest
      .spyOn(employeeLedgerService, "ensureEmployeeLedgerAccount")
      .mockResolvedValue({
        _id: empLedgerAccId,
        accountCode: "EMP-2026-00021",
        accountName: "Ramesh Helper (EMP-2026-00021) - Employee",
      });
    jest.spyOn(employeeLedgerService, "computeEmployeeLedgerStanding").mockResolvedValue({
      totalDebit: 0,
      totalCredit: 0,
      outstandingAmount: 0,
      balanceType: "settled",
      payableBalance: 0,
      advanceBalance: 0,
    });
    jest.spyOn(expenseAccountingService, "prepareSalaryPayments").mockResolvedValue({
      preparedCash: {
        sourceType: "CASH_COUNTER",
        cashPartition: "running",
        paymentMode: "CASH",
        payAmount: 5000,
        branchId,
        denominations: [{ denomination: 500, quantity: 10, subtotal: 5000 }],
        creditAccountId: cashAccId,
      },
      preparedBank: null,
      preparedList: [
        {
          sourceType: "CASH_COUNTER",
          cashPartition: "running",
          paymentMode: "CASH",
          payAmount: 5000,
          branchId,
          denominations: [{ denomination: 500, quantity: 10, subtotal: 5000 }],
          creditAccountId: cashAccId,
        },
      ],
      cashAmount: 5000,
      bankAmount: 0,
    });
    jest.spyOn(sequenceCounterService, "generateFormattedNumber").mockResolvedValue("SAL-2026-00101");
    const jvSpy = jest.spyOn(journalVoucherService, "createJournalVoucher").mockResolvedValue({
      _id: jvId,
      voucherNumber: "JV-101",
    });

    let capturedExpense = null;
    const createdDoc = {
      _id: salDocId,
      expenseNumber: "SAL-2026-00101",
      title: "Salary Advance — Ramesh Helper (2026-12)",
      payments: [],
      save: jest.fn().mockResolvedValue(true),
    };
    jest.spyOn(expenseRepository, "createExpense").mockImplementation(async (doc) => {
      capturedExpense = doc;
      return createdDoc;
    });
    jest.spyOn(expenseAccountingService, "recordPaymentTreasuryEntry").mockResolvedValue({
      cashTransactionId: new mongoose.Types.ObjectId(),
      bankTransactionId: null,
    });
    const syncSpy = jest
      .spyOn(employeeLedgerService, "syncEmployeeAdvanceBalanceFromLedger")
      .mockImplementation(async (emp) => {
        emp.advanceBalance = 5000;
        return {
          totalDebit: 5000,
          totalCredit: 0,
          outstandingAmount: 5000,
          balanceType: "dr",
          payableBalance: 0,
          advanceBalance: 5000,
        };
      });
    jest.spyOn(expenseRepository, "findById").mockResolvedValue({ ...createdDoc });

    await salaryService.recordSalary(
      workspaceId,
      mockUser,
      {
        employeeId,
        paymentNature: "ADVANCE",
        payPeriodMonth: "2026-12",
        salaryAmount: 5000,
        paymentSplitMode: "CASH",
        cashPayment: {
          amount: 5000,
          cashPartition: "running",
          denominations: [{ denomination: 500, quantity: 10 }],
        },
      },
      { branchId, isStoreLevel: true }
    );

    const lines = jvSpy.mock.calls[0][3].lines;
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ accountId: String(empLedgerAccId), debit: 5000, credit: 0 });
    expect(lines[1]).toMatchObject({ accountId: String(cashAccId), debit: 0, credit: 5000 });
    expect(capturedExpense.payableAccountId).toEqual(empLedgerAccId);
    expect(syncSpy).toHaveBeenCalled();
    expect(employeeDoc.advanceBalance).toBe(5000);
  });

  it("books SALARY deducting ₹5,000 advance and directly paying remaining ₹7,000 via 4 balanced JV lines with zero due", async () => {
    const fakeSession = makeMockSession();
    const empLedgerAccId = new mongoose.Types.ObjectId();
    const salaryAccId = new mongoose.Types.ObjectId();
    const cashAccId = new mongoose.Types.ObjectId();
    const jvId = new mongoose.Types.ObjectId();
    const salDocId = new mongoose.Types.ObjectId();

    const employeeDoc = {
      _id: employeeId,
      workspaceId,
      companyId,
      branchId,
      employeeCode: "EMP-2026-00021",
      fullName: "Ramesh Helper",
      designation: "helper",
      employmentType: "full_time",
      advanceBalance: 5000,
      ledgerAccountId: empLedgerAccId,
      salaryConfig: { salaryCycle: "MONTHLY", baseSalary: 12000 },
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);
    jest.spyOn(Employee, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(employeeDoc),
    });
    jest.spyOn(financialPeriodRepository, "assertPeriodOpen").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
    });
    jest.spyOn(expenseCategoryService, "ensureDefaultCategories").mockResolvedValue([]);
    jest.spyOn(ExpenseCategory, "findOne").mockReturnValue({
      sort: () => ({
        session: jest
          .fn()
          .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), defaultAccountId: salaryAccId }),
      }),
    });
    jest.spyOn(Account, "findOne").mockReturnValue({
      session: jest
        .fn()
        .mockResolvedValue({ _id: salaryAccId, accountCode: "SALARY-EXPENSE" }),
    });
    jest.spyOn(employeeLedgerService, "ensureEmployeeLedgerAccount").mockResolvedValue({
      _id: empLedgerAccId,
    });
    jest.spyOn(employeeLedgerService, "computeEmployeeLedgerStanding").mockResolvedValue({
      totalDebit: 5000,
      totalCredit: 0,
      outstandingAmount: 5000,
      balanceType: "dr",
      payableBalance: 0,
      advanceBalance: 5000,
    });
    const prepSpy = jest.spyOn(expenseAccountingService, "prepareSalaryPayments").mockResolvedValue({
      preparedCash: {
        sourceType: "CASH_COUNTER",
        cashPartition: "running",
        paymentMode: "CASH",
        payAmount: 7000,
        branchId,
        denominations: [{ denomination: 500, quantity: 14, subtotal: 7000 }],
        creditAccountId: cashAccId,
      },
      preparedBank: null,
      preparedList: [
        {
          sourceType: "CASH_COUNTER",
          cashPartition: "running",
          paymentMode: "CASH",
          payAmount: 7000,
          branchId,
          denominations: [{ denomination: 500, quantity: 14, subtotal: 7000 }],
          creditAccountId: cashAccId,
        },
      ],
      cashAmount: 7000,
      bankAmount: 0,
    });
    jest.spyOn(sequenceCounterService, "generateFormattedNumber").mockResolvedValue("SAL-2026-00102");
    const jvSpy = jest.spyOn(journalVoucherService, "createJournalVoucher").mockResolvedValue({
      _id: jvId,
      voucherNumber: "JV-102",
    });

    let capturedExpense = null;
    const createdDoc = {
      _id: salDocId,
      expenseNumber: "SAL-2026-00102",
      payments: [],
      save: jest.fn().mockResolvedValue(true),
    };
    jest.spyOn(expenseRepository, "createExpense").mockImplementation(async (doc) => {
      capturedExpense = doc;
      return createdDoc;
    });
    jest.spyOn(expenseAccountingService, "recordPaymentTreasuryEntry").mockResolvedValue({
      cashTransactionId: new mongoose.Types.ObjectId(),
      bankTransactionId: null,
    });
    jest.spyOn(employeeLedgerService, "syncEmployeeAdvanceBalanceFromLedger").mockResolvedValue({
      totalDebit: 12000,
      totalCredit: 12000,
      outstandingAmount: 0,
      balanceType: "settled",
      payableBalance: 0,
      advanceBalance: 0,
    });
    jest.spyOn(expenseRepository, "findById").mockResolvedValue({
      ...createdDoc,
      totalAmount: 7000,
      paidAmount: 7000,
      dueAmount: 0,
      paymentStatus: "PAID",
    });

    await expect(
      salaryService.recordSalary(
        workspaceId,
        mockUser,
        {
          employeeId,
          paymentNature: "SALARY",
          payPeriodMonth: "2026-12",
          salaryAmount: 12000,
          advanceRecoveredAmount: 2000,
          paymentSplitMode: "CASH",
          cashPayment: {
            amount: 10000,
            cashPartition: "running",
            denominations: [{ denomination: 500, quantity: 20 }],
          },
        },
        { branchId, isStoreLevel: true }
      )
    ).rejects.toThrow(/must be adjusted in full and cannot be modified/i);

    await salaryService.recordSalary(
      workspaceId,
      mockUser,
      {
        employeeId,
        paymentNature: "SALARY",
        payPeriodMonth: "2026-12",
        salaryAmount: 12000,
        advanceRecoveredAmount: 5000,
        paymentSplitMode: "CASH",
        cashPayment: {
          amount: 7000,
          cashPartition: "running",
          denominations: [{ denomination: 500, quantity: 14 }],
        },
      },
      { branchId, isStoreLevel: true }
    );

    expect(prepSpy).toHaveBeenCalledWith(expect.objectContaining({ netPayable: 7000 }));
    const lines = jvSpy.mock.calls[0][3].lines;
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatchObject({ accountId: String(salaryAccId), debit: 12000, credit: 0 });
    expect(lines[1]).toMatchObject({ accountId: String(empLedgerAccId), debit: 0, credit: 12000 });
    expect(lines[2]).toMatchObject({ accountId: String(empLedgerAccId), debit: 7000, credit: 0 });
    expect(lines[3]).toMatchObject({ accountId: String(cashAccId), debit: 0, credit: 7000 });
    expect(capturedExpense.totalAmount).toBe(7000);
    expect(capturedExpense.paidAmount).toBe(7000);
    expect(capturedExpense.dueAmount).toBe(0);
    expect(capturedExpense.paymentStatus).toBe("PAID");
  });

  it("enforces immutable baseSalary from employee profile for SALARY while allowing multiple same-month payouts without 409", async () => {
    const fakeSession = makeMockSession();
    const empLedgerAccId = new mongoose.Types.ObjectId();
    const salaryAccId = new mongoose.Types.ObjectId();
    const cashAccId = new mongoose.Types.ObjectId();
    const jvId = new mongoose.Types.ObjectId();
    const salDocId = new mongoose.Types.ObjectId();

    const employeeDoc = {
      _id: employeeId,
      workspaceId,
      companyId,
      branchId,
      employeeCode: "EMP-2026-00021",
      fullName: "Ramesh Helper",
      advanceBalance: 0,
      lastSalaryPeriodMonth: "2026-12",
      ledgerAccountId: empLedgerAccId,
      salaryConfig: { salaryCycle: "MONTHLY", baseSalary: 15000 },
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);
    jest.spyOn(Employee, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(employeeDoc),
    });
    jest.spyOn(financialPeriodRepository, "assertPeriodOpen").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
    });
    jest.spyOn(expenseCategoryService, "ensureDefaultCategories").mockResolvedValue([]);
    jest.spyOn(ExpenseCategory, "findOne").mockReturnValue({
      sort: () => ({
        session: jest
          .fn()
          .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), defaultAccountId: salaryAccId }),
      }),
    });
    jest.spyOn(Account, "findOne").mockReturnValue({
      session: jest
        .fn()
        .mockResolvedValue({ _id: salaryAccId, accountCode: "SALARY-EXPENSE" }),
    });
    jest.spyOn(employeeLedgerService, "ensureEmployeeLedgerAccount").mockResolvedValue({
      _id: empLedgerAccId,
    });
    jest.spyOn(employeeLedgerService, "computeEmployeeLedgerStanding").mockResolvedValue({
      totalDebit: 15000,
      totalCredit: 15000,
      outstandingAmount: 0,
      balanceType: "settled",
      payableBalance: 0,
      advanceBalance: 0,
    });

    await expect(
      salaryService.recordSalary(
        workspaceId,
        mockUser,
        {
          employeeId,
          paymentNature: "SALARY",
          payPeriodMonth: "2026-12",
          salaryAmount: 5000,
          paymentSplitMode: "CASH",
          cashPayment: {
            amount: 5000,
            cashPartition: "running",
            denominations: [{ denomination: 500, quantity: 10 }],
          },
        },
        { branchId, isStoreLevel: true }
      )
    ).rejects.toThrow(/fixed at ₹15000\.00 from the employee profile/i);

    jest.spyOn(expenseAccountingService, "prepareSalaryPayments").mockResolvedValue({
      preparedCash: {
        sourceType: "CASH_COUNTER",
        cashPartition: "running",
        paymentMode: "CASH",
        payAmount: 15000,
        branchId,
        denominations: [{ denomination: 500, quantity: 30, subtotal: 15000 }],
        creditAccountId: cashAccId,
      },
      preparedBank: null,
      preparedList: [
        {
          sourceType: "CASH_COUNTER",
          cashPartition: "running",
          paymentMode: "CASH",
          payAmount: 15000,
          branchId,
          denominations: [{ denomination: 500, quantity: 30, subtotal: 15000 }],
          creditAccountId: cashAccId,
        },
      ],
      cashAmount: 15000,
      bankAmount: 0,
    });
    jest.spyOn(sequenceCounterService, "generateFormattedNumber").mockResolvedValue("SAL-2026-00103");
    jest.spyOn(journalVoucherService, "createJournalVoucher").mockResolvedValue({
      _id: jvId,
      voucherNumber: "JV-103",
    });

    const createdDoc = {
      _id: salDocId,
      expenseNumber: "SAL-2026-00103",
      payments: [],
      save: jest.fn().mockResolvedValue(true),
    };
    let capturedExpense = null;
    jest.spyOn(expenseRepository, "createExpense").mockImplementation(async (doc) => {
      capturedExpense = doc;
      return createdDoc;
    });
    jest.spyOn(expenseAccountingService, "recordPaymentTreasuryEntry").mockResolvedValue({
      cashTransactionId: new mongoose.Types.ObjectId(),
      bankTransactionId: null,
    });
    jest.spyOn(employeeLedgerService, "syncEmployeeAdvanceBalanceFromLedger").mockResolvedValue({
      totalDebit: 30000,
      totalCredit: 30000,
      outstandingAmount: 0,
      balanceType: "settled",
      payableBalance: 0,
      advanceBalance: 0,
    });
    jest.spyOn(expenseRepository, "findById").mockResolvedValue({
      ...createdDoc,
      totalAmount: 15000,
      paidAmount: 15000,
      dueAmount: 0,
      paymentStatus: "PAID",
    });

    const res = await salaryService.recordSalary(
      workspaceId,
      mockUser,
      {
        employeeId,
        paymentNature: "SALARY",
        payPeriodMonth: "2026-12",
        salaryAmount: 15000,
        paymentSplitMode: "CASH",
        cashPayment: {
          amount: 15000,
          cashPartition: "running",
          denominations: [{ denomination: 500, quantity: 30 }],
        },
      },
      { branchId, isStoreLevel: true }
    );

    expect(capturedExpense.totalAmount).toBe(15000);
    expect(capturedExpense.paidAmount).toBe(15000);
    expect(capturedExpense.dueAmount).toBe(0);
    expect(res.paymentStatus).toBe("PAID");
  });
});

describe("Employee Personal Ledger — Pay Due, Cancel Sync & payEmployeeBalance FIFO (Task 2.2)", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const branchA = new mongoose.Types.ObjectId().toString();
  const branchB = new mongoose.Types.ObjectId().toString();
  const employeeId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();
  const mockUser = { _id: userId, fullName: "Owner Admin", email: "owner@pharma.test" };

  const makeMockSession = () => ({
    startTransaction: jest.fn(),
    commitTransaction: jest.fn().mockResolvedValue(undefined),
    abortTransaction: jest.fn().mockResolvedValue(undefined),
    endSession: jest.fn(),
    inTransaction: jest.fn().mockReturnValue(true),
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("expenseService.payExpense routes employee voucher payment through employee.ledgerAccountId and syncs advanceBalance", async () => {
    const fakeSession = makeMockSession();
    const expId = new mongoose.Types.ObjectId();
    const empLedgerAccId = new mongoose.Types.ObjectId();
    const cashAccId = new mongoose.Types.ObjectId();
    const jvId = new mongoose.Types.ObjectId();

    const expDoc = {
      _id: expId,
      workspaceId,
      companyId,
      branchId: branchA,
      employeeId,
      expenseNumber: "SAL-2026-00201",
      title: "Salary — Ramesh (2026-12)",
      categoryKind: "SALARY",
      payableAccountId: null, // backfill test
      totalAmount: 7000,
      paidAmount: 0,
      dueAmount: 7000,
      status: "POSTED",
      paymentStatus: "UNPAID",
      payments: [],
      save: jest.fn().mockResolvedValue(true),
    };

    const empDoc = {
      _id: employeeId,
      workspaceId,
      companyId,
      branchId: branchA,
      fullName: "Ramesh Helper",
      employeeCode: "EMP-2026-00021",
      ledgerAccountId: empLedgerAccId,
      advanceBalance: 0,
    };

    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);
    jest.spyOn(Expense, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(expDoc),
    });
    jest.spyOn(Employee, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(empDoc),
    });
    const ensureEmpAccSpy = jest
      .spyOn(employeeLedgerService, "ensureEmployeeLedgerAccount")
      .mockResolvedValue({ _id: empLedgerAccId, accountCode: "EMP-2026-00021" });
    jest.spyOn(expenseAccountingService, "preparePaymentSource").mockResolvedValue({
      sourceType: "CASH_COUNTER",
      cashPartition: "running",
      paymentMode: "CASH",
      payAmount: 7000,
      branchId: branchA,
      denominations: [{ denomination: 500, quantity: 14, subtotal: 7000 }],
      creditAccountId: cashAccId,
    });
    const jvSpy = jest.spyOn(journalVoucherService, "createJournalVoucher").mockResolvedValue({
      _id: jvId,
      voucherNumber: "JV-PAY-201",
    });
    jest.spyOn(expenseAccountingService, "recordPaymentTreasuryEntry").mockResolvedValue({
      cashTransactionId: new mongoose.Types.ObjectId(),
      bankTransactionId: null,
    });
    jest.spyOn(expenseAccountingService, "evaluateCancellationEligibility").mockResolvedValue({
      canCancel: true,
    });
    const syncSpy = jest
      .spyOn(employeeLedgerService, "syncEmployeeAdvanceBalanceFromLedger")
      .mockResolvedValue({
        totalDebit: 12000,
        totalCredit: 12000,
        outstandingAmount: 0,
        balanceType: "settled",
        payableBalance: 0,
        advanceBalance: 0,
      });
    jest.spyOn(JournalVoucher, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });
    jest.spyOn(JournalLine, "find").mockReturnValue({
      populate: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });
    jest.spyOn(expenseAccountingService, "evaluateCancellationEligibility").mockResolvedValue({
      canCancel: true,
    });
    jest.spyOn(expenseRepository, "findById").mockResolvedValue({
      ...expDoc,
      paidAmount: 7000,
      dueAmount: 0,
      paymentStatus: "PAID",
      toSafeObject: () => ({
        ...expDoc,
        paidAmount: 7000,
        dueAmount: 0,
        paymentStatus: "PAID",
      }),
    });

    await expenseService.payExpense(
      expId.toString(),
      workspaceId,
      companyId,
      mockUser,
      {
        amount: 7000,
        sourceType: "CASH_COUNTER",
        cashPartition: "running",
        denominations: [{ denomination: 500, quantity: 14 }],
      },
      { branchId: branchA, isStoreLevel: true }
    );

    expect(ensureEmpAccSpy).toHaveBeenCalled();
    expect(String(expDoc.payableAccountId)).toBe(String(empLedgerAccId));
    expect(jvSpy.mock.calls[0][3].lines[0]).toMatchObject({
      accountId: String(empLedgerAccId),
      debit: 7000,
      credit: 0,
    });
    expect(syncSpy).toHaveBeenCalled();
  });

  it("expenseService.cancelExpense syncs employee.advanceBalance from ledger when ledgerAccountId exists", async () => {
    const fakeSession = makeMockSession();
    const expId = new mongoose.Types.ObjectId();
    const empLedgerAccId = new mongoose.Types.ObjectId();
    const jvId = new mongoose.Types.ObjectId();

    const expDoc = {
      _id: expId,
      workspaceId,
      companyId,
      branchId: branchA,
      employeeId,
      expenseNumber: "SAL-2026-00202",
      status: "POSTED",
      totalAmount: 7000,
      paidAmount: 0,
      dueAmount: 7000,
      journalVoucherId: jvId,
      payments: [],
      salaryMeta: { paymentNature: "SALARY", advanceRecoveredAmount: 5000 },
      save: jest.fn().mockResolvedValue(true),
    };
    const empDoc = {
      _id: employeeId,
      advanceBalance: 0,
      ledgerAccountId: empLedgerAccId,
      lastSalaryPaidAt: new Date(),
      lastSalaryPeriodMonth: "2026-12",
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);
    jest
      .spyOn(Expense, "findOne")
      .mockReturnValueOnce({ session: jest.fn().mockResolvedValue(expDoc) })
      .mockReturnValueOnce({
        sort: () => ({ select: () => ({ session: jest.fn().mockResolvedValue(null) }) }),
      });
    jest.spyOn(expenseAccountingService, "evaluateCancellationEligibility").mockResolvedValue({
      canCancel: true,
    });
    jest.spyOn(journalCancellationService, "cancelJournalVoucher").mockResolvedValue({});
    jest.spyOn(Employee, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(empDoc),
    });
    const syncSpy = jest
      .spyOn(employeeLedgerService, "syncEmployeeAdvanceBalanceFromLedger")
      .mockImplementation(async (e) => {
        e.advanceBalance = 5000;
        return { advanceBalance: 5000, balanceType: "dr" };
      });
    jest.spyOn(JournalVoucher, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });
    jest.spyOn(JournalLine, "find").mockReturnValue({
      populate: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });
    jest.spyOn(expenseAccountingService, "evaluateCancellationEligibility").mockResolvedValue({
      canCancel: true,
    });
    jest.spyOn(expenseRepository, "findById").mockResolvedValue({
      ...expDoc,
      status: "CANCELLED",
      toSafeObject: () => ({ ...expDoc, status: "CANCELLED" }),
    });

    await expenseService.cancelExpense(
      expId.toString(),
      workspaceId,
      companyId,
      mockUser,
      "Rebook salary",
      { branchId: branchA, isStoreLevel: true }
    );

    expect(syncSpy).toHaveBeenCalledWith(empDoc, {
      session: fakeSession,
      persist: false,
    });
    expect(empDoc.advanceBalance).toBe(5000);
  });
});

describe("Employee Personal Ledger — HTTP Route Registration (Approach 1)", () => {
  const startTestServer = () =>
    new Promise((resolve, reject) => {
      const server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
      });
      server.on("error", reject);
    });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("returns 404 for removed /pay-balance and /salaries/:id/pay routes", async () => {
    jest.spyOn(logger, "info").mockImplementation(() => {});
    jest.spyOn(logger, "error").mockImplementation(() => {});

    if (!env.JWT_SECRET) {
      env.JWT_SECRET = "test-jwt-secret";
    }

    const userId = new mongoose.Types.ObjectId();
    const workspaceId = new mongoose.Types.ObjectId();
    const companyId = new mongoose.Types.ObjectId();
    const token = generateAccessToken({ userId: userId.toString() });

    jest.spyOn(authRepository, "findUserById").mockResolvedValue({
      _id: userId,
      fullName: "Owner User",
      email: "owner@example.com",
      isActive: true,
    });
    jest.spyOn(workspaceRepository, "findWorkspaceById").mockResolvedValue({
      _id: workspaceId,
      status: "active",
    });
    jest.spyOn(workspaceRepository, "findWorkspaceMember").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      status: "active",
      isOwner: true,
      roleId: { permissions: ["*"] },
    });
    jest.spyOn(companyRepository, "findCompanyByIdAndWorkspace").mockResolvedValue({
      _id: companyId,
      status: "active",
    });
    jest.spyOn(memberAccessService, "hasCompanyAccess").mockResolvedValue(true);

    const { server, baseUrl } = await startTestServer();
    try {
      const payBalRes = await fetch(`${baseUrl}/api/v1/employees/6b2fe4c8377985fc6f6c1b41/pay-balance`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "x-workspace-id": workspaceId.toString(),
          "x-company-id": companyId.toString(),
        },
        body: JSON.stringify({ amount: 5000 }),
      });
      expect(payBalRes.status).toBe(404);

      const payDueRes = await fetch(`${baseUrl}/api/v1/finance/salaries/6b2fe4c8377985fc6f6c1b41/pay`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "x-workspace-id": workspaceId.toString(),
          "x-company-id": companyId.toString(),
        },
        body: JSON.stringify({ amount: 5000 }),
      });
      expect(payDueRes.status).toBe(404);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("accepts POST /api/v1/finance/salaries with paymentNature=ADVANCE and omitted payPeriodMonth on app router", async () => {
    jest.spyOn(logger, "info").mockImplementation(() => {});
    jest.spyOn(logger, "error").mockImplementation(() => {});

    if (!env.JWT_SECRET) {
      env.JWT_SECRET = "test-jwt-secret";
    }

    const userId = new mongoose.Types.ObjectId();
    const workspaceId = new mongoose.Types.ObjectId();
    const companyId = new mongoose.Types.ObjectId();
    const branchId = new mongoose.Types.ObjectId();
    const targetEmployeeId = "6b2fe4c8377985fc6f6c1b41";
    const token = generateAccessToken({ userId: userId.toString() });

    jest.spyOn(authRepository, "findUserById").mockResolvedValue({
      _id: userId,
      fullName: "Owner User",
      email: "owner@example.com",
      isActive: true,
    });
    jest.spyOn(workspaceRepository, "findWorkspaceById").mockResolvedValue({
      _id: workspaceId,
      status: "active",
    });
    jest.spyOn(workspaceRepository, "findWorkspaceMember").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      status: "active",
      isOwner: true,
      roleId: { permissions: ["*"] },
    });
    jest.spyOn(companyRepository, "findCompanyByIdAndWorkspace").mockResolvedValue({
      _id: companyId,
      status: "active",
    });
    jest.spyOn(memberAccessService, "hasCompanyAccess").mockResolvedValue(true);

    const salSpy = jest
      .spyOn(salaryService, "recordSalary")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), expenseNumber: "SAL-2026-00999" });

    const { server, baseUrl } = await startTestServer();
    try {
      const advancePayload = {
        employeeId: targetEmployeeId,
        paymentNature: "ADVANCE",
        expenseDate: "2026-12-26",
        salaryAmount: 5000,
        advanceRecoveredAmount: 0,
        settlementMode: "FULL",
        paymentSplitMode: "CASH",
        allowDuplicateMonth: false,
        notes: "",
        idempotencyKey: "sal-test-advance-1",
        cashPayment: {
          amount: 5000,
          cashPartition: "running",
          branchId: branchId.toString(),
          denominations: [{ denomination: 500, quantity: 10, subtotal: 5000 }],
          note: "",
        },
      };

      const res = await fetch(`${baseUrl}/api/v1/finance/salaries`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "x-workspace-id": workspaceId.toString(),
          "x-company-id": companyId.toString(),
        },
        body: JSON.stringify(advancePayload),
      });
      const json = await res.json();

      expect(res.status).toBe(201);
      expect(json.success).toBe(true);
      expect(salSpy).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("allows SALARY_CREATE user in All-Companies mode to fetch Branch Cash denominations via GET /api/v1/finance/expenses/payment-sources?branchId=...", async () => {
    jest.spyOn(logger, "info").mockImplementation(() => {});
    jest.spyOn(logger, "error").mockImplementation(() => {});

    if (!env.JWT_SECRET) {
      env.JWT_SECRET = "test-jwt-secret";
    }

    const userId = new mongoose.Types.ObjectId();
    const workspaceId = new mongoose.Types.ObjectId();
    const companyId = new mongoose.Types.ObjectId();
    const branchId = new mongoose.Types.ObjectId();
    const token = generateAccessToken({ userId: userId.toString() });

    jest.spyOn(authRepository, "findUserById").mockResolvedValue({
      _id: userId,
      fullName: "Salary Operator",
      email: "salary@example.com",
      isActive: true,
    });
    jest.spyOn(workspaceRepository, "findWorkspaceById").mockResolvedValue({
      _id: workspaceId,
      status: "active",
    });
    jest.spyOn(workspaceRepository, "findWorkspaceMember").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      status: "active",
      isOwner: false,
      roleId: {
        status: "active",
        permissions: ["salary:create", "work-level:business", "work-level:store"],
      },
    });
    jest
      .spyOn(memberAccessRepository, "findMemberAccessByUserAndWorkspace")
      .mockResolvedValue(null);
    jest.spyOn(branchRepository, "findBranchById").mockResolvedValue({
      _id: branchId,
      workspaceId,
      companyId,
    });
    jest.spyOn(BankAccount, "find").mockReturnValue({
      populate: () => ({
        sort: () => ({
          lean: jest.fn().mockResolvedValue([]),
        }),
      }),
    });
    jest.spyOn(BranchCash, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        branchId,
        companyId,
        ledgerAccountId: new mongoose.Types.ObjectId(),
        isActive: true,
      }),
    });
    jest.spyOn(BranchCashBalance, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        branchId,
        companyId,
        runningDenominations: [{ denomination: 500, quantity: 10, subtotal: 5000 }],
        frozenDenominations: [],
      }),
    });
    jest.spyOn(BusinessDay, "findOne").mockReturnValue({
      select: () => ({ lean: jest.fn().mockResolvedValue(null) }),
    });
    jest.spyOn(Shift, "findOne").mockReturnValue({
      select: () => ({ lean: jest.fn().mockResolvedValue(null) }),
    });
    jest.spyOn(CompanyCash, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue(null),
    });
    jest.spyOn(CompanyCashBalance, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue(null),
    });

    const directResult = await expensePaymentSourceService.getPaymentSources(
      workspaceId.toString(),
      null,
      { branchId: branchId.toString(), isBusinessLevel: true, canViewBankBalance: true }
    );
    expect(directResult.cashCounter?.runningTotal).toBe(5000);
    expect(directResult.cashCounter?.runningDenominations).toHaveLength(1);

    const { server, baseUrl } = await startTestServer();
    try {
      const res = await fetch(
        `${baseUrl}/api/v1/finance/expenses/payment-sources?branchId=${branchId.toString()}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            "x-workspace-id": workspaceId.toString(),
            "x-work-level": "business",
          },
        }
      );
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.success).toBe(true);
      expect(json.data.cashCounter.runningTotal).toBe(5000);
      expect(json.data.cashCounter.runningDenominations[0].quantity).toBe(10);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});


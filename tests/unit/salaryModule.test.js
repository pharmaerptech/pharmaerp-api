import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";

import Employee from "../../src/modules/employees/models/employee.model.js";
import Expense from "../../src/modules/finance/expenses/models/expense.model.js";
import ExpenseCategory from "../../src/modules/finance/expenses/models/expenseCategory.model.js";
import Account from "../../src/modules/finance/chart-of-accounts/models/account.model.js";
import AccountBalance from "../../src/modules/finance/account-balances/models/accountBalance.model.js";
import BankAccount from "../../src/modules/finance/treasury/bank-management/bank-accounts/models/bankAccount.model.js";
import BankTransaction from "../../src/modules/finance/treasury/bank-management/bank-transactions/models/bankTransaction.model.js";
import CashTransaction from "../../src/modules/finance/treasury/cash-management/cash-transactions/models/cashTransaction.model.js";
import BranchCash from "../../src/modules/finance/treasury/cash-management/branch-cash/models/branchCash.model.js";
import branchCashRepository from "../../src/modules/finance/treasury/cash-management/branch-cash/repositories/branchCash.repository.js";
import { BusinessDay } from "../../src/modules/operations/business-days/businessDay.model.js";
import { Shift } from "../../src/modules/operations/shifts/shift.model.js";
import { getTodayISTString } from "../../src/utils/istDate.js";
import expenseCategoryService from "../../src/modules/finance/expenses/services/expenseCategory.service.js";
import expenseAccountingService from "../../src/modules/finance/expenses/services/expenseAccounting.service.js";
import expenseRepository from "../../src/modules/finance/expenses/repositories/expense.repository.js";
import expenseService from "../../src/modules/finance/expenses/services/expense.service.js";
import JournalVoucher from "../../src/modules/finance/journal-vouchers/models/journalVoucher.model.js";
import JournalLine from "../../src/modules/finance/journal-vouchers/models/journalLine.model.js";
import journalVoucherService from "../../src/modules/finance/journal-vouchers/services/journalVoucher.service.js";
import journalCancellationService from "../../src/modules/finance/journal-vouchers/services/journalCancellation.service.js";
import financialPeriodRepository from "../../src/modules/finance/financial-periods/repositories/financialPeriod.repository.js";
import sequenceCounterService from "../../src/modules/finance/shared/sequenceCounter.service.js";
import cashTransactionService from "../../src/modules/finance/treasury/cash-management/cash-transactions/services/cashTransaction.service.js";
import { CASH_SOURCE_TYPE } from "../../src/modules/finance/treasury/cash-management/cash-transactions/constants/cashTransaction.constant.js";
import {
  SALARY_PAYMENT_NATURE,
  SALARY_PAYMENT_SPLIT_MODE,
} from "../../src/modules/finance/salaries/constants/salary.constant.js";
import { getISTParts } from "../../src/utils/istDate.js";
import SequenceCounter from "../../src/modules/finance/shared/sequenceCounter.model.js";
import employeeLedgerService from "../../src/modules/employees/services/employeeLedger.service.js";
import salaryService from "../../src/modules/finance/salaries/services/salary.service.js";
import { createSalarySchema } from "../../src/modules/finance/salaries/validations/salary.validation.js";

describe("Direct Pharmacy Salary Module — Cash Denominations, Bank Balance & Split Settlement", () => {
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

  const makeEmployeeQuery = (empDoc) => ({
    session: jest.fn().mockResolvedValue(empDoc),
    select: jest.fn().mockReturnValue({
      session: jest.fn().mockResolvedValue(empDoc),
    }),
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // 1. Minimal direct schema validation (Cash, Bank, Split)
  it("validates Cash, Bank, and Split salary schemas cleanly while rejecting bad month formats", async () => {
    const splitValid = await createSalarySchema.validateAsync({
      employeeId,
      paymentNature: SALARY_PAYMENT_NATURE.SALARY,
      payPeriodMonth: "2026-12",
      salaryAmount: 16000,
      advanceRecoveredAmount: 2000,
      paymentSplitMode: SALARY_PAYMENT_SPLIT_MODE.SPLIT,
      cashPayment: {
        amount: 7000,
        cashPartition: "running",
        denominations: [{ denomination: 500, quantity: 14, subtotal: 7000 }],
      },
      bankPayment: {
        amount: 7000,
        bankAccountId,
        paymentMode: "UPI",
        referenceNumber: "UTR98765",
      },
    });

    expect(splitValid.paymentSplitMode).toBe("SPLIT");
    expect(splitValid.cashPayment.amount).toBe(7000);
    expect(splitValid.bankPayment.amount).toBe(7000);

    await expect(
      createSalarySchema.validateAsync({
        employeeId,
        payPeriodMonth: "12-2026",
        salaryAmount: 10000,
      })
    ).rejects.toThrow(/YYYY-MM/);

    await expect(
      createSalarySchema.validateAsync({
        employeeId,
        payPeriodMonth: "2026-12",
      })
    ).rejects.toThrow();
  });

  // 2. Direct Cash salary payout with Cash Counter denominations
  it("records a direct Cash salary voucher with denomination verification & balanced JV", async () => {
    const fakeSession = makeMockSession();
    const salaryAccId = new mongoose.Types.ObjectId();
    const counterCashAccId = new mongoose.Types.ObjectId();
    const jvId = new mongoose.Types.ObjectId();
    const salDocId = new mongoose.Types.ObjectId();
    const ctId = new mongoose.Types.ObjectId();

    const empLedgerAccId = new mongoose.Types.ObjectId();
    const employeeDoc = {
      _id: employeeId,
      workspaceId,
      companyId,
      branchId,
      employeeCode: "EMP-2026-00004",
      fullName: "Ramesh Helper",
      designation: "helper",
      employmentType: "full_time",
      phone: "9876543210",
      advanceBalance: 0,
      ledgerAccountId: empLedgerAccId,
      salaryConfig: { salaryCycle: "MONTHLY", baseSalary: 12000 },
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);
    jest.spyOn(Employee, "findOne").mockReturnValue(makeEmployeeQuery(employeeDoc));
    jest.spyOn(employeeLedgerService, "ensureEmployeeLedgerAccount").mockResolvedValue({
      _id: empLedgerAccId,
      accountCode: "EMP-2026-00004",
      accountName: "Ramesh Helper (EMP-2026-00004) - Employee",
    });
    jest.spyOn(employeeLedgerService, "computeEmployeeLedgerStanding").mockResolvedValue({
      totalDebit: 0,
      totalCredit: 0,
      outstandingAmount: 0,
      balanceType: "settled",
      payableBalance: 0,
      advanceBalance: 0,
    });
    jest.spyOn(employeeLedgerService, "syncEmployeeAdvanceBalanceFromLedger").mockResolvedValue({
      totalDebit: 12000,
      totalCredit: 12000,
      outstandingAmount: 0,
      balanceType: "settled",
      payableBalance: 0,
      advanceBalance: 0,
    });
    jest.spyOn(Expense, "findOne").mockReturnValue({
      select: jest.fn().mockReturnValue({ session: jest.fn().mockResolvedValue(null) }),
    });
    jest.spyOn(financialPeriodRepository, "assertPeriodOpen").mockResolvedValue({ _id: new mongoose.Types.ObjectId() });
    jest.spyOn(expenseCategoryService, "ensureDefaultCategories").mockResolvedValue([]);
    jest.spyOn(ExpenseCategory, "findOne").mockReturnValue({
      sort: () => ({ session: jest.fn().mockResolvedValue({ _id: new mongoose.Types.ObjectId(), defaultAccountId: salaryAccId }) }),
      session: jest.fn().mockResolvedValue({ _id: new mongoose.Types.ObjectId(), defaultAccountId: salaryAccId }),
    });
    jest.spyOn(Account, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({ _id: salaryAccId, accountCode: "SALARY-EXPENSE", accountName: "Salaries & Wages" }),
    });
    jest.spyOn(expenseAccountingService, "prepareSalaryPayments").mockResolvedValue({
      preparedCash: {
        sourceType: "CASH_COUNTER",
        cashPartition: "running",
        paymentMode: "CASH",
        payAmount: 12000,
        branchId,
        denominations: [{ denomination: 500, quantity: 24, subtotal: 12000 }],
        creditAccountId: counterCashAccId,
        shiftId: new mongoose.Types.ObjectId(),
        businessDayId: new mongoose.Types.ObjectId(),
        bankAccount: null,
        bankAccountSnapshot: null,
      },
      preparedBank: null,
      preparedList: [
        {
          sourceType: "CASH_COUNTER",
          cashPartition: "running",
          paymentMode: "CASH",
          payAmount: 12000,
          branchId,
          denominations: [{ denomination: 500, quantity: 24, subtotal: 12000 }],
          creditAccountId: counterCashAccId,
          shiftId: new mongoose.Types.ObjectId(),
          businessDayId: new mongoose.Types.ObjectId(),
          bankAccount: null,
          bankAccountSnapshot: null,
        },
      ],
      cashAmount: 12000,
      bankAmount: 0,
    });
    jest.spyOn(sequenceCounterService, "generateFormattedNumber").mockResolvedValue("SAL-2026-00001");

    const jvSpy = jest.spyOn(journalVoucherService, "createJournalVoucher").mockResolvedValue({
      _id: jvId,
      voucherNumber: "SAL-JV-01",
    });

    const createdDoc = {
      _id: salDocId,
      expenseNumber: "SAL-2026-00001",
      title: "Salary — Ramesh Helper (2026-12)",
      payments: [],
      save: jest.fn().mockResolvedValue(true),
    };
    jest.spyOn(expenseRepository, "createExpense").mockResolvedValue(createdDoc);
    jest.spyOn(expenseAccountingService, "recordPaymentTreasuryEntry").mockResolvedValue({
      cashTransactionId: ctId,
      bankTransactionId: null,
    });
    jest.spyOn(expenseRepository, "findById").mockResolvedValue({
      ...createdDoc,
      paidAmount: 12000,
      dueAmount: 0,
      paymentStatus: "PAID",
    });

    const res = await salaryService.recordSalary(
      workspaceId,
      mockUser,
      {
        employeeId,
        paymentNature: SALARY_PAYMENT_NATURE.SALARY,
        payPeriodMonth: "2026-12",
        salaryAmount: 12000,
        paymentSplitMode: SALARY_PAYMENT_SPLIT_MODE.CASH,
        cashPayment: {
          amount: 12000,
          cashPartition: "running",
          denominations: [{ denomination: 500, quantity: 24 }],
        },
      },
      { branchId, isStoreLevel: true }
    );

    expect(jvSpy).toHaveBeenCalledTimes(1);
    const jvLines = jvSpy.mock.calls[0][3].lines;
    const totalDr = jvLines.reduce((s, l) => s + l.debit, 0);
    const totalCr = jvLines.reduce((s, l) => s + l.credit, 0);
    expect(totalDr).toBe(24000);
    expect(totalCr).toBe(24000);

    expect(createdDoc.payments).toHaveLength(1);
    expect(createdDoc.payments[0].cashTransactionId).toBe(ctId);
    expect(employeeDoc.lastSalaryPeriodMonth).toBe("2026-12");
    expect(res.paymentStatus).toBe("PAID");
    expect(fakeSession.commitTransaction).toHaveBeenCalledTimes(1);
  });

  // 3. Split payment (50% Cash + 50% Bank) with advance deduction -> 1 balanced 4-line JV & 2 treasury entries
  it("records Split (Half Cash + Half Bank) salary w/ Advance recovery in 1 atomic JV & 2 treasury rows", async () => {
    const fakeSession = makeMockSession();
    const salaryAccId = new mongoose.Types.ObjectId();
    const empLedgerAccId = new mongoose.Types.ObjectId();
    const counterCashAccId = new mongoose.Types.ObjectId();
    const bankLedgerAccId = new mongoose.Types.ObjectId();
    const jvId = new mongoose.Types.ObjectId();
    const salDocId = new mongoose.Types.ObjectId();
    const ctId = new mongoose.Types.ObjectId();
    const btId = new mongoose.Types.ObjectId();

    const employeeDoc = {
      _id: employeeId,
      workspaceId,
      companyId,
      branchId,
      employeeCode: "EMP-2026-00009",
      fullName: "Priya Pharmacist",
      designation: "pharmacist",
      employmentType: "full_time",
      phone: "9988776655",
      advanceBalance: 2000,
      ledgerAccountId: empLedgerAccId,
      salaryConfig: {
        salaryCycle: "MONTHLY",
        baseSalary: 16000,
        defaultPaymentPreference: "SPLIT",
        upiId: "priya@okicici",
        bankDetails: {
          accountHolderName: "Priya Sharma",
          bankName: "HDFC Bank",
          accountNumber: "50100012345678",
          ifscCode: "HDFC0001234",
        },
      },
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);
    jest.spyOn(Employee, "findOne").mockReturnValue(makeEmployeeQuery(employeeDoc));
    jest.spyOn(Expense, "findOne").mockReturnValue({
      select: jest.fn().mockReturnValue({ session: jest.fn().mockResolvedValue(null) }),
    });
    jest.spyOn(financialPeriodRepository, "assertPeriodOpen").mockResolvedValue({ _id: new mongoose.Types.ObjectId() });
    jest.spyOn(expenseCategoryService, "ensureDefaultCategories").mockResolvedValue([]);
    jest.spyOn(ExpenseCategory, "findOne").mockReturnValue({
      sort: () => ({ session: jest.fn().mockResolvedValue({ _id: new mongoose.Types.ObjectId(), defaultAccountId: salaryAccId }) }),
      session: jest.fn().mockResolvedValue({ _id: new mongoose.Types.ObjectId(), defaultAccountId: salaryAccId }),
    });
    jest.spyOn(Account, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({ _id: salaryAccId, accountCode: "SALARY-EXPENSE", accountName: "Salaries & Wages" }),
    });
    jest.spyOn(employeeLedgerService, "ensureEmployeeLedgerAccount").mockResolvedValue({
      _id: empLedgerAccId,
      accountCode: "EMP-2026-00009",
      accountName: "Priya Pharmacist (EMP-2026-00009) - Employee",
    });
    jest.spyOn(employeeLedgerService, "computeEmployeeLedgerStanding").mockResolvedValue({
      totalDebit: 2000,
      totalCredit: 0,
      outstandingAmount: 2000,
      balanceType: "dr",
      payableBalance: 0,
      advanceBalance: 2000,
    });
    jest.spyOn(employeeLedgerService, "syncEmployeeAdvanceBalanceFromLedger").mockImplementation(async (emp) => {
      emp.advanceBalance = 0;
      return {
        totalDebit: 16000,
        totalCredit: 16000,
        outstandingAmount: 0,
        balanceType: "settled",
        payableBalance: 0,
        advanceBalance: 0,
      };
    });

    const cashPrep = {
      sourceType: "CASH_COUNTER",
      cashPartition: "running",
      paymentMode: "CASH",
      payAmount: 7000,
      branchId,
      denominations: [{ denomination: 500, quantity: 14, subtotal: 7000 }],
      creditAccountId: counterCashAccId,
      shiftId: new mongoose.Types.ObjectId(),
      businessDayId: new mongoose.Types.ObjectId(),
      bankAccount: null,
      bankAccountSnapshot: null,
    };
    const bankPrep = {
      sourceType: "BANK_ACCOUNT",
      cashPartition: null,
      paymentMode: "UPI",
      payAmount: 7000,
      branchId,
      denominations: [],
      creditAccountId: bankLedgerAccId,
      bankAccount: { _id: bankAccountId, accountName: "HDFC Store Ops" },
      bankAccountSnapshot: {
        accountName: "HDFC Store Ops",
        bankName: "HDFC Bank",
        maskedAccountNumber: "XXXX9901",
      },
    };

    jest.spyOn(expenseAccountingService, "prepareSalaryPayments").mockResolvedValue({
      preparedCash: cashPrep,
      preparedBank: bankPrep,
      preparedList: [cashPrep, bankPrep],
      cashAmount: 7000,
      bankAmount: 7000,
    });
    jest.spyOn(sequenceCounterService, "generateFormattedNumber").mockResolvedValue("SAL-2026-00002");

    const jvSpy = jest.spyOn(journalVoucherService, "createJournalVoucher").mockResolvedValue({
      _id: jvId,
      voucherNumber: "SAL-JV-02",
    });

    let capturedExpenseCreate = null;
    const createdDoc = {
      _id: salDocId,
      expenseNumber: "SAL-2026-00002",
      title: "Salary — Priya Pharmacist (2026-12)",
      payments: [],
      save: jest.fn().mockResolvedValue(true),
    };
    jest.spyOn(expenseRepository, "createExpense").mockImplementation(async (doc) => {
      capturedExpenseCreate = doc;
      return createdDoc;
    });

    const treasurySpy = jest
      .spyOn(expenseAccountingService, "recordPaymentTreasuryEntry")
      .mockResolvedValueOnce({ cashTransactionId: ctId, bankTransactionId: null })
      .mockResolvedValueOnce({ cashTransactionId: null, bankTransactionId: btId });

    jest.spyOn(expenseRepository, "findById").mockResolvedValue({ ...createdDoc });

    await salaryService.recordSalary(
      workspaceId,
      mockUser,
      {
        employeeId,
        paymentNature: SALARY_PAYMENT_NATURE.SALARY,
        payPeriodMonth: "2026-12",
        salaryAmount: 16000,
        advanceRecoveredAmount: 2000,
        paymentSplitMode: SALARY_PAYMENT_SPLIT_MODE.SPLIT,
        cashPayment: {
          amount: 7000,
          cashPartition: "running",
          denominations: [{ denomination: 500, quantity: 14 }],
        },
        bankPayment: {
          amount: 7000,
          bankAccountId,
          paymentMode: "UPI",
          referenceNumber: "UTR445566",
        },
      },
      { branchId, isStoreLevel: true }
    );

    // 5-line balanced JV: Dr Salary Expense 16k + Cr EMP 16k + Dr EMP 14k = Cr CounterCash 7k + Cr BankLedger 7k
    const lines = jvSpy.mock.calls[0][3].lines;
    expect(lines).toHaveLength(5);
    expect(lines.find((l) => l.accountId === String(salaryAccId)).debit).toBe(16000);
    expect(lines.filter((l) => l.accountId === String(empLedgerAccId) && l.credit === 16000)).toHaveLength(1);
    expect(lines.filter((l) => l.accountId === String(empLedgerAccId) && l.debit === 14000)).toHaveLength(1);
    expect(lines.find((l) => l.accountId === String(counterCashAccId)).credit).toBe(7000);
    expect(lines.find((l) => l.accountId === String(bankLedgerAccId)).credit).toBe(7000);

    expect(treasurySpy).toHaveBeenCalledTimes(2);
    expect(treasurySpy.mock.calls[0][0].sourceType).toBe(CASH_SOURCE_TYPE.EXPENSE);
    expect(createdDoc.payments).toHaveLength(2);
    expect(createdDoc.payments[0].cashTransactionId).toBe(ctId);
    expect(createdDoc.payments[1].bankTransactionId).toBe(btId);

    // Snapshots persisted
    expect(capturedExpenseCreate.salaryMeta.paymentSplitMode).toBe("SPLIT");
    expect(capturedExpenseCreate.salaryMeta.cashAmount).toBe(7000);
    expect(capturedExpenseCreate.salaryMeta.bankAmount).toBe(7000);
    expect(capturedExpenseCreate.salaryMeta.employeeBankSnapshot.bankName).toBe("HDFC Bank");
    expect(capturedExpenseCreate.salaryMeta.employeeBankSnapshot.maskedAccountNumber).toBe("•••• 5678");
    expect(capturedExpenseCreate.salaryMeta.employeeBankSnapshot.upiId).toBe("priya@okicici");

    // Advance recovered atomically on employee
    expect(employeeDoc.advanceBalance).toBe(0);
    expect(fakeSession.commitTransaction).toHaveBeenCalledTimes(1);
  });

  // 4. Rejects split/bank payment when Bank Account balance is insufficient
  it("blocks split/bank salary payment inside prepareSalaryPayments when Bank Account balance is short", async () => {
    const ledgerAccId = new mongoose.Types.ObjectId();

    jest.spyOn(BankAccount, "findOne").mockReturnValue({
      populate: () => ({
        session: jest.fn().mockResolvedValue({
          _id: bankAccountId,
          companyId,
          accountName: "SBI Current",
          accountNumber: "300011223344",
          ledgerAccountId: ledgerAccId,
          bankMasterId: { name: "State Bank of India" },
        }),
      }),
    });
    const shortBalChain = {
      lean: jest.fn().mockResolvedValue({ balance: 4500, balanceType: "dr" }),
      session: function () { return this; },
    };
    jest.spyOn(AccountBalance, "findOne").mockReturnValue({
      select: () => shortBalChain,
    });

    await expect(
      expenseAccountingService.prepareSalaryPayments({
        workspaceId,
        companyId,
        userId,
        netPayable: 6000,
        paymentSplitMode: SALARY_PAYMENT_SPLIT_MODE.BANK,
        bankPayment: {
          bankAccountId,
          paymentMode: "UPI",
        },
      })
    ).rejects.toThrow(/Insufficient balance in State Bank of India/i);
  });

  // 5. Atomic cancel reverses BOTH CashTransaction & BankTransaction + shared JV + employee advanceBalance
  it("cancelSalary atomically reverses split Cash + Bank payouts, shared JV, and restores advanceBalance", async () => {
    const fakeSession = makeMockSession();
    const salId = new mongoose.Types.ObjectId();
    const empObjId = new mongoose.Types.ObjectId();
    const jvId = new mongoose.Types.ObjectId();
    const ctId = new mongoose.Types.ObjectId();
    const btId = new mongoose.Types.ObjectId();

    const salaryDoc = {
      _id: salId,
      companyId,
      branchId,
      employeeId: empObjId,
      status: "POSTED",
      paidAmount: 14000,
      totalAmount: 14000,
      journalVoucherId: jvId,
      salaryMeta: {
        paymentNature: SALARY_PAYMENT_NATURE.SALARY,
        payPeriodMonth: "2026-12",
        paymentSplitMode: "SPLIT",
        cashAmount: 7000,
        bankAmount: 7000,
        advanceRecoveredAmount: 2000,
      },
      payments: [
        {
          sourceType: "CASH_COUNTER",
          cashPartition: "running",
          amount: 7000,
          cashTransactionId: ctId,
          journalVoucherId: jvId,
          status: "POSTED",
        },
        {
          sourceType: "BANK_ACCOUNT",
          amount: 7000,
          bankTransactionId: btId,
          journalVoucherId: jvId,
          status: "POSTED",
        },
      ],
      save: jest.fn().mockResolvedValue(true),
    };
    const empDoc = {
      _id: empObjId,
      advanceBalance: 0,
      lastSalaryPaidAt: new Date(),
      lastSalaryPeriodMonth: "2026-12",
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);
    jest.spyOn(Expense, "findOne")
      .mockReturnValueOnce({
        session: jest.fn().mockResolvedValue(salaryDoc),
      })
      .mockReturnValueOnce({
        sort: () => ({
          select: () => ({ session: jest.fn().mockResolvedValue(null) }),
        }),
      });
    jest.spyOn(expenseAccountingService, "evaluateCancellationEligibility").mockResolvedValue({
      canCancel: true,
      blockCode: null,
      blockReason: null,
    });
    jest.spyOn(cashTransactionService, "cancelCashTransaction").mockResolvedValue({});
    const btUpdateSpy = jest.spyOn(BankTransaction, "updateOne").mockResolvedValue({ modifiedCount: 1 });
    const cancelJvSpy = jest.spyOn(journalCancellationService, "cancelJournalVoucher").mockResolvedValue({});
    jest.spyOn(Employee, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(empDoc),
    });
    jest.spyOn(expenseRepository, "findById").mockResolvedValue({
      ...salaryDoc,
      status: "CANCELLED",
      toSafeObject: () => ({ ...salaryDoc, status: "CANCELLED" }),
    });
    jest.spyOn(JournalVoucher, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });
    jest.spyOn(JournalLine, "find").mockReturnValue({
      populate: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });

    const cancelled = await salaryService.cancelSalary(
      salId.toString(),
      workspaceId,
      companyId,
      mockUser,
      "Wrong salary entry",
      { branchId, isStoreLevel: true }
    );

    expect(cashTransactionService.cancelCashTransaction).toHaveBeenCalledWith(
      ctId,
      companyId,
      workspaceId,
      userId,
      { reason: "Wrong salary entry" },
      { session: fakeSession, allowParentCancel: true, skipJournalCancel: true }
    );
    expect(btUpdateSpy).toHaveBeenCalledTimes(1);
    expect(cancelJvSpy).toHaveBeenCalledTimes(1);
    expect(empDoc.advanceBalance).toBe(2000);
    expect(empDoc.lastSalaryPeriodMonth).toBeNull();
    expect(cancelled.status).toBe("CANCELLED");
    expect(fakeSession.commitTransaction).toHaveBeenCalledTimes(1);
  });

  // 6. Bank salary payout self-heals when BT-YYYY-00001 already exists in BankTransaction
  it("recordPaymentTreasuryEntry skips existing BT-YYYY-00001 for bank salary payout", async () => {
    const fakeSession = makeMockSession();
    const year = getISTParts(new Date()).year;
    const existingCode = `BT-${year}-00001`;
    const ledgerAccountId = new mongoose.Types.ObjectId();
    const jvId = new mongoose.Types.ObjectId();
    const expId = new mongoose.Types.ObjectId();
    const expAccId = new mongoose.Types.ObjectId();

    let seqState = 0;
    const prevReadyState = BankTransaction.db._readyState;
    BankTransaction.db._readyState = 1;
    try {
      jest.spyOn(SequenceCounter, "findOneAndUpdate").mockImplementation(async (_filter, update) => {
        if (update.$inc?.seq) seqState += update.$inc.seq;
        if (update.$max?.seq !== undefined) seqState = Math.max(seqState, update.$max.seq);
        return { seq: seqState };
      });
      jest.spyOn(BankTransaction, "exists").mockImplementation((filter) => ({
        session: jest.fn().mockResolvedValue(
          filter.transactionNumber === existingCode ? { _id: new mongoose.Types.ObjectId() } : null
        ),
      }));
      jest.spyOn(BankTransaction, "find").mockReturnValue({
        select: jest.fn().mockReturnValue({
          session: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue([{ transactionNumber: existingCode }]),
          }),
        }),
      });

      let createdBtPayload = null;
      jest.spyOn(BankTransaction, "create").mockImplementation(async ([doc]) => {
        createdBtPayload = doc;
        return [{ _id: new mongoose.Types.ObjectId(), ...doc }];
      });

      const result = await expenseAccountingService.recordPaymentTreasuryEntry({
        workspaceId,
        companyId,
        userId,
        expense: { _id: expId, expenseNumber: `SAL-${year}-00001`, title: "Salary — Test" },
        prepared: {
          sourceType: "BANK_ACCOUNT",
          paymentMode: "BANK_TRANSFER",
          payAmount: 15000,
          bankAccount: { _id: bankAccountId, ledgerAccountId },
        },
        journalVoucher: { _id: jvId },
        expenseAccountId: expAccId,
        sourceType: CASH_SOURCE_TYPE.EXPENSE,
        voucherDate: new Date(),
        note: "Salary bank payout",
        session: fakeSession,
      });

      expect(result.bankTransactionId).toBeTruthy();
      expect(createdBtPayload.transactionNumber).toBe(`BT-${year}-00002`);
    } finally {
      BankTransaction.db._readyState = prevReadyState;
    }
  });

  // 7. Cash salary payout posts DIRECT to BranchCash.ledgerAccountId even with closed Shift/BusinessDay
  it("prepareSalaryPayments posts running Cash directly to branchCash.ledgerAccountId (DIRECT) without open Shift/BusinessDay", async () => {
    const branchCashAccId = new mongoose.Types.ObjectId();
    const branchCashId = new mongoose.Types.ObjectId();

    jest.spyOn(BranchCash, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: branchCashId,
        branchId,
        companyId,
        ledgerAccountId: branchCashAccId,
        isActive: true,
      }),
    });
    jest.spyOn(BusinessDay, "findOne").mockReturnValue({
      select: jest.fn().mockReturnValue({ session: jest.fn().mockResolvedValue(null) }),
    });
    jest.spyOn(Shift, "findOne").mockReturnValue({
      select: jest.fn().mockReturnValue({ session: jest.fn().mockResolvedValue(null) }),
    });
    jest
      .spyOn(branchCashRepository, "validateSufficientRunningDenominations")
      .mockResolvedValue(true);

    const prepared = await expenseAccountingService.prepareSalaryPayments({
      workspaceId,
      companyId,
      userId,
      netPayable: 5000,
      paymentSplitMode: SALARY_PAYMENT_SPLIT_MODE.CASH,
      cashPayment: {
        cashPartition: "running",
        branchId,
        denominations: [{ denomination: 500, quantity: 10 }],
      },
      fallbackBranchId: branchId,
      isBusinessLevel: false,
    });

    expect(prepared.preparedCash.creditAccountId).toEqual(branchCashAccId);
    expect(prepared.preparedCash.settlementStatus).toBe("DIRECT");
    expect(prepared.preparedCash.directCashPosting).toBe(true);
    expect(prepared.preparedCash.shiftId).toBeNull();
    expect(prepared.preparedCash.businessDayId).toBeNull();
  });

  // 8. Opportunistically tracks today open shift/day for drawer reconciliation, and rejects only mid-closing
  it("prepareSalaryPayments tracks open today Shift/BusinessDay opportunistically and blocks only if closing is in progress", async () => {
    const branchCashAccId = new mongoose.Types.ObjectId();
    const bdId = new mongoose.Types.ObjectId();
    const shId = new mongoose.Types.ObjectId();
    const todayIST = getTodayISTString();

    jest.spyOn(BranchCash, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        branchId,
        companyId,
        ledgerAccountId: branchCashAccId,
        isActive: true,
      }),
    });
    jest
      .spyOn(branchCashRepository, "validateSufficientRunningDenominations")
      .mockResolvedValue(true);

    jest.spyOn(BusinessDay, "findOne").mockReturnValue({
      select: jest.fn().mockReturnValue({
        session: jest.fn().mockResolvedValue({ _id: bdId, status: "open", istDate: todayIST }),
      }),
    });
    jest.spyOn(Shift, "findOne").mockReturnValue({
      select: jest.fn().mockReturnValue({
        session: jest.fn().mockResolvedValue({
          _id: shId,
          status: "open",
          istDate: todayIST,
          businessDayId: bdId,
        }),
      }),
    });

    const ok = await expenseAccountingService.prepareSalaryPayments({
      workspaceId,
      companyId,
      userId,
      netPayable: 1000,
      paymentSplitMode: SALARY_PAYMENT_SPLIT_MODE.CASH,
      cashPayment: {
        cashPartition: "running",
        branchId,
        denominations: [{ denomination: 500, quantity: 2 }],
      },
      fallbackBranchId: branchId,
    });
    expect(ok.preparedCash.shiftId).toEqual(shId);
    expect(ok.preparedCash.businessDayId).toEqual(bdId);
    expect(ok.preparedCash.settlementStatus).toBe("DIRECT");

    jest.spyOn(Shift, "findOne").mockReturnValue({
      select: jest.fn().mockReturnValue({
        session: jest.fn().mockResolvedValue({ _id: shId, status: "closing", istDate: todayIST }),
      }),
    });

    await expect(
      expenseAccountingService.prepareSalaryPayments({
        workspaceId,
        companyId,
        userId,
        netPayable: 1000,
        paymentSplitMode: SALARY_PAYMENT_SPLIT_MODE.CASH,
        cashPayment: {
          cashPartition: "running",
          branchId,
          denominations: [{ denomination: 500, quantity: 2 }],
        },
        fallbackBranchId: branchId,
      })
    ).rejects.toMatchObject({ statusCode: 409, code: "SHIFT_CLOSING_IN_PROGRESS" });
  });

  // 9. Treasury CashTransaction forwards postDirectlyToBranchCash=true when directCashPosting=true
  it("recordPaymentTreasuryEntry passes postDirectlyToBranchCash: true for direct running Cash payout", async () => {
    const fakeSession = makeMockSession();
    const ctId = new mongoose.Types.ObjectId();
    const expId = new mongoose.Types.ObjectId();
    const expAccId = new mongoose.Types.ObjectId();
    const jvId = new mongoose.Types.ObjectId();
    const bcId = new mongoose.Types.ObjectId();

    const ctSpy = jest
      .spyOn(cashTransactionService, "createCashTransaction")
      .mockResolvedValue({ _id: ctId });

    await expenseAccountingService.recordPaymentTreasuryEntry({
      workspaceId,
      companyId,
      userId,
      expense: { _id: expId, expenseNumber: "SAL-2026-00010", title: "Salary — Test" },
      prepared: {
        sourceType: "CASH_COUNTER",
        cashPartition: "running",
        directCashPosting: true,
        payAmount: 5000,
        branchId,
        branchCash: { _id: bcId },
        denominations: [{ denomination: 500, quantity: 10, subtotal: 5000 }],
      },
      journalVoucher: { _id: jvId },
      expenseAccountId: expAccId,
      sourceType: CASH_SOURCE_TYPE.EXPENSE,
      voucherDate: new Date(),
      session: fakeSession,
    });

    expect(ctSpy).toHaveBeenCalledWith(
      workspaceId,
      companyId,
      userId,
      expect.objectContaining({
        partition: "running",
        postDirectlyToBranchCash: true,
      }),
      { session: fakeSession }
    );
  });

  // 10. DIRECT running cash vouchers stay cancellable even when Shift/BusinessDay are closed
  it("evaluateCancellationEligibility allows cancelling DIRECT running Cash payments even when BusinessDay/Shift are closed", async () => {
    const ctId = new mongoose.Types.ObjectId();
    const bdId = new mongoose.Types.ObjectId();
    const shId = new mongoose.Types.ObjectId();

    jest.spyOn(CashTransaction, "findById").mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          settlementStatus: "DIRECT",
          businessDayId: bdId,
          shiftId: shId,
        }),
      }),
    });
    jest.spyOn(BusinessDay, "findById").mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ status: "closed" }) }),
    });
    jest.spyOn(Shift, "findById").mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ status: "closed" }) }),
    });

    const res = await expenseAccountingService.evaluateCancellationEligibility({
      status: "POSTED",
      payments: [
        {
          sourceType: "CASH_COUNTER",
          cashPartition: "running",
          cashTransactionId: ctId,
          businessDayId: bdId,
          shiftId: shId,
          status: "POSTED",
        },
      ],
    });

    expect(res.canCancel).toBe(true);
  });

  // 11. recordSalary resolves salary ledger account via ExpenseCategory.ledgerAccountId
  it("recordSalary resolves ExpenseCategory.ledgerAccountId directly when recording a salary", async () => {
    const fakeSession = makeMockSession();
    const customSalaryAccId = new mongoose.Types.ObjectId();
    const branchCashAccId = new mongoose.Types.ObjectId();
    const jvId = new mongoose.Types.ObjectId();
    const salDocId = new mongoose.Types.ObjectId();

    const customEmpLedgerAccId = new mongoose.Types.ObjectId();
    const employeeDoc = {
      _id: employeeId,
      workspaceId,
      companyId,
      branchId,
      employeeCode: "EMP-2026-00011",
      fullName: "Neha Cashier",
      designation: "cashier",
      employmentType: "full_time",
      phone: "9876543211",
      advanceBalance: 0,
      ledgerAccountId: customEmpLedgerAccId,
      salaryConfig: { salaryCycle: "MONTHLY", baseSalary: 14000 },
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);
    jest.spyOn(Employee, "findOne").mockReturnValue(makeEmployeeQuery(employeeDoc));
    jest.spyOn(employeeLedgerService, "ensureEmployeeLedgerAccount").mockResolvedValue({
      _id: customEmpLedgerAccId,
      accountCode: "EMP-2026-00011",
      accountName: "Neha Cashier (EMP-2026-00011) - Employee",
    });
    jest.spyOn(employeeLedgerService, "computeEmployeeLedgerStanding").mockResolvedValue({
      totalDebit: 0,
      totalCredit: 0,
      outstandingAmount: 0,
      balanceType: "settled",
      payableBalance: 0,
      advanceBalance: 0,
    });
    jest.spyOn(employeeLedgerService, "syncEmployeeAdvanceBalanceFromLedger").mockResolvedValue({
      totalDebit: 14000,
      totalCredit: 14000,
      outstandingAmount: 0,
      balanceType: "settled",
      payableBalance: 0,
      advanceBalance: 0,
    });
    jest.spyOn(Expense, "findOne").mockReturnValue({
      select: jest.fn().mockReturnValue({ session: jest.fn().mockResolvedValue(null) }),
    });
    jest.spyOn(financialPeriodRepository, "assertPeriodOpen").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
    });
    jest.spyOn(expenseCategoryService, "ensureDefaultCategories").mockResolvedValue([]);
    jest.spyOn(ExpenseCategory, "findOne").mockReturnValue({
      sort: () => ({
        session: jest.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(),
          categoryName: "Salaries & Wages",
          ledgerAccountId: customSalaryAccId,
        }),
      }),
    });
    const accSpy = jest.spyOn(Account, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: customSalaryAccId,
        accountCode: "CUSTOM-SAL",
        accountName: "Custom Salaries",
      }),
    });
    jest.spyOn(expenseAccountingService, "prepareSalaryPayments").mockResolvedValue({
      preparedCash: {
        sourceType: "CASH_COUNTER",
        cashPartition: "running",
        directCashPosting: true,
        paymentMode: "CASH",
        payAmount: 14000,
        branchId,
        denominations: [{ denomination: 500, quantity: 28, subtotal: 14000 }],
        creditAccountId: branchCashAccId,
      },
      preparedBank: null,
      preparedList: [
        {
          sourceType: "CASH_COUNTER",
          cashPartition: "running",
          directCashPosting: true,
          paymentMode: "CASH",
          payAmount: 14000,
          branchId,
          denominations: [{ denomination: 500, quantity: 28, subtotal: 14000 }],
          creditAccountId: branchCashAccId,
        },
      ],
      cashAmount: 14000,
      bankAmount: 0,
    });
    jest.spyOn(sequenceCounterService, "generateFormattedNumber").mockResolvedValue("SAL-2026-00011");
    const jvSpy = jest.spyOn(journalVoucherService, "createJournalVoucher").mockResolvedValue({
      _id: jvId,
      voucherNumber: "SAL-JV-11",
    });
    const createdDoc = {
      _id: salDocId,
      expenseNumber: "SAL-2026-00011",
      title: "Salary — Neha Cashier (2026-12)",
      payments: [],
      save: jest.fn().mockResolvedValue(true),
    };
    jest.spyOn(expenseRepository, "createExpense").mockResolvedValue(createdDoc);
    jest.spyOn(expenseAccountingService, "recordPaymentTreasuryEntry").mockResolvedValue({
      cashTransactionId: new mongoose.Types.ObjectId(),
      bankTransactionId: null,
    });
    jest.spyOn(expenseRepository, "findById").mockResolvedValue({
      ...createdDoc,
      paidAmount: 14000,
      dueAmount: 0,
      paymentStatus: "PAID",
    });

    await salaryService.recordSalary(
      workspaceId,
      mockUser,
      {
        employeeId,
        paymentNature: SALARY_PAYMENT_NATURE.SALARY,
        payPeriodMonth: "2026-12",
        salaryAmount: 14000,
        paymentSplitMode: SALARY_PAYMENT_SPLIT_MODE.CASH,
        cashPayment: {
          amount: 14000,
          cashPartition: "running",
          denominations: [{ denomination: 500, quantity: 28 }],
        },
      },
      { branchId, isStoreLevel: true }
    );

    expect(accSpy).toHaveBeenCalledWith(
      expect.objectContaining({ _id: customSalaryAccId })
    );
    expect(jvSpy.mock.calls[0][3].lines[0].accountId).toBe(String(customSalaryAccId));
  });
});

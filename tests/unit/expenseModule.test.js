import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";

import DEFAULT_EXPENSE_CATEGORIES from "../../src/modules/finance/expenses/constants/defaultExpenseCategories.constant.js";
import expenseCategoryService from "../../src/modules/finance/expenses/services/expenseCategory.service.js";
import { maskAccountNumber } from "../../src/modules/finance/expenses/services/expensePaymentSource.service.js";
import expenseAccountingService, {
  computeExpenseAmounts,
} from "../../src/modules/finance/expenses/services/expenseAccounting.service.js";
import expenseService from "../../src/modules/finance/expenses/services/expense.service.js";
import expenseRepository from "../../src/modules/finance/expenses/repositories/expense.repository.js";
import {
  createExpenseSchema,
  cancelExpenseSchema,
  payExpenseSchema,
} from "../../src/modules/finance/expenses/validations/expense.validation.js";

import Expense from "../../src/modules/finance/expenses/models/expense.model.js";
import ExpenseCategory from "../../src/modules/finance/expenses/models/expenseCategory.model.js";
import Account from "../../src/modules/finance/chart-of-accounts/models/account.model.js";
import AccountBalance from "../../src/modules/finance/account-balances/models/accountBalance.model.js";
import BankAccount from "../../src/modules/finance/treasury/bank-management/bank-accounts/models/bankAccount.model.js";
import JournalVoucher from "../../src/modules/finance/journal-vouchers/models/journalVoucher.model.js";
import JournalLine from "../../src/modules/finance/journal-vouchers/models/journalLine.model.js";
import journalVoucherService from "../../src/modules/finance/journal-vouchers/services/journalVoucher.service.js";
import journalCancellationService from "../../src/modules/finance/journal-vouchers/services/journalCancellation.service.js";
import financialPeriodRepository from "../../src/modules/finance/financial-periods/repositories/financialPeriod.repository.js";
import sequenceCounterService from "../../src/modules/finance/shared/sequenceCounter.service.js";
import CashTransaction from "../../src/modules/finance/treasury/cash-management/cash-transactions/models/cashTransaction.model.js";
import cashTransactionService from "../../src/modules/finance/treasury/cash-management/cash-transactions/services/cashTransaction.service.js";
import { CASH_SOURCE_TYPE } from "../../src/modules/finance/treasury/cash-management/cash-transactions/constants/cashTransaction.constant.js";
import { Shift } from "../../src/modules/operations/shifts/shift.model.js";
import { BusinessDay } from "../../src/modules/operations/business-days/businessDay.model.js";

describe("Expense Module — Accounting, Validation, Shift Integrity & Reversal Safety", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const branchId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();
  const mockUser = { _id: userId, fullName: "Owner Admin", email: "owner@test.pharma" };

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

  // 1. Default Categories Integrity
  it("ships 14 default operating expense categories, reusing core COA accounts and excluding COGS/PREPAID", () => {
    expect(DEFAULT_EXPENSE_CATEGORIES).toHaveLength(14);
    const codes = new Set(DEFAULT_EXPENSE_CATEGORIES.map((c) => c.accountCode));
    expect(codes.has("RENT-EXPENSE")).toBe(true);
    expect(codes.has("SALARY-EXPENSE")).toBe(true);
    expect(codes.has("UTILITY-EXPENSE")).toBe(true);
    expect(codes.has("BANK-CHARGES")).toBe(true);
    expect(codes.has("COGS")).toBe(false);
    expect(codes.has("PREPAID-EXPENSES")).toBe(false);
    expect(codes.has("PURCHASE-DISCOUNT")).toBe(false);
  });

  // 2. Account Nature Guard
  it("assertValidOperatingExpenseAccount rejects ASSET/PREPAID and COGS/PURCHASE accounts", () => {
    expect(() =>
      expenseCategoryService.assertValidOperatingExpenseAccount({
        accountCode: "PREPAID-EXPENSES",
        accountName: "Prepaid Expenses",
        accountNature: "ASSET",
        accountCategory: "ASSET",
        status: "active",
      })
    ).toThrow(/EXPENSE/);

    expect(() =>
      expenseCategoryService.assertValidOperatingExpenseAccount({
        accountCode: "COGS",
        accountName: "Cost of Goods Sold",
        accountNature: "EXPENSE",
        accountCategory: "PURCHASE",
        status: "active",
      })
    ).toThrow(/COGS/);

    expect(() =>
      expenseCategoryService.assertValidOperatingExpenseAccount({
        accountCode: "RENT-EXPENSE",
        accountName: "Store Rent",
        accountNature: "EXPENSE",
        accountCategory: "EXPENSE",
        status: "active",
      })
    ).not.toThrow();
  });

  // 3. GST Calculation Accuracy
  it("computeExpenseAmounts calculates GST exclusive CGST/SGST, inter-state IGST, and GST inclusive splits accurately", () => {
    const excl = computeExpenseAmounts({
      baseAmount: 1000,
      isGstApplied: true,
      gstInclusive: false,
      gstRate: 18,
      isInterState: false,
    });
    expect(excl.taxableAmount).toBe(1000);
    expect(excl.gstAmount).toBe(180);
    expect(excl.cgstAmount).toBe(90);
    expect(excl.sgstAmount).toBe(90);
    expect(excl.igstAmount).toBe(0);
    expect(excl.totalAmount).toBe(1180);

    const igst = computeExpenseAmounts({
      baseAmount: 500,
      isGstApplied: true,
      gstInclusive: false,
      gstRate: 12,
      isInterState: true,
    });
    expect(igst.igstAmount).toBe(60);
    expect(igst.cgstAmount).toBe(0);
    expect(igst.totalAmount).toBe(560);

    const incl = computeExpenseAmounts({
      baseAmount: 1180,
      isGstApplied: true,
      gstInclusive: true,
      gstRate: 18,
      isInterState: false,
    });
    expect(incl.taxableAmount).toBe(1000);
    expect(incl.gstAmount).toBe(180);
    expect(incl.totalAmount).toBe(1180);

    // Odd inclusive amount must still sum strictly to base
    const odd = computeExpenseAmounts({
      baseAmount: 100,
      isGstApplied: true,
      gstInclusive: true,
      gstRate: 5,
      isInterState: false,
    });
    expect(Math.round((odd.taxableAmount + odd.gstAmount) * 100) / 100).toBe(100);
    expect(Math.round((odd.cgstAmount + odd.sgstAmount) * 100) / 100).toBe(odd.gstAmount);
    expect(() => computeExpenseAmounts({ baseAmount: 0 })).toThrow(/greater than zero/);
  });

  // 4. Masking helper
  it("maskAccountNumber hides all but the last 4 digits", () => {
    expect(maskAccountNumber("12345678904821")).toBe("•••• 4821");
    expect(maskAccountNumber("4821")).toBe("•••• 4821");
    expect(maskAccountNumber("")).toBe("");
  });

  // 5. Joi Validation
  it("enforces required category/account, bankAccountId for bank mode, and cancel reason", () => {
    const missingCat = createExpenseSchema.validate({
      expenseDate: "2026-12-19",
      title: "Test",
      baseAmount: 200,
    });
    expect(missingCat.error).toBeDefined();

    const bankNoAcct = payExpenseSchema.validate({
      amount: 500,
      sourceType: "BANK_ACCOUNT",
      paymentMode: "NEFT",
    });
    expect(bankNoAcct.error).toBeDefined();

    const cancelNoReason = cancelExpenseSchema.validate({ reason: "" });
    expect(cancelNoReason.error).toBeDefined();

    const valid = createExpenseSchema.validate({
      expenseDate: "2026-12-19",
      categoryId: new mongoose.Types.ObjectId().toString(),
      title: "Tea & Snacks",
      baseAmount: 150,
      settlementMode: "FULL",
      initialPayment: {
        amount: 150,
        sourceType: "CASH_COUNTER",
        cashPartition: "running",
        paymentMode: "CASH",
        denominations: [{ denomination: 100, quantity: 1 }, { denomination: 50, quantity: 1 }],
      },
    });
    expect(valid.error).toBeUndefined();
  });

  // 6. Idempotency replay
  it("createExpense returns existing expense on duplicate idempotencyKey without starting a write txn", async () => {
    const existingId = new mongoose.Types.ObjectId();
    jest.spyOn(expenseRepository, "findByIdempotencyKey").mockResolvedValue({ _id: existingId });
    jest.spyOn(expenseRepository, "findById").mockResolvedValue({
      _id: existingId,
      expenseNumber: "EXP-2026-00001",
      journalVoucherId: null,
      payments: [],
      toSafeObject: () => ({ _id: existingId, expenseNumber: "EXP-2026-00001" }),
    });
    jest.spyOn(expenseAccountingService, "evaluateCancellationEligibility").mockResolvedValue({
      canCancel: true,
      blockCode: null,
      blockReason: null,
    });
    const startSessionSpy = jest.spyOn(mongoose, "startSession");

    const res = await expenseService.createExpense(workspaceId, companyId, mockUser, {
      idempotencyKey: "dup-key-123",
      expenseDate: "2026-12-19",
      title: "Duplicate test",
      baseAmount: 100,
    });

    expect(res.expenseNumber).toBe("EXP-2026-00001");
    expect(startSessionSpy).not.toHaveBeenCalled();
  });

  // 7. Create running-cash expense posts single JV + CashTransaction(sourceType: EXPENSE), NO manualWithdrawals
  it("createExpense with running cash posts a single JV, records sourceType=EXPENSE, and never writes Shift.manualWithdrawals", async () => {
    const fakeSession = makeMockSession();
    const catId = new mongoose.Types.ObjectId();
    const expAccId = new mongoose.Types.ObjectId();
    const counterCashAccId = new mongoose.Types.ObjectId();
    const shiftId = new mongoose.Types.ObjectId();
    const dayId = new mongoose.Types.ObjectId();
    const expenseId = new mongoose.Types.ObjectId();
    const jvId = new mongoose.Types.ObjectId();

    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);
    jest.spyOn(expenseRepository, "findByIdempotencyKey").mockResolvedValue(null);
    jest.spyOn(financialPeriodRepository, "assertPeriodOpen").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
    });
    jest.spyOn(ExpenseCategory, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: catId,
        categoryName: "Cleaning & Housekeeping",
        categoryKind: "GENERAL",
        ledgerAccountId: expAccId,
        status: "active",
        isStoreAllowed: true,
      }),
    });
    jest.spyOn(Account, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: expAccId,
        accountCode: "CLEANING-EXPENSE",
        accountName: "Cleaning & Housekeeping",
        accountNature: "EXPENSE",
        accountCategory: "EXPENSE",
        status: "active",
      }),
    });
    jest.spyOn(expenseAccountingService, "preparePaymentSource").mockResolvedValue({
      sourceType: "CASH_COUNTER",
      cashPartition: "running",
      paymentMode: "CASH",
      payAmount: 500,
      branchId,
      branchCash: { _id: new mongoose.Types.ObjectId() },
      denominations: [{ denomination: 500, quantity: 1, subtotal: 500 }],
      creditAccountId: counterCashAccId,
      settlementStatus: "PENDING_DAY_CLOSE",
      shiftId,
      businessDayId: dayId,
      bankAccount: null,
      bankAccountSnapshot: null,
    });
    jest.spyOn(sequenceCounterService, "generateFormattedNumber").mockResolvedValue("EXP-2026-00001");

    const expenseDoc = {
      _id: expenseId,
      expenseNumber: "EXP-2026-00001",
      title: "Store Cleaning",
      payments: [],
      save: jest.fn().mockResolvedValue(true),
      toSafeObject: () => ({ _id: expenseId, expenseNumber: "EXP-2026-00001", status: "POSTED" }),
    };
    jest.spyOn(expenseRepository, "createExpense").mockResolvedValue(expenseDoc);
    const jvSpy = jest.spyOn(journalVoucherService, "createJournalVoucher").mockResolvedValue({
      _id: jvId,
      voucherNumber: "EXP-2026-00001",
    });
    const treasurySpy = jest
      .spyOn(expenseAccountingService, "recordPaymentTreasuryEntry")
      .mockResolvedValue({
        cashTransactionId: new mongoose.Types.ObjectId(),
        bankTransactionId: null,
      });
    const shiftUpdateSpy = jest.spyOn(Shift, "updateOne");

    jest.spyOn(expenseRepository, "findById").mockResolvedValue({
      ...expenseDoc,
      journalVoucherId: jvId,
      toSafeObject: () => ({ _id: expenseId, expenseNumber: "EXP-2026-00001", status: "POSTED" }),
    });
    jest.spyOn(JournalVoucher, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });
    jest.spyOn(JournalLine, "find").mockReturnValue({
      populate: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });
    jest.spyOn(expenseAccountingService, "evaluateCancellationEligibility").mockResolvedValue({
      canCancel: true,
      blockCode: null,
      blockReason: null,
    });

    await expenseService.createExpense(
      workspaceId,
      companyId,
      mockUser,
      {
        expenseDate: "2026-12-19",
        categoryId: catId.toString(),
        title: "Store Cleaning",
        baseAmount: 500,
        status: "POSTED",
        settlementMode: "FULL",
        initialPayment: {
          amount: 500,
          sourceType: "CASH_COUNTER",
          cashPartition: "running",
          paymentMode: "CASH",
          denominations: [{ denomination: 500, quantity: 1 }],
        },
      },
      { branchId, isStoreLevel: true }
    );

    expect(jvSpy).toHaveBeenCalledTimes(1);
    expect(treasurySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceType: CASH_SOURCE_TYPE.EXPENSE,
        journalVoucher: expect.objectContaining({ _id: jvId }),
        session: fakeSession,
      })
    );
    expect(shiftUpdateSpy).not.toHaveBeenCalled();
    expect(fakeSession.commitTransaction).toHaveBeenCalledTimes(1);
  });

  // 8. POSTED financial edit lock
  it("updateExpense forbids altering financial fields on a POSTED expense", async () => {
    jest.spyOn(Expense, "findOne").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      branchId,
      status: "POSTED",
      title: "Rent",
      save: jest.fn(),
    });

    await expect(
      expenseService.updateExpense(
        new mongoose.Types.ObjectId().toString(),
        workspaceId,
        companyId,
        mockUser,
        { baseAmount: 9999 },
        { branchId, isStoreLevel: false }
      )
    ).rejects.toThrow(/locked once an expense is POSTED/i);
  });

  // 9. Cancel blocks SETTLED cash payment
  it("cancelExpense blocks cancellation with 409 when cash payment is already SETTLED", async () => {
    const fakeSession = makeMockSession();
    const ctId = new mongoose.Types.ObjectId();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);
    jest.spyOn(Expense, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        branchId,
        status: "POSTED",
        payments: [
          {
            sourceType: "CASH_COUNTER",
            cashPartition: "running",
            cashTransactionId: ctId,
            status: "POSTED",
          },
        ],
      }),
    });
    jest.spyOn(CashTransaction, "findById").mockReturnValue({
      select: jest.fn().mockReturnValue({
        session: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue({ settlementStatus: "SETTLED" }),
      }),
    });

    await expect(
      expenseService.cancelExpense(
        new mongoose.Types.ObjectId().toString(),
        workspaceId,
        companyId,
        mockUser,
        "Wrong amount"
      )
    ).rejects.toMatchObject({ statusCode: 409, code: "EXPENSE_CASH_ALREADY_SETTLED" });
    expect(fakeSession.abortTransaction).toHaveBeenCalledTimes(1);
  });

  // 10. Cancel reverses open-shift cash expense + immutable JV reversal
  it("cancelExpense atomically reverses open-shift cash transaction (allowParentCancel + skipJournalCancel) and cancels JV", async () => {
    const fakeSession = makeMockSession();
    const expId = new mongoose.Types.ObjectId();
    const ctId = new mongoose.Types.ObjectId();
    const jvId = new mongoose.Types.ObjectId();
    const shId = new mongoose.Types.ObjectId();
    const bdId = new mongoose.Types.ObjectId();

    const expenseDoc = {
      _id: expId,
      branchId,
      status: "POSTED",
      journalVoucherId: jvId,
      payments: [
        {
          sourceType: "CASH_COUNTER",
          cashPartition: "running",
          cashTransactionId: ctId,
          journalVoucherId: jvId,
          shiftId: shId,
          businessDayId: bdId,
          status: "POSTED",
        },
      ],
      save: jest.fn().mockResolvedValue(true),
      toSafeObject: () => ({ _id: expId, status: "CANCELLED" }),
    };

    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);
    jest.spyOn(Expense, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(expenseDoc),
    });
    jest.spyOn(CashTransaction, "findById").mockReturnValue({
      select: jest.fn().mockReturnValue({
        session: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue({
          settlementStatus: "PENDING_DAY_CLOSE",
          shiftId: shId,
          businessDayId: bdId,
        }),
      }),
    });
    jest.spyOn(BusinessDay, "findById").mockReturnValue({
      select: jest.fn().mockReturnValue({
        session: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue({ status: "open" }),
      }),
    });
    jest.spyOn(Shift, "findById").mockReturnValue({
      select: jest.fn().mockReturnValue({
        session: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue({ status: "open" }),
      }),
    });

    const cancelCtSpy = jest
      .spyOn(cashTransactionService, "cancelCashTransaction")
      .mockResolvedValue({});
    const cancelJvSpy = jest
      .spyOn(journalCancellationService, "cancelJournalVoucher")
      .mockResolvedValue({});

    jest.spyOn(expenseRepository, "findById").mockResolvedValue(expenseDoc);
    jest.spyOn(JournalVoucher, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });
    jest.spyOn(JournalLine, "find").mockReturnValue({
      populate: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });

    await expenseService.cancelExpense(expId.toString(), workspaceId, companyId, mockUser, "Duplicate entry");

    expect(cancelCtSpy).toHaveBeenCalledWith(
      ctId,
      companyId,
      workspaceId,
      userId,
      { reason: "Duplicate entry" },
      { session: fakeSession, allowParentCancel: true, skipJournalCancel: true }
    );
    expect(cancelJvSpy).toHaveBeenCalledTimes(1);
    expect(cancelJvSpy).toHaveBeenCalledWith(
      jvId,
      companyId,
      workspaceId,
      userId,
      { session: fakeSession, reason: "Duplicate entry" }
    );
    expect(expenseDoc.status).toBe("CANCELLED");
    expect(expenseDoc.payments[0].status).toBe("CANCELLED");
    expect(fakeSession.commitTransaction).toHaveBeenCalledTimes(1);
  });

  // 11. Strict Bank Account balance sufficiency validation
  it("preparePaymentSource blocks BANK_ACCOUNT payment when available AccountBalance is insufficient", async () => {
    const bankId = new mongoose.Types.ObjectId();
    const ledgerAccId = new mongoose.Types.ObjectId();

    jest.spyOn(BankAccount, "findOne").mockReturnValue({
      populate: () => ({
        session: jest.fn().mockResolvedValue({
          _id: bankId,
          companyId,
          accountName: "HDFC Current",
          accountNumber: "50200099118877",
          ledgerAccountId: ledgerAccId,
          bankMasterId: { name: "HDFC Bank" },
        }),
      }),
    });

    const lowBalChain = {
      lean: jest.fn().mockResolvedValue({ balance: 3500, balanceType: "dr" }),
      session: function () { return this; },
    };
    jest.spyOn(AccountBalance, "findOne").mockReturnValueOnce({
      select: () => lowBalChain,
    });

    await expect(
      expenseAccountingService.preparePaymentSource({
        workspaceId,
        companyId,
        userId,
        paymentInput: {
          sourceType: "BANK_ACCOUNT",
          bankAccountId: bankId.toString(),
          paymentMode: "UPI",
          amount: 5000,
        },
      })
    ).rejects.toThrow(/Insufficient balance in HDFC Bank/i);

    const okBalChain = {
      lean: jest.fn().mockResolvedValue({ balance: 12000, balanceType: "dr" }),
      session: function () { return this; },
    };
    jest.spyOn(AccountBalance, "findOne").mockReturnValueOnce({
      select: () => okBalChain,
    });

    const ok = await expenseAccountingService.preparePaymentSource({
      workspaceId,
      companyId,
      userId,
      paymentInput: {
        sourceType: "BANK_ACCOUNT",
        bankAccountId: bankId.toString(),
        paymentMode: "UPI",
        amount: 5000,
      },
    });
    expect(ok.payAmount).toBe(5000);
    expect(ok.availableBalance).toBe(12000);
  });

  // 13. SALARY-category expenses route running Cash directly without Shift/Day clearing
  it("createExpense enables directCashPosting=true when recording a SALARY category expense", async () => {
    const fakeSession = makeMockSession();
    const catId = new mongoose.Types.ObjectId();
    const salAccId = new mongoose.Types.ObjectId();
    const branchCashAccId = new mongoose.Types.ObjectId();
    const expenseId = new mongoose.Types.ObjectId();
    const jvId = new mongoose.Types.ObjectId();

    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);
    jest.spyOn(expenseRepository, "findByIdempotencyKey").mockResolvedValue(null);
    jest.spyOn(financialPeriodRepository, "assertPeriodOpen").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
    });
    jest.spyOn(ExpenseCategory, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: catId,
        categoryName: "Salaries & Wages",
        categoryKind: "SALARY",
        ledgerAccountId: salAccId,
        status: "active",
        isStoreAllowed: true,
      }),
    });
    jest.spyOn(Account, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: salAccId,
        accountCode: "SALARY-EXPENSE",
        accountName: "Salaries & Wages",
        accountNature: "EXPENSE",
        accountCategory: "EXPENSE",
        status: "active",
      }),
    });
    const prepSpy = jest
      .spyOn(expenseAccountingService, "preparePaymentSource")
      .mockResolvedValue({
        sourceType: "CASH_COUNTER",
        cashPartition: "running",
        directCashPosting: true,
        paymentMode: "CASH",
        payAmount: 5000,
        branchId,
        branchCash: { _id: new mongoose.Types.ObjectId() },
        denominations: [{ denomination: 500, quantity: 10, subtotal: 5000 }],
        creditAccountId: branchCashAccId,
        settlementStatus: "DIRECT",
        shiftId: null,
        businessDayId: null,
        bankAccount: null,
        bankAccountSnapshot: null,
      });
    jest.spyOn(sequenceCounterService, "generateFormattedNumber").mockResolvedValue("EXP-2026-00055");
    jest.spyOn(expenseRepository, "createExpense").mockResolvedValue({
      _id: expenseId,
      expenseNumber: "EXP-2026-00055",
      title: "Staff Bonus",
      payments: [],
      save: jest.fn().mockResolvedValue(true),
      toSafeObject: () => ({ _id: expenseId, expenseNumber: "EXP-2026-00055", status: "POSTED" }),
    });
    jest.spyOn(journalVoucherService, "createJournalVoucher").mockResolvedValue({
      _id: jvId,
      voucherNumber: "EXP-2026-00055",
    });
    jest.spyOn(expenseAccountingService, "recordPaymentTreasuryEntry").mockResolvedValue({
      cashTransactionId: new mongoose.Types.ObjectId(),
      bankTransactionId: null,
    });
    jest.spyOn(expenseRepository, "findById").mockResolvedValue({
      _id: expenseId,
      expenseNumber: "EXP-2026-00055",
      journalVoucherId: jvId,
      payments: [],
      toSafeObject: () => ({ _id: expenseId, expenseNumber: "EXP-2026-00055", status: "POSTED" }),
    });
    jest.spyOn(JournalVoucher, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });
    jest.spyOn(JournalLine, "find").mockReturnValue({
      populate: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });
    jest.spyOn(expenseAccountingService, "evaluateCancellationEligibility").mockResolvedValue({
      canCancel: true,
      blockCode: null,
      blockReason: null,
    });

    await expenseService.createExpense(
      workspaceId,
      companyId,
      mockUser,
      {
        expenseDate: "2026-12-20",
        categoryId: catId.toString(),
        title: "Staff Bonus",
        baseAmount: 5000,
        status: "POSTED",
        settlementMode: "FULL",
        initialPayment: {
          amount: 5000,
          sourceType: "CASH_COUNTER",
          cashPartition: "running",
          paymentMode: "CASH",
          denominations: [{ denomination: 500, quantity: 10 }],
        },
      },
      { branchId, isStoreLevel: true }
    );

    expect(prepSpy).toHaveBeenCalledWith(
      expect.objectContaining({ directCashPosting: true })
    );
  });
});

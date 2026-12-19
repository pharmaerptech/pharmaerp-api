import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";
import CashTransaction from "../../src/modules/finance/treasury/cash-management/cash-transactions/models/cashTransaction.model.js";
import {
  fetchShiftOperationalCashBuckets,
  computeExpectedDrawerCash,
} from "../../src/modules/operations/shared/shiftCashSummary.helper.js";
import BankAccount from "../../src/modules/finance/treasury/bank-management/bank-accounts/models/bankAccount.model.js";
import { aggregateBusinessDayUpiCollections } from "../../src/modules/operations/business-days/businessDay.service.js";
import { Shift } from "../../src/modules/operations/shifts/shift.model.js";

describe("Shift & BusinessDay Integrity (Tasks R6 & R7)", () => {
  const workspaceId = new mongoose.Types.ObjectId();
  const companyId = new mongoose.Types.ObjectId();
  const branchId = new mongoose.Types.ObjectId();
  const shiftId = new mongoose.Types.ObjectId();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("computeExpectedDrawerCash subtracts first-class Cash Expenses and Purchases without touching manualWithdrawals", () => {
    const { expectedCash, totalManualDeposits, totalManualWithdrawalsRunning } =
      computeExpectedDrawerCash({
        openingFloatAmount: 5000,
        totalCashSales: 12000,
        advanceCashTotal: 1000,
        creditCashTotal: 500,
        manualDeposits: [{ amount: 2000 }],
        manualWithdrawals: [
          { amount: 1500, source: "running" },
          { amount: 9000, source: "frozen" }, // must NOT subtract from running drawer!
        ],
        cashExpenseTotal: 4800,
        cashPurchaseTotal: 3000,
        otherCashInTotal: 200,
        otherCashOutTotal: 100,
      });

    expect(totalManualDeposits).toBe(2000);
    expect(totalManualWithdrawalsRunning).toBe(1500);
    // 5000 + 12000 + 1000 + 500 + 2000 - 1500 - 4800 - 3000 + 200 - 100 = 11300
    expect(expectedCash).toBe(11300);
  });

  it("fetchShiftOperationalCashBuckets separates EXPENSE, PURCHASE, and DIRECT_CASH cleanly", async () => {
    jest.spyOn(CashTransaction, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([
          { sourceType: "EXPENSE", transactionType: "EXPENSE", direction: "DEBIT", amount: 4800, shiftId },
          { sourceType: "EXPENSE_PAYMENT", transactionType: "EXPENSE", direction: "DEBIT", amount: 700, shiftId },
          { sourceType: "PURCHASE_BILL", transactionType: "CASH_OUT", direction: "DEBIT", amount: 3000, shiftId },
          { sourceType: "DIRECT_CASH", transactionType: "CASH_IN", direction: "CREDIT", amount: 250, shiftId },
          { sourceType: "DIRECT_CASH", transactionType: "CASH_OUT", direction: "DEBIT", amount: 100, shiftId },
        ]),
      }),
    });

    const buckets = await fetchShiftOperationalCashBuckets({
      _id: shiftId,
      workspaceId,
      companyId,
      branchId,
      openedAt: new Date(),
    });

    expect(buckets).toEqual({
      cashExpenseTotal: 5500,
      cashExpenseCount: 2,
      cashPurchaseTotal: 3000,
      cashPurchaseCount: 1,
      otherCashInTotal: 250,
      otherCashOutTotal: 100,
    });
  });

  it("Shift schema declares first-class operational fields and partial unique active index", () => {
    expect(Shift.schema.path("cashExpenseTotal")).toBeDefined();
    expect(Shift.schema.path("cashPurchaseTotal")).toBeDefined();
    expect(Shift.schema.path("cancelledBreakdown.creditNote.amount")).toBeDefined();
    expect(Shift.schema.path("advanceCreditUpiBreakdown")).toBeDefined();

    const indexes = Shift.schema.indexes();
    const activeIdx = indexes.find(([, opts]) => opts?.name === "unique_active_shift_per_branch");
    expect(activeIdx).toBeDefined();
  });

  it("aggregateBusinessDayUpiCollections reads real shift.upiSalesTotal fallback (Bug C5)", async () => {
    const bankId = new mongoose.Types.ObjectId();
    jest.spyOn(BankAccount, "findOne").mockReturnValue({
      populate: jest.fn().mockResolvedValue({
        _id: bankId,
        accountName: "HDFC Main",
        accountNumber: "1234567890",
        bankMasterId: { name: "HDFC Bank" },
      }),
    });

    const { bankTotalsMap } = await aggregateBusinessDayUpiCollections(
      { workspaceId, companyId },
      [
        {
          upiSettlementStatus: "PENDING_BUSINESS_DAY_CLOSE",
          upiBreakdown: [],
          advanceCreditUpiBreakdown: [],
          upiSalesTotal: 1450,
          advanceUpiTotal: 300,
          creditUpiTotal: 250,
        },
      ]
    );

    const entry = bankTotalsMap.get(String(bankId));
    expect(entry).toBeDefined();
    expect(entry.totalAmount).toBe(2000);
    expect(entry.bankName).toBe("HDFC Bank");
  });
});

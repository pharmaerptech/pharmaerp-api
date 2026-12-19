import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";
import BranchCashBalance from "../../src/modules/finance/treasury/cash-management/branch-cash/models/branchCashBalance.model.js";
import branchCashRepository from "../../src/modules/finance/treasury/cash-management/branch-cash/repositories/branchCash.repository.js";
import { validateDenominationArray } from "../../src/modules/finance/treasury/cash-management/branch-cash/utils/denomination.util.js";
import CashTransaction from "../../src/modules/finance/treasury/cash-management/cash-transactions/models/cashTransaction.model.js";
import cashTransactionService from "../../src/modules/finance/treasury/cash-management/cash-transactions/services/cashTransaction.service.js";

describe("BranchCash & CashTransaction Integrity (Task R4)", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const branchId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("validateDenominationArray aggregates duplicates and rejects negative/non-integer/mismatched amounts", () => {
    const ok = validateDenominationArray(
      [
        { denomination: "500", quantity: 1 },
        { denomination: 500, quantity: 1 },
        { denomination: 100, count: 2 },
      ],
      { expectedAmount: 1200, requireNonEmpty: true }
    );
    expect(ok.total).toBe(1200);
    expect(ok.denominations).toEqual([
      { denomination: 500, quantity: 2, subtotal: 1000 },
      { denomination: 100, quantity: 2, subtotal: 200 },
    ]);

    expect(() =>
      validateDenominationArray([{ denomination: 500, quantity: -1 }])
    ).toThrow(/non-negative integer/i);

    expect(() =>
      validateDenominationArray([{ denomination: 500, quantity: 1.5 }])
    ).toThrow(/non-negative integer/i);

    expect(() =>
      validateDenominationArray([{ denomination: 500, quantity: 1 }], { expectedAmount: 600 })
    ).toThrow(/must match/i);
  });

  it("subtractRunningDenominations throws 404 when uninitialized (never adds cash!)", async () => {
    jest.spyOn(BranchCashBalance, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(null),
    });

    await expect(
      branchCashRepository.subtractRunningDenominations(
        branchId,
        companyId,
        [{ denomination: 500, quantity: 1 }],
        userId
      )
    ).rejects.toThrow("not initialized");
  });

  it("subtractRunningDenominations rejects underflow instead of clamping to 0", async () => {
    jest.spyOn(BranchCashBalance, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        runningDenominations: [{ denomination: 500, quantity: 1, subtotal: 500 }],
      }),
    });

    await expect(
      branchCashRepository.subtractRunningDenominations(
        branchId,
        companyId,
        [{ denomination: 500, quantity: 2 }],
        userId
      )
    ).rejects.toThrow(/Insufficient denomination/i);
  });

  it("CashTransaction schema requires explicit settlementStatus (no silent PENDING_DAY_CLOSE default)", () => {
    const doc = new CashTransaction({
      workspaceId,
      companyId,
      branchId,
      transactionNumber: "CT-2026-00001",
      transactionDate: new Date(),
      cashPartition: "running",
      transactionType: "EXPENSE",
      direction: "DEBIT",
      amount: 100,
      createdBy: userId,
    });
    const err = doc.validateSync();
    expect(err?.errors?.settlementStatus).toBeDefined();
  });

  it("cancelCashTransaction enforces Parent-Owns-Child guard", async () => {
    const fakeSession = {
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(),
      abortTransaction: jest.fn(),
      endSession: jest.fn(),
      inTransaction: jest.fn().mockReturnValue(true),
    };
    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);
    jest.spyOn(CashTransaction, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        status: "POSTED",
        sourceType: "EXPENSE",
        settlementStatus: "PENDING_DAY_CLOSE",
      }),
    });

    await expect(
      cashTransactionService.cancelCashTransaction(
        new mongoose.Types.ObjectId(),
        companyId,
        workspaceId,
        userId,
        { reason: "Direct cancel" }
      )
    ).rejects.toThrow(/belongs to EXPENSE/i);
  });
});

import mongoose from "mongoose";
import { jest, describe, it, expect, afterEach } from "@jest/globals";

describe("Task 7: reconcileStockAndCashLedgers Script Helpers", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("parseCliArgs defaults to dryRun=true, mode='reclassify', backfillSales=false and parses flags", async () => {
    const { parseCliArgs } = await import("../../src/scripts/reconcileStockAndCashLedgers.js");

    expect(parseCliArgs([])).toEqual({
      dryRun: true,
      mode: "reclassify",
      backfillSales: false,
      companyId: null,
    });

    const parsed = parseCliArgs(["--apply", "--mode=cutover", "--backfill-sales", "--company-id=507f1f77bcf86cd799439011"]);
    expect(parsed).toEqual({
      dryRun: false,
      mode: "cutover",
      backfillSales: true,
      companyId: "507f1f77bcf86cd799439011",
    });

    // Explicit --dry-run overrides even if --apply appeared earlier
    expect(parseCliArgs(["--apply", "--dry-run"]).dryRun).toBe(true);
  });

  it("markPreCutoverCashTransactionsDirect skips writes in dryRun mode and sets settlementStatus='DIRECT' in apply mode", async () => {
    const { markPreCutoverCashTransactionsDirect } = await import(
      "../../src/scripts/reconcileStockAndCashLedgers.js"
    );

    const mockModel = {
      countDocuments: jest.fn().mockResolvedValue(42),
      updateMany: jest.fn().mockResolvedValue({ modifiedCount: 42 }),
    };

    const dryRes = await markPreCutoverCashTransactionsDirect({
      CashTransactionModel: mockModel,
      dryRun: true,
    });
    expect(dryRes).toEqual({ matchedCount: 42, modifiedCount: 0, dryRun: true });
    expect(mockModel.updateMany).not.toHaveBeenCalled();

    const applyRes = await markPreCutoverCashTransactionsDirect({
      CashTransactionModel: mockModel,
      dryRun: false,
    });
    expect(applyRes).toEqual({ matchedCount: 42, modifiedCount: 42, dryRun: false });
    expect(mockModel.updateMany).toHaveBeenCalledWith(
      expect.any(Object),
      { $set: { settlementStatus: "DIRECT" } }
    );
  });

  it("backfillBatchUnitCosts computes landed unitCost from linked PurchaseBill or falls back to rate/pts", async () => {
    const { backfillBatchUnitCosts } = await import(
      "../../src/scripts/reconcileStockAndCashLedgers.js"
    );

    const billId = new mongoose.Types.ObjectId();
    const prodA = new mongoose.Types.ObjectId();
    const prodB = new mongoose.Types.ObjectId();

    const batches = [
      { _id: new mongoose.Types.ObjectId(), product: prodA, batchNo: "B1", purchaseBillId: billId, unitCost: 0, rate: 100, pts: 95 },
      { _id: new mongoose.Types.ObjectId(), product: prodB, batchNo: "B2", purchaseBillId: null, unitCost: 0, rate: 60, pts: 55 },
    ];
    const bills = [
      {
        _id: billId,
        taxableSubtotal: 1000,
        taxableAfterExtraDisc: 900,
        items: [{ productId: prodA, batch: "B1", qty: 10, freeQty: 2, amount: 1000, rate: 100 }],
      },
    ];

    const bulkWriteMock = jest.fn().mockResolvedValue({ modifiedCount: 2 });
    const BatchModel = {
      find: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(batches) }),
      bulkWrite: bulkWriteMock,
    };
    const PurchaseBillModel = {
      find: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(bills) }),
    };

    const dryResult = await backfillBatchUnitCosts({
      BatchModel,
      PurchaseBillModel,
      dryRun: true,
    });
    expect(dryResult.scanned).toBe(2);
    expect(dryResult.plannedUpdates).toBe(2);
    expect(bulkWriteMock).not.toHaveBeenCalled();

    const applyResult = await backfillBatchUnitCosts({
      BatchModel,
      PurchaseBillModel,
      dryRun: false,
    });
    expect(applyResult.updatedCount).toBe(2);
    expect(bulkWriteMock).toHaveBeenCalledTimes(1);
    const ops = bulkWriteMock.mock.calls[0][0];
    expect(ops[0].updateOne.update.$set.unitCost).toBe(75);
    expect(ops[1].updateOne.update.$set.unitCost).toBe(60);
  });
});

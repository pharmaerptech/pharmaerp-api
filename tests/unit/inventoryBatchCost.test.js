import mongoose from "mongoose";
import { jest, describe, it, expect, afterEach } from "@jest/globals";

import Batch from "../../src/modules/catalog/products/models/batch.model.js";
import WorkspaceProduct from "../../src/modules/catalog/products/models/workspaceProduct.model.js";
import Account from "../../src/modules/finance/chart-of-accounts/models/account.model.js";
import { DEFAULT_ACCOUNTS } from "../../src/modules/finance/chart-of-accounts/constants/defaultCOATemplate.constant.js";

describe("Task 2: Batch Cost Valuation & inventoryAccounting.service.js", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const branchId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("Batch schema defines numeric unitCost defaulting to 0 and COA defines Medicine Stock", () => {
    expect(Batch.schema.path("unitCost")).toBeDefined();
    const invDef = DEFAULT_ACCOUNTS.find((a) => a.accountCode === "INVENTORY-STOCK");
    expect(invDef).toBeDefined();
    expect(invDef.accountName).toBe("Medicine Stock");
    expect(invDef.category).toBe("INVENTORY");
  });

  it("computePurchaseItemUnitCost distributes freeQty and bill-level extra discount accurately", async () => {
    const { default: inventoryAccountingService } = await import(
      "../../src/modules/finance/inventory-accounting/inventoryAccounting.service.js"
    );

    const costNoExtra = inventoryAccountingService.computePurchaseItemUnitCost(
      { qty: 10, freeQty: 2, amount: 1000, rate: 100 },
      { taxableSubtotal: 1000, taxableAfterExtraDisc: 1000 }
    );
    expect(costNoExtra).toBeCloseTo(83.3333, 3);

    const costWithExtra = inventoryAccountingService.computePurchaseItemUnitCost(
      { qty: 10, freeQty: 2, amount: 1000, rate: 100 },
      { taxableSubtotal: 1000, taxableAfterExtraDisc: 900 }
    );
    expect(costWithExtra).toBe(75);
  });

  it("computeWeightedAverageUnitCost blends existing and incoming batch stock costs", async () => {
    const { default: inventoryAccountingService } = await import(
      "../../src/modules/finance/inventory-accounting/inventoryAccounting.service.js"
    );

    expect(inventoryAccountingService.computeWeightedAverageUnitCost(10, 80, 10, 100)).toBe(90);
    expect(inventoryAccountingService.computeWeightedAverageUnitCost(0, 50, 10, 100)).toBe(100);
    expect(inventoryAccountingService.computeWeightedAverageUnitCost(10, 0, 10, 100)).toBe(100);
  });

  it("resolveInventoryAccounts prioritizes INVENTORY-STOCK / Medicine Stock separately from COGS", async () => {
    const { default: inventoryAccountingService } = await import(
      "../../src/modules/finance/inventory-accounting/inventoryAccounting.service.js"
    );

    const invAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "INVENTORY-STOCK", accountName: "Medicine Stock" };
    const cogsAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "COGS", accountName: "Cost of Goods Sold" };
    const taxAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "TAX-PAYABLE", accountName: "Sales Tax / GST Payable" };
    const lossAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "EXPIRED-STOCK-LOSS", accountName: "Expired & Damaged Stock Write-off" };

    jest.spyOn(Account, "findOne").mockImplementation((query) => {
      const code = query?.accountCode;
      let doc = null;
      if (code === "INVENTORY-STOCK") doc = invAcc;
      else if (code === "COGS") doc = cogsAcc;
      else if (code === "TAX-PAYABLE") doc = taxAcc;
      else if (code === "EXPIRED-STOCK-LOSS") doc = lossAcc;
      return {
        session: jest.fn().mockResolvedValue(doc),
        then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
      };
    });

    const resolved = await inventoryAccountingService.resolveInventoryAccounts(
      workspaceId,
      companyId,
      userId
    );

    expect(resolved.inventoryAccount._id).toEqual(invAcc._id);
    expect(resolved.cogsAccount._id).toEqual(cogsAcc._id);
    expect(resolved.taxAccount._id).toEqual(taxAcc._id);
    expect(resolved.stockLossAccount._id).toEqual(lossAcc._id);
  });

  it("computeSaleItemsCogs resolves unitCost from Batch with fallback to rate/pts and computes totalCost", async () => {
    const { default: inventoryAccountingService } = await import(
      "../../src/modules/finance/inventory-accounting/inventoryAccounting.service.js"
    );

    const batchId1 = new mongoose.Types.ObjectId();
    const batchId2 = new mongoose.Types.ObjectId();
    const prodId1 = new mongoose.Types.ObjectId();
    const prodId2 = new mongoose.Types.ObjectId();

    jest.spyOn(Batch, "find").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      session: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([
        { _id: batchId1, product: prodId1, batchNo: "B1", unitCost: 75, rate: 80, pts: 80 },
        { _id: batchId2, product: prodId2, batchNo: "B2", unitCost: 0, rate: 50, pts: 45 },
      ]),
    });
    jest.spyOn(WorkspaceProduct, "find").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      session: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([]),
    });

    const result = await inventoryAccountingService.computeSaleItemsCogs(
      [
        { productId: prodId1, batchId: batchId1, batchNo: "B1", qty: 4 },
        { productId: prodId2, batchId: batchId2, batchNo: "B2", qty: 3 },
      ],
      branchId,
      workspaceId
    );

    expect(result.itemCosts).toEqual([
      expect.objectContaining({ costPrice: 75, totalCost: 300 }),
      expect.objectContaining({ costPrice: 50, totalCost: 150 }),
    ]);
    expect(result.totalCost).toBe(450);
  });
});

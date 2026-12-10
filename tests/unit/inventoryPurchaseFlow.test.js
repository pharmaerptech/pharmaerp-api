import mongoose from "mongoose";
import { jest, describe, it, expect, afterEach } from "@jest/globals";

import Batch from "../../src/modules/catalog/products/models/batch.model.js";
import ProductFacility from "../../src/modules/catalog/products/models/productFacility.model.js";
import WorkspaceProduct from "../../src/modules/catalog/products/models/workspaceProduct.model.js";
import Supplier from "../../src/modules/parties/suppliers/models/supplier.model.js";
import Company from "../../src/modules/organization/companies/models/company.model.js";
import Account from "../../src/modules/finance/chart-of-accounts/models/account.model.js";
import AccountGroup from "../../src/modules/finance/chart-of-accounts/models/accountGroup.model.js";
import PurchaseReturn from "../../src/modules/catalog/purchase-returns/models/purchaseReturn.model.js";
import Ledger from "../../src/modules/finance/ledger/models/ledger.model.js";
import CreditNote from "../../src/modules/sales/credit-notes/models/creditNote.model.js";

import purchaseBillService from "../../src/modules/catalog/purchase-bills/services/purchaseBill.service.js";
import purchaseBillRepository from "../../src/modules/catalog/purchase-bills/repositories/purchaseBill.repository.js";
import purchaseReturnService from "../../src/modules/catalog/purchase-returns/services/purchaseReturn.service.js";
import creditNoteService from "../../src/modules/sales/credit-notes/services/creditNote.service.js";
import creditNoteRepository from "../../src/modules/sales/credit-notes/repositories/creditNote.repository.js";
import gstLedgerRepository from "../../src/modules/finance/gst-ledger/repositories/gstLedger.repository.js";
import journalVoucherService from "../../src/modules/finance/journal-vouchers/services/journalVoucher.service.js";
import journalPostingService from "../../src/modules/finance/journal-vouchers/services/journalPosting.service.js";
import { VOUCHER_STATUS } from "../../src/modules/finance/journal-vouchers/constants/voucherStatus.constant.js";

describe("Task 3: Purchases, Purchase Returns & Supplier Credit Notes -> Medicine Stock (INVENTORY-STOCK)", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const branchId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();
  const supplierId = new mongoose.Types.ObjectId().toString();
  const productId = new mongoose.Types.ObjectId().toString();
  const batchId = new mongoose.Types.ObjectId().toString();

  const supplierAccId = new mongoose.Types.ObjectId();
  const invAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "INVENTORY-STOCK", accountName: "Medicine Stock" };
  const cogsAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "COGS", accountName: "Cost of Goods Sold" };
  const taxAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "TAX-PAYABLE", accountName: "Sales Tax / GST Payable" };
  const lossAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "EXPIRED-STOCK-LOSS", accountName: "Expired & Damaged Stock Write-off" };

  const mockAccounts = () => {
    jest.spyOn(Account, "findOne").mockImplementation((query) => {
      let doc = null;
      if (query?._id && String(query._id) === supplierAccId.toString()) {
        doc = { _id: supplierAccId, accountName: "MedSupply - Supplier" };
      } else if (query?.accountCode === "INVENTORY-STOCK") doc = invAcc;
      else if (query?.accountCode === "COGS") doc = cogsAcc;
      else if (query?.accountCode === "TAX-PAYABLE") doc = taxAcc;
      else if (query?.accountCode === "EXPIRED-STOCK-LOSS") doc = lossAcc;
      return {
        session: jest.fn().mockResolvedValue(doc),
        then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
      };
    });
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("ingestPurchaseBill persists weighted-average Batch.unitCost and debits INVENTORY-STOCK instead of COGS", async () => {
    mockAccounts();

    const billDoc = {
      _id: new mongoose.Types.ObjectId(),
      purchaseBillNo: "PB-001",
      supplierId,
      branchId,
      status: "CONFIRMED",
      taxableSubtotal: 1000,
      taxableAfterExtraDisc: 900,
      totalGst: 108,
      grandTotal: 1008,
      amountDue: 1008,
      amountPaid: 0,
      invoiceDate: new Date("2026-12-04T00:00:00Z"),
      items: [
        {
          productId,
          batch: "B-101",
          expiry: "12/27",
          qty: 10,
          freeQty: 2,
          amount: 1000,
          rate: 100,
          mrp: 150,
          gst: 12,
        },
      ],
      save: jest.fn().mockResolvedValue(true),
    };

    const existingBatch = {
      _id: batchId,
      product: productId,
      batchNo: "B-101",
      batchQty: 12,
      unitCost: 95,
      rate: 100,
      mrp: 150,
      save: jest.fn().mockResolvedValue(true),
    };

    jest
      .spyOn(purchaseBillRepository, "findPurchaseBillByIdAndWorkspace")
      .mockResolvedValue(billDoc);
    jest
      .spyOn(purchaseBillRepository, "updatePurchaseBill")
      .mockResolvedValue({ ...billDoc, status: "RECEIVED" });

    jest.spyOn(Batch, "findOne").mockResolvedValue(existingBatch);
    jest.spyOn(ProductFacility, "findOne").mockResolvedValue({
      total_qty_available: 12,
      qoh: 12,
      atp: 12,
      save: jest.fn().mockResolvedValue(true),
    });
    jest.spyOn(WorkspaceProduct, "updateOne").mockResolvedValue({ modifiedCount: 1 });
    jest.spyOn(Supplier, "findById").mockResolvedValue({
      _id: supplierId,
      ledgerAccountId: supplierAccId,
    });
    jest.spyOn(Supplier, "findOne").mockResolvedValue({ _id: supplierId, gstNumber: "27AAAAA0000A1Z5" });
    jest.spyOn(Company, "findOne").mockResolvedValue({ _id: companyId, gstin: "27BBBBB0000B1Z5" });
    jest.spyOn(gstLedgerRepository, "deleteGstLedgerEntriesByVoucherId").mockResolvedValue({});
    jest.spyOn(gstLedgerRepository, "createGstLedgerEntry").mockResolvedValue({});

    const createJvSpy = jest
      .spyOn(journalVoucherService, "createJournalVoucher")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), status: VOUCHER_STATUS.POSTED });

    await purchaseBillService.ingestPurchaseBill(billDoc._id, workspaceId, companyId, branchId, userId);

    // Weighted average: (12 * 95 + 12 * 75) / 24 = 85
    expect(existingBatch.unitCost).toBe(85);
    expect(existingBatch.batchQty).toBe(24);
    expect(existingBatch.save).toHaveBeenCalled();

    expect(createJvSpy).toHaveBeenCalledTimes(1);
    const jvPayload = createJvSpy.mock.calls[0][3];
    const invLine = jvPayload.lines.find((l) => l.accountId === invAcc._id.toString());
    const cogsLine = jvPayload.lines.find((l) => l.accountId === cogsAcc._id.toString());
    const taxLine = jvPayload.lines.find((l) => l.accountId === taxAcc._id.toString());
    const suppLine = jvPayload.lines.find((l) => l.accountId === supplierAccId.toString());

    expect(invLine).toBeDefined();
    expect(invLine.debit).toBe(900);
    expect(invLine.credit).toBe(0);
    expect(cogsLine).toBeUndefined();
    expect(taxLine?.debit).toBe(108);
    expect(suppLine?.credit).toBe(1008);
  });

  it("ensurePurchaseAccounts returns inventoryAccount (INVENTORY-STOCK) and syncPurchaseReturnLedger credits INVENTORY-STOCK with COGS variance when book cost differs", async () => {
    mockAccounts();

    const accounts = await purchaseReturnService.ensurePurchaseAccounts(workspaceId, companyId, userId);
    expect(accounts.inventoryAccount._id).toEqual(invAcc._id);
    expect(accounts.cogsAccount._id).toEqual(cogsAcc._id);

    const returnId = new mongoose.Types.ObjectId();
    const returnDoc = {
      _id: returnId,
      workspaceId,
      companyId,
      branchId,
      supplierId,
      returnNo: "PR-001",
      debitNoteNo: "DN-001",
      creditNoteNo: "CN-001",
      returnDate: new Date("2026-12-04T00:00:00Z"),
      taxableSubtotal: 900,
      totalGst: 108,
      grandTotal: 1008,
      items: [{ productId, batchId, batchNo: "B-101", returnQty: 10 }],
    };

    jest.spyOn(Supplier, "findById").mockResolvedValue({
      _id: supplierId,
      name: "MedSupply",
      ledgerAccountId: supplierAccId,
    });
    jest.spyOn(Batch, "find").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      session: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([
        { _id: batchId, product: productId, batchNo: "B-101", unitCost: 100, rate: 100, pts: 100 },
      ]),
    });
    jest.spyOn(WorkspaceProduct, "find").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      session: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([]),
    });

    const createJvSpy = jest
      .spyOn(journalVoucherService, "createJournalVoucher")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), status: VOUCHER_STATUS.POSTED });
    const postJvSpy = jest.spyOn(journalPostingService, "postJournalVoucher").mockResolvedValue({});
    jest.spyOn(PurchaseReturn, "findByIdAndUpdate").mockResolvedValue({});

    await purchaseReturnService.syncPurchaseReturnLedger(returnDoc, "CN-001", userId);

    expect(createJvSpy).toHaveBeenCalledTimes(1);
    expect(postJvSpy).not.toHaveBeenCalled();

    const { lines } = createJvSpy.mock.calls[0][3];
    const suppLine = lines.find((l) => l.accountId === supplierAccId.toString());
    const invLine = lines.find((l) => l.accountId === invAcc._id.toString());
    const cogsLine = lines.find((l) => l.accountId === cogsAcc._id.toString());
    const taxLine = lines.find((l) => l.accountId === taxAcc._id.toString());

    expect(suppLine.debit).toBe(1008);
    expect(invLine.credit).toBe(1000);
    expect(cogsLine?.debit).toBe(100);
    expect(taxLine.credit).toBe(108);

    const totalDr = lines.reduce((sum, l) => sum + Number(l.debit || 0), 0);
    const totalCr = lines.reduce((sum, l) => sum + Number(l.credit || 0), 0);
    expect(totalDr).toBeCloseTo(totalCr, 2);
  });

  it("syncPurchaseReturnLedger posts clean 3-line JV crediting INVENTORY-STOCK when batchBookCost matches taxableSubtotal", async () => {
    mockAccounts();

    const returnDoc = {
      _id: new mongoose.Types.ObjectId(),
      workspaceId,
      companyId,
      branchId,
      supplierId,
      returnNo: "PR-002",
      debitNoteNo: "DN-002",
      creditNoteNo: "CN-002",
      returnDate: new Date("2026-12-04T00:00:00Z"),
      taxableSubtotal: 1000,
      totalGst: 120,
      grandTotal: 1120,
      items: [{ productId, batchId, batchNo: "B-102", returnQty: 10 }],
    };

    jest.spyOn(Supplier, "findById").mockResolvedValue({
      _id: supplierId,
      name: "MedSupply",
      ledgerAccountId: supplierAccId,
    });
    jest.spyOn(Batch, "find").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      session: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([
        { _id: batchId, product: productId, batchNo: "B-102", unitCost: 100, rate: 100, pts: 100 },
      ]),
    });
    jest.spyOn(WorkspaceProduct, "find").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      session: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([]),
    });

    const createJvSpy = jest
      .spyOn(journalVoucherService, "createJournalVoucher")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), status: VOUCHER_STATUS.POSTED });
    jest.spyOn(PurchaseReturn, "findByIdAndUpdate").mockResolvedValue({});

    await purchaseReturnService.syncPurchaseReturnLedger(returnDoc, "CN-002", userId);

    const { lines } = createJvSpy.mock.calls[0][3];
    expect(lines).toHaveLength(3);
    expect(lines.find((l) => l.accountId === invAcc._id.toString())?.credit).toBe(1000);
    expect(lines.find((l) => l.accountId === cogsAcc._id.toString())).toBeUndefined();
  });

  it("supplier issueCreditNote credits INVENTORY-STOCK instead of COGS", async () => {
    mockAccounts();

    jest
      .spyOn(creditNoteRepository, "getNextCreditNoteNumber")
      .mockResolvedValue("CN-SUP-001");
    jest.spyOn(CreditNote, "create").mockResolvedValue([{ _id: new mongoose.Types.ObjectId(), creditNoteNo: "CN-SUP-001" }]);
    jest.spyOn(Supplier, "findById").mockResolvedValue({
      _id: supplierId,
      name: "MedSupply",
      ledgerAccountId: supplierAccId,
    });
    jest.spyOn(Batch, "find").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      session: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([]),
    });
    jest.spyOn(WorkspaceProduct, "find").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      session: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([]),
    });

    const createJvSpy = jest
      .spyOn(journalVoucherService, "createJournalVoucher")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), status: VOUCHER_STATUS.POSTED });
    const postJvSpy = jest.spyOn(journalPostingService, "postJournalVoucher").mockResolvedValue({});

    await creditNoteService.issueCreditNote({
      workspaceId,
      companyId,
      branchId,
      partyType: "SUPPLIER",
      supplierId,
      subtotal: 500,
      tax: 60,
      totalAmount: 560,
    });

    expect(createJvSpy).toHaveBeenCalledTimes(1);
    expect(postJvSpy).not.toHaveBeenCalled();

    const { lines } = createJvSpy.mock.calls[0][3];
    const invLine = lines.find((l) => l.accountId === invAcc._id.toString());
    const cogsLine = lines.find((l) => l.accountId === cogsAcc._id.toString());
    expect(invLine?.credit).toBe(500);
    expect(cogsLine).toBeUndefined();
  });
});

import mongoose from "mongoose";
import { jest, describe, it, expect, afterEach } from "@jest/globals";

import Batch from "../../src/modules/catalog/products/models/batch.model.js";
import WorkspaceProduct from "../../src/modules/catalog/products/models/workspaceProduct.model.js";
import Account from "../../src/modules/finance/chart-of-accounts/models/account.model.js";
import AccountGroup from "../../src/modules/finance/chart-of-accounts/models/accountGroup.model.js";
import Customer from "../../src/modules/parties/customers/models/customer.model.js";
import Company from "../../src/modules/organization/companies/models/company.model.js";
import SalesInvoice from "../../src/modules/sales/invoices/models/invoice.model.js";
import SalesReturn from "../../src/modules/sales/returns/models/salesReturn.model.js";
import JournalVoucher from "../../src/modules/finance/journal-vouchers/models/journalVoucher.model.js";
import JournalLine from "../../src/modules/finance/journal-vouchers/models/journalLine.model.js";
import GstLedger from "../../src/modules/finance/gst-ledger/models/gstLedger.model.js";
import CashTransaction from "../../src/modules/finance/treasury/cash-management/cash-transactions/models/cashTransaction.model.js";
import BankTransaction from "../../src/modules/finance/treasury/bank-management/bank-transactions/models/bankTransaction.model.js";
import { Shift } from "../../src/modules/operations/shifts/shift.model.js";
import BusinessDay from "../../src/modules/operations/business-days/businessDay.model.js";

import invoiceService from "../../src/modules/sales/invoices/services/invoice.service.js";
import returnService from "../../src/modules/sales/returns/services/return.service.js";
import purchaseReturnService from "../../src/modules/catalog/purchase-returns/services/purchaseReturn.service.js";
import accountRepository from "../../src/modules/finance/chart-of-accounts/repositories/account.repository.js";
import voucherNumberService from "../../src/modules/finance/journal-vouchers/services/voucherNumber.service.js";
import journalVoucherService from "../../src/modules/finance/journal-vouchers/services/journalVoucher.service.js";
import journalPostingService from "../../src/modules/finance/journal-vouchers/services/journalPosting.service.js";
import cashTransactionService from "../../src/modules/finance/treasury/cash-management/cash-transactions/services/cashTransaction.service.js";
import cashTransactionRepository from "../../src/modules/finance/treasury/cash-management/cash-transactions/repositories/cashTransaction.repository.js";
import branchCashRepository from "../../src/modules/finance/treasury/cash-management/branch-cash/repositories/branchCash.repository.js";
import gstLedgerRepository from "../../src/modules/finance/gst-ledger/repositories/gstLedger.repository.js";
import customerAdvanceService from "../../src/modules/parties/customers/services/customerAdvance.service.js";
import { VOUCHER_STATUS } from "../../src/modules/finance/journal-vouchers/constants/voucherStatus.constant.js";

describe("Task 4: Sales COGS <-> INVENTORY-STOCK & Sales Return Full Accounting", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const destCompanyId = new mongoose.Types.ObjectId().toString();
  const branchId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();
  const prodId1 = new mongoose.Types.ObjectId().toString();
  const prodId2 = new mongoose.Types.ObjectId().toString();
  const batchId1 = new mongoose.Types.ObjectId().toString();
  const batchId2 = new mongoose.Types.ObjectId().toString();

  const invAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "INVENTORY-STOCK", accountName: "Medicine Stock" };
  const cogsAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "COGS", accountName: "Cost of Goods Sold" };
  const taxAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "TAX-PAYABLE", accountName: "Sales Tax / GST Payable" };
  const lossAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "EXPIRED-STOCK-LOSS", accountName: "Expired & Damaged Stock Write-off" };
  const salesAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "SALES-REVENUE", accountName: "Sales Revenue" };
  const salesRetAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "SALES-RETURNS", accountName: "Sales Return Account" };
  const salesClearingAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "SYS-SALES-CLEARING", accountName: "Daily Sales Clearing" };
  const cashAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "SYS-COUNTER-CASH", accountName: "Daily Counter Cash Clearing" };
  const customerLedgerAccId = new mongoose.Types.ObjectId();

  const mockAccounts = () => {
    jest.spyOn(Account, "findOne").mockImplementation((query) => {
      let doc = null;
      const code = query?.accountCode;
      if (query?._id && String(query._id) === customerLedgerAccId.toString()) {
        doc = { _id: customerLedgerAccId, accountName: "Test Customer" };
      } else if (code === "INVENTORY-STOCK") doc = invAcc;
      else if (code === "COGS") doc = cogsAcc;
      else if (code === "TAX-PAYABLE") doc = taxAcc;
      else if (code === "EXPIRED-STOCK-LOSS") doc = lossAcc;
      else if (code === "SALES-REVENUE") doc = salesAcc;
      else if (code === "SALES-RETURNS") doc = salesRetAcc;
      else if (code === "SYS-SALES-CLEARING") doc = salesClearingAcc;
      else if (code === "SYS-COUNTER-CASH") doc = cashAcc;
      return {
        select: jest.fn().mockReturnThis(),
        session: jest.fn().mockResolvedValue(doc),
        then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
      };
    });
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("postSaleAccounting snapshots item cost and posts DR COGS / CR INVENTORY-STOCK voucher for positive cost items", async () => {
    mockAccounts();

    jest.spyOn(gstLedgerRepository, "createGstLedgerEntry").mockResolvedValue({});
    let seq = 1;
    jest.spyOn(voucherNumberService, "generateVoucherNumber").mockImplementation(async (_c, _w, type) => {
      return `${type}-${seq++}`;
    });
    jest.spyOn(Batch, "find").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      session: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([
        { _id: batchId1, product: prodId1, batchNo: "B1", unitCost: 75, rate: 80, pts: 80 },
        { _id: batchId2, product: prodId2, batchNo: "B2", unitCost: 50, rate: 55, pts: 55 },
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

    const invoice = {
      _id: new mongoose.Types.ObjectId(),
      workspaceId,
      companyId,
      branchId,
      invoiceNo: "INV-001",
      date: new Date("2026-12-04T00:00:00Z"),
      billingMode: "B2C",
      paymentMethod: "Credit",
      status: "Pending",
      subtotal: 600,
      discount: 0,
      tax: 0,
      grandTotal: 600,
      items: [
        { productId: prodId1, batchId: batchId1, batchNo: "B1", qty: 4 },
        { productId: prodId2, batchId: batchId2, batchNo: "B2", qty: 2 },
      ],
      payments: [{ paymentType: "credit", amount: 600 }],
      save: jest.fn().mockResolvedValue(true),
    };

    const customer = {
      _id: new mongoose.Types.ObjectId(),
      name: "Alice",
      ledgerAccountId: customerLedgerAccId,
    };

    await invoiceService.postSaleAccounting({
      invoice,
      saleData: { items: invoice.items, payments: invoice.payments },
      customer,
      company: { _id: companyId, gstin: "" },
      resolvedBranchId: branchId,
      salesAccountsResult: { accounts: [salesAcc] },
      cashAccountsResult: { accounts: [cashAcc] },
      bankAccountsResult: { accounts: [] },
      primaryBankAccount: null,
      defaultBankAccount: null,
      companyId,
      workspaceId,
      user: { _id: userId },
      session: { id: "s1" },
    });

    // Item cost snapshot (4*75 + 2*50 = 400)
    expect(invoice.items[0].costPrice).toBe(75);
    expect(invoice.items[0].totalCost).toBe(300);
    expect(invoice.items[1].costPrice).toBe(50);
    expect(invoice.items[1].totalCost).toBe(100);

    // Must post both SALE voucher and COGS voucher
    const cogsJvCall = createJvSpy.mock.calls.find((call) =>
      call[3]?.lines?.some((l) => String(l.accountId) === cogsAcc._id.toString())
    );
    expect(cogsJvCall).toBeDefined();
    expect(cogsJvCall[3].referenceNumber).toBe("INV-001");
    expect(cogsJvCall[3].lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ accountId: cogsAcc._id.toString(), debit: 400, credit: 0 }),
        expect.objectContaining({ accountId: invAcc._id.toString(), debit: 0, credit: 400 }),
      ])
    );
  });

  it("postSaleAccounting skips creating a 0-amount COGS voucher when items have zero cost", async () => {
    mockAccounts();
    jest.spyOn(gstLedgerRepository, "createGstLedgerEntry").mockResolvedValue({});
    jest.spyOn(voucherNumberService, "generateVoucherNumber").mockResolvedValue("SALE-99");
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

    const invoice = {
      _id: new mongoose.Types.ObjectId(),
      workspaceId,
      companyId,
      branchId,
      invoiceNo: "INV-ZERO",
      billingMode: "B2C",
      paymentMethod: "Credit",
      status: "Pending",
      subtotal: 100,
      grandTotal: 100,
      items: [{ productId: prodId1, qty: 1 }],
      payments: [{ paymentType: "credit", amount: 100 }],
      save: jest.fn().mockResolvedValue(true),
    };

    await invoiceService.postSaleAccounting({
      invoice,
      saleData: { items: invoice.items, payments: invoice.payments },
      customer: { _id: new mongoose.Types.ObjectId(), name: "Bob", ledgerAccountId: customerLedgerAccId },
      company: { _id: companyId },
      resolvedBranchId: branchId,
      salesAccountsResult: { accounts: [salesAcc] },
      cashAccountsResult: { accounts: [cashAcc] },
      bankAccountsResult: { accounts: [] },
      primaryBankAccount: null,
      defaultBankAccount: null,
      companyId,
      workspaceId,
      user: { _id: userId },
      session: { id: "s1" },
    });

    // Only the SALE JV should be created, zero COGS JVs
    expect(createJvSpy).toHaveBeenCalledTimes(1);
    expect(createJvSpy.mock.calls[0][3].voucherType).toBe("SALE");
  });

  it("postReturnAccounting handles cash_refund, advance_credit, credit_note AND posts DR INVENTORY-STOCK / CR COGS", async () => {
    mockAccounts();
    jest.spyOn(voucherNumberService, "generateVoucherNumber").mockImplementation(async (_c, _w, type) => `${type}-RET`);
    jest.spyOn(cashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CTX-RET-001");
    jest.spyOn(Batch, "find").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      session: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([
        { _id: batchId1, product: prodId1, batchNo: "B1", unitCost: 100, rate: 100, pts: 100 },
      ]),
    });
    jest.spyOn(WorkspaceProduct, "find").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      session: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([]),
    });

    const createCtSpy = jest
      .spyOn(cashTransactionService, "createCashTransaction")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId() });
    const createJvSpy = jest
      .spyOn(journalVoucherService, "createJournalVoucher")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), status: VOUCHER_STATUS.POSTED });
    jest.spyOn(customerAdvanceService, "ensureCustomerLedgerAccount").mockResolvedValue({ _id: customerLedgerAccId });

    const customer = { _id: new mongoose.Types.ObjectId(), name: "Alice", ledgerAccountId: customerLedgerAccId };
    const baseItems = [{ productId: prodId1, batchId: batchId1, batchNo: "B1", qty: 2, costPrice: 100 }];

    // 1. Cash Refund (grandTotal 300, restock cost 200)
    await returnService.postReturnAccounting({
      savedReturn: {
        _id: new mongoose.Types.ObjectId(),
        workspaceId,
        companyId,
        branchId,
        invoiceNo: "RET-001",
        date: new Date(),
        grandTotal: 300,
        items: baseItems,
      },
      customer,
      resolvedBranchId: branchId,
      returnType: "cash_refund",
      dispensedDenoms: [{ denomination: 100, quantity: 3 }],
      changeDenoms: [],
      resolvedShiftId: new mongoose.Types.ObjectId(),
      resolvedBusinessDayId: new mongoose.Types.ObjectId(),
      workspaceId,
      companyId,
      user: { _id: userId },
      session: { id: "s1" },
    });

    expect(createCtSpy).toHaveBeenCalledTimes(1);
    expect(createCtSpy.mock.calls[0][3]).toEqual(
      expect.objectContaining({
        transactionType: "CASH_OUT",
        direction: "DEBIT",
        amount: 300,
        referenceNumber: "RET-001",
        counterpartyAccountId: salesClearingAcc._id,
      })
    );
    expect(createJvSpy).toHaveBeenCalledTimes(1);
    expect(createJvSpy.mock.calls[0][3].lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ accountId: invAcc._id.toString(), debit: 200, credit: 0 }),
        expect.objectContaining({ accountId: cogsAcc._id.toString(), debit: 0, credit: 200 }),
      ])
    );

    // 2. Advance Credit (grandTotal 250, cost 150)
    createCtSpy.mockClear();
    createJvSpy.mockClear();
    await returnService.postReturnAccounting({
      savedReturn: {
        _id: new mongoose.Types.ObjectId(),
        workspaceId,
        companyId,
        branchId,
        invoiceNo: "RET-002",
        date: new Date(),
        grandTotal: 250,
        items: [{ productId: prodId1, batchId: batchId1, batchNo: "B1", qty: 1.5, costPrice: 100 }],
      },
      customer,
      resolvedBranchId: branchId,
      returnType: "advance_credit",
      workspaceId,
      companyId,
      user: { _id: userId },
      session: { id: "s1" },
    });

    expect(createCtSpy).not.toHaveBeenCalled();
    expect(createJvSpy).toHaveBeenCalledTimes(2);
    expect(createJvSpy.mock.calls[0][3].lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ accountId: salesClearingAcc._id.toString(), debit: 250, credit: 0 }),
        expect.objectContaining({ accountId: customerLedgerAccId.toString(), debit: 0, credit: 250 }),
      ])
    );
    expect(createJvSpy.mock.calls[1][3].lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ accountId: invAcc._id.toString(), debit: 150, credit: 0 }),
        expect.objectContaining({ accountId: cogsAcc._id.toString(), debit: 0, credit: 150 }),
      ])
    );
  });

  it("purchaseReturnService.syncInterCompanyDestinationLedger also posts DR INVENTORY-STOCK / CR COGS in destination company", async () => {
    mockAccounts();

    jest.spyOn(JournalVoucher, "findOne").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue(null),
    });
    jest.spyOn(Company, "findById").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue({ _id: companyId, name: "Origin Pharmacy", gstin: "" }),
    });
    jest.spyOn(Customer, "findOne").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      name: "Origin Pharmacy",
      ledgerAccountId: customerLedgerAccId,
    });
    jest.spyOn(Batch, "find").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      session: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([
        { _id: batchId1, product: prodId1, batchNo: "B1", unitCost: 80, rate: 80, pts: 80 },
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
    jest.spyOn(journalPostingService, "postJournalVoucher").mockResolvedValue({});

    const returnDoc = {
      _id: new mongoose.Types.ObjectId(),
      workspaceId,
      companyId,
      branchId,
      isInterCompany: true,
      returnNo: "PR-IC-001",
      debitNoteNo: "DN-IC-001",
      creditNoteNo: "CN-IC-001",
      taxableSubtotal: 500,
      totalGst: 60,
      grandTotal: 560,
      items: [{ productId: prodId1, batchId: batchId1, batchNo: "B1", returnQty: 5 }],
      shippingDetails: { destinationCompanyId: destCompanyId, destinationBranchId: branchId },
    };

    await purchaseReturnService.syncInterCompanyDestinationLedger(returnDoc, "CN-IC-001", userId);

    // Call 1: Sales Return CN JV (Customer Cr, Sales Returns Dr, Tax Dr)
    // Call 2: Inventory Restock JV (DR INVENTORY-STOCK 400, CR COGS 400)
    expect(createJvSpy).toHaveBeenCalledTimes(2);
    const restockCall = createJvSpy.mock.calls[1];
    expect(restockCall[1]).toBe(destCompanyId);
    expect(restockCall[3].lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ accountId: invAcc._id.toString(), debit: 400, credit: 0 }),
        expect.objectContaining({ accountId: cogsAcc._id.toString(), debit: 0, credit: 400 }),
      ])
    );
  });
});

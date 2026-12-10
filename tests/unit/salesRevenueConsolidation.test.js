import mongoose from "mongoose";
import { jest, describe, it, expect, afterEach } from "@jest/globals";

import { DEFAULT_ACCOUNTS } from "../../src/modules/finance/chart-of-accounts/constants/defaultCOATemplate.constant.js";
import * as systemAccountHelpers from "../../src/modules/finance/treasury/shared/findOrCreateSystemAccount.js";
import accountRepository from "../../src/modules/finance/chart-of-accounts/repositories/account.repository.js";
import accountGroupRepository from "../../src/modules/finance/chart-of-accounts/repositories/accountGroup.repository.js";
import SalesInvoice from "../../src/modules/sales/invoices/models/invoice.model.js";
import SalesReturn from "../../src/modules/sales/returns/models/salesReturn.model.js";
import invoiceService from "../../src/modules/sales/invoices/services/invoice.service.js";
import returnService from "../../src/modules/sales/returns/services/return.service.js";
import customerRepository from "../../src/modules/parties/customers/repositories/customer.repository.js";
import branchRepository from "../../src/modules/organization/branches/repositories/branch.repository.js";
import financialPeriodRepository from "../../src/modules/finance/financial-periods/repositories/financialPeriod.repository.js";
import Company from "../../src/modules/organization/companies/models/company.model.js";
import BankAccount from "../../src/modules/finance/treasury/bank-management/bank-accounts/models/bankAccount.model.js";
import invoiceRepository from "../../src/modules/sales/invoices/repositories/invoice.repository.js";
import BusinessDay from "../../src/modules/operations/business-days/businessDay.model.js";
import { Shift } from "../../src/modules/operations/shifts/shift.model.js";
import Account from "../../src/modules/finance/chart-of-accounts/models/account.model.js";
import Batch from "../../src/modules/catalog/products/models/batch.model.js";
import WorkspaceProduct from "../../src/modules/catalog/products/models/workspaceProduct.model.js";
import voucherNumberService from "../../src/modules/finance/journal-vouchers/services/voucherNumber.service.js";
import journalVoucherService from "../../src/modules/finance/journal-vouchers/services/journalVoucher.service.js";
import cashTransactionService from "../../src/modules/finance/treasury/cash-management/cash-transactions/services/cashTransaction.service.js";
import cashTransactionRepository from "../../src/modules/finance/treasury/cash-management/cash-transactions/repositories/cashTransaction.repository.js";
import gstLedgerRepository from "../../src/modules/finance/gst-ledger/repositories/gstLedger.repository.js";
import customerAdvanceService from "../../src/modules/parties/customers/services/customerAdvance.service.js";
import CustomerAdvanceTransaction from "../../src/modules/parties/customers/models/customerAdvanceTransaction.model.js";
import Customer from "../../src/modules/parties/customers/models/customer.model.js";
import { VOUCHER_STATUS } from "../../src/modules/finance/journal-vouchers/constants/voucherStatus.constant.js";
import * as businessDayService from "../../src/modules/operations/business-days/businessDay.service.js";
import CashTransaction from "../../src/modules/finance/treasury/cash-management/cash-transactions/models/cashTransaction.model.js";
import reportsService from "../../src/modules/finance/reports/services/reports.service.js";
import AccountBalance from "../../src/modules/finance/account-balances/models/accountBalance.model.js";

describe("Consolidated Sales Revenue & Profit Architecture", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("Task 1: COA & System Clearing Account Helpers", () => {
    it("includes SALES-RETURNS (Sales Returns) in DEFAULT_ACCOUNTS under OPERATING_REVENUE", () => {
      const salesReturnTemplate = DEFAULT_ACCOUNTS.find((a) => a.accountCode === "SALES-RETURNS");
      expect(salesReturnTemplate).toBeDefined();
      expect(salesReturnTemplate).toEqual({
        accountCode: "SALES-RETURNS",
        accountName: "Sales Returns",
        groupCode: "OPERATING_REVENUE",
        category: "SALES",
        openingBalanceType: "dr",
      });
    });

    it("exports getSalesClearingAccount creating SYS-SALES-CLEARING (LIABILITY / SYS-TRANSIT-LIABILITIES)", async () => {
      expect(typeof systemAccountHelpers.getSalesClearingAccount).toBe("function");

      jest.spyOn(accountRepository, "findAccountByCode").mockResolvedValue(null);
      jest.spyOn(accountRepository, "findAccountByName").mockResolvedValue(null);
      jest.spyOn(accountGroupRepository, "findGroupByCode").mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        groupCode: "SYS-TRANSIT-LIABILITIES",
      });
      const createAccSpy = jest
        .spyOn(accountRepository, "createAccount")
        .mockImplementation(async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc }));

      const acc = await systemAccountHelpers.getSalesClearingAccount(workspaceId, companyId, userId, null);

      expect(acc.accountCode).toBe("SYS-SALES-CLEARING");
      expect(createAccSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          accountCode: "SYS-SALES-CLEARING",
          accountName: "Daily Sales Clearing",
          accountNature: "LIABILITY",
          accountCategory: "SALES",
        }),
        { session: null }
      );
    });

    it("exports getSalesReturnsAccount creating SALES-RETURNS (INCOME / OPERATING_REVENUE)", async () => {
      expect(typeof systemAccountHelpers.getSalesReturnsAccount).toBe("function");

      jest.spyOn(accountRepository, "findAccountByCode").mockResolvedValue(null);
      jest.spyOn(accountRepository, "findAccountByName").mockResolvedValue(null);
      jest.spyOn(accountGroupRepository, "findGroupByCode").mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        groupCode: "OPERATING_REVENUE",
      });
      const createAccSpy = jest
        .spyOn(accountRepository, "createAccount")
        .mockImplementation(async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc }));

      const acc = await systemAccountHelpers.getSalesReturnsAccount(workspaceId, companyId, userId, null);

      expect(acc.accountCode).toBe("SALES-RETURNS");
      expect(createAccSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          accountCode: "SALES-RETURNS",
          accountName: "Sales Returns",
          accountNature: "INCOME",
          accountCategory: "SALES",
        }),
        { session: null }
      );
    });
  });

  describe("Task 2: Strict Shift & Business Day Gatekeeper + Clearing Model Flags", () => {
    const makeSession = () => ({
      inTransaction: jest.fn().mockReturnValue(true),
      startTransaction: jest.fn(),
      commitTransaction: jest.fn().mockResolvedValue(true),
      abortTransaction: jest.fn().mockResolvedValue(true),
      endSession: jest.fn(),
    });

    it("adds isSalesClearing boolean path on both SalesInvoice and SalesReturn schemas", () => {
      expect(SalesInvoice.schema.path("isSalesClearing")).toBeDefined();
      expect(SalesReturn.schema.path("isSalesClearing")).toBeDefined();
    });

    it("recordCustomerSale rejects invoice creation if no branchId / open shift / open business day is available", async () => {
      const fakeSession = makeSession();
      const custId = new mongoose.Types.ObjectId();
      jest.spyOn(customerRepository, "findCustomerById").mockResolvedValue({
        _id: custId,
        workspaceId,
        companyId,
        name: "Walk-in",
        isWalkIn: true,
      });
      jest.spyOn(branchRepository, "getCompanyBranches").mockResolvedValue([]);
      jest.spyOn(financialPeriodRepository, "getPeriods").mockResolvedValue({ periods: [] });
      jest.spyOn(Company, "findOne").mockResolvedValue({ _id: companyId, workspaceId });
      jest.spyOn(Company, "find").mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
      });
      jest.spyOn(accountRepository, "getAccounts").mockResolvedValue({ accounts: [] });
      jest.spyOn(BankAccount, "findOne").mockResolvedValue(null);
      jest.spyOn(invoiceRepository, "getLatestInvoiceByPrefix").mockResolvedValue(null);
      jest.spyOn(invoiceRepository, "getInvoiceByInvoiceNo").mockResolvedValue(null);
      jest.spyOn(invoiceRepository, "createInvoice").mockResolvedValue({ _id: new mongoose.Types.ObjectId(), invoiceNo: "INV-1", items: [] });

      await expect(
        invoiceService.recordCustomerSale(
          custId,
          {
            grandTotal: 100,
            paymentMethod: "UPI",
            items: [],
          },
          companyId,
          workspaceId,
          { _id: userId },
          fakeSession
        )
      ).rejects.toThrow(/branch|business day|shift/i);
    });

    it("recordCustomerReturn rejects return creation if no branchId / open shift / open business day is available", async () => {
      const fakeSession = makeSession();
      const custId = new mongoose.Types.ObjectId();
      jest.spyOn(customerRepository, "findCustomerById").mockResolvedValue({
        _id: custId,
        workspaceId,
        companyId,
        name: "Walk-in",
        isWalkIn: true,
      });
      jest.spyOn(branchRepository, "getCompanyBranches").mockResolvedValue([]);
      jest.spyOn(financialPeriodRepository, "getPeriods").mockResolvedValue({ periods: [] });
      jest.spyOn(Company, "findOne").mockResolvedValue({ _id: companyId, workspaceId });
      jest.spyOn(SalesReturn, "findOne").mockReturnValue({
        sort: jest.fn().mockReturnValue({ session: jest.fn().mockResolvedValue(null) }),
        session: jest.fn().mockResolvedValue(null),
      });
      jest.spyOn(invoiceRepository, "getLatestInvoiceByPrefix").mockResolvedValue(null);

      await expect(
        returnService.recordCustomerReturn(
          custId,
          {
            grandTotal: 100,
            returnType: "cash_refund",
            items: [],
          },
          companyId,
          workspaceId,
          { _id: userId },
          fakeSession
        )
      ).rejects.toThrow(/branch|business day|shift/i);
    });

    it("updateCustomerSale rejects editing an invoice belonging to a prior closed Business Day even if a new Business Day is open today", async () => {
      const fakeSession = makeSession();
      jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);

      const branchId = new mongoose.Types.ObjectId();
      const oldDayId = new mongoose.Types.ObjectId();
      const todayDayId = new mongoose.Types.ObjectId();
      const shiftId = new mongoose.Types.ObjectId();

      jest.spyOn(SalesInvoice, "findOne").mockReturnValue({
        session: jest.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(),
          companyId,
          workspaceId,
          branchId,
          businessDayId: oldDayId,
          shiftId,
          status: "Paid",
          grandTotal: 100,
        }),
      });
      jest.spyOn(BusinessDay, "findOne").mockReturnValue({
        session: jest.fn().mockResolvedValue({ _id: todayDayId, branchId, status: "open" }),
      });
      jest.spyOn(Shift, "findById").mockReturnValue({
        session: jest.fn().mockResolvedValue({ _id: shiftId, branchId, status: "open" }),
      });
      jest.spyOn(customerRepository, "findCustomerById").mockResolvedValue(null);

      await expect(
        invoiceService.updateCustomerSale(
          new mongoose.Types.ObjectId(),
          null,
          { grandTotal: 100, items: [] },
          companyId,
          workspaceId,
          { _id: userId }
        )
      ).rejects.toThrow(/business day|closed/i);
    });
  });

  describe("Task 3: Per-Bill Offsets Route to SYS-SALES-CLEARING (SALES-REVENUE Untouched)", () => {
    const branchId = new mongoose.Types.ObjectId();
    const shiftId = new mongoose.Types.ObjectId();
    const businessDayId = new mongoose.Types.ObjectId();
    const prodId = new mongoose.Types.ObjectId();
    const batchId = new mongoose.Types.ObjectId();
    const customerLedgerId = new mongoose.Types.ObjectId();

    const salesAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "SALES-REVENUE", accountName: "Sales Revenue" };
    const salesRetAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "SALES-RETURNS", accountName: "Sales Returns" };
    const salesClearingAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "SYS-SALES-CLEARING", accountName: "Daily Sales Clearing" };
    const counterCashAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "SYS-COUNTER-CASH", accountName: "Daily Counter Cash Clearing" };
    const upiClearingAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "SYS-UPI-CLEARING", accountName: "UPI Clearing Account" };
    const invAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "INVENTORY-STOCK", accountName: "Medicine Stock" };
    const cogsAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "COGS", accountName: "Cost of Goods Sold" };
    const taxAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "TAX-PAYABLE", accountName: "Sales Tax / GST Payable" };
    const lossAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "EXPIRED-STOCK-LOSS", accountName: "Expired & Damaged Stock Write-off" };

    const mockSystemAccounts = () => {
      jest.spyOn(Account, "findOne").mockImplementation((query) => {
        const code = query?.accountCode;
        let doc = null;
        if (code === "SALES-REVENUE") doc = salesAcc;
        else if (code === "SALES-RETURNS") doc = salesRetAcc;
        else if (code === "SYS-SALES-CLEARING") doc = salesClearingAcc;
        else if (code === "SYS-COUNTER-CASH") doc = counterCashAcc;
        else if (code === "SYS-UPI-CLEARING") doc = upiClearingAcc;
        else if (code === "INVENTORY-STOCK") doc = invAcc;
        else if (code === "COGS") doc = cogsAcc;
        else if (code === "TAX-PAYABLE") doc = taxAcc;
        else if (code === "EXPIRED-STOCK-LOSS") doc = lossAcc;
        return {
          select: jest.fn().mockReturnThis(),
          session: jest.fn().mockResolvedValue(doc),
          then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
        };
      });
    };

    const mockInventoryCost = () => {
      jest.spyOn(Batch, "find").mockReturnValue({
        select: jest.fn().mockReturnThis(),
        session: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue([{ _id: batchId, product: prodId, batchNo: "B1", unitCost: 250, rate: 250, pts: 250 }]),
      });
      jest.spyOn(WorkspaceProduct, "find").mockReturnValue({
        select: jest.fn().mockReturnThis(),
        session: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue([]),
      });
    };

    it("Cash tender & change route via SYS-SALES-CLEARING instead of SALES-REVENUE, while keeping live COGS", async () => {
      mockSystemAccounts();
      mockInventoryCost();
      jest.spyOn(gstLedgerRepository, "createGstLedgerEntry").mockResolvedValue({});
      jest.spyOn(voucherNumberService, "generateVoucherNumber").mockResolvedValue("JV-CASH-1");
      jest.spyOn(cashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CTX-00001");
      const ctSpy = jest.spyOn(cashTransactionService, "createCashTransaction").mockResolvedValue({ _id: new mongoose.Types.ObjectId() });
      const jvSpy = jest.spyOn(journalVoucherService, "createJournalVoucher").mockResolvedValue({ _id: new mongoose.Types.ObjectId(), status: VOUCHER_STATUS.POSTED });

      const invoice = {
        _id: new mongoose.Types.ObjectId(),
        workspaceId,
        companyId,
        branchId,
        shiftId,
        businessDayId,
        invoiceNo: "INV-CASH-1",
        date: new Date("2026-12-10T10:00:00Z"),
        billingMode: "B2C",
        paymentMethod: "Cash",
        status: "Paid",
        subtotal: 700,
        discount: 0,
        tax: 84,
        grandTotal: 784,
        cashTendered: 1000,
        changeDue: 216,
        items: [{ productId: prodId, batchId, batchNo: "B1", qty: 2 }],
        payments: [
          {
            paymentType: "cash",
            amount: 784,
            denominations: [{ denomination: 500, quantity: 2 }],
            returnedDenominations: [{ denomination: 200, quantity: 1 }, { denomination: 10, quantity: 1 }, { denomination: 5, quantity: 1 }, { denomination: 1, quantity: 1 }],
          },
        ],
        save: jest.fn().mockResolvedValue(true),
      };

      await invoiceService.postSaleAccounting({
        invoice,
        saleData: { items: invoice.items, payments: invoice.payments },
        customer: { _id: new mongoose.Types.ObjectId(), name: "Walk-in" },
        company: { _id: companyId, gstin: "" },
        resolvedBranchId: branchId,
        salesAccountsResult: { accounts: [salesAcc] },
        cashAccountsResult: { accounts: [counterCashAcc] },
        bankAccountsResult: { accounts: [] },
        primaryBankAccount: null,
        defaultBankAccount: null,
        companyId,
        workspaceId,
        user: { _id: userId },
        session: { id: "s1" },
      });

      expect(ctSpy).toHaveBeenCalledTimes(2);
      expect(ctSpy.mock.calls[0][3]).toEqual(
        expect.objectContaining({
          transactionType: "CASH_IN",
          amount: 1000,
          counterpartyAccountId: salesClearingAcc._id,
        })
      );
      expect(ctSpy.mock.calls[1][3]).toEqual(
        expect.objectContaining({
          transactionType: "CASH_OUT",
          amount: 216,
          counterpartyAccountId: salesClearingAcc._id,
        })
      );
      // SALES-REVENUE must NOT appear in any JV
      for (const call of jvSpy.mock.calls) {
        const lines = call[3]?.lines || [];
        expect(lines.some((l) => String(l.accountId) === salesAcc._id.toString())).toBe(false);
      }
      expect(invoice.isSalesClearing).toBe(true);
    });

    it("UPI, Credit, Advance, and Credit Note legs all credit SYS-SALES-CLEARING instead of SALES-REVENUE", async () => {
      mockSystemAccounts();
      mockInventoryCost();
      jest.spyOn(gstLedgerRepository, "createGstLedgerEntry").mockResolvedValue({});
      jest.spyOn(voucherNumberService, "generateVoucherNumber").mockResolvedValue("JV-MIX-1");
      const jvSpy = jest.spyOn(journalVoucherService, "createJournalVoucher").mockResolvedValue({ _id: new mongoose.Types.ObjectId(), status: VOUCHER_STATUS.POSTED });
      jest.spyOn(customerAdvanceService, "getAdvanceBalance").mockResolvedValue(200);
      jest.spyOn(CustomerAdvanceTransaction, "create").mockResolvedValue([{}]);
      jest.spyOn(Customer, "findByIdAndUpdate").mockResolvedValue({});

      const invoice = {
        _id: new mongoose.Types.ObjectId(),
        workspaceId,
        companyId,
        branchId,
        shiftId,
        businessDayId,
        invoiceNo: "INV-MIX-1",
        date: new Date("2026-12-10T11:00:00Z"),
        billingMode: "B2B",
        paymentMethod: "Split",
        status: "Pending",
        subtotal: 800,
        discount: 0,
        tax: 96,
        grandTotal: 896,
        items: [{ productId: prodId, batchId, batchNo: "B1", qty: 1 }],
        payments: [
          { paymentType: "credit", amount: 400 },
          { paymentType: "upi", amount: 296 },
          { paymentType: "advance", amount: 100 },
          { paymentType: "creditnote", amount: 100 },
        ],
        save: jest.fn().mockResolvedValue(true),
      };

      await invoiceService.postSaleAccounting({
        invoice,
        saleData: { items: invoice.items, payments: invoice.payments },
        customer: { _id: new mongoose.Types.ObjectId(), name: "MedCo", ledgerAccountId: customerLedgerId },
        company: { _id: companyId, gstin: "" },
        resolvedBranchId: branchId,
        salesAccountsResult: { accounts: [salesAcc] },
        cashAccountsResult: { accounts: [counterCashAcc] },
        bankAccountsResult: { accounts: [] },
        primaryBankAccount: null,
        defaultBankAccount: null,
        companyId,
        workspaceId,
        user: { _id: userId },
        session: { id: "s1" },
      });

      // Expect 4 revenue-side JVs (SALE + UPI + Advance + Credit Note) + 1 COGS JV
      expect(jvSpy).toHaveBeenCalledTimes(5);
      for (const call of jvSpy.mock.calls.slice(0, 4)) {
        const lines = call[3]?.lines || [];
        expect(lines.some((l) => String(l.accountId) === salesAcc._id.toString())).toBe(false);
        expect(lines.some((l) => String(l.accountId) === salesClearingAcc._id.toString() && l.credit > 0)).toBe(true);
      }
      expect(invoice.isSalesClearing).toBe(true);
    });

    it("Sales Returns route financial legs through SYS-SALES-CLEARING instead of touching SALES-RETURNS or SALES-REVENUE", async () => {
      mockSystemAccounts();
      mockInventoryCost();
      jest.spyOn(voucherNumberService, "generateVoucherNumber").mockResolvedValue("JV-RET-1");
      jest.spyOn(cashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CTX-RET-1");
      const ctSpy = jest.spyOn(cashTransactionService, "createCashTransaction").mockResolvedValue({ _id: new mongoose.Types.ObjectId() });
      const jvSpy = jest.spyOn(journalVoucherService, "createJournalVoucher").mockResolvedValue({ _id: new mongoose.Types.ObjectId(), status: VOUCHER_STATUS.POSTED });

      const retDoc = {
        _id: new mongoose.Types.ObjectId(),
        workspaceId,
        companyId,
        branchId,
        invoiceNo: "RET-001",
        date: new Date("2026-12-10T12:00:00Z"),
        grandTotal: 112,
        tax: 12,
        items: [{ productId: prodId, batchId, batchNo: "B1", qty: 1, costPrice: 70 }],
      };

      await returnService.postReturnAccounting({
        savedReturn: retDoc,
        customer: { _id: new mongoose.Types.ObjectId(), name: "MedCo", ledgerAccountId: customerLedgerId },
        resolvedBranchId: branchId,
        returnType: "cash_refund",
        dispensedDenoms: [{ denomination: 100, quantity: 1 }, { denomination: 10, quantity: 1 }, { denomination: 2, quantity: 1 }],
        changeDenoms: [],
        resolvedShiftId: shiftId,
        resolvedBusinessDayId: businessDayId,
        workspaceId,
        companyId,
        user: { _id: userId },
        session: { id: "s1" },
      });

      expect(ctSpy).toHaveBeenCalledTimes(1);
      expect(ctSpy.mock.calls[0][3]).toEqual(
        expect.objectContaining({
          transactionType: "CASH_OUT",
          amount: 112,
          counterpartyAccountId: salesClearingAcc._id,
        })
      );
      expect(retDoc.isSalesClearing).toBe(true);
      expect(jvSpy).toHaveBeenCalledTimes(1); // Only restock JV (INVENTORY-STOCK / COGS)
    });
  });

  describe("Task 4: Consolidated Day-Close Sales Revenue, Output GST & Gross Profit Summary", () => {
    const branchId = new mongoose.Types.ObjectId();
    const businessDayId = new mongoose.Types.ObjectId();

    const salesAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "SALES-REVENUE", accountName: "Sales Revenue" };
    const salesRetAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "SALES-RETURNS", accountName: "Sales Returns" };
    const salesClearingAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "SYS-SALES-CLEARING", accountName: "Daily Sales Clearing" };
    const taxAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "TAX-PAYABLE", accountName: "Sales Tax / GST Payable" };

    const makeSession = () => ({
      startTransaction: jest.fn(),
      commitTransaction: jest.fn().mockResolvedValue(true),
      abortTransaction: jest.fn().mockResolvedValue(true),
      endSession: jest.fn(),
    });

    const mockDayCloseAccounts = () => {
      jest.spyOn(Account, "findOne").mockImplementation((query) => {
        const code = query?.accountCode;
        let doc = null;
        if (code === "SALES-REVENUE") doc = salesAcc;
        else if (code === "SALES-RETURNS") doc = salesRetAcc;
        else if (code === "SYS-SALES-CLEARING") doc = salesClearingAcc;
        else if (code === "TAX-PAYABLE") doc = taxAcc;
        return {
          select: jest.fn().mockReturnThis(),
          session: jest.fn().mockResolvedValue(doc),
          then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
        };
      });
    };

    it("adds salesSettlementStatus and salesSettlementSummary paths to BusinessDay schema", () => {
      expect(BusinessDay.schema.path("salesSettlementStatus")).toBeDefined();
      expect(BusinessDay.schema.path("salesSettlementVoucherId")).toBeDefined();
      expect(BusinessDay.schema.path("salesSettlementSummary.grossSalesTaxable")).toBeDefined();
      expect(BusinessDay.schema.path("salesSettlementSummary.netSalesRevenue")).toBeDefined();
      expect(BusinessDay.schema.path("salesSettlementSummary.netOutputGst")).toBeDefined();
      expect(BusinessDay.schema.path("salesSettlementSummary.netCogs")).toBeDefined();
      expect(BusinessDay.schema.path("salesSettlementSummary.grossProfit")).toBeDefined();
    });

    it("consolidateBusinessDaySales posts ONE balanced ex-GST JV, splits TAX-PAYABLE, zeroes SYS-SALES-CLEARING, and computes Gross Profit", async () => {
      const fakeSession = makeSession();
      jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);
      mockDayCloseAccounts();

      const mockInvoices = [
        {
          invoiceNo: "INV-1",
          grandTotal: 784,
          tax: 84,
          items: [{ totalCost: 500 }],
          isSalesClearing: true,
        },
        {
          invoiceNo: "INV-2",
          grandTotal: 1620,
          tax: 174,
          items: [{ totalCost: 1000 }],
          isSalesClearing: true,
        },
      ];
      const mockReturns = [
        {
          returnNo: "RET-1",
          grandTotal: 112,
          tax: 12,
          items: [{ totalCost: 70 }],
          isSalesClearing: true,
        },
      ];

      jest.spyOn(SalesInvoice, "find").mockReturnValue({
        select: jest.fn().mockReturnThis(),
        session: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue(mockInvoices),
      });
      jest.spyOn(SalesReturn, "find").mockReturnValue({
        select: jest.fn().mockReturnThis(),
        session: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue(mockReturns),
      });
      jest.spyOn(voucherNumberService, "generateVoucherNumber").mockResolvedValue("JV-BD-SALES-1");
      const voucherId = new mongoose.Types.ObjectId();
      const createJvSpy = jest
        .spyOn(journalVoucherService, "createJournalVoucher")
        .mockResolvedValue({ _id: voucherId, status: VOUCHER_STATUS.POSTED });

      const businessDate = new Date("2026-12-10T00:00:00.000Z");
      const businessDayDoc = {
        _id: businessDayId,
        workspaceId,
        companyId,
        branchId,
        businessDayNo: "BD-20261210-01",
        businessDate,
        status: "open",
        salesSettlementStatus: "PENDING",
      };

      await businessDayService.consolidateBusinessDaySales(businessDayDoc, userId);

      // Expected numbers:
      // Gross sales grandTotal = 784 + 1620 = 2404; Gross tax = 84 + 174 = 258; Gross taxable = 2146; Gross COGS = 1500
      // Return grandTotal = 112; Return tax = 12; Return taxable = 100; Return COGS = 70
      // Net Clearing = 2404 - 112 = 2292
      // Net Sales Revenue = 2146 - 100 = 2046
      // Net Output GST = 258 - 12 = 246
      // Net COGS = 1500 - 70 = 1430
      // Gross Profit = 2046 - 1430 = 616
      expect(createJvSpy).toHaveBeenCalledTimes(1);
      const jvPayload = createJvSpy.mock.calls[0][3];
      expect(jvPayload.referenceNumber).toBe("BD-BD-20261210-01");
      expect(new Date(jvPayload.voucherDate).toISOString()).toBe(businessDate.toISOString());

      const sumDebit = jvPayload.lines.reduce((s, l) => s + Number(l.debit || 0), 0);
      const sumCredit = jvPayload.lines.reduce((s, l) => s + Number(l.credit || 0), 0);
      expect(sumDebit).toBe(sumCredit);
      expect(jvPayload.lines).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ accountId: salesClearingAcc._id.toString(), debit: 2292, credit: 0 }),
          expect.objectContaining({ accountId: salesRetAcc._id.toString(), debit: 100, credit: 0 }),
          expect.objectContaining({ accountId: salesAcc._id.toString(), debit: 0, credit: 2146 }),
          expect.objectContaining({ accountId: taxAcc._id.toString(), debit: 0, credit: 246 }),
        ])
      );

      expect(businessDayDoc.salesSettlementStatus).toBe("SETTLED");
      expect(businessDayDoc.salesSettlementVoucherId).toEqual(voucherId);
      expect(businessDayDoc.salesSettlementSummary).toEqual({
        grossSalesGrandTotal: 2404,
        grossSalesTaxable: 2146,
        grossSalesTax: 258,
        grossSalesCogs: 1500,
        invoiceCount: 2,
        returnGrandTotal: 112,
        returnTaxable: 100,
        returnTax: 12,
        returnCogs: 70,
        returnCount: 1,
        netSalesRevenue: 2046,
        netOutputGst: 246,
        netCogs: 1430,
        grossProfit: 616,
      });
    });

    it("consolidateBusinessDaySales marks NOT_APPLICABLE on zero clearing sales and is idempotent when already SETTLED", async () => {
      const fakeSession = makeSession();
      jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);

      jest.spyOn(SalesInvoice, "find").mockReturnValue({
        select: jest.fn().mockReturnThis(),
        session: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue([]),
      });
      jest.spyOn(SalesReturn, "find").mockReturnValue({
        select: jest.fn().mockReturnThis(),
        session: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue([]),
      });
      const createJvSpy = jest.spyOn(journalVoucherService, "createJournalVoucher");

      const emptyDay = {
        _id: businessDayId,
        workspaceId,
        companyId,
        branchId,
        businessDayNo: "BD-ZERO",
        businessDate: new Date("2026-12-10T00:00:00.000Z"),
        salesSettlementStatus: "PENDING",
      };
      await businessDayService.consolidateBusinessDaySales(emptyDay, userId);
      expect(createJvSpy).not.toHaveBeenCalled();
      expect(emptyDay.salesSettlementStatus).toBe("NOT_APPLICABLE");

      const settledDay = {
        _id: businessDayId,
        salesSettlementStatus: "SETTLED",
      };
      const findInvSpy = jest.spyOn(SalesInvoice, "find");
      findInvSpy.mockClear();
      await businessDayService.consolidateBusinessDaySales(settledDay, userId);
      expect(findInvSpy).not.toHaveBeenCalled();
    });

    it("closeBusinessDay triggers consolidated sales revenue settlement alongside counter cash settlement", async () => {
      const fakeSession = makeSession();
      jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);
      mockDayCloseAccounts();

      jest.spyOn(CashTransaction, "find").mockReturnValue({
        session: jest.fn().mockResolvedValue([]),
      });
      jest.spyOn(SalesInvoice, "find").mockReturnValue({
        select: jest.fn().mockReturnThis(),
        session: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue([
          { invoiceNo: "INV-9", grandTotal: 784, tax: 84, items: [{ totalCost: 500 }], isSalesClearing: true },
        ]),
      });
      jest.spyOn(SalesReturn, "find").mockReturnValue({
        select: jest.fn().mockReturnThis(),
        session: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue([]),
      });
      jest.spyOn(voucherNumberService, "generateVoucherNumber").mockResolvedValue("JV-CLOSE-1");
      const createJvSpy = jest
        .spyOn(journalVoucherService, "createJournalVoucher")
        .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), status: VOUCHER_STATUS.POSTED });

      const businessDayDoc = {
        _id: businessDayId,
        workspaceId,
        companyId,
        branchId,
        businessDayNo: "BD-20261210-02",
        businessDate: new Date("2026-12-10T00:00:00.000Z"),
        status: "open",
        upiSettlementStatus: "SETTLED",
        cashSettlementStatus: "SETTLED",
        salesSettlementStatus: "PENDING",
        save: jest.fn().mockResolvedValue(true),
      };

      jest.spyOn(BusinessDay, "findById").mockResolvedValue(businessDayDoc);
      jest.spyOn(Shift, "find").mockImplementation((query) => {
        if (query?.status?.$in) return Promise.resolve([]);
        return { sort: jest.fn().mockResolvedValue([]) };
      });

      await businessDayService.closeBusinessDay(businessDayId, userId, {});

      expect(createJvSpy).toHaveBeenCalledTimes(1);
      expect(businessDayDoc.salesSettlementStatus).toBe("SETTLED");
      expect(businessDayDoc.salesSettlementSummary.netSalesRevenue).toBe(700);
      expect(businessDayDoc.salesSettlementSummary.netOutputGst).toBe(84);
      expect(businessDayDoc.salesSettlementSummary.netCogs).toBe(500);
      expect(businessDayDoc.salesSettlementSummary.grossProfit).toBe(200);
    });

    it("consolidateBusinessDaySales executes all session queries sequentially (never concurrent Promise.all on starting/active session)", async () => {
      const fakeSession = makeSession();
      jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);

      let inFlightOnSession = 0;
      let maxConcurrentOnSession = 0;
      const trackAsyncOp = async (val) => {
        inFlightOnSession += 1;
        maxConcurrentOnSession = Math.max(maxConcurrentOnSession, inFlightOnSession);
        await new Promise((r) => setTimeout(r, 10));
        inFlightOnSession -= 1;
        return val;
      };

      jest.spyOn(Account, "findOne").mockImplementation((query) => {
        const code = query?.accountCode;
        let doc = null;
        if (code === "SALES-REVENUE") doc = salesAcc;
        else if (code === "SALES-RETURNS") doc = salesRetAcc;
        else if (code === "SYS-SALES-CLEARING") doc = salesClearingAcc;
        else if (code === "TAX-PAYABLE") doc = taxAcc;
        return {
          select: jest.fn().mockReturnThis(),
          session: jest.fn().mockImplementation(() => trackAsyncOp(doc)),
        };
      });

      jest.spyOn(SalesInvoice, "find").mockReturnValue({
        select: jest.fn().mockReturnThis(),
        session: jest.fn().mockReturnThis(),
        lean: jest.fn().mockImplementation(() =>
          trackAsyncOp([{ invoiceNo: "INV-1", grandTotal: 784, tax: 84, items: [{ totalCost: 500 }], isSalesClearing: true }])
        ),
      });
      jest.spyOn(SalesReturn, "find").mockReturnValue({
        select: jest.fn().mockReturnThis(),
        session: jest.fn().mockReturnThis(),
        lean: jest.fn().mockImplementation(() =>
          trackAsyncOp([{ returnNo: "RET-1", grandTotal: 112, tax: 12, items: [{ totalCost: 70 }], isSalesClearing: true }])
        ),
      });
      jest.spyOn(voucherNumberService, "generateVoucherNumber").mockResolvedValue("JV-SEQ-1");
      jest.spyOn(journalVoucherService, "createJournalVoucher").mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        status: VOUCHER_STATUS.POSTED,
      });

      await businessDayService.consolidateBusinessDaySales(
        {
          _id: businessDayId,
          workspaceId,
          companyId,
          branchId,
          businessDayNo: "BD-SEQ-1",
          businessDate: new Date("2026-12-10T00:00:00.000Z"),
          salesSettlementStatus: "PENDING",
        },
        userId
      );

      expect(maxConcurrentOnSession).toBe(1);
    });
  });

  describe("Task 5: Profit & Loss Gross Profit Breakdown (Net Sales - COGS)", () => {
    it("getProfitLoss computes cogsAccounts, operatingExpenses, netSales, totalCogs, grossProfit, and grossMarginPct", async () => {
      const salesAccId = new mongoose.Types.ObjectId();
      const salesRetAccId = new mongoose.Types.ObjectId();
      const interestAccId = new mongoose.Types.ObjectId();
      const cogsAccId = new mongoose.Types.ObjectId();
      const rentAccId = new mongoose.Types.ObjectId();

      jest.spyOn(Account, "find").mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([
            { _id: salesAccId, accountCode: "SALES-REVENUE", accountName: "Sales Revenue", accountNature: "INCOME", accountCategory: "SALES" },
            { _id: salesRetAccId, accountCode: "SALES-RETURNS", accountName: "Sales Returns", accountNature: "INCOME", accountCategory: "SALES" },
            { _id: interestAccId, accountCode: "INTEREST-INCOME", accountName: "Interest Income", accountNature: "INCOME", accountCategory: "INCOME" },
            { _id: cogsAccId, accountCode: "COGS", accountName: "Cost of Goods Sold", accountNature: "EXPENSE", accountCategory: "PURCHASE" },
            { _id: rentAccId, accountCode: "RENT-EXPENSE", accountName: "Rent Expense", accountNature: "EXPENSE", accountCategory: "EXPENSE" },
          ]),
        }),
      });

      jest.spyOn(AccountBalance, "find").mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([
            { accountId: salesAccId, debitTotal: 0, creditTotal: 700 },
            { accountId: salesRetAccId, debitTotal: 100, creditTotal: 0 },
            { accountId: interestAccId, debitTotal: 0, creditTotal: 20 },
            { accountId: cogsAccId, debitTotal: 430, creditTotal: 0 },
            { accountId: rentAccId, debitTotal: 50, creditTotal: 0 },
          ]),
        }),
      });

      const pnl = await reportsService.getProfitLoss(workspaceId, companyId, {});

      expect(pnl.netSales).toBe(600);
      expect(pnl.totalCogs).toBe(430);
      expect(pnl.grossProfit).toBe(170);
      expect(pnl.grossMarginPct).toBeCloseTo(28.33, 2);
      expect(pnl.totalOperatingExpenses).toBe(50);
      expect(pnl.cogsAccounts).toEqual([
        expect.objectContaining({ accountCode: "COGS", amount: 430 }),
      ]);
      expect(pnl.operatingExpenses).toEqual([
        expect.objectContaining({ accountCode: "RENT-EXPENSE", amount: 50 }),
      ]);
      expect(pnl.totalIncome).toBe(620);
      expect(pnl.totalExpenses).toBe(480);
      expect(pnl.netProfit).toBe(140);
      expect(pnl.isProfit).toBe(true);
    });
  });
});

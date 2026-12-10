import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";

import Customer from "../../src/modules/parties/customers/models/customer.model.js";
import Account from "../../src/modules/finance/chart-of-accounts/models/account.model.js";
import Company from "../../src/modules/organization/companies/models/company.model.js";
import BankAccount from "../../src/modules/finance/treasury/bank-management/bank-accounts/models/bankAccount.model.js";

import customerRepository from "../../src/modules/parties/customers/repositories/customer.repository.js";
import accountRepository from "../../src/modules/finance/chart-of-accounts/repositories/account.repository.js";
import accountGroupRepository from "../../src/modules/finance/chart-of-accounts/repositories/accountGroup.repository.js";
import branchRepository from "../../src/modules/organization/branches/repositories/branch.repository.js";
import financialPeriodRepository from "../../src/modules/finance/financial-periods/repositories/financialPeriod.repository.js";
import voucherNumberService from "../../src/modules/finance/journal-vouchers/services/voucherNumber.service.js";
import journalVoucherService from "../../src/modules/finance/journal-vouchers/services/journalVoucher.service.js";
import cashTransactionRepository from "../../src/modules/finance/treasury/cash-management/cash-transactions/repositories/cashTransaction.repository.js";
import cashTransactionService from "../../src/modules/finance/treasury/cash-management/cash-transactions/services/cashTransaction.service.js";
import gstLedgerRepository from "../../src/modules/finance/gst-ledger/repositories/gstLedger.repository.js";
import openingBalanceService from "../../src/modules/finance/opening-balances/services/openingBalance.service.js";

import customerService from "../../src/modules/parties/customers/services/customer.service.js";
import customerAdvanceService, {
  ensureCustomerLedgerAccount,
} from "../../src/modules/parties/customers/services/customerAdvance.service.js";
import invoiceService from "../../src/modules/sales/invoices/services/invoice.service.js";

const mockSession = () => ({
  startTransaction: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(undefined),
  abortTransaction: jest.fn().mockResolvedValue(undefined),
  endSession: jest.fn(),
});

describe("Customer Ledger Lifecycle (Lazy B2C, Eager B2B, Subgroup Routing & Strict B2B GST)", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();
  const branchId = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const setupDebtorGroupMocks = () => {
    const parentId = new mongoose.Types.ObjectId();
    const b2cId = new mongoose.Types.ObjectId();
    const b2bId = new mongoose.Types.ObjectId();

    const groupsByCode = {
      SUNDRY_DEBTORS: { _id: parentId, groupCode: "SUNDRY_DEBTORS", groupName: "Sundry Debtors", parentGroupId: null },
      SUNDRY_DEBTORS_B2C: { _id: b2cId, groupCode: "SUNDRY_DEBTORS_B2C", groupName: "Sundry Debtors - B2C", parentGroupId: parentId },
      SUNDRY_DEBTORS_B2B: { _id: b2bId, groupCode: "SUNDRY_DEBTORS_B2B", groupName: "Sundry Debtors - B2B", parentGroupId: parentId },
    };

    jest.spyOn(accountGroupRepository, "findGroupByCode").mockImplementation(async (_compId, code) => {
      return groupsByCode[code] || null;
    });

    return { parentId, b2cId, b2bId };
  };

  it("createCustomer should NOT create a ledger Account for B2C customer when openingBalance is 0", async () => {
    const sess = mockSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(sess);

    const createAccSpy = jest.spyOn(accountRepository, "createAccount");
    const createCustSpy = jest.spyOn(customerRepository, "createCustomer").mockImplementation(async (payload) => ({
      ...payload,
      _id: new mongoose.Types.ObjectId(),
      toSafeObject() {
        return this;
      },
    }));

    const created = await customerService.createCustomer(workspaceId, companyId, userId, {
      name: "Walkup Patient",
      customerType: "B2C",
      customerCategory: "retail",
      mobile: "9876543210",
    });

    expect(createAccSpy).not.toHaveBeenCalled();
    expect(createCustSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        customerType: "B2C",
        customerCategory: "retail",
        ledgerAccountId: null,
      }),
      expect.any(Object)
    );
    expect(created.ledgerAccountId).toBeNull();
  });

  it("createCustomer SHOULD create ledger Account under SUNDRY_DEBTORS_B2C when B2C customer has openingBalance > 0", async () => {
    const sess = mockSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(sess);
    const { b2cId } = setupDebtorGroupMocks();

    const createdAccId = new mongoose.Types.ObjectId();
    const createAccSpy = jest.spyOn(accountRepository, "createAccount").mockResolvedValue({
      _id: createdAccId,
      accountGroupId: b2cId,
    });
    jest.spyOn(openingBalanceService, "postOpeningBalanceJournal").mockResolvedValue({});
    jest.spyOn(customerRepository, "createCustomer").mockImplementation(async (payload) => ({
      ...payload,
      _id: new mongoose.Types.ObjectId(),
      toSafeObject() {
        return this;
      },
    }));

    const created = await customerService.createCustomer(workspaceId, companyId, userId, {
      name: "B2C Credit Patient",
      customerType: "B2C",
      customerCategory: "retail",
      openingBalance: 750,
      openingBalanceType: "dr",
    });

    expect(createAccSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        accountGroupId: b2cId,
      }),
      expect.any(Object)
    );
    expect(created.ledgerAccountId).toEqual(createdAccId);
  });

  it("createCustomer should reject B2B without valid GSTIN and eagerly create SUNDRY_DEBTORS_B2B account when valid", async () => {
    await expect(
      customerService.createCustomer(workspaceId, companyId, userId, {
        name: "No GST Wholesaler",
        customerType: "B2B",
        customerCategory: "wholesale",
      })
    ).rejects.toThrow(/gst/i);

    const sess = mockSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(sess);
    const { b2bId } = setupDebtorGroupMocks();

    const createdAccId = new mongoose.Types.ObjectId();
    const createAccSpy = jest.spyOn(accountRepository, "createAccount").mockResolvedValue({
      _id: createdAccId,
      accountGroupId: b2bId,
    });
    jest.spyOn(customerRepository, "createCustomer").mockImplementation(async (payload) => ({
      ...payload,
      _id: new mongoose.Types.ObjectId(),
      toSafeObject() {
        return this;
      },
    }));

    const created = await customerService.createCustomer(workspaceId, companyId, userId, {
      name: "Apex Pharma Corp",
      customerType: "B2B",
      customerCategory: "wholesale",
      gstNumber: "27ABCDE1234F1Z5",
    });

    expect(createAccSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        accountGroupId: b2bId,
      }),
      expect.any(Object)
    );
    expect(created.ledgerAccountId).toEqual(createdAccId);
  });

  it("findOrCreateWalkInCustomer should create singleton Walk-in as B2C + walk_in with null ledgerAccountId", async () => {
    jest.spyOn(customerRepository, "findWalkInCustomer").mockResolvedValue(null);
    const createAccSpy = jest.spyOn(accountRepository, "createAccount");
    const createCustSpy = jest.spyOn(customerRepository, "createCustomer").mockImplementation(async (payload) => ({
      ...payload,
      _id: new mongoose.Types.ObjectId(),
      toSafeObject() {
        return this;
      },
    }));

    const walkIn = await customerService.findOrCreateWalkInCustomer(workspaceId, companyId, userId);

    expect(createAccSpy).not.toHaveBeenCalled();
    expect(createCustSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        customerType: "B2C",
        customerCategory: "walk_in",
        isWalkIn: true,
        ledgerAccountId: null,
      }),
      expect.any(Object)
    );
    expect(walkIn.ledgerAccountId).toBeNull();
  });

  it("ensureCustomerLedgerAccount should route B2C accounts to SUNDRY_DEBTORS_B2C and B2B to SUNDRY_DEBTORS_B2B", async () => {
    const { b2cId, b2bId } = setupDebtorGroupMocks();
    const updateSpy = jest.spyOn(Customer, "findByIdAndUpdate").mockResolvedValue({});
    jest.spyOn(accountRepository, "findAccountByCode").mockResolvedValue(null);

    const b2cAccId = new mongoose.Types.ObjectId();
    const b2bAccId = new mongoose.Types.ObjectId();
    const createAccSpy = jest
      .spyOn(accountRepository, "createAccount")
      .mockResolvedValueOnce({ _id: b2cAccId, accountGroupId: b2cId })
      .mockResolvedValueOnce({ _id: b2bAccId, accountGroupId: b2bId });

    const b2cCust = { _id: new mongoose.Types.ObjectId(), name: "Ravi", customerType: "B2C", ledgerAccountId: null };
    const b2bCust = { _id: new mongoose.Types.ObjectId(), name: "MedShop", customerType: "B2B", ledgerAccountId: null };

    await ensureCustomerLedgerAccount(b2cCust, workspaceId, companyId, userId, null);
    await ensureCustomerLedgerAccount(b2bCust, workspaceId, companyId, userId, null);

    expect(createAccSpy).toHaveBeenNthCalledWith(1, expect.objectContaining({ accountGroupId: b2cId }), expect.any(Object));
    expect(createAccSpy).toHaveBeenNthCalledWith(2, expect.objectContaining({ accountGroupId: b2bId }), expect.any(Object));
    expect(updateSpy).toHaveBeenCalledTimes(2);
    expect(b2cCust.ledgerAccountId).toEqual(b2cAccId);
    expect(b2bCust.ledgerAccountId).toEqual(b2bAccId);
  });

  it("updateCustomer should validate GST on B2B conversion and move/create ledger subgroup cleanly", async () => {
    const { b2bId } = setupDebtorGroupMocks();
    const custId = new mongoose.Types.ObjectId();
    const accId = new mongoose.Types.ObjectId();

    const existingB2cWithLedger = {
      _id: custId,
      name: "Mehta Clinic",
      customerType: "B2C",
      customerCategory: "clinic",
      gstNumber: null,
      ledgerAccountId: accId,
      isWalkIn: false,
      toSafeObject() {
        return this;
      },
    };
    jest.spyOn(customerRepository, "findCustomerByIdCompanyAndWorkspace").mockResolvedValue(existingB2cWithLedger);
    jest.spyOn(customerRepository, "saveCustomer").mockImplementation(async (doc) => doc);
    const accUpdateSpy = jest.spyOn(Account, "findByIdAndUpdate").mockResolvedValue({});

    // Switching B2C -> B2B without GST must reject
    await expect(
      customerService.updateCustomer(custId.toString(), companyId, workspaceId, userId, {
        customerType: "B2B",
      })
    ).rejects.toThrow(/gst/i);

    // Switching B2C -> B2B WITH valid GST must move account to SUNDRY_DEBTORS_B2B
    const updated = await customerService.updateCustomer(custId.toString(), companyId, workspaceId, userId, {
      customerType: "B2B",
      customerCategory: "hospital",
      gstNumber: "27ABCDE1234F1Z5",
    });

    expect(updated.customerType).toBe("B2B");
    expect(accUpdateSpy).toHaveBeenCalledWith(accId, { accountGroupId: b2bId });
  });

  it("postSaleAccounting should NOT create ledger account for Cash POS sale, but SHOULD lazily create one for Credit sale", async () => {
    const salesAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "SALES-REVENUE" };
    const salesClearingAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "SYS-SALES-CLEARING" };
    const counterCashAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "SYS-COUNTER-CASH" };
    const b2cLazyAcc = { _id: new mongoose.Types.ObjectId(), accountCode: "CUST-LAZY" };

    jest.spyOn(accountRepository, "findAccountByCode").mockImplementation(async (_cid, code) => {
      if (code === "SYS-SALES-CLEARING") return salesClearingAcc;
      if (code === "SALES-REVENUE") return salesAcc;
      return null;
    });
    jest.spyOn(gstLedgerRepository, "createGstLedgerEntry").mockResolvedValue({});
    jest.spyOn(voucherNumberService, "generateVoucherNumber").mockResolvedValue("JV-0001");
    jest.spyOn(cashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CT-2627-00001");
    jest.spyOn(cashTransactionService, "createCashTransaction").mockResolvedValue({});
    const jvSpy = jest.spyOn(journalVoucherService, "createJournalVoucher").mockResolvedValue({});
    const ensureSpy = jest
      .spyOn(customerAdvanceService, "ensureCustomerLedgerAccount")
      .mockResolvedValue(b2cLazyAcc);

    const commonDeps = {
      company: { _id: companyId, gstin: "27AAAAA0000A1Z5" },
      salesAccountsResult: { accounts: [salesAcc] },
      cashAccountsResult: { accounts: [counterCashAcc] },
      bankAccountsResult: { accounts: [] },
      primaryBankAccount: null,
      defaultBankAccount: null,
    };

    // Case A: Pure Cash B2C Sale -> zero customer ledger creation
    const cashCustomer = { _id: new mongoose.Types.ObjectId(), name: "POS Buyer", customerType: "B2C", ledgerAccountId: null };
    await invoiceService.postSaleAccounting({
      invoice: {
        _id: new mongoose.Types.ObjectId(),
        invoiceNo: "INV-001",
        workspaceId,
        companyId,
        branchId,
        grandTotal: 150,
        subtotal: 150,
        discount: 0,
        tax: 0,
        paymentMethod: "Cash",
        status: "Paid",
        billingMode: "B2C",
      },
      saleData: { grandTotal: 150, paymentMethod: "Cash", payments: [{ paymentType: "Cash", amount: 150 }] },
      customer: cashCustomer,
      user: { _id: userId },
      resolvedBranchId: branchId,
      session: null,
      ...commonDeps,
    });
    expect(ensureSpy).not.toHaveBeenCalled();

    // Case B: First-time Credit B2C Sale -> lazily provisions customer ledger account and posts SALE JV
    const creditCustomer = { _id: new mongoose.Types.ObjectId(), name: "Credit Patient", customerType: "B2C", ledgerAccountId: null };
    await invoiceService.postSaleAccounting({
      invoice: {
        _id: new mongoose.Types.ObjectId(),
        invoiceNo: "INV-002",
        workspaceId,
        companyId,
        branchId,
        grandTotal: 400,
        subtotal: 400,
        discount: 0,
        tax: 0,
        paymentMethod: "Credit",
        status: "Pending",
        billingMode: "B2C",
      },
      saleData: { grandTotal: 400, paymentMethod: "Credit", payments: [{ paymentType: "Credit", amount: 400 }] },
      customer: creditCustomer,
      user: { _id: userId },
      resolvedBranchId: branchId,
      session: null,
      ...commonDeps,
    });

    expect(ensureSpy).toHaveBeenCalledTimes(1);
    expect(jvSpy).toHaveBeenCalledWith(
      workspaceId,
      companyId,
      userId,
      expect.objectContaining({
        voucherType: "SALE",
        lines: expect.arrayContaining([
          expect.objectContaining({ accountId: b2cLazyAcc._id, debit: 400, credit: 0 }),
          expect.objectContaining({ accountId: salesClearingAcc._id, debit: 0, credit: 400 }),
        ]),
      }),
      expect.any(Object)
    );
  });

  it("recordCustomerSale should reject B2B billingMode if customer lacks valid 15-char GSTIN (no silent downgrade)", async () => {
    const noGstCust = {
      _id: new mongoose.Types.ObjectId(),
      name: "Unverified Customer",
      customerType: "B2C",
      gstNumber: null,
      workspaceId,
      companyId,
    };

    jest.spyOn(customerRepository, "findCustomerById").mockResolvedValue(noGstCust);
    jest.spyOn(branchRepository, "getCompanyBranches").mockResolvedValue([{ _id: branchId, status: "active" }]);
    jest.spyOn(financialPeriodRepository, "getPeriods").mockResolvedValue({
      periods: [{ _id: new mongoose.Types.ObjectId(), isCurrent: true }],
    });
    jest.spyOn(Company, "findOne").mockResolvedValue({ _id: companyId, workspaceId });
    jest.spyOn(accountRepository, "getAccounts").mockResolvedValue({ accounts: [] });
    jest.spyOn(BankAccount, "findOne").mockResolvedValue(null);

    await expect(
      invoiceService.recordCustomerSale(
        noGstCust._id.toString(),
        {
          branchId,
          billingMode: "B2B",
          paymentMethod: "Cash",
          grandTotal: 100,
          subtotal: 100,
          items: [],
        },
        companyId,
        workspaceId,
        { _id: userId }
      )
    ).rejects.toThrow(/gst/i);
  });
});

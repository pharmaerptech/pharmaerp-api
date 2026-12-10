import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";

import Customer from "../../src/modules/parties/customers/models/customer.model.js";
import AccountGroup from "../../src/modules/finance/chart-of-accounts/models/accountGroup.model.js";
import Account from "../../src/modules/finance/chart-of-accounts/models/account.model.js";
import AccountBalance from "../../src/modules/finance/account-balances/models/accountBalance.model.js";
import Ledger from "../../src/modules/finance/ledger/models/ledger.model.js";
import JournalLine from "../../src/modules/finance/journal-vouchers/models/journalLine.model.js";
import accountGroupRepository from "../../src/modules/finance/chart-of-accounts/repositories/accountGroup.repository.js";

import {
  parseMigrationArgs,
  classifyLegacyCustomer,
  migrateCompanyCustomersAndCoa,
} from "../../src/scripts/migrateCustomerTypeAndCoaHierarchy.js";

describe("Customer Type, Lazy B2C & COA Hierarchy Migration Script", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("parseMigrationArgs should default to dry-run and parse --apply and --prune-unused-b2c-ledgers", () => {
    expect(parseMigrationArgs([])).toEqual({
      dryRun: true,
      pruneUnusedB2cLedgers: false,
      companyId: null,
    });
    expect(parseMigrationArgs(["--apply", "--prune-unused-b2c-ledgers", "--company-id=abc"])).toEqual({
      dryRun: false,
      pruneUnusedB2cLedgers: true,
      companyId: "abc",
    });
  });

  it("classifyLegacyCustomer should map legacy customer types accurately into B2C/B2B + customerCategory", () => {
    expect(
      classifyLegacyCustomer({ name: "Walk-in", customerType: "walk_in", isWalkIn: true })
    ).toEqual({ customerType: "B2C", customerCategory: "walk_in", isWalkIn: true });

    expect(
      classifyLegacyCustomer({ name: "Patient", customerType: "other" })
    ).toEqual({ customerType: "B2C", customerCategory: "other", isWalkIn: false });

    expect(
      classifyLegacyCustomer({ name: "Retail Walkup", customerType: "retail" })
    ).toEqual({ customerType: "B2C", customerCategory: "retail", isWalkIn: false });

    expect(
      classifyLegacyCustomer({
        name: "GST Medical Store",
        customerType: "retail",
        gstNumber: "27ABCDE1234F1Z5",
      })
    ).toEqual({ customerType: "B2B", customerCategory: "retail", isWalkIn: false });

    expect(
      classifyLegacyCustomer({
        name: "Distributor",
        customerType: "wholesale",
        gstNumber: "27ABCDE1234F1Z5",
      })
    ).toEqual({ customerType: "B2B", customerCategory: "wholesale", isWalkIn: false });
  });

  it("migrateCompanyCustomersAndCoa should promote BANK_ACCOUNTS, split SUNDRY_DEBTORS, move ledgers, prune unused B2C ledgers, and clean CASH_BANK", async () => {
    const cashBankId = new mongoose.Types.ObjectId();
    const bankAccGroupId = new mongoose.Types.ObjectId();
    const sundryId = new mongoose.Types.ObjectId();
    const sundryB2cId = new mongoose.Types.ObjectId();
    const sundryB2bId = new mongoose.Types.ObjectId();
    const pettyCashAccId = new mongoose.Types.ObjectId();
    const b2bLedgerId = new mongoose.Types.ObjectId();
    const unusedB2cLedgerId = new mongoose.Types.ObjectId();
    const activeB2cLedgerId = new mongoose.Types.ObjectId();

    const groupsByCode = {
      CASH_BANK: { _id: cashBankId, groupCode: "CASH_BANK", parentGroupId: null },
      BANK_ACCOUNTS: { _id: bankAccGroupId, groupCode: "BANK_ACCOUNTS", parentGroupId: cashBankId },
      SUNDRY_DEBTORS: { _id: sundryId, groupCode: "SUNDRY_DEBTORS", parentGroupId: new mongoose.Types.ObjectId() },
      SUNDRY_DEBTORS_B2C: { _id: sundryB2cId, groupCode: "SUNDRY_DEBTORS_B2C", parentGroupId: sundryId },
      SUNDRY_DEBTORS_B2B: { _id: sundryB2bId, groupCode: "SUNDRY_DEBTORS_B2B", parentGroupId: sundryId },
    };

    jest.spyOn(accountGroupRepository, "findGroupByCode").mockImplementation(async (_cId, code) => {
      return groupsByCode[code] || null;
    });

    const customersList = [
      {
        _id: new mongoose.Types.ObjectId(),
        name: "B2B Pharmacy",
        customerType: "wholesale",
        gstNumber: "27ABCDE1234F1Z5",
        ledgerAccountId: b2bLedgerId,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        name: "Unused B2C",
        customerType: "other",
        openingBalance: 0,
        ledgerAccountId: unusedB2cLedgerId,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        name: "Active Credit B2C",
        customerType: "other",
        openingBalance: 0,
        ledgerAccountId: activeB2cLedgerId,
      },
    ];

    jest.spyOn(Customer, "find").mockReturnValue({
      lean: jest.fn().mockResolvedValue(customersList),
    });
    const custUpdateSpy = jest.spyOn(Customer, "updateOne").mockResolvedValue({});
    const custUpdateManySpy = jest.spyOn(Customer, "updateMany").mockResolvedValue({});
    const groupUpdateSpy = jest.spyOn(AccountGroup, "updateOne").mockResolvedValue({});
    const groupCountSpy = jest.spyOn(AccountGroup, "countDocuments").mockResolvedValue(0);

    jest.spyOn(Account, "findOne").mockImplementation(async (q) => {
      if (q?.accountCode === "PETTY-CASH") return { _id: pettyCashAccId, accountCode: "PETTY-CASH", openingBalance: 0 };
      if (q?.accountCode === "COUNTER-CASH") return null;
      return null;
    });
    jest.spyOn(Account, "find").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([
        { _id: unusedB2cLedgerId, openingBalance: 0 },
        { _id: activeB2cLedgerId, openingBalance: 0 },
      ]),
    });
    jest.spyOn(Account, "countDocuments").mockResolvedValue(0);
    const accUpdateSpy = jest.spyOn(Account, "updateMany").mockResolvedValue({});
    const accDeleteSpy = jest.spyOn(Account, "deleteMany").mockResolvedValue({ deletedCount: 2 });
    const balDeleteSpy = jest.spyOn(AccountBalance, "deleteMany").mockResolvedValue({});
    jest.spyOn(Ledger, "distinct").mockImplementation(async (_field, q) => {
      if (Array.isArray(q?.accountId?.$in)) return [activeB2cLedgerId];
      return [];
    });
    jest.spyOn(JournalLine, "distinct").mockResolvedValue([]);

    const summary = await migrateCompanyCustomersAndCoa({
      workspaceId,
      companyId,
      dryRun: false,
      pruneUnusedB2cLedgers: true,
    });

    expect(summary.customersMigrated).toBe(3);
    expect(summary.bankAccountsPromotedToRoot).toBe(1);
    expect(summary.sundryDebtorsPromotedToRoot).toBe(1);
    expect(summary.b2bLedgersAssigned).toBe(1);
    expect(summary.b2cLedgersAssigned).toBe(1);
    expect(summary.unusedB2cLedgersPruned).toBe(1);
    expect(summary.legacyCashAccountsRemoved).toBe(1);
    expect(summary.cashBankGroupsRemoved).toBe(1);

    expect(custUpdateSpy).toHaveBeenCalled();
    expect(custUpdateManySpy).toHaveBeenCalled();
    expect(groupUpdateSpy).toHaveBeenCalledWith(
      { _id: bankAccGroupId },
      { $set: { parentGroupId: null } }
    );
    expect(groupCountSpy).toHaveBeenCalled();
    expect(accUpdateSpy).toHaveBeenCalled();
    expect(accDeleteSpy).toHaveBeenCalled();
    expect(balDeleteSpy).toHaveBeenCalled();
  });
});

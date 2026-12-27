import mongoose from "mongoose";
import { jest, describe, it, expect, afterEach } from "@jest/globals";

import Ledger from "../../src/modules/finance/ledger/models/ledger.model.js";
import JournalVoucher from "../../src/modules/finance/journal-vouchers/models/journalVoucher.model.js";
import JournalLine from "../../src/modules/finance/journal-vouchers/models/journalLine.model.js";
import AccountBalance from "../../src/modules/finance/account-balances/models/accountBalance.model.js";
import Account from "../../src/modules/finance/chart-of-accounts/models/account.model.js";
import AccountGroup from "../../src/modules/finance/chart-of-accounts/models/accountGroup.model.js";

import ledgerRepository from "../../src/modules/finance/ledger/repositories/ledger.repository.js";
import journalVoucherRepository from "../../src/modules/finance/journal-vouchers/repositories/journalVoucher.repository.js";
import journalLineRepository from "../../src/modules/finance/journal-vouchers/repositories/journalLine.repository.js";
import accountBalanceRepository from "../../src/modules/finance/account-balances/repositories/accountBalance.repository.js";
import accountRepository from "../../src/modules/finance/chart-of-accounts/repositories/account.repository.js";
import accountGroupRepository from "../../src/modules/finance/chart-of-accounts/repositories/accountGroup.repository.js";

const buildChainMock = (result = null) => ({
  populate: jest.fn().mockReturnThis(),
  sort: jest.fn().mockReturnThis(),
  skip: jest.fn().mockReturnThis(),
  limit: jest.fn().mockReturnThis(),
  select: jest.fn().mockReturnThis(),
  session: jest.fn().mockReturnThis(),
  lean: jest.fn().mockResolvedValue(result),
  then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
});

describe("Finance Dialog Model Populates & Field Alignment", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const accountId = new mongoose.Types.ObjectId().toString();
  const groupId = new mongoose.Types.ObjectId().toString();
  const voucherId = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("ledgerRepository.getLedgerEntries populates accountGroupId, companyId, and extended voucher fields", async () => {
    const chain = buildChainMock([]);
    jest.spyOn(Ledger, "find").mockReturnValue(chain);
    jest.spyOn(Ledger, "countDocuments").mockReturnValue({ session: jest.fn().mockResolvedValue(0) });
    jest.spyOn(Ledger, "aggregate").mockResolvedValue([]);

    await ledgerRepository.getLedgerEntries(workspaceId, companyId, accountId, {}, {});

    expect(chain.populate).toHaveBeenCalledWith(
      "accountId",
      expect.stringContaining("accountGroupId")
    );
    expect(chain.populate).toHaveBeenCalledWith(
      "voucherId",
      expect.stringContaining("totalDebit")
    );
    expect(chain.populate).toHaveBeenCalledWith("companyId", "name code");
  });

  it("journalVoucherRepository and journalLineRepository populate audit users, reversal link, and accountGroupId", async () => {
    const vChain = buildChainMock({ _id: voucherId });
    jest.spyOn(JournalVoucher, "findOne").mockReturnValue(vChain);
    await journalVoucherRepository.findVoucherByIdCompanyAndWorkspace(voucherId, companyId, workspaceId);

    expect(vChain.populate).toHaveBeenCalledWith("companyId", "name code");
    expect(vChain.populate).toHaveBeenCalledWith("cancelledBy", "name email");
    expect(vChain.populate).toHaveBeenCalledWith(
      "reversedFromVoucherId",
      "voucherNumber voucherDate status"
    );

    const lChain = buildChainMock([]);
    jest.spyOn(JournalLine, "find").mockReturnValue(lChain);
    await journalLineRepository.findLinesByVoucherId(voucherId);
    expect(lChain.populate).toHaveBeenCalledWith(
      "accountId",
      expect.stringContaining("accountGroupId")
    );
  });

  it("accountBalanceRepository.findBalanceByAccountId uses isSystemAccount and deep-populates accountGroupId & createdBy", async () => {
    const bChain = buildChainMock({ _id: "bal1" });
    jest.spyOn(AccountBalance, "findOne").mockReturnValue(bChain);

    await accountBalanceRepository.findBalanceByAccountId(accountId, companyId, workspaceId);

    expect(bChain.populate).toHaveBeenCalledWith("companyId", "name code");
    const accPopulateArg = bChain.populate.mock.calls.find(
      (call) => typeof call[0] === "object" && call[0]?.path === "accountId"
    )?.[0];
    expect(accPopulateArg).toBeDefined();
    expect(accPopulateArg.select).toContain("isSystemAccount");
    expect(accPopulateArg.select).toContain("accountGroupId");
    expect(accPopulateArg.select).not.toContain("isSystem ");
    expect(accPopulateArg.populate).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "accountGroupId" }),
        expect.objectContaining({ path: "createdBy" }),
      ])
    );
  });

  it("accountRepository and accountGroupRepository populate companyId and createdBy on detail lookups", async () => {
    const aChain = buildChainMock({ _id: accountId });
    jest.spyOn(Account, "findOne").mockReturnValue(aChain);
    await accountRepository.findAccountByIdCompanyAndWorkspace(accountId, companyId, workspaceId);
    expect(aChain.populate).toHaveBeenCalledWith("accountGroupId", "groupName groupCode nature");
    expect(aChain.populate).toHaveBeenCalledWith("companyId", "name code");
    expect(aChain.populate).toHaveBeenCalledWith("createdBy", "name email");

    const gChain = buildChainMock({ _id: groupId });
    jest.spyOn(AccountGroup, "findOne").mockReturnValue(gChain);
    await accountGroupRepository.findGroupByIdCompanyAndWorkspace(groupId, companyId, workspaceId);
    expect(gChain.populate).toHaveBeenCalledWith("parentGroupId", "groupName groupCode nature");
    expect(gChain.populate).toHaveBeenCalledWith("companyId", "name code");
    expect(gChain.populate).toHaveBeenCalledWith("createdBy", "name email");
  });
});

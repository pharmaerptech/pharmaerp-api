import mongoose from "mongoose";
import { jest, describe, it, expect, afterEach } from "@jest/globals";

import Account from "../../src/modules/finance/chart-of-accounts/models/account.model.js";
import AccountGroup from "../../src/modules/finance/chart-of-accounts/models/accountGroup.model.js";
import AccountBalance from "../../src/modules/finance/account-balances/models/accountBalance.model.js";
import Ledger from "../../src/modules/finance/ledger/models/ledger.model.js";

import accountRepository from "../../src/modules/finance/chart-of-accounts/repositories/account.repository.js";
import accountBalanceRepository from "../../src/modules/finance/account-balances/repositories/accountBalance.repository.js";
import ledgerRepository from "../../src/modules/finance/ledger/repositories/ledger.repository.js";
import ledgerPyramidRepository from "../../src/modules/finance/ledger/repositories/ledgerPyramid.repository.js";
import ledgerPyramidService from "../../src/modules/finance/ledger/services/ledgerPyramid.service.js";
import * as ledgerController from "../../src/modules/finance/ledger/controllers/ledger.controller.js";
import * as ledgerValidation from "../../src/modules/finance/ledger/validations/ledger.validation.js";

const buildChainableFindMock = (rows = []) => ({
  populate: jest.fn().mockReturnThis(),
  sort: jest.fn().mockReturnThis(),
  skip: jest.fn().mockReturnThis(),
  limit: jest.fn().mockReturnThis(),
  select: jest.fn().mockReturnThis(),
  session: jest.fn().mockReturnThis(),
  lean: jest.fn().mockResolvedValue(rows),
  then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
});

describe("Pyramid General Ledger - Validation, Zero-Balance Init & Repositories (Task 1)", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const groupId = new mongoose.Types.ObjectId().toString();
  const accountId = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("ledger.validation.js schemas", () => {
    it("should validate pyramid nature param case-insensitively and reject invalid natures", () => {
      expect(ledgerValidation.pyramidNatureParamSchema).toBeDefined();

      const validLower = ledgerValidation.pyramidNatureParamSchema.validate({ nature: "asset" });
      expect(validLower.error).toBeUndefined();
      expect(validLower.value.nature).toBe("ASSET");

      const validUpper = ledgerValidation.pyramidNatureParamSchema.validate({ nature: "LIABILITY" });
      expect(validUpper.error).toBeUndefined();
      expect(validUpper.value.nature).toBe("LIABILITY");

      const invalid = ledgerValidation.pyramidNatureParamSchema.validate({ nature: "UNKNOWN" });
      expect(invalid.error).toBeDefined();
    });

    it("should validate pyramid groupId param and query schemas", () => {
      expect(ledgerValidation.pyramidGroupIdParamSchema).toBeDefined();
      expect(ledgerValidation.pyramidTypesQuerySchema).toBeDefined();
      expect(ledgerValidation.pyramidGroupsQuerySchema).toBeDefined();
      expect(ledgerValidation.pyramidGroupAccountsQuerySchema).toBeDefined();

      const goodGroup = ledgerValidation.pyramidGroupIdParamSchema.validate({
        accountGroupId: groupId,
      });
      expect(goodGroup.error).toBeUndefined();

      const badGroup = ledgerValidation.pyramidGroupIdParamSchema.validate({
        accountGroupId: "bad-id",
      });
      expect(badGroup.error).toBeDefined();

      const accountsQuery = ledgerValidation.pyramidGroupAccountsQuerySchema.validate({
        search: " HDFC ",
        includeSubgroups: "true",
        balanceType: "DR",
        page: "2",
        limit: "25",
      });
      expect(accountsQuery.error).toBeUndefined();
      expect(accountsQuery.value.search).toBe("HDFC");
      expect(accountsQuery.value.includeSubgroups).toBe(true);
      expect(accountsQuery.value.balanceType).toBe("dr");
      expect(accountsQuery.value.page).toBe(2);
      expect(accountsQuery.value.limit).toBe(25);
    });

    it("should accept search parameter in getLedgerQuerySchema", () => {
      const { error, value } = ledgerValidation.getLedgerQuerySchema.validate({
        accountId,
        search: " JV-001 ",
      });
      expect(error).toBeUndefined();
      expect(value.search).toBe("JV-001");
    });
  });

  describe("Zero-balance AccountBalance auto-initialization", () => {
    it("should upsert zero-balance AccountBalance records via ensureInitialAccountBalances without overwriting existing balances", async () => {
      expect(accountBalanceRepository.ensureInitialAccountBalances).toBeDefined();

      const bulkWriteSpy = jest
        .spyOn(AccountBalance, "bulkWrite")
        .mockResolvedValue({ ok: 1, upsertedCount: 1 });

      await accountBalanceRepository.ensureInitialAccountBalances(
        [
          {
            _id: accountId,
            workspaceId,
            companyId,
            accountNature: "ASSET",
            openingBalanceType: "dr",
          },
        ],
        { session: null }
      );

      expect(bulkWriteSpy).toHaveBeenCalledTimes(1);
      const ops = bulkWriteSpy.mock.calls[0][0];
      expect(ops).toHaveLength(1);
      expect(ops[0].updateOne.upsert).toBe(true);
      expect(ops[0].updateOne.update.$setOnInsert).toMatchObject({
        workspaceId,
        companyId,
        accountId,
        debitTotal: 0,
        creditTotal: 0,
        balance: 0,
        balanceType: "dr",
        lastTransactionAt: null,
      });
    });

    it("should automatically call ensureInitialAccountBalances inside accountRepository.createAccount", async () => {
      const createdDoc = {
        _id: accountId,
        workspaceId,
        companyId,
        accountCode: "BNK-123456",
        accountName: "HDFC Bank",
        accountNature: "ASSET",
        openingBalanceType: "dr",
      };
      jest.spyOn(Account, "create").mockResolvedValue([createdDoc]);
      const initSpy = jest
        .spyOn(accountBalanceRepository, "ensureInitialAccountBalances")
        .mockResolvedValue();

      const result = await accountRepository.createAccount(createdDoc, { session: null });

      expect(result._id).toBe(accountId);
      expect(initSpy).toHaveBeenCalledWith([createdDoc], { session: null });
    });
  });

  describe("ledgerPyramidRepository", () => {
    it("getAccountTypesSummary should support companyId = null and return all 5 accounting natures", async () => {
      const groupAggSpy = jest.spyOn(AccountGroup, "aggregate").mockResolvedValue([
        { _id: "ASSET", groupCount: 4, activeGroupCount: 4 },
        { _id: "LIABILITY", groupCount: 2, activeGroupCount: 2 },
      ]);
      const accountAggSpy = jest.spyOn(Account, "aggregate").mockResolvedValue([
        {
          _id: "ASSET",
          accountCount: 6,
          activeAccountCount: 6,
          debitTotal: 15000,
          creditTotal: 3000,
        },
        {
          _id: "LIABILITY",
          accountCount: 3,
          activeAccountCount: 3,
          debitTotal: 1000,
          creditTotal: 8000,
        },
      ]);

      const res = await ledgerPyramidRepository.getAccountTypesSummary(
        workspaceId,
        null,
        {}
      );

      expect(groupAggSpy).toHaveBeenCalled();
      expect(accountAggSpy).toHaveBeenCalled();
      expect(res.types).toHaveLength(5);

      const assetRow = res.types.find((t) => t.nature === "ASSET");
      expect(assetRow.groupCount).toBe(4);
      expect(assetRow.accountCount).toBe(6);
      expect(assetRow.debitTotal).toBe(15000);
      expect(assetRow.creditTotal).toBe(3000);
      expect(assetRow.netBalance).toBe(12000);
      expect(assetRow.netBalanceType).toBe("dr");

      const equityRow = res.types.find((t) => t.nature === "EQUITY");
      expect(equityRow.groupCount).toBe(0);
      expect(equityRow.accountCount).toBe(0);
      expect(equityRow.netBalance).toBe(0);
    });

    it("getGroupsByNatureWithSummary should compute direct & rolled-up account counts and balances per group", async () => {
      const childGroupId = new mongoose.Types.ObjectId().toString();
      const fakeGroups = [
        {
          _id: new mongoose.Types.ObjectId(groupId),
          groupCode: "CASH_BANK",
          groupName: "Cash & Bank Accounts",
          nature: "ASSET",
          parentGroupId: null,
          status: "active",
          isSystemGroup: true,
        },
        {
          _id: new mongoose.Types.ObjectId(childGroupId),
          groupCode: "BANK_ACCOUNTS",
          groupName: "Bank Accounts",
          nature: "ASSET",
          parentGroupId: {
            _id: new mongoose.Types.ObjectId(groupId),
            groupName: "Cash & Bank Accounts",
            groupCode: "CASH_BANK",
          },
          status: "active",
          isSystemGroup: true,
        },
      ];

      jest.spyOn(AccountGroup, "find").mockReturnValue(buildChainableFindMock(fakeGroups));
      jest.spyOn(Account, "aggregate").mockResolvedValue([
        {
          _id: new mongoose.Types.ObjectId(groupId),
          accountCount: 2,
          debitTotal: 5000,
          creditTotal: 1000,
        },
        {
          _id: new mongoose.Types.ObjectId(childGroupId),
          accountCount: 1,
          debitTotal: 10000,
          creditTotal: 0,
        },
      ]);

      const res = await ledgerPyramidRepository.getGroupsByNatureWithSummary(
        workspaceId,
        companyId,
        "ASSET",
        {}
      );

      expect(res.groups).toHaveLength(2);
      const cashBank = res.groups.find((g) => g.groupCode === "CASH_BANK");
      expect(cashBank.directAccountCount).toBe(2);
      expect(cashBank.totalAccountCount).toBe(3);
      expect(cashBank.subgroupCount).toBe(1);
      expect(cashBank.netBalance).toBe(14000);
      expect(cashBank.netBalanceType).toBe("dr");

      const bankAccs = res.groups.find((g) => g.groupCode === "BANK_ACCOUNTS");
      expect(bankAccs.directAccountCount).toBe(1);
      expect(bankAccs.netBalance).toBe(10000);
    });

    it("getAccountsByGroupWithBalances should return accounts including zero-activity accounts via Account-first aggregation", async () => {
      const aggSpy = jest.spyOn(Account, "aggregate").mockResolvedValue([
        {
          accounts: [
            {
              _id: accountId,
              accountCode: "BNK-001",
              accountName: "HDFC Zero Balance",
              accountNature: "ASSET",
              accountCategory: "BANK",
              openingBalance: 0,
              openingBalanceType: "dr",
              status: "active",
              debitTotal: 0,
              creditTotal: 0,
              balance: 0,
              balanceType: "dr",
              lastTransactionAt: null,
            },
          ],
          totalCount: [{ count: 1 }],
          summary: [
            {
              totalAccounts: 1,
              activeAccounts: 1,
              totalDebit: 0,
              totalCredit: 0,
              drCount: 1,
              crCount: 0,
            },
          ],
        },
      ]);

      const res = await ledgerPyramidRepository.getAccountsByGroupWithBalances(
        workspaceId,
        companyId,
        [groupId],
        { search: "HDFC" },
        { page: 1, limit: 20 }
      );

      expect(aggSpy).toHaveBeenCalledTimes(1);
      expect(res.accounts).toHaveLength(1);
      expect(res.accounts[0].accountName).toBe("HDFC Zero Balance");
      expect(res.total).toBe(1);
      expect(res.summary.totalAccounts).toBe(1);
    });
  });

  describe("ledgerRepository.getLedgerEntries search support", () => {
    it("should apply regex search across voucherNumber and narration", async () => {
      const findMock = buildChainableFindMock([]);
      const findSpy = jest.spyOn(Ledger, "find").mockReturnValue(findMock);
      jest.spyOn(Ledger, "countDocuments").mockReturnValue({
        session: jest.fn().mockResolvedValue(0),
      });
      jest.spyOn(Ledger, "aggregate").mockResolvedValue([]);

      await ledgerRepository.getLedgerEntries(
        workspaceId,
        companyId,
        accountId,
        { search: "JV-102" },
        { page: 1, limit: 20 }
      );

      expect(findSpy).toHaveBeenCalledTimes(1);
      const mongoQuery = findSpy.mock.calls[0][0];
      expect(mongoQuery.$or).toBeDefined();
      expect(mongoQuery.$or).toHaveLength(2);
    });
  });
});

describe("Pyramid General Ledger - Service & Controller (Task 2)", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const rootGroupId = new mongoose.Types.ObjectId().toString();
  const childGroupId = new mongoose.Types.ObjectId().toString();
  const grandChildGroupId = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("ledgerPyramidService", () => {
    it("getPyramidTypes should forward normalized query filters and return repository result", async () => {
      const mockResult = {
        types: [{ nature: "ASSET", groupCount: 4, accountCount: 8, debitTotal: 5000, creditTotal: 1000, netBalance: 4000, netBalanceType: "dr" }],
        summary: { totalTypes: 5, totalGroups: 4, totalAccounts: 8, totalDebit: 5000, totalCredit: 1000, netBalance: 4000, netBalanceType: "dr" },
      };
      const spy = jest.spyOn(ledgerPyramidRepository, "getAccountTypesSummary").mockResolvedValue(mockResult);

      const res = await ledgerPyramidService.getPyramidTypes(workspaceId, null, {
        search: "asset",
        companyId,
      });

      expect(spy).toHaveBeenCalledWith(workspaceId, companyId, { search: "asset", branchId: undefined });
      expect(res.types).toHaveLength(1);
      expect(res.summary.totalAccounts).toBe(8);
    });

    it("getPyramidGroupsByNature should throw 400 on invalid nature and tree-sort groups by hierarchy depth", async () => {
      await expect(
        ledgerPyramidService.getPyramidGroupsByNature(workspaceId, companyId, "INVALID", {})
      ).rejects.toThrow(/invalid account nature/i);

      jest.spyOn(ledgerPyramidRepository, "getGroupsByNatureWithSummary").mockResolvedValue({
        groups: [
          {
            _id: childGroupId,
            groupName: "Bank Accounts",
            groupCode: "BANK_ACCOUNTS",
            nature: "ASSET",
            parentGroupId: { _id: rootGroupId, groupName: "Cash & Bank", groupCode: "CASH_BANK" },
          },
          {
            _id: rootGroupId,
            groupName: "Cash & Bank",
            groupCode: "CASH_BANK",
            nature: "ASSET",
            parentGroupId: null,
          },
          {
            _id: new mongoose.Types.ObjectId().toString(),
            groupName: "Fixed Assets",
            groupCode: "FIXED_ASSETS",
            nature: "ASSET",
            parentGroupId: null,
          },
        ],
        summary: { totalGroups: 3, rootGroups: 2, subgroups: 1, totalAccounts: 5, totalDebit: 0, totalCredit: 0, netBalance: 0, netBalanceType: "dr" },
      });

      const res = await ledgerPyramidService.getPyramidGroupsByNature(workspaceId, companyId, "asset", {
        all: true,
      });

      expect(res.nature).toBe("ASSET");
      expect(res.groups.map((g) => g.groupCode)).toEqual(["CASH_BANK", "BANK_ACCOUNTS", "FIXED_ASSETS"]);
      expect(res.groups.map((g) => g.depth)).toEqual([0, 1, 0]);
    });

    it("getPyramidGroupAccounts should throw 404 when group is missing and collect recursive descendant groups when includeSubgroups is true", async () => {
      jest.spyOn(ledgerPyramidRepository, "findGroupByIdAndScope").mockResolvedValueOnce(null);

      await expect(
        ledgerPyramidService.getPyramidGroupAccounts(workspaceId, companyId, rootGroupId, {})
      ).rejects.toThrow(/account group not found/i);

      jest.spyOn(ledgerPyramidRepository, "findGroupByIdAndScope").mockResolvedValueOnce({
        _id: rootGroupId,
        groupName: "Cash & Bank",
        groupCode: "CASH_BANK",
        nature: "ASSET",
        companyId: { _id: companyId, name: "Main Co" },
      });
      jest.spyOn(ledgerPyramidRepository, "getChildGroups").mockResolvedValueOnce([
        { _id: childGroupId, groupName: "Bank Accounts", groupCode: "BANK_ACCOUNTS" },
      ]);
      jest.spyOn(ledgerPyramidRepository, "getAllNatureGroupsForTree").mockResolvedValueOnce([
        { _id: rootGroupId, parentGroupId: null },
        { _id: childGroupId, parentGroupId: rootGroupId },
        { _id: grandChildGroupId, parentGroupId: childGroupId },
      ]);
      const accSpy = jest.spyOn(ledgerPyramidRepository, "getAccountsByGroupWithBalances").mockResolvedValueOnce({
        accounts: [{ _id: "a1", accountName: "HDFC Bank", balance: 0, balanceType: "dr" }],
        total: 1,
        page: 1,
        limit: 20,
        summary: { totalAccounts: 1, activeAccounts: 1, totalDebit: 0, totalCredit: 0, drCount: 1, crCount: 0, netBalance: 0, netBalanceType: "dr" },
      });

      const res = await ledgerPyramidService.getPyramidGroupAccounts(workspaceId, companyId, rootGroupId, {
        includeSubgroups: true,
        page: 1,
        limit: 20,
      });

      expect(accSpy).toHaveBeenCalledWith(
        workspaceId,
        companyId,
        expect.arrayContaining([rootGroupId, childGroupId, grandChildGroupId]),
        expect.any(Object),
        expect.objectContaining({ page: 1, limit: 20 })
      );
      expect(res.includeSubgroups).toBe(true);
      expect(res.childGroups).toHaveLength(1);
      expect(res.accounts).toHaveLength(1);
    });

    it("getPyramidGroupAccounts should default includeSubgroups to true for parent groups like SUNDRY_DEBTORS and respect includeSubgroups=false", async () => {
      const sundryId = new mongoose.Types.ObjectId().toString();
      const b2cGroupId = new mongoose.Types.ObjectId().toString();
      const b2bGroupId = new mongoose.Types.ObjectId().toString();

      jest.spyOn(ledgerPyramidRepository, "findGroupByIdAndScope").mockResolvedValue({
        _id: sundryId,
        groupName: "Sundry Debtors",
        groupCode: "SUNDRY_DEBTORS",
        nature: "ASSET",
        companyId: { _id: companyId, name: "Main Co" },
      });
      jest.spyOn(ledgerPyramidRepository, "getChildGroups").mockResolvedValue([
        { _id: b2cGroupId, groupName: "Sundry Debtors - B2C", groupCode: "SUNDRY_DEBTORS_B2C" },
        { _id: b2bGroupId, groupName: "Sundry Debtors - B2B", groupCode: "SUNDRY_DEBTORS_B2B" },
      ]);
      jest.spyOn(ledgerPyramidRepository, "getAllNatureGroupsForTree").mockResolvedValue([
        { _id: sundryId, parentGroupId: null },
        { _id: b2cGroupId, parentGroupId: sundryId },
        { _id: b2bGroupId, parentGroupId: sundryId },
      ]);
      const accSpy = jest.spyOn(ledgerPyramidRepository, "getAccountsByGroupWithBalances").mockResolvedValue({
        accounts: [
          { _id: "c1", accountName: "B2C Credit Patient" },
          { _id: "c2", accountName: "Apex Medicos B2B" },
        ],
        total: 2,
        page: 1,
        limit: 20,
        summary: { totalAccounts: 2, activeAccounts: 2, totalDebit: 0, totalCredit: 0, drCount: 2, crCount: 0, netBalance: 0, netBalanceType: "dr" },
      });

      // Default call without includeSubgroups -> rolls up B2C & B2B
      const rolledUpRes = await ledgerPyramidService.getPyramidGroupAccounts(workspaceId, companyId, sundryId, {});
      expect(rolledUpRes.includeSubgroups).toBe(true);
      expect(accSpy).toHaveBeenNthCalledWith(
        1,
        workspaceId,
        companyId,
        expect.arrayContaining([sundryId, b2cGroupId, b2bGroupId]),
        expect.any(Object),
        expect.any(Object)
      );

      // Explicit includeSubgroups: false -> direct group only
      const directRes = await ledgerPyramidService.getPyramidGroupAccounts(workspaceId, companyId, sundryId, {
        includeSubgroups: false,
      });
      expect(directRes.includeSubgroups).toBe(false);
      expect(accSpy).toHaveBeenNthCalledWith(
        2,
        workspaceId,
        companyId,
        [sundryId],
        expect.any(Object),
        expect.any(Object)
      );
    });
  });

  describe("ledgerController pyramid endpoints", () => {
    it("should expose getPyramidTypes, getPyramidGroupsByNature, and getPyramidGroupAccounts handlers returning 200 ApiResponse", async () => {
      const mockRes = () => {
        const res = {};
        res.status = jest.fn().mockReturnValue(res);
        res.json = jest.fn().mockReturnValue(res);
        return res;
      };

      jest.spyOn(ledgerPyramidService, "getPyramidTypes").mockResolvedValueOnce({ types: [], summary: {} });
      jest.spyOn(ledgerPyramidService, "getPyramidGroupsByNature").mockResolvedValueOnce({ groups: [], summary: {} });
      jest.spyOn(ledgerPyramidService, "getPyramidGroupAccounts").mockResolvedValueOnce({ accounts: [], total: 0, summary: {} });

      const next = jest.fn();

      const res1 = mockRes();
      await ledgerController.getPyramidTypes(
        { workspaceId, companyId: null, query: { search: "a" } },
        res1,
        next
      );
      expect(res1.status).toHaveBeenCalledWith(200);

      const res2 = mockRes();
      await ledgerController.getPyramidGroupsByNature(
        { workspaceId, companyId, params: { nature: "ASSET" }, query: {} },
        res2,
        next
      );
      expect(res2.status).toHaveBeenCalledWith(200);

      const res3 = mockRes();
      await ledgerController.getPyramidGroupAccounts(
        { workspaceId, companyId, params: { accountGroupId: rootGroupId }, query: {} },
        res3,
        next
      );
      expect(res3.status).toHaveBeenCalledWith(200);
    });
  });

  describe("All Accounts Directory (Flat General-Purpose Ledger)", () => {
    it("should validate pyramidAllAccountsQuerySchema with default limit 10 and optional nature/search", () => {
      expect(ledgerValidation.pyramidAllAccountsQuerySchema).toBeDefined();

      const defaults = ledgerValidation.pyramidAllAccountsQuerySchema.validate({});
      expect(defaults.error).toBeUndefined();
      expect(defaults.value.page).toBe(1);
      expect(defaults.value.limit).toBe(10);

      const withFilters = ledgerValidation.pyramidAllAccountsQuerySchema.validate({
        search: "Axis Bank",
        nature: "asset",
        balanceType: "DR",
      });
      expect(withFilters.error).toBeUndefined();
      expect(withFilters.value.nature).toBe("ASSET");
      expect(withFilters.value.balanceType).toBe("dr");

      const badNature = ledgerValidation.pyramidAllAccountsQuerySchema.validate({
        nature: "INVALID",
      });
      expect(badNature.error).toBeDefined();
    });

    it("getAllAccountsWithBalances should query across all groups with group-name search match and zero-activity support", async () => {
      jest.spyOn(AccountGroup, "find").mockReturnValue(
        buildChainableFindMock([{ _id: new mongoose.Types.ObjectId(childGroupId) }])
      );
      const aggSpy = jest.spyOn(Account, "aggregate").mockResolvedValue([
        {
          accounts: [
            {
              _id: "axis_1",
              accountCode: "BNK-AXIS",
              accountName: "Axis Bank Current",
              accountNature: "ASSET",
              accountCategory: "BANK",
              accountGroupId: { _id: childGroupId, groupName: "Bank Accounts", nature: "ASSET" },
              debitTotal: 0,
              creditTotal: 0,
              balance: 0,
              balanceType: "dr",
            },
          ],
          totalCount: [{ count: 1 }],
          summary: [
            {
              totalAccounts: 1,
              activeAccounts: 1,
              totalDebit: 0,
              totalCredit: 0,
              drCount: 1,
              crCount: 0,
            },
          ],
        },
      ]);

      const res = await ledgerPyramidRepository.getAllAccountsWithBalances(
        workspaceId,
        null,
        { search: "Bank", nature: "ALL" },
        { page: 1, limit: 10 }
      );

      expect(aggSpy).toHaveBeenCalledTimes(1);
      const matchStage = aggSpy.mock.calls[0][0][0].$match;
      expect(matchStage.companyId).toBeUndefined();
      expect(matchStage.$or.some((cond) => cond.accountGroupId?.$in?.length === 1)).toBe(true);
      expect(res.accounts).toHaveLength(1);
      expect(res.accounts[0].accountName).toBe("Axis Bank Current");
      expect(res.limit).toBe(10);
    });

    it("ledgerPyramidService.getAllAccountsDirectory and controller handler should return paginated directory", async () => {
      const repoSpy = jest.spyOn(ledgerPyramidRepository, "getAllAccountsWithBalances").mockResolvedValueOnce({
        accounts: [{ _id: "a1", accountName: "Axis Bank", balance: 1500, balanceType: "dr" }],
        total: 1,
        page: 1,
        limit: 10,
        summary: { totalAccounts: 1, activeAccounts: 1, totalDebit: 1500, totalCredit: 0, drCount: 1, crCount: 0, netBalance: 1500, netBalanceType: "dr" },
      });

      const svcRes = await ledgerPyramidService.getAllAccountsDirectory(workspaceId, companyId, {
        search: "Axis",
        nature: "ALL",
        page: 1,
        limit: 10,
      });

      expect(repoSpy).toHaveBeenCalledWith(
        workspaceId,
        companyId,
        expect.objectContaining({ search: "Axis", nature: undefined }),
        expect.objectContaining({ page: 1, limit: 10 })
      );
      expect(svcRes.accounts).toHaveLength(1);

      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };
      jest.spyOn(ledgerPyramidService, "getAllAccountsDirectory").mockResolvedValueOnce(svcRes);

      await ledgerController.getAllPyramidAccounts(
        { workspaceId, companyId, query: { search: "Axis" } },
        res,
        jest.fn()
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });
});

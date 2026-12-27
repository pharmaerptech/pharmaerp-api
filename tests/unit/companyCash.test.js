import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";
import Account from "../../src/modules/finance/chart-of-accounts/models/account.model.js";
import Company from "../../src/modules/organization/companies/models/company.model.js";
import Branch from "../../src/modules/organization/branches/models/branch.model.js";
import BranchCash from "../../src/modules/finance/treasury/cash-management/branch-cash/models/branchCash.model.js";
import BranchCashBalance from "../../src/modules/finance/treasury/cash-management/branch-cash/models/branchCashBalance.model.js";
import BankDepositSlip from "../../src/modules/finance/treasury/bank-deposit-slips/models/bankDepositSlip.model.js";
import CompanyCash from "../../src/modules/finance/treasury/cash-management/company-cash/models/companyCash.model.js";
import CompanyCashBalance from "../../src/modules/finance/treasury/cash-management/company-cash/models/companyCashBalance.model.js";
import CompanyCashTransaction from "../../src/modules/finance/treasury/cash-management/company-cash/models/companyCashTransaction.model.js";
import CompanyCashTransferSlip from "../../src/modules/finance/treasury/company-cash-transfer-slips/models/companyCashTransferSlip.model.js";
import companyCashRepository from "../../src/modules/finance/treasury/cash-management/company-cash/repositories/companyCash.repository.js";
import companyCashTransactionRepository from "../../src/modules/finance/treasury/cash-management/company-cash/repositories/companyCashTransaction.repository.js";
import companyCashService from "../../src/modules/finance/treasury/cash-management/company-cash/services/companyCash.service.js";
import accountRepository from "../../src/modules/finance/chart-of-accounts/repositories/account.repository.js";
import accountGroupRepository from "../../src/modules/finance/chart-of-accounts/repositories/accountGroup.repository.js";
import journalVoucherService from "../../src/modules/finance/journal-vouchers/services/journalVoucher.service.js";
import ledgerPyramidRepository from "../../src/modules/finance/ledger/repositories/ledgerPyramid.repository.js";
import { COMPANY_CASH_SOURCE_TYPE } from "../../src/modules/finance/treasury/cash-management/company-cash/constants/companyCash.constant.js";

const makeSession = () => ({
  startTransaction: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(true),
  abortTransaction: jest.fn().mockResolvedValue(true),
  endSession: jest.fn(),
  inTransaction: jest.fn().mockReturnValue(true),
});

describe("CompanyCash Module — Single Unified Pool (Phase 1)", () => {
  const workspaceId = new mongoose.Types.ObjectId();
  const companyId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const branchAId = new mongoose.Types.ObjectId();
  const ledgerAccId = new mongoose.Types.ObjectId();
  const openingBalAccId = new mongoose.Types.ObjectId();
  const receiptsAccId = new mongoose.Types.ObjectId();
  const paymentsAccId = new mongoose.Types.ObjectId();
  const companyCashId = new mongoose.Types.ObjectId();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("schemas have NO running / frozen split on CompanyCashBalance and support valid BranchCashBalance frozenLedger actions", () => {
    expect(CompanyCashBalance.schema.path("runningTotal")).toBeUndefined();
    expect(CompanyCashBalance.schema.path("frozenTotal")).toBeUndefined();
    expect(CompanyCashBalance.schema.path("totalBalance")).toBeDefined();
    expect(CompanyCashBalance.schema.path("denominations")).toBeDefined();

    const frozenActionEnum = BranchCashBalance.schema.path("frozenLedger.action").enumValues;
    expect(frozenActionEnum).toEqual(
      expect.arrayContaining([
        "freeze",
        "withdrawal",
        "deposit_to_slip",
        "company_transfer_out",
        "company_transfer_rejected",
        "company_transfer_cancelled",
      ]),
    );
    expect(frozenActionEnum).not.toContain("transfer_out");
    expect(frozenActionEnum).not.toContain("transfer_rejected");
    expect(frozenActionEnum).not.toContain("transfer_cancelled");
  });

  it("resolveExcludedBranchCashIds excludes SYS-COMPANY-CASH-TRANSIT alongside other transit accounts", async () => {
    const findAccountSpy = jest.spyOn(Account, "find").mockReturnValue({
      select: jest.fn().mockResolvedValue([]),
    });
    jest.spyOn(BranchCash, "find").mockReturnValue({
      select: jest.fn().mockResolvedValue([]),
    });

    await ledgerPyramidRepository.resolveExcludedBranchCashIds(
      workspaceId.toString(),
      companyId.toString(),
      branchAId.toString(),
    );

    const filterArg = findAccountSpy.mock.calls[0][0];
    expect(filterArg.accountCode.$nin).toEqual(
      expect.arrayContaining([
        "SYS-COUNTER-CASH",
        "SYS-CASH-IN-TRANSIT",
        "SYS-COMPANY-CASH-TRANSIT",
      ]),
    );
    expect(filterArg.accountCode.$nin).not.toContain("SYS-BRANCH-CASH-TRANSIT");
  });

  it("initializeCompanyCashWithOpeningBalance rejects 'all' companyId and duplicate initialization (409)", async () => {
    await expect(
      companyCashService.initializeCompanyCashWithOpeningBalance(
        workspaceId,
        "all",
        userId,
        { openingAmount: 0 },
      ),
    ).rejects.toMatchObject({ statusCode: 400 });

    const session = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(session);
    jest.spyOn(companyCashRepository, "findByCompanyId").mockResolvedValue({
      _id: companyCashId,
      companyId,
    });

    await expect(
      companyCashService.initializeCompanyCashWithOpeningBalance(
        workspaceId,
        companyId.toString(),
        userId,
        { openingAmount: 5000, openingDenominations: [{ denomination: 500, quantity: 10 }] },
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(session.abortTransaction).toHaveBeenCalled();
  });

  it("initializeCompanyCashWithOpeningBalance posts DR CCASH / CR SYS-OPENING-BAL and records OPENING_BALANCE CCT", async () => {
    const session = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(session);
    jest.spyOn(companyCashRepository, "findByCompanyId").mockResolvedValue(null);
    jest.spyOn(Company, "findById").mockReturnValue({
      select: jest.fn().mockReturnValue({
        session: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue({ name: "Apex Pharma", companyCode: "APX" }),
      }),
    });
    jest.spyOn(accountRepository, "findAccountByCode").mockImplementation(async (_c, code) => {
      if (code === "SYS-OPENING-BAL") return { _id: openingBalAccId, accountCode: code };
      return null;
    });
    jest.spyOn(accountRepository, "findAccountByName").mockResolvedValue(null);
    jest.spyOn(accountGroupRepository, "findGroupByCode").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
    });
    jest.spyOn(accountRepository, "createAccount").mockResolvedValue({
      _id: ledgerAccId,
      accountCode: `CCASH-${companyId.toString().slice(-8).toUpperCase()}`,
    });
    jest.spyOn(companyCashRepository, "createCompanyCash").mockResolvedValue({
      _id: companyCashId,
      companyId,
      ledgerAccountId: ledgerAccId,
      toSafeObject: () => ({ _id: companyCashId, companyId, ledgerAccountId: ledgerAccId }),
    });
    const createBalSpy = jest
      .spyOn(companyCashRepository, "createCompanyCashBalance")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), totalBalance: 10000 });
    const jvSpy = jest
      .spyOn(journalVoucherService, "createJournalVoucher")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), voucherNumber: "JV-2026-00001" });
    jest.spyOn(companyCashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CCT-2026-00001");
    const txSpy = jest
      .spyOn(companyCashTransactionRepository, "createTransaction")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), toSafeObject: () => ({}) });
    jest.spyOn(companyCashService, "computeCompanyLiquiditySnapshot").mockResolvedValue({
      isInitialized: true,
      companyCash: { _id: companyCashId, totalBalance: 10000 },
      liquiditySummary: { companyCashTotal: 10000, grandTotalCash: 10000 },
      branchBreakdown: [],
    });
    jest.spyOn(companyCashRepository, "findBalanceByCompanyId").mockResolvedValue({
      totalBalance: 10000,
      denominations: [{ denomination: 500, quantity: 20, subtotal: 10000 }],
      cashLedger: [],
    });
    jest.spyOn(Branch, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({
        sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
      }),
    });
    jest.spyOn(BranchCashBalance, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });
    jest.spyOn(BankDepositSlip, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });
    jest.spyOn(CompanyCashTransferSlip, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });

    await companyCashService.initializeCompanyCashWithOpeningBalance(
      workspaceId,
      companyId.toString(),
      userId,
      {
        openingAmount: 10000,
        openingDenominations: [{ denomination: 500, quantity: 20 }],
        narration: "Initial HQ Safe",
      },
    );

    expect(createBalSpy).toHaveBeenCalledWith(
      expect.objectContaining({ totalBalance: 10000 }),
      expect.anything(),
    );
    expect(jvSpy).toHaveBeenCalledWith(
      workspaceId,
      companyId.toString(),
      userId,
      expect.objectContaining({
        voucherType: "JOURNAL",
        lines: [
          expect.objectContaining({ accountId: ledgerAccId, debit: 10000, credit: 0 }),
          expect.objectContaining({ accountId: openingBalAccId, debit: 0, credit: 10000 }),
        ],
      }),
      expect.anything(),
    );
    expect(txSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceType: COMPANY_CASH_SOURCE_TYPE.OPENING_BALANCE,
        direction: "CREDIT",
        amount: 10000,
      }),
      expect.anything(),
    );
    expect(session.commitTransaction).toHaveBeenCalled();
  });

  it("depositToCompanyCash adds notes and posts DR CCASH / CR SYS-CASH-RECEIPTS without Shift gate", async () => {
    const session = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(session);
    jest.spyOn(companyCashRepository, "findByCompanyId").mockResolvedValue({
      _id: companyCashId,
      companyId,
      ledgerAccountId: ledgerAccId,
      toSafeObject: () => ({ _id: companyCashId, ledgerAccountId: ledgerAccId }),
    });
    jest.spyOn(companyCashRepository, "findBalanceByCompanyId").mockResolvedValue({
      totalBalance: 10000,
      denominations: [{ denomination: 500, quantity: 20, subtotal: 10000 }],
      cashLedger: [],
    });
    const addSpy = jest.spyOn(companyCashRepository, "addDenominations").mockResolvedValue({});
    jest.spyOn(accountRepository, "findAccountByCode").mockResolvedValue({
      _id: receiptsAccId,
      accountCode: "SYS-CASH-RECEIPTS",
    });
    const jvSpy = jest
      .spyOn(journalVoucherService, "createJournalVoucher")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), voucherNumber: "REC-2026-00001" });
    jest.spyOn(companyCashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CCT-2026-00002");
    jest.spyOn(companyCashTransactionRepository, "createTransaction").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      transactionNumber: "CCT-2026-00002",
      toSafeObject: () => ({ transactionNumber: "CCT-2026-00002", amount: 2000 }),
    });
    jest.spyOn(companyCashRepository, "pushCashLedgerEntry").mockResolvedValue({});
    jest.spyOn(Branch, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({
        sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
      }),
    });
    jest.spyOn(BranchCashBalance, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });
    jest.spyOn(BankDepositSlip, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });
    jest.spyOn(CompanyCashTransferSlip, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });

    const result = await companyCashService.depositToCompanyCash(
      workspaceId,
      companyId.toString(),
      userId,
      {
        amount: 2000,
        denominations: [{ denomination: 500, quantity: 4 }],
        narration: "Owner cash infusion",
      },
    );

    expect(addSpy).toHaveBeenCalledWith(
      companyId.toString(),
      [{ denomination: 500, quantity: 4, subtotal: 2000 }],
      userId,
      expect.anything(),
    );
    expect(jvSpy).toHaveBeenCalledWith(
      workspaceId,
      companyId.toString(),
      userId,
      expect.objectContaining({
        voucherType: "RECEIPT",
        lines: [
          expect.objectContaining({ accountId: ledgerAccId, debit: 2000 }),
          expect.objectContaining({ accountId: receiptsAccId, credit: 2000 }),
        ],
      }),
      expect.anything(),
    );
    expect(result.transaction.amount).toBe(2000);
    expect(session.commitTransaction).toHaveBeenCalled();
  });

  it("withdrawFromCompanyCash rejects insufficient denomination notes and posts DR SYS-CASH-PAYMENTS / CR CCASH when sufficient", async () => {
    const session = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(session);
    jest.spyOn(companyCashRepository, "findByCompanyId").mockResolvedValue({
      _id: companyCashId,
      companyId,
      ledgerAccountId: ledgerAccId,
      toSafeObject: () => ({ _id: companyCashId, ledgerAccountId: ledgerAccId }),
    });
    jest.spyOn(CompanyCashBalance, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        totalBalance: 500,
        denominations: [{ denomination: 500, quantity: 1, subtotal: 500 }],
        cashLedger: [],
      }),
    });
    jest.spyOn(companyCashRepository, "findBalanceByCompanyId").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      totalBalance: 500,
      denominations: [{ denomination: 500, quantity: 1, subtotal: 500 }],
      cashLedger: [],
    });

    await expect(
      companyCashService.withdrawFromCompanyCash(workspaceId, companyId.toString(), userId, {
        amount: 1000,
        denominations: [{ denomination: 500, quantity: 2 }],
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(session.abortTransaction).toHaveBeenCalled();

    // Success case
    const session2 = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(session2);
    jest.spyOn(companyCashRepository, "subtractDenominations").mockResolvedValue({});
    jest.spyOn(companyCashRepository, "pushCashLedgerEntry").mockResolvedValue({});
    jest.spyOn(accountRepository, "findAccountByCode").mockResolvedValue({
      _id: paymentsAccId,
      accountCode: "SYS-CASH-PAYMENTS",
    });
    const jvSpy = jest
      .spyOn(journalVoucherService, "createJournalVoucher")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), voucherNumber: "PAY-2026-00001" });
    jest.spyOn(companyCashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CCT-2026-00003");
    jest.spyOn(companyCashTransactionRepository, "createTransaction").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      transactionNumber: "CCT-2026-00003",
      toSafeObject: () => ({ transactionNumber: "CCT-2026-00003", direction: "DEBIT" }),
    });
    jest.spyOn(Branch, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({
        sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
      }),
    });
    jest.spyOn(BranchCashBalance, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });
    jest.spyOn(BankDepositSlip, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });
    jest.spyOn(CompanyCashTransferSlip, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    });

    await companyCashService.withdrawFromCompanyCash(workspaceId, companyId.toString(), userId, {
      amount: 500,
      denominations: [{ denomination: 500, quantity: 1 }],
      narration: "Petty courier payout",
    });

    expect(jvSpy).toHaveBeenCalledWith(
      workspaceId,
      companyId.toString(),
      userId,
      expect.objectContaining({
        voucherType: "PAYMENT",
        lines: [
          expect.objectContaining({ accountId: paymentsAccId, debit: 500 }),
          expect.objectContaining({ accountId: ledgerAccId, credit: 500 }),
        ],
      }),
      expect.anything(),
    );
    expect(session2.commitTransaction).toHaveBeenCalled();
  });

  it("getCompanyCashOverview computes exact grandTotalCash across Company, Branches (Running+Frozen), Bank Slips & Company Cash Transit", async () => {
    jest.spyOn(companyCashRepository, "findByCompanyId").mockResolvedValue({
      _id: companyCashId,
      companyId,
      ledgerAccountId: ledgerAccId,
      toSafeObject: () => ({ _id: companyCashId, companyId, ledgerAccountId: ledgerAccId }),
    });
    jest.spyOn(companyCashRepository, "findBalanceByCompanyId").mockResolvedValue({
      denominations: [{ denomination: 500, quantity: 100, subtotal: 50000 }], // 50,000
      cashLedger: [],
    });
    jest.spyOn(Branch, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({
        sort: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([
            { _id: branchAId, name: "Main Store", branchCode: "MS1", status: "active" },
          ]),
        }),
      }),
    });
    jest.spyOn(BranchCashBalance, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([
          {
            branchId: branchAId,
            runningDenominations: [{ denomination: 100, quantity: 30 }], // 3,000
            frozenDenominations: [{ denomination: 500, quantity: 20 }],  // 10,000
          },
        ]),
      }),
    });
    jest.spyOn(BankDepositSlip, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([{ amount: 15000, withdrawals: [{ amount: 2000 }] }]), // 13,000
      }),
    });
    jest.spyOn(CompanyCashTransferSlip, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([{ fromBranchId: branchAId, amount: 7000 }]), // 7,000
      }),
    });

    const overview = await companyCashService.getCompanyCashOverview(
      workspaceId.toString(),
      companyId.toString(),
    );

    expect(overview.isInitialized).toBe(true);
    expect(overview.liquiditySummary).toMatchObject({
      companyCashTotal: 50000,
      branchesRunningTotal: 3000,
      branchesFrozenTotal: 10000,
      branchesCombinedTotal: 13000,
      bankSlipInTransitTotal: 13000,
      companyTransferInTransitTotal: 7000,
      totalInTransit: 20000,
      grandTotalCash: 83000,
    });
    expect(overview.branchBreakdown[0]).toMatchObject({
      branchName: "Main Store",
      pendingToCompanyAmount: 7000,
      pendingToCompanyCount: 1,
    });
    // Ensure schemas do not throw unused reference
    expect(CompanyCash.modelName).toBe("CompanyCash");
    expect(CompanyCashTransaction.modelName).toBe("CompanyCashTransaction");
  });

  it("listTransactions sorts Company Cash ledger descending by updatedAt, createdAt, _id so latest activity (e.g. Salary) appears first", async () => {
    const olderTxId = new mongoose.Types.ObjectId("650000000000000000000001");
    const latestSalaryTxId = new mongoose.Types.ObjectId("650000000000000000000002");

    const aggSpy = jest.spyOn(CompanyCashTransaction, "aggregate").mockResolvedValue([
      {
        summary: [{ totalCredits: 10000, totalDebits: 5000, txCount: 2 }],
        count: [{ total: 2 }],
        ids: [{ _id: latestSalaryTxId }, { _id: olderTxId }],
      },
    ]);

    const mkDoc = (id, number, txDate, createdAt) => ({
      _id: id,
      transactionNumber: number,
      transactionDate: txDate,
      createdAt,
      updatedAt: createdAt,
      toSafeObject() {
        return {
          _id: this._id,
          transactionNumber: this.transactionNumber,
          transactionDate: this.transactionDate,
          createdAt: this.createdAt,
          updatedAt: this.updatedAt,
        };
      },
    });

    const olderDoc = mkDoc(
      olderTxId,
      "CCT-2026-00001",
      new Date("2026-12-27T16:00:00.000Z"),
      new Date("2026-12-27T16:00:00.000Z"),
    );
    const latestSalaryDoc = mkDoc(
      latestSalaryTxId,
      "CCT-2026-00002",
      // Even with midnight/earlier transactionDate, createdAt/updatedAt is latest
      new Date("2026-12-26T18:30:00.000Z"),
      new Date("2026-12-27T17:50:00.000Z"),
    );

    const findChain = {
      populate: jest.fn().mockReturnThis(),
      then: (resolve, reject) =>
        Promise.resolve([olderDoc, latestSalaryDoc]).then(resolve, reject),
    };
    jest.spyOn(CompanyCashTransaction, "find").mockReturnValue(findChain);

    const res = await companyCashTransactionRepository.listTransactions(
      workspaceId.toString(),
      companyId.toString(),
    );

    const pipeline = aggSpy.mock.calls[0][0];
    const sortStage = pipeline[1].$facet.ids.find((s) => s.$sort);
    expect(sortStage.$sort).toEqual({ updatedAt: -1, createdAt: -1, _id: -1 });
    expect(res.transactions.map((t) => t.transactionNumber)).toEqual([
      "CCT-2026-00002",
      "CCT-2026-00001",
    ]);
  });
});

import mongoose from "mongoose";
import { jest, describe, it, expect, afterEach } from "@jest/globals";

import CashTransaction from "../../src/modules/finance/treasury/cash-management/cash-transactions/models/cashTransaction.model.js";
import BranchCash from "../../src/modules/finance/treasury/cash-management/branch-cash/models/branchCash.model.js";
import Account from "../../src/modules/finance/chart-of-accounts/models/account.model.js";
import BusinessDay from "../../src/modules/operations/business-days/businessDay.model.js";
import { Shift } from "../../src/modules/operations/shifts/shift.model.js";

import cashTransactionService from "../../src/modules/finance/treasury/cash-management/cash-transactions/services/cashTransaction.service.js";
import { getTodayISTString } from "../../src/utils/istDate.js";
import sequenceCounterService from "../../src/modules/finance/shared/sequenceCounter.service.js";
import cashTransactionRepository from "../../src/modules/finance/treasury/cash-management/cash-transactions/repositories/cashTransaction.repository.js";
import branchCashRepository from "../../src/modules/finance/treasury/cash-management/branch-cash/repositories/branchCash.repository.js";
import branchCashService from "../../src/modules/finance/treasury/cash-management/branch-cash/services/branchCash.service.js";
import accountRepository from "../../src/modules/finance/chart-of-accounts/repositories/account.repository.js";
import voucherNumberService from "../../src/modules/finance/journal-vouchers/services/voucherNumber.service.js";
import journalVoucherRepository from "../../src/modules/finance/journal-vouchers/repositories/journalVoucher.repository.js";
import journalLineRepository from "../../src/modules/finance/journal-vouchers/repositories/journalLine.repository.js";
import journalPostingService from "../../src/modules/finance/journal-vouchers/services/journalPosting.service.js";
import journalCancellationService from "../../src/modules/finance/journal-vouchers/services/journalCancellation.service.js";
import journalVoucherService from "../../src/modules/finance/journal-vouchers/services/journalVoucher.service.js";
import ledgerPyramidRepository from "../../src/modules/finance/ledger/repositories/ledgerPyramid.repository.js";
import * as businessDayService from "../../src/modules/operations/business-days/businessDay.service.js";
import { VOUCHER_STATUS } from "../../src/modules/finance/journal-vouchers/constants/voucherStatus.constant.js";

describe("Task 5: Operational Cash Isolation via SYS-COUNTER-CASH Clearing Account", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const branchId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();
  const shiftId = new mongoose.Types.ObjectId().toString();
  const businessDayId = new mongoose.Types.ObjectId().toString();

  const branchCashAccId = new mongoose.Types.ObjectId();
  const counterCashAcc = {
    _id: new mongoose.Types.ObjectId(),
    accountCode: "SYS-COUNTER-CASH",
    accountName: "Daily Counter Cash Clearing",
    accountNature: "ASSET",
    accountCategory: "CASH",
  };
  const salesAcc = {
    _id: new mongoose.Types.ObjectId(),
    accountCode: "SALES-REVENUE",
    accountName: "Sales Revenue",
  };
  const adjAcc = {
    _id: new mongoose.Types.ObjectId(),
    accountCode: "SYS-CASH-ADJ",
    accountName: "Cash Shortage/Overage",
  };
  const payExpAcc = {
    _id: new mongoose.Types.ObjectId(),
    accountCode: "SYS-CASH-PAYMENTS",
    accountName: "Cash Payments",
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const makeSession = () => ({
    startTransaction: jest.fn(),
    commitTransaction: jest.fn().mockResolvedValue(true),
    abortTransaction: jest.fn().mockResolvedValue(true),
    endSession: jest.fn(),
  });

  it("defines CASH_SETTLEMENT_STATUS, CashTransaction clearing fields, and getCounterCashClearingAccount", async () => {
    const constants = await import(
      "../../src/modules/finance/treasury/cash-management/cash-transactions/constants/cashTransaction.constant.js"
    );
    const { getCounterCashClearingAccount } = await import(
      "../../src/modules/finance/treasury/shared/findOrCreateSystemAccount.js"
    );

    expect(constants.CASH_SETTLEMENT_STATUS).toEqual({
      PENDING_DAY_CLOSE: "PENDING_DAY_CLOSE",
      SETTLED: "SETTLED",
      DIRECT: "DIRECT",
    });
    expect(CashTransaction.schema.path("shiftId")).toBeDefined();
    expect(CashTransaction.schema.path("businessDayId")).toBeDefined();
    expect(CashTransaction.schema.path("cashLedgerAccountId")).toBeDefined();
    expect(CashTransaction.schema.path("settlementStatus")).toBeDefined();
    expect(CashTransaction.schema.path("dayClosingVoucherId")).toBeDefined();
    expect(typeof getCounterCashClearingAccount).toBe("function");
  });

  it("cashTransactionService.createCashTransaction routes operational cash to SYS-COUNTER-CASH (PENDING_DAY_CLOSE) while updating running denominations", async () => {
    const fakeSession = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);

    jest.spyOn(BranchCash, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        branchId,
        ledgerAccountId: branchCashAccId,
        isActive: true,
      }),
    });

    jest.spyOn(accountRepository, "findAccountByCode").mockImplementation(async (_cid, code) => {
      if (code === "SYS-COUNTER-CASH") return counterCashAcc;
      return null;
    });

    jest.spyOn(Account, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(salesAcc),
    });
    jest.spyOn(BusinessDay, "findOne").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      session: jest.fn().mockResolvedValue({ _id: businessDayId }),
    });
    jest.spyOn(Shift, "findOne").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      session: jest.fn().mockResolvedValue({ _id: shiftId, businessDayId }),
    });

    jest.spyOn(cashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CT-00001");
    jest.spyOn(voucherNumberService, "generateVoucherNumber").mockResolvedValue("JV-00001");
    jest.spyOn(journalVoucherRepository, "createVoucher").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      voucherNumber: "JV-00001",
    });
    const createLinesSpy = jest.spyOn(journalLineRepository, "createLines").mockResolvedValue([]);
    jest.spyOn(journalPostingService, "postJournalVoucher").mockResolvedValue({});

    const addDenomSpy = jest.spyOn(branchCashRepository, "addRunningDenominations").mockResolvedValue({});
    const createCtSpy = jest.spyOn(cashTransactionRepository, "createCashTransaction").mockImplementation(async (doc) => ({
      ...doc,
      _id: new mongoose.Types.ObjectId(),
      toSafeObject() {
        return this;
      },
    }));
    jest.spyOn(cashTransactionRepository, "findCashTransactionByIdCompanyAndWorkspace").mockImplementation(async () => ({
      toSafeObject: () => createCtSpy.mock.calls[0][0],
    }));

    const result = await cashTransactionService.createCashTransaction(
      workspaceId,
      companyId,
      userId,
      {
        transactionDate: new Date("2026-12-04T10:00:00Z"),
        transactionType: "CASH_IN",
        direction: "CREDIT",
        amount: 500,
        branchId,
        partition: "running",
        counterpartyAccountId: salesAcc._id,
        denominations: [{ denomination: 500, quantity: 1 }],
      }
    );

    const postedLines = createLinesSpy.mock.calls[0][0];
    expect(postedLines[0].accountId).toEqual(counterCashAcc._id);
    expect(postedLines[0].accountId).not.toEqual(branchCashAccId);
    expect(postedLines[0].debit).toBe(500);
    expect(postedLines[1].accountId).toEqual(salesAcc._id);
    expect(postedLines[1].credit).toBe(500);

    expect(addDenomSpy).toHaveBeenCalledTimes(1);
    expect(createCtSpy.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        settlementStatus: "PENDING_DAY_CLOSE",
        cashLedgerAccountId: counterCashAcc._id,
      })
    );
    expect(result.settlementStatus).toBe("PENDING_DAY_CLOSE");
  });

  it("cashTransactionService.createCashTransaction posts directly to BranchCash.ledgerAccountId when postDirectlyToBranchCash is true", async () => {
    const fakeSession = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);

    jest.spyOn(BranchCash, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        branchId,
        ledgerAccountId: branchCashAccId,
        isActive: true,
      }),
    });
    jest.spyOn(Account, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(salesAcc),
    });
    jest.spyOn(cashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CT-00002");
    jest.spyOn(voucherNumberService, "generateVoucherNumber").mockResolvedValue("JV-00002");
    jest.spyOn(journalVoucherRepository, "createVoucher").mockResolvedValue({ _id: new mongoose.Types.ObjectId() });
    const createLinesSpy = jest.spyOn(journalLineRepository, "createLines").mockResolvedValue([]);
    jest.spyOn(journalPostingService, "postJournalVoucher").mockResolvedValue({});
    jest.spyOn(branchCashRepository, "addRunningDenominations").mockResolvedValue({});
    const createCtSpy = jest.spyOn(cashTransactionRepository, "createCashTransaction").mockImplementation(async (doc) => ({
      ...doc,
      _id: new mongoose.Types.ObjectId(),
    }));
    jest.spyOn(cashTransactionRepository, "findCashTransactionByIdCompanyAndWorkspace").mockImplementation(async () => ({
      toSafeObject: () => createCtSpy.mock.calls[0][0],
    }));

    const result = await cashTransactionService.createCashTransaction(workspaceId, companyId, userId, {
      transactionDate: new Date(),
      transactionType: "CASH_IN",
      direction: "CREDIT",
      amount: 1000,
      branchId,
      partition: "running",
      counterpartyAccountId: salesAcc._id,
      denominations: [{ denomination: 500, quantity: 2 }],
      postDirectlyToBranchCash: true,
    });

    expect(createLinesSpy.mock.calls[0][0][0].accountId).toEqual(branchCashAccId);
    expect(result.settlementStatus).toBe("DIRECT");
    expect(result.cashLedgerAccountId).toEqual(branchCashAccId);
  });

  it("branchCashService.withdrawCash routes running withdrawal to SYS-COUNTER-CASH while frozen withdrawal stays on BCASH", async () => {
    const fakeSession = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);

    jest.spyOn(Shift, "findOne").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      session: jest.fn().mockResolvedValue({ _id: shiftId, businessDayId, status: "open", istDate: getTodayISTString() }),
    });
    jest.spyOn(Shift, "updateOne").mockResolvedValue({});
    jest.spyOn(branchCashRepository, "validateSufficientRunningDenominations").mockResolvedValue(true);
    jest.spyOn(branchCashRepository, "subtractRunningDenominations").mockResolvedValue({});
    jest.spyOn(branchCashRepository, "validateSufficientFrozenDenominations").mockResolvedValue(true);
    jest.spyOn(branchCashRepository, "subtractFrozenDenominations").mockResolvedValue({});
    jest.spyOn(branchCashRepository, "findByBranchId").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      branchId,
      ledgerAccountId: branchCashAccId,
      toSafeObject: () => ({ branchId, ledgerAccountId: branchCashAccId }),
    });
    jest.spyOn(branchCashRepository, "findBalanceByBranchId").mockResolvedValue({
      runningBalance: 500,
      frozenBalance: 500,
      toSafeObject: () => ({ runningBalance: 500, frozenBalance: 500 }),
    });
    jest.spyOn(accountRepository, "findAccountByCode").mockImplementation(async (_cid, code) => {
      if (code === "SYS-COUNTER-CASH") return counterCashAcc;
      if (code === "SYS-CASH-PAYMENTS") return payExpAcc;
      return null;
    });
    jest.spyOn(voucherNumberService, "generateVoucherNumber").mockResolvedValue("PAY-001");
    jest.spyOn(sequenceCounterService, "generateFormattedNumber").mockResolvedValue("CT-WD-001");
    jest.spyOn(branchCashRepository, "pushFrozenLedgerEntry").mockResolvedValue({});
    jest.spyOn(journalVoucherRepository, "createVoucher").mockResolvedValue({ _id: new mongoose.Types.ObjectId() });
    const createLinesSpy = jest.spyOn(journalLineRepository, "createLines").mockResolvedValue([]);
    jest.spyOn(journalPostingService, "postJournalVoucher").mockResolvedValue({});
    const ctCreateSpy = jest.spyOn(CashTransaction, "create").mockResolvedValue([{}]);

    // 1. Running withdrawal -> SYS-COUNTER-CASH + PENDING_DAY_CLOSE CashTransaction
    await branchCashService.withdrawCash(workspaceId, companyId, userId, {
      branchId,
      source: "running",
      amount: 200,
      denominations: [{ denomination: 200, quantity: 1 }],
      narration: "Tea expense",
    });

    const runningLines = createLinesSpy.mock.calls[0][0];
    expect(runningLines[1].accountId).toEqual(counterCashAcc._id);
    expect(runningLines[1].accountId).not.toEqual(branchCashAccId);
    expect(ctCreateSpy).toHaveBeenCalledTimes(1);
    expect(ctCreateSpy.mock.calls[0][0][0]).toEqual(
      expect.objectContaining({
        settlementStatus: "PENDING_DAY_CLOSE",
        cashLedgerAccountId: counterCashAcc._id,
        transactionType: "CASH_OUT",
        direction: "DEBIT",
        amount: 200,
      })
    );

    // 2. Frozen withdrawal -> direct BCASH-xxxx, DIRECT CashTransaction (no counter clearing)
    createLinesSpy.mockClear();
    ctCreateSpy.mockClear();
    await branchCashService.withdrawCash(workspaceId, companyId, userId, {
      branchId,
      source: "frozen",
      amount: 500,
      denominations: [{ denomination: 500, quantity: 1 }],
      narration: "Vault cash withdrawal",
    });

    const frozenLines = createLinesSpy.mock.calls[0][0];
    expect(frozenLines[1].accountId).toEqual(branchCashAccId);
    expect(ctCreateSpy).toHaveBeenCalledTimes(1);
    expect(ctCreateSpy.mock.calls[0][0][0]).toEqual(
      expect.objectContaining({
        settlementStatus: "DIRECT",
        cashLedgerAccountId: branchCashAccId,
        cashPartition: "frozen",
      })
    );
  });

  it("branchCashService.postShiftAdjustment routes shortage/overage JV to SYS-COUNTER-CASH and marks CashTransaction PENDING_DAY_CLOSE", async () => {
    jest.spyOn(branchCashRepository, "findByBranchId").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      branchId,
      ledgerAccountId: branchCashAccId,
    });
    jest.spyOn(Shift, "findById").mockReturnValue({
      select: jest.fn().mockReturnThis(),
      session: jest.fn().mockResolvedValue({ _id: shiftId, businessDayId }),
    });
    jest.spyOn(accountRepository, "findAccountByCode").mockImplementation(async (_cid, code) => {
      if (code === "SYS-COUNTER-CASH") return counterCashAcc;
      if (code === "SYS-CASH-ADJ") return adjAcc;
      return null;
    });
    jest.spyOn(voucherNumberService, "generateVoucherNumber").mockResolvedValue("JV-ADJ-1");
    jest.spyOn(sequenceCounterService, "generateFormattedNumber").mockResolvedValue("ADJ-2026-00001");
    jest.spyOn(journalVoucherRepository, "createVoucher").mockResolvedValue({ _id: new mongoose.Types.ObjectId() });
    const createLinesSpy = jest.spyOn(journalLineRepository, "createLines").mockResolvedValue([]);
    jest.spyOn(journalPostingService, "postJournalVoucher").mockResolvedValue({});
    const ctCreateSpy = jest.spyOn(CashTransaction, "create").mockResolvedValue([{}]);

    await branchCashService.postShiftAdjustment(
      workspaceId,
      companyId,
      userId,
      branchId,
      -50,
      shiftId,
      { session: { id: "s1" } }
    );

    const adjLines = createLinesSpy.mock.calls[0][0];
    expect(adjLines[1].accountId).toEqual(counterCashAcc._id);
    expect(adjLines[1].credit).toBe(50);
    expect(ctCreateSpy.mock.calls[0][0][0]).toEqual(
      expect.objectContaining({
        settlementStatus: "PENDING_DAY_CLOSE",
        cashLedgerAccountId: counterCashAcc._id,
        shiftId,
        businessDayId,
      })
    );
  });

  it("cancelCashTransaction blocks SETTLED transactions and reverses denominations on PENDING_DAY_CLOSE transactions", async () => {
    const fakeSession = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);

    // 1. SETTLED guard
    const ctId = new mongoose.Types.ObjectId();
    jest.spyOn(CashTransaction, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: ctId,
        status: "POSTED",
        settlementStatus: "SETTLED",
      }),
    });

    await expect(
      cashTransactionService.cancelCashTransaction(ctId, companyId, workspaceId, userId, { reason: "Mistake" })
    ).rejects.toThrow(/settled/i);

    // 2. PENDING_DAY_CLOSE cancellation reverses JV with session and reverses denominations
    const jvId = new mongoose.Types.ObjectId();
    const denoms = [{ denomination: 100, quantity: 3 }];
    jest.spyOn(CashTransaction, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: ctId,
        branchId,
        cashPartition: "running",
        direction: "CREDIT",
        amount: 300,
        denominations: denoms,
        journalVoucherId: jvId,
        status: "POSTED",
        settlementStatus: "PENDING_DAY_CLOSE",
      }),
    });

    const cancelJvSpy = jest.spyOn(journalCancellationService, "cancelJournalVoucher").mockResolvedValue({});
    const valRunSpy = jest.spyOn(branchCashRepository, "validateSufficientRunningDenominations").mockResolvedValue(true);
    const subDenomSpy = jest.spyOn(branchCashRepository, "subtractRunningDenominations").mockResolvedValue({});
    jest.spyOn(CashTransaction, "updateOne").mockResolvedValue({ modifiedCount: 1 });
    jest.spyOn(cashTransactionRepository, "findCashTransactionByIdCompanyAndWorkspace").mockResolvedValue({
      toSafeObject: () => ({ _id: ctId, status: "CANCELLED" }),
    });

    const cancelled = await cashTransactionService.cancelCashTransaction(ctId, companyId, workspaceId, userId, {
      reason: "Void",
    });

    expect(valRunSpy).toHaveBeenCalledWith(branchId, companyId, denoms, { session: fakeSession });
    expect(cancelJvSpy).toHaveBeenCalledWith(
      jvId,
      companyId,
      workspaceId,
      userId,
      expect.objectContaining({ session: fakeSession })
    );
    expect(subDenomSpy).toHaveBeenCalledWith(branchId, companyId, denoms, userId, { session: fakeSession });
    expect(cancelled.status).toBe("CANCELLED");
  });
});

describe("Task 6: Business Day Close Consolidation & Ledger Branch Filter Exemption", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const branchId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();
  const businessDayId = new mongoose.Types.ObjectId();

  const branchCashAccId = new mongoose.Types.ObjectId();
  const counterCashAcc = {
    _id: new mongoose.Types.ObjectId(),
    accountCode: "SYS-COUNTER-CASH",
    accountName: "Daily Counter Cash Clearing",
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const makeSession = () => ({
    startTransaction: jest.fn(),
    commitTransaction: jest.fn().mockResolvedValue(true),
    abortTransaction: jest.fn().mockResolvedValue(true),
    endSession: jest.fn(),
  });

  const mockConsolidationInfra = (pendingTxs) => {
    const fakeSession = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);
    jest.spyOn(CashTransaction, "find").mockReturnValue({
      session: jest.fn().mockResolvedValue(pendingTxs),
    });
    jest.spyOn(branchCashRepository, "findByBranchId").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      branchId,
      ledgerAccountId: branchCashAccId,
    });
    jest.spyOn(accountRepository, "findAccountByCode").mockImplementation(async (_cid, code) => {
      if (code === "SYS-COUNTER-CASH") return counterCashAcc;
      return null;
    });
    jest.spyOn(voucherNumberService, "generateVoucherNumber").mockResolvedValue("JV-BD-001");
    const updateManySpy = jest.spyOn(CashTransaction, "updateMany").mockResolvedValue({ modifiedCount: pendingTxs.length });
    return { fakeSession, updateManySpy };
  };

  it("closeBusinessDay consolidates net positive counter cash into ONE BCASH entry and marks pending transactions SETTLED", async () => {
    const pendingTxs = [
      { _id: new mongoose.Types.ObjectId(), direction: "CREDIT", amount: 10000, transactionType: "CASH_IN" },
      { _id: new mongoose.Types.ObjectId(), direction: "CREDIT", amount: 2000, transactionType: "CASH_IN" },
      { _id: new mongoose.Types.ObjectId(), direction: "DEBIT", amount: 500, transactionType: "CASH_OUT" },
      { _id: new mongoose.Types.ObjectId(), direction: "DEBIT", amount: 300, transactionType: "CASH_OUT" },
      { _id: new mongoose.Types.ObjectId(), direction: "DEBIT", amount: 200, transactionType: "PETTY_CASH" },
    ];
    const { updateManySpy } = mockConsolidationInfra(pendingTxs);

    const voucherId = new mongoose.Types.ObjectId();
    const createJvSpy = jest
      .spyOn(journalVoucherService, "createJournalVoucher")
      .mockResolvedValue({ _id: voucherId, status: VOUCHER_STATUS.POSTED });

    const businessDayDoc = {
      _id: businessDayId,
      workspaceId,
      companyId,
      branchId,
      businessDayNo: "BD-20261204-01",
      status: "open",
      upiSettlementStatus: "SETTLED",
      cashSettlementStatus: "PENDING",
      salesSettlementStatus: "SETTLED",
      actualClosedAt: new Date("2026-12-04T21:00:00Z"),
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(BusinessDay, "findById").mockResolvedValue(businessDayDoc);
    jest.spyOn(Shift, "find").mockImplementation((query) => {
      if (query?.status?.$in) return Promise.resolve([]);
      return { sort: jest.fn().mockResolvedValue([]) };
    });

    await businessDayService.closeBusinessDay(businessDayId, userId, {});

    expect(createJvSpy).toHaveBeenCalledTimes(1);
    const jvPayload = createJvSpy.mock.calls[0][3];
    expect(jvPayload.referenceNumber).toBe("BD-BD-20261204-01");
    expect(jvPayload.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ accountId: branchCashAccId.toString(), debit: 11000, credit: 0 }),
        expect.objectContaining({ accountId: counterCashAcc._id.toString(), debit: 0, credit: 11000 }),
      ])
    );

    expect(updateManySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        settlementStatus: "PENDING_DAY_CLOSE",
      }),
      expect.objectContaining({
        $set: expect.objectContaining({
          settlementStatus: "SETTLED",
          dayClosingVoucherId: voucherId,
          businessDayId,
        }),
      }),
      expect.any(Object)
    );

    expect(businessDayDoc.cashSettlementStatus).toBe("SETTLED");
    expect(businessDayDoc.cashSettlementVoucherId).toEqual(voucherId);
    expect(businessDayDoc.cashSettlementSummary).toEqual({
      grossCashIn: 12000,
      grossCashOut: 1000,
      netCash: 11000,
      transactionCount: 5,
    });
  });

  it("consolidateBusinessDayCash is idempotent when already SETTLED", async () => {
    const createJvSpy = jest.spyOn(journalVoucherService, "createJournalVoucher");
    const businessDayDoc = {
      _id: businessDayId,
      workspaceId,
      companyId,
      branchId,
      businessDayNo: "BD-02",
      cashSettlementStatus: "SETTLED",
    };

    await businessDayService.consolidateBusinessDayCash(businessDayDoc, userId);
    expect(createJvSpy).not.toHaveBeenCalled();
  });

  it("consolidateBusinessDayCash handles negative net cash day (DR SYS-COUNTER-CASH / CR BCASH)", async () => {
    const pendingTxs = [
      { _id: new mongoose.Types.ObjectId(), direction: "CREDIT", amount: 500 },
      { _id: new mongoose.Types.ObjectId(), direction: "DEBIT", amount: 2000 },
    ];
    mockConsolidationInfra(pendingTxs);

    const voucherId = new mongoose.Types.ObjectId();
    const createJvSpy = jest
      .spyOn(journalVoucherService, "createJournalVoucher")
      .mockResolvedValue({ _id: voucherId, status: VOUCHER_STATUS.POSTED });

    const businessDayDoc = {
      _id: businessDayId,
      workspaceId,
      companyId,
      branchId,
      businessDayNo: "BD-NEG",
      cashSettlementStatus: "PENDING",
    };

    await businessDayService.consolidateBusinessDayCash(businessDayDoc, userId);

    expect(createJvSpy).toHaveBeenCalledTimes(1);
    const { lines } = createJvSpy.mock.calls[0][3];
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ accountId: counterCashAcc._id.toString(), debit: 1500, credit: 0 }),
        expect.objectContaining({ accountId: branchCashAccId.toString(), debit: 0, credit: 1500 }),
      ])
    );
    expect(businessDayDoc.cashSettlementSummary.netCash).toBe(-1500);
  });

  it("consolidateBusinessDayCash settles zero net cash day without creating a ₹0 JV and keeps Opening+DayClose-Slip reconciliation exact", async () => {
    const pendingTxs = [
      { _id: new mongoose.Types.ObjectId(), direction: "CREDIT", amount: 500 },
      { _id: new mongoose.Types.ObjectId(), direction: "DEBIT", amount: 500 },
    ];
    const { updateManySpy } = mockConsolidationInfra(pendingTxs);
    const createJvSpy = jest.spyOn(journalVoucherService, "createJournalVoucher");

    const businessDayDoc = {
      _id: businessDayId,
      workspaceId,
      companyId,
      branchId,
      businessDayNo: "BD-ZERO",
      cashSettlementStatus: "PENDING",
    };

    await businessDayService.consolidateBusinessDayCash(businessDayDoc, userId);

    expect(createJvSpy).not.toHaveBeenCalled();
    expect(updateManySpy).toHaveBeenCalledTimes(1);
    expect(businessDayDoc.cashSettlementStatus).toBe("SETTLED");
    expect(businessDayDoc.cashSettlementVoucherId).toBeNull();
    expect(businessDayDoc.cashSettlementSummary).toEqual({
      grossCashIn: 500,
      grossCashOut: 500,
      netCash: 0,
      transactionCount: 2,
    });
  });

  it("resolveExcludedBranchCashIds exempts SYS-COUNTER-CASH and SYS-CASH-IN-TRANSIT from foreign branch cash exclusion", async () => {
    const foreignBranchAccId = new mongoose.Types.ObjectId();
    const accountFindSpy = jest.spyOn(Account, "find").mockReturnValue({
      select: jest.fn().mockResolvedValue([{ _id: foreignBranchAccId }]),
    });
    jest.spyOn(BranchCash, "find").mockReturnValue({
      select: jest.fn().mockResolvedValue([{ ledgerAccountId: branchCashAccId }]),
    });

    const excluded = await ledgerPyramidRepository.resolveExcludedBranchCashIds(
      workspaceId,
      companyId,
      branchId
    );

    expect(accountFindSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        accountCategory: "CASH",
        accountCode: {
          $nin: [
            "SYS-COUNTER-CASH",
            "SYS-CASH-IN-TRANSIT",
            "SYS-COMPANY-CASH-TRANSIT",
          ],
        },
      })
    );
    expect(excluded).toEqual([foreignBranchAccId]);
  });
});

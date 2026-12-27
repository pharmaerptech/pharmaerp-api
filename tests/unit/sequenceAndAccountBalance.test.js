import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";
import SequenceCounter from "../../src/modules/finance/shared/sequenceCounter.model.js";
import sequenceCounterService from "../../src/modules/finance/shared/sequenceCounter.service.js";
import BankTransaction from "../../src/modules/finance/treasury/bank-management/bank-transactions/models/bankTransaction.model.js";
import AccountBalance from "../../src/modules/finance/account-balances/models/accountBalance.model.js";
import accountBalanceRepository from "../../src/modules/finance/account-balances/repositories/accountBalance.repository.js";

describe("SequenceCounter & Atomic AccountBalance", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("increments sequence atomically and formats past 99,999 cleanly", async () => {
    const companyId = new mongoose.Types.ObjectId().toString();
    const spy = jest.spyOn(SequenceCounter, "findOneAndUpdate").mockResolvedValue({ seq: 100000 });

    const code = await sequenceCounterService.generateFormattedNumber(companyId, "CT", "CT", {
      year: 2026,
      padLength: 5,
    });

    expect(code).toBe("CT-2026-100000");
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({ scope: "CT", year: 2026 }),
      { $inc: { seq: 1 } },
      expect.objectContaining({ upsert: true, new: true })
    );
  });

  it("rejects invalid companyId for sequence generation", async () => {
    await expect(
      sequenceCounterService.getNextSequence("bad-id", "EXP", 2026)
    ).rejects.toThrow("Valid companyId");
  });

  it("accumulateBalance uses atomic aggregation-pipeline findOneAndUpdate with rounded deltas and $max lastTransactionAt", async () => {
    const accountId = new mongoose.Types.ObjectId().toString();
    const companyId = new mongoose.Types.ObjectId().toString();
    const workspaceId = new mongoose.Types.ObjectId().toString();
    const mockSession = { id: "s1" };
    const txDate = new Date("2026-12-19T10:00:00.000Z");

    const spy = jest.spyOn(AccountBalance, "findOneAndUpdate").mockResolvedValue({
      debitTotal: 100.56,
      creditTotal: 0,
      balance: 100.56,
      balanceType: "dr",
    });

    const result = await accountBalanceRepository.accumulateBalance(
      accountId,
      companyId,
      workspaceId,
      100.556,
      0,
      txDate,
      { session: mockSession }
    );

    expect(result.debitTotal).toBe(100.56);
    expect(spy).toHaveBeenCalledTimes(1);
    const [filter, pipeline, options] = spy.mock.calls[0];
    expect(String(filter.accountId)).toBe(accountId);
    expect(Array.isArray(pipeline)).toBe(true);
    expect(pipeline[0].$set.debitTotal.$max[1].$round[0].$add[1]).toBe(100.56);
    expect(pipeline[0].$set.lastTransactionAt).toHaveProperty("$max");
    expect(pipeline[1].$set.balanceType).toBeDefined();
    expect(options).toEqual(
      expect.objectContaining({ upsert: true, new: true, updatePipeline: true, session: mockSession })
    );
  });

  it("accumulateBalance and upsertBalance satisfy Mongoose 9 updatePipeline validation without throwing", async () => {
    const accountId = new mongoose.Types.ObjectId().toString();
    const companyId = new mongoose.Types.ObjectId().toString();
    const workspaceId = new mongoose.Types.ObjectId().toString();

    const collectionSpy = jest
      .spyOn(AccountBalance.collection, "findOneAndUpdate")
      .mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        workspaceId: new mongoose.Types.ObjectId(workspaceId),
        companyId: new mongoose.Types.ObjectId(companyId),
        accountId: new mongoose.Types.ObjectId(accountId),
        debitTotal: 150,
        creditTotal: 0,
        balance: 150,
        balanceType: "dr",
      });

    const accRes = await accountBalanceRepository.accumulateBalance(
      accountId,
      companyId,
      workspaceId,
      150,
      0,
      new Date("2026-12-19T18:00:00.000Z")
    );
    expect(accRes.balance).toBe(150);

    const upsertRes = await accountBalanceRepository.upsertBalance(
      accountId,
      companyId,
      workspaceId,
      150,
      0,
      new Date("2026-12-19T18:00:00.000Z")
    );
    expect(upsertRes.balance).toBe(150);
    expect(collectionSpy).toHaveBeenCalledTimes(2);
    expect(Array.isArray(collectionSpy.mock.calls[0][1])).toBe(true);
    expect(Array.isArray(collectionSpy.mock.calls[1][1])).toBe(true);
  });

  it("accumulateBalance preserves lastTransactionAt when called with null (reversal path)", async () => {
    const accountId = new mongoose.Types.ObjectId().toString();
    const companyId = new mongoose.Types.ObjectId().toString();
    const workspaceId = new mongoose.Types.ObjectId().toString();

    const spy = jest.spyOn(AccountBalance, "findOneAndUpdate").mockResolvedValue({
      debitTotal: 0,
      creditTotal: 0,
      balance: 0,
      balanceType: "dr",
    });

    await accountBalanceRepository.accumulateBalance(
      accountId,
      companyId,
      workspaceId,
      -50,
      0,
      null
    );

    const [, pipeline] = spy.mock.calls[0];
    expect(pipeline[0].$set.lastTransactionAt).toEqual({ $ifNull: ["$lastTransactionAt", null] });
  });

  it("self-heals BT sequence past existing BankTransactions (fixes E11000 on BT-2026-00001)", async () => {
    const companyId = new mongoose.Types.ObjectId().toString();
    const mockSession = { id: "tx-bt-heal" };
    let seqInDb = 0;

    jest.spyOn(SequenceCounter, "findOneAndUpdate").mockImplementation(async (_filter, update) => {
      if (update.$inc?.seq) {
        seqInDb += update.$inc.seq;
      } else if (update.$max?.seq !== undefined) {
        seqInDb = Math.max(seqInDb, update.$max.seq);
      }
      return { seq: seqInDb };
    });

    const existingNumbers = new Set(["BT-2026-00001", "BT-2026-00002", "BT-2026-00009", "BT-2026-00012"]);
    jest.spyOn(BankTransaction, "exists").mockImplementation((filter) => ({
      session: jest.fn().mockResolvedValue(
        existingNumbers.has(filter.transactionNumber) ? { _id: new mongoose.Types.ObjectId() } : null
      ),
    }));
    jest.spyOn(BankTransaction, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({
        session: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(
            Array.from(existingNumbers).map((transactionNumber) => ({ transactionNumber }))
          ),
        }),
      }),
    });

    const nextCode = await sequenceCounterService.generateFormattedNumber(companyId, "BT", "BT", {
      year: 2026,
      padLength: 5,
      session: mockSession,
      existsFn: async (filter, { session }) => Boolean(await BankTransaction.exists(filter).session(session)),
      findMaxSeqFn: async () => {
        const rows = await BankTransaction.find({}).select({ transactionNumber: 1, _id: 0 }).session(mockSession).lean();
        return Math.max(0, ...rows.map((r) => parseInt(r.transactionNumber.split("-")[2], 10)));
      },
    });

    expect(nextCode).toBe("BT-2026-00013");
    expect(seqInDb).toBe(13);
  });

  it("handles live BankTransaction model collision via mongoose readyState without custom hooks", async () => {
    const companyId = new mongoose.Types.ObjectId().toString();
    const mockSession = { id: "tx-live-model" };
    let seqInDb = 0;

    const prevReadyState = BankTransaction.db._readyState;
    BankTransaction.db._readyState = 1;
    try {
      jest.spyOn(SequenceCounter, "findOneAndUpdate").mockImplementation(async (_filter, update) => {
        if (update.$inc?.seq) seqInDb += update.$inc.seq;
        if (update.$max?.seq !== undefined) seqInDb = Math.max(seqInDb, update.$max.seq);
        return { seq: seqInDb };
      });

      const existingSet = new Set(["BT-2026-00001", "BT-2026-00099", "BT-2026-100000"]);
      jest.spyOn(BankTransaction, "exists").mockImplementation((filter) => ({
        session: jest.fn().mockResolvedValue(
          existingSet.has(filter.transactionNumber) ? { _id: new mongoose.Types.ObjectId() } : null
        ),
      }));
      jest.spyOn(BankTransaction, "find").mockReturnValue({
        select: jest.fn().mockReturnValue({
          session: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue(
              Array.from(existingSet).map((transactionNumber) => ({ transactionNumber }))
            ),
          }),
        }),
      });

      const nextCode = await sequenceCounterService.generateFormattedNumber(companyId, "BT", "BT", {
        year: 2026,
        padLength: 5,
        session: mockSession,
      });

      // Numeric max across 00001, 00099, and 100000 is 100000 -> next is 100001
      expect(nextCode).toBe("BT-2026-100001");
      expect(seqInDb).toBe(100001);
    } finally {
      BankTransaction.db._readyState = prevReadyState;
    }
  });
});

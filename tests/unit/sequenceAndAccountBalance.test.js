import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";
import SequenceCounter from "../../src/modules/finance/shared/sequenceCounter.model.js";
import sequenceCounterService from "../../src/modules/finance/shared/sequenceCounter.service.js";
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
    expect(options).toEqual(expect.objectContaining({ upsert: true, new: true, session: mockSession }));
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
});

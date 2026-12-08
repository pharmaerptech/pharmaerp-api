import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";

import Ledger from "../../src/modules/finance/ledger/models/ledger.model.js";
import Account from "../../src/modules/finance/chart-of-accounts/models/account.model.js";
import accountRepository from "../../src/modules/finance/chart-of-accounts/repositories/account.repository.js";
import ledgerRepository from "../../src/modules/finance/ledger/repositories/ledger.repository.js";
import ledgerService from "../../src/modules/finance/ledger/services/ledger.service.js";
import reportsService from "../../src/modules/finance/reports/services/reports.service.js";
import { resolveSlipVoucherDate } from "../../src/modules/finance/treasury/bank-deposit-slips/services/bankDepositSlip.service.js";

const buildChain = (rows = []) => ({
  populate: jest.fn().mockReturnThis(),
  sort: jest.fn().mockReturnThis(),
  skip: jest.fn().mockReturnThis(),
  limit: jest.fn().mockReturnThis(),
  session: jest.fn().mockReturnThis(),
  lean: jest.fn().mockResolvedValue(rows),
  then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
});

describe("Account Ledger Descending Order (updatedAt/createdAt) & Running Balance Accuracy", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const accountId = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("getLedgerEntries should default to { updatedAt: -1, createdAt: -1, _id: -1 }", async () => {
    const findChain = buildChain([]);
    jest.spyOn(Ledger, "find").mockReturnValue(findChain);
    jest.spyOn(Ledger, "countDocuments").mockReturnValue({
      session: jest.fn().mockResolvedValue(0),
    });
    jest.spyOn(Ledger, "aggregate").mockResolvedValue([]);

    await ledgerRepository.getLedgerEntries(workspaceId, companyId, accountId, {}, {});

    expect(findChain.sort).toHaveBeenCalledWith({
      updatedAt: -1,
      createdAt: -1,
      _id: -1,
    });
  });

  it("getLedgerEntries (all: true, descending) should compute runningBalance chronologically so latest entry holds closing balance", async () => {
    const e1Ob = {
      _id: new mongoose.Types.ObjectId("650000000000000000000001"),
      voucherNumber: "JV-OB-001",
      voucherDate: new Date("2026-12-08T18:04:00.000Z"),
      createdAt: new Date("2026-12-08T18:04:00.000Z"),
      updatedAt: new Date("2026-12-08T18:04:00.000Z"),
      debit: 10000,
      credit: 0,
      runningBalance: 0,
    };
    const e2Deposit = {
      _id: new mongoose.Types.ObjectId("650000000000000000000002"),
      voucherNumber: "CTR-001",
      // Midnight date-only slipDate earlier than OB voucherDate, created/updated LATER!
      voucherDate: new Date("2026-12-08T00:00:00.000Z"),
      createdAt: new Date("2026-12-08T18:10:00.000Z"),
      updatedAt: new Date("2026-12-08T18:10:00.000Z"),
      debit: 0,
      credit: 2000,
      runningBalance: 0,
    };
    const e3DayClose = {
      _id: new mongoose.Types.ObjectId("650000000000000000000003"),
      voucherNumber: "JV-DC-001",
      voucherDate: new Date("2026-12-08T22:00:00.000Z"),
      createdAt: new Date("2026-12-08T22:00:00.000Z"),
      updatedAt: new Date("2026-12-08T22:00:00.000Z"),
      debit: 1500,
      credit: 0,
      runningBalance: 0,
    };

    // Descending query returns newest first: [e3DayClose, e2Deposit, e1Ob]
    const findChain = buildChain([e3DayClose, e2Deposit, e1Ob]);
    jest.spyOn(Ledger, "find").mockReturnValue(findChain);
    jest.spyOn(Ledger, "aggregate").mockResolvedValue([{ totalDebit: 11500, totalCredit: 2000 }]);
    jest.spyOn(Account, "findById").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: accountId,
        accountNature: "ASSET",
        openingBalance: 0,
        openingBalanceType: "dr",
      }),
    });

    const res = await ledgerRepository.getLedgerEntries(
      workspaceId,
      companyId,
      accountId,
      {},
      { all: true, sort: "-updatedAt -createdAt" }
    );

    expect(findChain.sort).toHaveBeenCalledWith({
      updatedAt: -1,
      createdAt: -1,
      _id: -1,
    });
    expect(res.entries.map((e) => e.voucherNumber)).toEqual([
      "JV-DC-001",
      "CTR-001",
      "JV-OB-001",
    ]);
    expect(res.entries.map((e) => e.runningBalance)).toEqual([9500, 8000, 10000]);
  });

  it("getLedgerEntries (paginated descending page) should compute exact historical runningBalance from strictly older entries", async () => {
    const e2Deposit = {
      _id: new mongoose.Types.ObjectId("650000000000000000000002"),
      voucherNumber: "CTR-001",
      voucherDate: new Date("2026-12-08T00:00:00.000Z"),
      createdAt: new Date("2026-12-08T18:10:00.000Z"),
      updatedAt: new Date("2026-12-08T18:10:00.000Z"),
      debit: 0,
      credit: 2000,
      runningBalance: 0,
    };
    const e3DayClose = {
      _id: new mongoose.Types.ObjectId("650000000000000000000003"),
      voucherNumber: "JV-DC-001",
      voucherDate: new Date("2026-12-08T22:00:00.000Z"),
      createdAt: new Date("2026-12-08T22:00:00.000Z"),
      updatedAt: new Date("2026-12-08T22:00:00.000Z"),
      debit: 1500,
      credit: 0,
      runningBalance: 0,
    };

    const findChain = buildChain([e3DayClose, e2Deposit]);
    jest.spyOn(Ledger, "find").mockReturnValue(findChain);
    jest.spyOn(Ledger, "countDocuments").mockReturnValue({
      session: jest.fn().mockResolvedValue(3),
    });
    jest.spyOn(Ledger, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(null),
    });

    // Aggregate call 1: total Debit/Credit; Aggregate call 2: beforeAgg (strictly older entries = OB +10,000)
    const aggSpy = jest.spyOn(Ledger, "aggregate");
    aggSpy
      .mockResolvedValueOnce([{ totalDebit: 11500, totalCredit: 2000 }])
      .mockReturnValueOnce({
        session: jest.fn().mockResolvedValue([{ totalDebit: 10000, totalCredit: 0 }]),
      });

    jest.spyOn(Account, "findById").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: accountId,
        accountNature: "ASSET",
        openingBalance: 0,
        openingBalanceType: "dr",
      }),
    });

    const res = await ledgerRepository.getLedgerEntries(
      workspaceId,
      companyId,
      accountId,
      {},
      { page: 1, limit: 2, sort: "-updatedAt -createdAt" }
    );

    // Must NOT corrupt balances when sorted descending!
    expect(res.entries[0].runningBalance).toBe(9500); // e3DayClose
    expect(res.entries[1].runningBalance).toBe(8000); // e2Deposit
  });

  it("recalculateLedger should process in ascending creation order and update without bumping updatedAt", async () => {
    jest.spyOn(accountRepository, "findAccountByIdCompanyAndWorkspace").mockResolvedValue({
      _id: accountId,
      accountNature: "ASSET",
      openingBalance: 0,
      openingBalanceType: "dr",
    });

    const entryOb = { _id: "e1", voucherNumber: "JV-1", debit: 10000, credit: 0 };
    const entryDep = { _id: "e2", voucherNumber: "CTR-1", debit: 0, credit: 2000 };
    const getSpy = jest.spyOn(ledgerRepository, "getLedgerEntries").mockResolvedValue({
      entries: [entryOb, entryDep],
    });
    const updateOneSpy = jest.spyOn(Ledger, "updateOne").mockResolvedValue({});

    await ledgerService.recalculateLedger(accountId, companyId, workspaceId, {});

    expect(getSpy).toHaveBeenCalledWith(
      workspaceId,
      companyId,
      accountId,
      {},
      expect.objectContaining({
        all: true,
        sort: { createdAt: 1, _id: 1 },
      })
    );
    expect(updateOneSpy).toHaveBeenNthCalledWith(
      1,
      { _id: "e1" },
      { $set: { runningBalance: 10000 } },
      expect.objectContaining({ timestamps: false })
    );
    expect(updateOneSpy).toHaveBeenNthCalledWith(
      2,
      { _id: "e2" },
      { $set: { runningBalance: 8000 } },
      expect.objectContaining({ timestamps: false })
    );
  });

  it("resolveSlipVoucherDate should attach current time when slipDate is a today YYYY-MM-DD date string", () => {
    const todayStr = new Date().toISOString().split("T")[0];
    const resolved = resolveSlipVoucherDate(todayStr);
    // Must not be flat midnight UTC (unless literally 00:00:00 UTC) and must be recent
    const diffMs = Math.abs(Date.now() - resolved.getTime());
    expect(diffMs).toBeLessThan(10000);

    const explicitIso = "2026-12-01T14:30:00.000Z";
    expect(resolveSlipVoucherDate(explicitIso).toISOString()).toBe(explicitIso);
  });

  it("reportsService ledger reports should sort descending by updatedAt/createdAt latest first", async () => {
    const chain = buildChain([]);
    jest.spyOn(Ledger, "find").mockReturnValue(chain);
    jest.spyOn(Ledger, "countDocuments").mockResolvedValue(0);

    await reportsService.getGeneralLedger(workspaceId, companyId, {});
    expect(chain.sort).toHaveBeenCalledWith({
      updatedAt: -1,
      createdAt: -1,
      _id: -1,
    });
  });
});

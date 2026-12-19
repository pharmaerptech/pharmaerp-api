import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";
import FinancialPeriod from "../../src/modules/finance/financial-periods/models/financialPeriod.model.js";
import financialPeriodRepository from "../../src/modules/finance/financial-periods/repositories/financialPeriod.repository.js";
import journalValidationService from "../../src/modules/finance/journal-vouchers/services/journalValidation.service.js";
import accountRepository from "../../src/modules/finance/chart-of-accounts/repositories/account.repository.js";

const mockSessionQuery = (val) => ({
  session: jest.fn().mockResolvedValue(val),
});

describe("FinancialPeriod & JournalValidation Hardening (Task R2)", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const acc1 = new mongoose.Types.ObjectId().toString();
  const acc2 = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("assertPeriodOpen blocks posting when overlapping MONTH period is CLOSED", async () => {
    jest.spyOn(FinancialPeriod, "findOne").mockReturnValue(
      mockSessionQuery({
        periodCode: "NOV-2026",
        periodType: "MONTH",
        status: "CLOSED",
      })
    );

    await expect(
      financialPeriodRepository.assertPeriodOpen(companyId, workspaceId, "2026-11-15")
    ).rejects.toThrow("NOV-2026");
  });

  it("assertPeriodOpen rejects invalid dates cleanly", async () => {
    await expect(
      financialPeriodRepository.assertPeriodOpen(companyId, workspaceId, "not-a-date")
    ).rejects.toThrow("Invalid date");
  });

  it("validateJournalLines forwards options.session and normalizes populated accountId", async () => {
    const mockSession = { id: "sess-1" };
    const periodSpy = jest
      .spyOn(financialPeriodRepository, "assertPeriodOpen")
      .mockResolvedValue({ periodCode: "FY-2026-27", status: "OPEN" });
    const accSpy = jest.spyOn(accountRepository, "getAccountsByIds").mockResolvedValue([
      { _id: new mongoose.Types.ObjectId(acc1), accountName: "Rent", status: "active" },
      { _id: new mongoose.Types.ObjectId(acc2), accountName: "Bank", status: "active" },
    ]);

    const ok = await journalValidationService.validateJournalLines(
      companyId,
      workspaceId,
      [
        { accountId: { _id: acc1 }, debit: 500, credit: 0 },
        { accountId: acc2, debit: 0, credit: 500 },
      ],
      new Date("2026-12-19T10:00:00.000Z"),
      { session: mockSession }
    );

    expect(ok).toBe(true);
    expect(periodSpy).toHaveBeenCalledWith(
      companyId,
      workspaceId,
      expect.any(Date),
      { session: mockSession }
    );
    expect(accSpy).toHaveBeenCalledWith(
      [acc1, acc2],
      companyId,
      workspaceId,
      { session: mockSession }
    );
  });

  it("validateJournalLines rejects non-finite Infinity amounts", async () => {
    jest
      .spyOn(financialPeriodRepository, "assertPeriodOpen")
      .mockResolvedValue({ periodCode: "FY-2026-27", status: "OPEN" });

    await expect(
      journalValidationService.validateJournalLines(companyId, workspaceId, [
        { accountId: acc1, debit: Infinity, credit: 0 },
        { accountId: acc2, debit: 0, credit: Infinity },
      ])
    ).rejects.toThrow("finite numbers");
  });

  it("getPeriods runs sequentially when session is passed", async () => {
    const mockSession = { id: "s1" };
    const order = [];
    jest.spyOn(FinancialPeriod, "find").mockReturnValue({
      sort: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      session: jest.fn().mockImplementation(async () => {
        order.push("find");
        return [];
      }),
    });
    jest.spyOn(FinancialPeriod, "countDocuments").mockReturnValue({
      session: jest.fn().mockImplementation(async () => {
        order.push("count");
        return 0;
      }),
    });

    await financialPeriodRepository.getPeriods(workspaceId, companyId, {}, { session: mockSession });
    expect(order).toEqual(["find", "count"]);
  });

  it("findPeriodByDate does not swallow non-E11000 errors during auto-provision", async () => {
    jest.spyOn(FinancialPeriod, "findOne").mockReturnValue(mockSessionQuery(null));
    jest.spyOn(FinancialPeriod, "create").mockRejectedValue(new Error("DB connection lost"));

    await expect(
      financialPeriodRepository.findPeriodByDate(companyId, workspaceId, "2026-12-19", "YEAR")
    ).rejects.toThrow("DB connection lost");
  });
});

import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";
import JournalVoucher from "../../src/modules/finance/journal-vouchers/models/journalVoucher.model.js";
import journalVoucherRepository from "../../src/modules/finance/journal-vouchers/repositories/journalVoucher.repository.js";
import journalLineRepository from "../../src/modules/finance/journal-vouchers/repositories/journalLine.repository.js";
import journalPostingService from "../../src/modules/finance/journal-vouchers/services/journalPosting.service.js";
import journalReversalService from "../../src/modules/finance/journal-vouchers/services/journalReversal.service.js";
import journalCancellationService from "../../src/modules/finance/journal-vouchers/services/journalCancellation.service.js";
import financialPeriodRepository from "../../src/modules/finance/financial-periods/repositories/financialPeriod.repository.js";
import voucherNumberService from "../../src/modules/finance/journal-vouchers/services/voucherNumber.service.js";
import { VOUCHER_STATUS } from "../../src/modules/finance/journal-vouchers/constants/voucherStatus.constant.js";

describe("Journal Lifecycle Hardening (Task R3)", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();
  const voucherId = new mongoose.Types.ObjectId().toString();
  const acc1 = new mongoose.Types.ObjectId();
  const acc2 = new mongoose.Types.ObjectId();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("postJournalVoucher rejects REVERSED vouchers", async () => {
    jest
      .spyOn(journalVoucherRepository, "findVoucherByIdCompanyAndWorkspace")
      .mockResolvedValue({
        _id: voucherId,
        status: VOUCHER_STATUS.REVERSED,
      });

    await expect(
      journalPostingService.postJournalVoucher(voucherId, companyId, workspaceId, userId, {
        session: { id: "s1" },
      })
    ).rejects.toThrow("Reversed Journal Vouchers cannot be re-posted");
  });

  it("cancelJournalVoucher uses immutable compensating reversal for POSTED vouchers", async () => {
    const mockSession = { id: "s1" };
    const postedVoucher = {
      _id: new mongoose.Types.ObjectId(voucherId),
      voucherNumber: "PAY-2026-00001",
      voucherDate: new Date("2026-12-19T10:00:00.000Z"),
      status: VOUCHER_STATUS.POSTED,
      toSafeObject() {
        return { ...this, status: VOUCHER_STATUS.CANCELLED };
      },
    };
    const mockLine = {
      accountId: acc1,
      debit: 500,
      credit: 0,
      narration: "Rent",
      toSafeObject() {
        return { accountId: acc1, debit: 500, credit: 0 };
      },
    };

    jest
      .spyOn(journalVoucherRepository, "findVoucherByIdCompanyAndWorkspace")
      .mockResolvedValue(postedVoucher);
    jest.spyOn(financialPeriodRepository, "assertPeriodOpen").mockResolvedValue({ status: "OPEN" });
    jest.spyOn(journalLineRepository, "findLinesByVoucherId").mockResolvedValue([mockLine]);
    const revSpy = jest.spyOn(journalReversalService, "reverseJournalVoucher").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      voucherNumber: "JV-2026-00002",
      status: VOUCHER_STATUS.POSTED,
    });

    const result = await journalCancellationService.cancelJournalVoucher(
      voucherId,
      companyId,
      workspaceId,
      userId,
      { session: mockSession, reason: "Entered wrong account" }
    );

    expect(revSpy).toHaveBeenCalledWith(
      voucherId,
      companyId,
      workspaceId,
      userId,
      expect.objectContaining({
        session: mockSession,
        reason: "Entered wrong account",
        targetStatus: VOUCHER_STATUS.CANCELLED,
      })
    );
    expect(result.reversalVoucherNumber).toBe("JV-2026-00002");
  });

  it("reverseJournalVoucher returns fresh POSTED snapshot (not stale DRAFT) and supports outer session", async () => {
    const mockSession = { id: "s1" };
    const origId = new mongoose.Types.ObjectId(voucherId);
    const revId = new mongoose.Types.ObjectId();

    jest
      .spyOn(journalVoucherRepository, "findVoucherByIdCompanyAndWorkspace")
      .mockResolvedValue({
        _id: origId,
        voucherNumber: "EXP-2026-00001",
        totalDebit: 250,
        totalCredit: 250,
        status: VOUCHER_STATUS.POSTED,
      });
    jest.spyOn(JournalVoucher, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(null),
    });
    jest.spyOn(financialPeriodRepository, "assertPeriodOpen").mockResolvedValue({ status: "OPEN" });
    jest.spyOn(JournalVoucher, "findOneAndUpdate").mockResolvedValue({
      _id: origId,
      status: VOUCHER_STATUS.REVERSED,
    });
    jest.spyOn(journalLineRepository, "findLinesByVoucherId").mockResolvedValue([
      { accountId: { _id: acc1 }, debit: 250, credit: 0, narration: "Electricity" },
      { accountId: { _id: acc2 }, debit: 0, credit: 250, narration: "Counter Cash" },
    ]);
    jest.spyOn(voucherNumberService, "generateVoucherNumber").mockResolvedValue("JV-2026-00099");
    jest.spyOn(journalVoucherRepository, "createVoucher").mockResolvedValue({
      _id: revId,
      status: VOUCHER_STATUS.DRAFT,
      voucherNumber: "JV-2026-00099",
    });
    const createLinesSpy = jest.spyOn(journalLineRepository, "createLines").mockResolvedValue([
      { toSafeObject: () => ({ accountId: acc1, debit: 0, credit: 250 }) },
      { toSafeObject: () => ({ accountId: acc2, debit: 250, credit: 0 }) },
    ]);
    jest.spyOn(journalPostingService, "postJournalVoucher").mockResolvedValue({
      _id: revId,
      voucherNumber: "JV-2026-00099",
      status: VOUCHER_STATUS.POSTED,
      postedAt: new Date(),
    });

    const result = await journalReversalService.reverseJournalVoucher(
      voucherId,
      companyId,
      workspaceId,
      userId,
      { session: mockSession, reason: "Wrong amount" }
    );

    expect(result.status).toBe(VOUCHER_STATUS.POSTED);
    expect(result.postedAt).toBeDefined();
    expect(createLinesSpy.mock.calls[0][0][0].accountId).toEqual(acc1);
    expect(createLinesSpy.mock.calls[0][0][0].narration).toContain("Electricity");
  });
});

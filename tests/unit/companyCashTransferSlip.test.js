import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";
import Branch from "../../src/modules/organization/branches/models/branch.model.js";
import { BRANCH_STATUS } from "../../src/modules/organization/branches/constants/branch.constant.js";
import memberAccessService from "../../src/modules/core/access-control/services/memberAccess.service.js";
import accountRepository from "../../src/modules/finance/chart-of-accounts/repositories/account.repository.js";
import branchCashRepository from "../../src/modules/finance/treasury/cash-management/branch-cash/repositories/branchCash.repository.js";
import branchCashService from "../../src/modules/finance/treasury/cash-management/branch-cash/services/branchCash.service.js";
import CashTransaction from "../../src/modules/finance/treasury/cash-management/cash-transactions/models/cashTransaction.model.js";
import cashTransactionRepository from "../../src/modules/finance/treasury/cash-management/cash-transactions/repositories/cashTransaction.repository.js";
import companyCashRepository from "../../src/modules/finance/treasury/cash-management/company-cash/repositories/companyCash.repository.js";
import companyCashService from "../../src/modules/finance/treasury/cash-management/company-cash/services/companyCash.service.js";
import companyCashTransactionRepository from "../../src/modules/finance/treasury/cash-management/company-cash/repositories/companyCashTransaction.repository.js";
import journalVoucherService from "../../src/modules/finance/journal-vouchers/services/journalVoucher.service.js";
import journalCancellationService from "../../src/modules/finance/journal-vouchers/services/journalCancellation.service.js";
import CompanyCashTransferSlip from "../../src/modules/finance/treasury/company-cash-transfer-slips/models/companyCashTransferSlip.model.js";
import companyCashTransferSlipRepository from "../../src/modules/finance/treasury/company-cash-transfer-slips/repositories/companyCashTransferSlip.repository.js";
import companyCashTransferSlipService from "../../src/modules/finance/treasury/company-cash-transfer-slips/services/companyCashTransferSlip.service.js";
import { COMPANY_CASH_TRANSFER_STATUS } from "../../src/modules/finance/treasury/company-cash-transfer-slips/constants/companyCashTransferSlip.constant.js";

const makeSession = () => ({
  startTransaction: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(true),
  abortTransaction: jest.fn().mockResolvedValue(true),
  endSession: jest.fn(),
  inTransaction: jest.fn().mockReturnValue(true),
});

describe("CompanyCashTransferSlip (CCS) — Branch Frozen → Transit → Company Cash (Phase 2)", () => {
  const workspaceId = new mongoose.Types.ObjectId();
  const companyId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const branchAId = new mongoose.Types.ObjectId();
  const branchBId = new mongoose.Types.ObjectId();
  const branchCashLedgerId = new mongoose.Types.ObjectId();
  const companyCashLedgerId = new mongoose.Types.ObjectId();
  const transitLedgerId = new mongoose.Types.ObjectId();
  const slipId = new mongoose.Types.ObjectId();
  const dispatchJvId = new mongoose.Types.ObjectId();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("createSlip deducts from Branch Frozen reserve with zero shift gate and posts DR SYS-COMPANY-CASH-TRANSIT / CR BCASH", async () => {
    const session = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(session);
    jest.spyOn(memberAccessService, "hasBranchAccess").mockResolvedValue(true);
    jest.spyOn(Branch, "findOne").mockResolvedValue({
      _id: branchAId,
      name: "Branch A",
      status: BRANCH_STATUS.ACTIVE,
    });
    jest.spyOn(branchCashRepository, "findByBranchId").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      ledgerAccountId: branchCashLedgerId,
    });
    const deductSpy = jest.spyOn(branchCashService, "deductFromFrozen").mockResolvedValue({});
    const ledgerPushSpy = jest.spyOn(branchCashRepository, "pushFrozenLedgerEntry").mockResolvedValue({});
    jest.spyOn(accountRepository, "findAccountByCode").mockResolvedValue({
      _id: transitLedgerId,
      accountCode: "SYS-COMPANY-CASH-TRANSIT",
    });
    jest.spyOn(companyCashTransferSlipRepository, "getNextSlipNumber").mockResolvedValue("CCS-2026-00001");
    const jvSpy = jest
      .spyOn(journalVoucherService, "createJournalVoucher")
      .mockResolvedValue({ _id: dispatchJvId, voucherNumber: "CON-2026-00001" });
    jest.spyOn(companyCashTransferSlipRepository, "createSlip").mockResolvedValue({
      _id: slipId,
      slipNumber: "CCS-2026-00001",
    });
    jest.spyOn(cashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CT-2026-00001");
    const ctCreateSpy = jest.spyOn(CashTransaction, "create").mockResolvedValue([{ _id: new mongoose.Types.ObjectId() }]);
    jest.spyOn(CompanyCashTransferSlip, "updateOne").mockResolvedValue({});
    jest.spyOn(companyCashTransferSlipRepository, "findById").mockResolvedValue({
      _id: slipId,
      slipNumber: "CCS-2026-00001",
      status: COMPANY_CASH_TRANSFER_STATUS.PREPARED,
      toSafeObject: () => ({
        _id: slipId,
        slipNumber: "CCS-2026-00001",
        status: COMPANY_CASH_TRANSFER_STATUS.PREPARED,
        amount: 20000,
      }),
    });

    const slip = await companyCashTransferSlipService.createSlip(
      workspaceId,
      companyId.toString(),
      userId,
      {
        fromBranchId: branchAId.toString(),
        slipDate: "2026-12-27",
        amount: 20000,
        denominations: [{ denomination: 500, quantity: 40 }],
        carrierName: "Ramesh Runner",
      },
      { workLevel: "store", branchId: branchAId.toString(), userId },
    );

    expect(deductSpy).toHaveBeenCalledWith(
      branchAId.toString(),
      companyId.toString(),
      userId,
      20000,
      [{ denomination: 500, quantity: 40, subtotal: 20000 }],
      expect.anything(),
    );
    expect(ledgerPushSpy).toHaveBeenCalledWith(
      branchAId.toString(),
      companyId.toString(),
      expect.objectContaining({ action: "company_transfer_out", amount: 20000 }),
      expect.anything(),
    );
    expect(jvSpy).toHaveBeenCalledWith(
      workspaceId,
      companyId.toString(),
      userId,
      expect.objectContaining({
        voucherType: "CONTRA",
        lines: [
          expect.objectContaining({ accountId: transitLedgerId, debit: 20000 }),
          expect.objectContaining({ accountId: branchCashLedgerId, credit: 20000 }),
        ],
      }),
      expect.anything(),
    );
    expect(ctCreateSpy).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          cashPartition: "frozen",
          sourceType: "COMPANY_CASH_TRANSFER_SLIP",
          settlementStatus: "DIRECT",
          shiftId: null,
          businessDayId: null,
        }),
      ],
      expect.anything(),
    );
    expect(slip.status).toBe("PREPARED");
    expect(session.commitTransaction).toHaveBeenCalled();
  });

  it("enforces Store IDOR: blocks dispatching for another branch and blocks confirmReceipt/reject at Store level (403)", async () => {
    jest.spyOn(memberAccessService, "hasBranchAccess").mockResolvedValue(true);

    await expect(
      companyCashTransferSlipService.createSlip(
        workspaceId,
        companyId.toString(),
        userId,
        {
          fromBranchId: branchBId.toString(),
          slipDate: "2026-12-27",
          amount: 500,
          denominations: [{ denomination: 500, quantity: 1 }],
        },
        { workLevel: "store", branchId: branchAId.toString(), userId },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });

    await expect(
      companyCashTransferSlipService.confirmReceipt(
        slipId,
        workspaceId,
        companyId.toString(),
        userId,
        {},
        { workLevel: "store", branchId: branchAId.toString(), userId },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });

    await expect(
      companyCashTransferSlipService.rejectSlip(
        slipId,
        workspaceId,
        companyId.toString(),
        userId,
        { reason: "Mismatch" },
        { workLevel: "store", branchId: branchAId.toString(), userId },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("confirmReceipt adds exact notes to CompanyCash single pool, posts DR CCASH / CR SYS-COMPANY-CASH-TRANSIT, and blocks double-confirm (409)", async () => {
    const baseSlip = {
      _id: slipId,
      slipNumber: "CCS-2026-00001",
      fromBranchId: { _id: branchAId, name: "Branch A" },
      amount: 10000,
      denominations: [{ denomination: 500, quantity: 20, subtotal: 10000 }],
      status: COMPANY_CASH_TRANSFER_STATUS.PREPARED,
      toSafeObject: () => ({ _id: slipId, status: COMPANY_CASH_TRANSFER_STATUS.RECEIVED }),
    };

    const session = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(session);
    jest.spyOn(companyCashTransferSlipRepository, "findById").mockResolvedValue(baseSlip);
    const claimSpy = jest
      .spyOn(companyCashTransferSlipRepository, "claimPreparedSlip")
      .mockResolvedValue({ ...baseSlip, status: COMPANY_CASH_TRANSFER_STATUS.RECEIVED });
    jest.spyOn(companyCashService, "initializeCompanyCash").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      ledgerAccountId: companyCashLedgerId,
    });
    const addSpy = jest.spyOn(companyCashRepository, "addDenominations").mockResolvedValue({});
    jest.spyOn(accountRepository, "findAccountByCode").mockResolvedValue({
      _id: transitLedgerId,
      accountCode: "SYS-COMPANY-CASH-TRANSIT",
    });
    const jvSpy = jest
      .spyOn(journalVoucherService, "createJournalVoucher")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), voucherNumber: "CON-2026-00002" });
    jest.spyOn(companyCashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CCT-2026-00004");
    const cctSpy = jest
      .spyOn(companyCashTransactionRepository, "createTransaction")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId() });
    jest.spyOn(companyCashRepository, "pushCashLedgerEntry").mockResolvedValue({});
    jest.spyOn(CompanyCashTransferSlip, "updateOne").mockResolvedValue({});

    const confirmed = await companyCashTransferSlipService.confirmReceipt(
      slipId,
      workspaceId,
      companyId.toString(),
      userId,
      { receivedDenominations: [{ denomination: 500, quantity: 20 }] },
      { workLevel: "business", userId },
    );

    expect(claimSpy).toHaveBeenCalled();
    expect(addSpy).toHaveBeenCalledWith(
      companyId.toString(),
      [{ denomination: 500, quantity: 20, subtotal: 10000 }],
      userId,
      expect.anything(),
    );
    expect(jvSpy).toHaveBeenCalledWith(
      workspaceId,
      companyId.toString(),
      userId,
      expect.objectContaining({
        voucherType: "CONTRA",
        lines: [
          expect.objectContaining({ accountId: companyCashLedgerId, debit: 10000 }),
          expect.objectContaining({ accountId: transitLedgerId, credit: 10000 }),
        ],
      }),
      expect.anything(),
    );
    expect(cctSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: "CREDIT",
        sourceType: "BRANCH_TRANSFER_IN",
        amount: 10000,
      }),
      expect.anything(),
    );
    expect(confirmed.status).toBe("RECEIVED");

    // Double-confirm race -> claimPreparedSlip returns null -> 409
    const raceSession = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(raceSession);
    jest.spyOn(companyCashTransferSlipRepository, "claimPreparedSlip").mockResolvedValue(null);
    await expect(
      companyCashTransferSlipService.confirmReceipt(
        slipId,
        workspaceId,
        companyId.toString(),
        userId,
        {},
        { workLevel: "business", userId },
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(raceSession.abortTransaction).toHaveBeenCalled();
  });

  it("confirmReceipt rejects note mismatch (400) guiding user to Reject/Return", async () => {
    const session = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(session);
    jest.spyOn(companyCashTransferSlipRepository, "findById").mockResolvedValue({
      _id: slipId,
      amount: 1000,
      denominations: [{ denomination: 500, quantity: 2, subtotal: 1000 }],
      status: COMPANY_CASH_TRANSFER_STATUS.PREPARED,
    });

    await expect(
      companyCashTransferSlipService.confirmReceipt(
        slipId,
        workspaceId,
        companyId.toString(),
        userId,
        { receivedDenominations: [{ denomination: 200, quantity: 5 }] },
        { workLevel: "business", userId },
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(session.abortTransaction).toHaveBeenCalled();
  });

  it("rejectSlip restores exact notes to fromBranch Frozen reserve and cancels dispatch JV inside session; blocks RECEIVED slips", async () => {
    const session = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(session);
    jest.spyOn(companyCashTransferSlipRepository, "findById").mockResolvedValue({
      _id: slipId,
      slipNumber: "CCS-2026-00001",
      fromBranchId: { _id: branchAId, name: "Branch A" },
      amount: 5000,
      denominations: [{ denomination: 500, quantity: 10, subtotal: 5000 }],
      dispatchJournalVoucherId: dispatchJvId,
      status: COMPANY_CASH_TRANSFER_STATUS.PREPARED,
      toSafeObject: () => ({ _id: slipId, status: COMPANY_CASH_TRANSFER_STATUS.REJECTED }),
    });
    jest.spyOn(companyCashTransferSlipRepository, "claimPreparedSlip").mockResolvedValue({
      _id: slipId,
      status: COMPANY_CASH_TRANSFER_STATUS.REJECTED,
    });
    const cancelJvSpy = jest
      .spyOn(journalCancellationService, "cancelJournalVoucher")
      .mockResolvedValue({ reversalVoucherId: new mongoose.Types.ObjectId() });
    const restoreSpy = jest.spyOn(branchCashRepository, "addFrozenDenominations").mockResolvedValue({});
    const pushSpy = jest.spyOn(branchCashRepository, "pushFrozenLedgerEntry").mockResolvedValue({});
    jest.spyOn(branchCashRepository, "findByBranchId").mockResolvedValue({
      ledgerAccountId: branchCashLedgerId,
    });
    jest.spyOn(accountRepository, "findAccountByCode").mockResolvedValue({
      _id: transitLedgerId,
    });
    jest.spyOn(cashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CT-2026-00002");
    jest.spyOn(CashTransaction, "create").mockResolvedValue([{ _id: new mongoose.Types.ObjectId() }]);
    jest.spyOn(CompanyCashTransferSlip, "updateOne").mockResolvedValue({});

    await companyCashTransferSlipService.rejectSlip(
      slipId,
      workspaceId,
      companyId.toString(),
      userId,
      { reason: "Short by 1 note" },
      { workLevel: "business", userId },
    );

    expect(cancelJvSpy).toHaveBeenCalledWith(
      dispatchJvId,
      companyId.toString(),
      workspaceId,
      userId,
      expect.objectContaining({ session }),
    );
    expect(restoreSpy).toHaveBeenCalledWith(
      branchAId,
      companyId.toString(),
      [{ denomination: 500, quantity: 10, subtotal: 5000 }],
      userId,
      expect.objectContaining({ session }),
    );
    expect(pushSpy).toHaveBeenCalledWith(
      branchAId,
      companyId.toString(),
      expect.objectContaining({ action: "company_transfer_rejected" }),
      expect.objectContaining({ session }),
    );
    expect(session.commitTransaction).toHaveBeenCalled();

    // Rejecting RECEIVED slip must fail with 400
    const receivedSession = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(receivedSession);
    jest.spyOn(companyCashTransferSlipRepository, "findById").mockResolvedValue({
      _id: slipId,
      status: COMPANY_CASH_TRANSFER_STATUS.RECEIVED,
    });
    await expect(
      companyCashTransferSlipService.rejectSlip(
        slipId,
        workspaceId,
        companyId.toString(),
        userId,
        { reason: "Too late" },
        { workLevel: "business", userId },
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

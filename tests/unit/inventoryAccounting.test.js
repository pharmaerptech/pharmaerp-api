import mongoose from "mongoose";
import { jest, describe, it, expect, afterEach } from "@jest/globals";

import journalPostingService from "../../src/modules/finance/journal-vouchers/services/journalPosting.service.js";
import journalCancellationService from "../../src/modules/finance/journal-vouchers/services/journalCancellation.service.js";
import journalReversalService from "../../src/modules/finance/journal-vouchers/services/journalReversal.service.js";
import journalVoucherRepository from "../../src/modules/finance/journal-vouchers/repositories/journalVoucher.repository.js";
import journalLineRepository from "../../src/modules/finance/journal-vouchers/repositories/journalLine.repository.js";
import accountBalanceRepository from "../../src/modules/finance/account-balances/repositories/accountBalance.repository.js";
import ledgerService from "../../src/modules/finance/ledger/services/ledger.service.js";
import { VOUCHER_STATUS } from "../../src/modules/finance/journal-vouchers/constants/voucherStatus.constant.js";

import JournalVoucher from "../../src/modules/finance/journal-vouchers/models/journalVoucher.model.js";
import JournalLine from "../../src/modules/finance/journal-vouchers/models/journalLine.model.js";
import Ledger from "../../src/modules/finance/ledger/models/ledger.model.js";
import GstLedger from "../../src/modules/finance/gst-ledger/models/gstLedger.model.js";
import CashTransaction from "../../src/modules/finance/treasury/cash-management/cash-transactions/models/cashTransaction.model.js";
import BankTransaction from "../../src/modules/finance/treasury/bank-management/bank-transactions/models/bankTransaction.model.js";
import FinancialPeriod from "../../src/modules/finance/financial-periods/models/financialPeriod.model.js";

import invoiceService from "../../src/modules/sales/invoices/services/invoice.service.js";
import purchaseReturnService from "../../src/modules/catalog/purchase-returns/services/purchaseReturn.service.js";
import purchaseReturnRepository from "../../src/modules/catalog/purchase-returns/repositories/purchaseReturn.repository.js";
import gstLedgerRepository from "../../src/modules/finance/gst-ledger/repositories/gstLedger.repository.js";

describe("Task 1: Core Journal Reversal & Session Safety", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();
  const voucherId = new mongoose.Types.ObjectId().toString();
  const accountA = new mongoose.Types.ObjectId().toString();
  const accountB = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("reverseJournalVoucherBalances forwards { session } to accountBalanceRepository.accumulateBalance", async () => {
    const fakeSession = { id: "outer-session" };
    const voucherDate = new Date("2026-12-04T00:00:00Z");

    jest.spyOn(ledgerService, "deleteLedgerEntriesByVoucherId").mockResolvedValue({ deletedCount: 2 });
    const accSpy = jest.spyOn(accountBalanceRepository, "accumulateBalance").mockResolvedValue({});
    const recalcSpy = jest.spyOn(ledgerService, "recalculateLedger").mockResolvedValue({ success: true });

    await journalPostingService.reverseJournalVoucherBalances(
      { _id: voucherId, voucherDate },
      [
        { accountId: accountA, debit: 500, credit: 0 },
        { accountId: accountB, debit: 0, credit: 500 },
      ],
      companyId,
      workspaceId,
      { session: fakeSession }
    );

    expect(accSpy).toHaveBeenCalledTimes(2);
    expect(accSpy).toHaveBeenNthCalledWith(
      1,
      accountA,
      companyId,
      workspaceId,
      -500,
      0,
      null,
      { session: fakeSession }
    );
    expect(accSpy).toHaveBeenNthCalledWith(
      2,
      accountB,
      companyId,
      workspaceId,
      0,
      -500,
      null,
      { session: fakeSession }
    );
    expect(recalcSpy).toHaveBeenCalledTimes(2);
  });

  it("cancelJournalVoucher reuses caller options.session and posts an immutable compensating reversal entry", async () => {
    const fakeSession = { id: "caller-session" };
    const startSessionSpy = jest.spyOn(mongoose, "startSession");

    const voucherDoc = {
      _id: voucherId,
      status: VOUCHER_STATUS.POSTED,
      voucherDate: new Date("2026-12-04T00:00:00Z"),
      toSafeObject() {
        return { _id: this._id, status: this.status };
      },
    };
    const cancelledDoc = {
      _id: voucherId,
      status: VOUCHER_STATUS.CANCELLED,
      toSafeObject() {
        return { _id: this._id, status: this.status };
      },
    };

    jest
      .spyOn(FinancialPeriod, "findOne")
      .mockReturnValueOnce({
        session: jest.fn().mockResolvedValue(null),
      })
      .mockReturnValueOnce({
        session: jest.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(),
          periodCode: "FY-2026-27",
          status: "OPEN",
        }),
      });
    jest
      .spyOn(journalVoucherRepository, "findVoucherByIdCompanyAndWorkspace")
      .mockResolvedValueOnce(voucherDoc)
      .mockResolvedValueOnce(cancelledDoc);
    jest.spyOn(journalLineRepository, "findLinesByVoucherId").mockResolvedValue([
      {
        accountId: accountA,
        debit: 250,
        credit: 0,
        toSafeObject: () => ({ accountId: accountA, debit: 250, credit: 0 }),
      },
      {
        accountId: accountB,
        debit: 0,
        credit: 250,
        toSafeObject: () => ({ accountId: accountB, debit: 0, credit: 250 }),
      },
    ]);
    const revSpy = jest
      .spyOn(journalReversalService, "reverseJournalVoucher")
      .mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        voucherNumber: "REV-2026-00001",
      });

    const result = await journalCancellationService.cancelJournalVoucher(
      voucherId,
      companyId,
      workspaceId,
      userId,
      { session: fakeSession, reason: "Test cancel" }
    );

    expect(startSessionSpy).not.toHaveBeenCalled();
    expect(revSpy).toHaveBeenCalledWith(
      voucherId,
      companyId,
      workspaceId,
      userId,
      expect.objectContaining({
        session: fakeSession,
        reason: "Test cancel",
        targetStatus: VOUCHER_STATUS.CANCELLED,
      })
    );
    expect(result.status).toBe(VOUCHER_STATUS.CANCELLED);
    expect(result.reversalVoucherNumber).toBe("REV-2026-00001");
  });

  it("cleanInvoiceAccountingEntries reverses AccountBalance and Ledger before soft-cancelling/deleting vouchers", async () => {
    const fakeSession = { id: "inv-session" };
    const invoiceId = new mongoose.Types.ObjectId().toString();
    const jvDoc = {
      _id: voucherId,
      workspaceId,
      companyId,
      status: VOUCHER_STATUS.POSTED,
      voucherDate: new Date("2026-12-04T00:00:00Z"),
    };
    const jvLines = [
      { accountId: accountA, debit: 800, credit: 0 },
      { accountId: accountB, debit: 0, credit: 800 },
    ];

    jest.spyOn(GstLedger, "deleteMany").mockResolvedValue({});
    jest.spyOn(CashTransaction, "find").mockReturnValue({ session: jest.fn().mockResolvedValue([]) });
    jest.spyOn(CashTransaction, "updateMany").mockResolvedValue({});
    jest.spyOn(BankTransaction, "find").mockReturnValue({ session: jest.fn().mockResolvedValue([]) });
    jest.spyOn(BankTransaction, "deleteMany").mockResolvedValue({});
    jest.spyOn(JournalVoucher, "find").mockReturnValue({ session: jest.fn().mockResolvedValue([jvDoc]) });
    jest.spyOn(JournalLine, "find").mockReturnValue({ session: jest.fn().mockResolvedValue(jvLines) });
    jest.spyOn(JournalLine, "deleteMany").mockResolvedValue({});
    jest.spyOn(JournalVoucher, "deleteMany").mockResolvedValue({});
    jest.spyOn(Ledger, "deleteMany").mockResolvedValue({});

    const revSpy = jest
      .spyOn(journalPostingService, "reverseJournalVoucherBalances")
      .mockResolvedValue();

    expect(typeof invoiceService.cleanInvoiceAccountingEntries).toBe("function");

    await invoiceService.cleanInvoiceAccountingEntries(
      invoiceId,
      "MB-2627-0001",
      companyId,
      userId,
      fakeSession
    );

    expect(revSpy).toHaveBeenCalledTimes(1);
    expect(revSpy).toHaveBeenCalledWith(
      jvDoc,
      jvLines,
      companyId,
      workspaceId,
      { session: fakeSession }
    );
  });

  it("cancelPurchaseReturn reverses linked journalVoucherId when cancelling a return", async () => {
    const returnId = new mongoose.Types.ObjectId().toString();
    const mockSession = {
      startTransaction: jest.fn(),
      commitTransaction: jest.fn().mockResolvedValue(),
      abortTransaction: jest.fn().mockResolvedValue(),
      endSession: jest.fn(),
    };
    jest.spyOn(mongoose, "startSession").mockResolvedValue(mockSession);

    jest.spyOn(purchaseReturnRepository, "findPurchaseReturnById").mockResolvedValue({
      _id: returnId,
      branchId: new mongoose.Types.ObjectId().toString(),
      status: "CONFIRMED",
      journalVoucherId: voucherId,
      items: [],
      remarks: "",
    });
    jest.spyOn(purchaseReturnRepository, "updatePurchaseReturn").mockResolvedValue({});
    jest.spyOn(gstLedgerRepository, "deleteGstLedgerEntriesByVoucherId").mockResolvedValue({});

    const cancelJvSpy = jest
      .spyOn(journalCancellationService, "cancelJournalVoucher")
      .mockResolvedValue({ status: VOUCHER_STATUS.CANCELLED });

    await purchaseReturnService.cancelPurchaseReturn(
      returnId,
      companyId,
      workspaceId,
      userId,
      "Damaged error"
    );

    expect(cancelJvSpy).toHaveBeenCalledWith(
      voucherId,
      companyId,
      workspaceId,
      userId,
      expect.any(Object)
    );
  });
});

import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";
import BankTransaction from "../../src/modules/finance/treasury/bank-management/bank-transactions/models/bankTransaction.model.js";
import bankTransactionService from "../../src/modules/finance/treasury/bank-management/bank-transactions/services/bankTransaction.service.js";
import bankTransactionRepository from "../../src/modules/finance/treasury/bank-management/bank-transactions/repositories/bankTransaction.repository.js";
import journalCancellationService from "../../src/modules/finance/journal-vouchers/services/journalCancellation.service.js";
import FundTransfer from "../../src/modules/finance/treasury/fund-transfers/models/fundTransfer.model.js";
import fundTransferService from "../../src/modules/finance/treasury/fund-transfers/services/fundTransfer.service.js";
import branchCashRepository from "../../src/modules/finance/treasury/cash-management/branch-cash/repositories/branchCash.repository.js";
import BankDepositSlip from "../../src/modules/finance/treasury/bank-deposit-slips/models/bankDepositSlip.model.js";
import bankDepositSlipService from "../../src/modules/finance/treasury/bank-deposit-slips/services/bankDepositSlip.service.js";
import BankAccount from "../../src/modules/finance/treasury/bank-management/bank-accounts/models/bankAccount.model.js";

const makeSession = () => ({
  startTransaction: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(true),
  abortTransaction: jest.fn().mockResolvedValue(true),
  endSession: jest.fn(),
  inTransaction: jest.fn().mockReturnValue(true),
});

describe("Treasury Atomicity, Reversals & Tenant Isolation (Task R5)", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("cancelBankTransaction cancels JV inside the SAME transaction and blocks direct UPI_SETTLEMENT cancel", async () => {
    const fakeSession = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);

    const btId = new mongoose.Types.ObjectId();
    const jvId = new mongoose.Types.ObjectId();

    jest.spyOn(BankTransaction, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: btId,
        status: "POSTED",
        category: "UPI_SETTLEMENT",
        journalVoucherId: jvId,
      }),
    });

    await expect(
      bankTransactionService.cancelBankTransaction(btId, companyId, workspaceId, userId, { reason: "x" })
    ).rejects.toThrow(/UPI settlement/i);

    jest.spyOn(BankTransaction, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: btId,
        status: "PENDING_SHIFT_CLOSE",
        category: "DIRECT_EXPENSE",
        journalVoucherId: jvId,
      }),
    });
    const cancelJvSpy = jest.spyOn(journalCancellationService, "cancelJournalVoucher").mockResolvedValue({});
    jest.spyOn(BankTransaction, "updateOne").mockResolvedValue({ modifiedCount: 1 });
    jest
      .spyOn(bankTransactionRepository, "findBankTransactionByIdCompanyAndWorkspace")
      .mockResolvedValue({ toSafeObject: () => ({ _id: btId, status: "CANCELLED" }) });

    await bankTransactionService.cancelBankTransaction(btId, companyId, workspaceId, userId, { reason: "Void" });

    expect(fakeSession.commitTransaction).toHaveBeenCalledTimes(1);
    expect(cancelJvSpy).toHaveBeenCalledWith(
      jvId,
      companyId,
      workspaceId,
      userId,
      expect.objectContaining({ session: fakeSession })
    );
  });

  it("cancelFundTransfer passes { session } to JV cancel and reverses BANK_TO_CASH denominations", async () => {
    const fakeSession = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);

    const ftId = new mongoose.Types.ObjectId();
    const branchId = new mongoose.Types.ObjectId();
    const jvId = new mongoose.Types.ObjectId();
    const denoms = [{ denomination: 500, quantity: 2, subtotal: 1000 }];

    jest.spyOn(FundTransfer, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: ftId,
        branchId,
        toAccountType: "CASH",
        fromAccountType: "BANK",
        toDenominations: denoms,
        journalVoucherId: jvId,
        status: "POSTED",
        save: jest.fn().mockResolvedValue(true),
      }),
    });
    const valSpy = jest.spyOn(branchCashRepository, "validateSufficientRunningDenominations").mockResolvedValue(true);
    const subSpy = jest.spyOn(branchCashRepository, "subtractRunningDenominations").mockResolvedValue({});
    const cancelJvSpy = jest.spyOn(journalCancellationService, "cancelJournalVoucher").mockResolvedValue({});
    jest.spyOn(FundTransfer, "findOne").mockReturnValueOnce({
      session: jest.fn().mockResolvedValue({
        _id: ftId,
        branchId,
        toAccountType: "CASH",
        fromAccountType: "BANK",
        toDenominations: denoms,
        journalVoucherId: jvId,
        status: "POSTED",
        save: jest.fn().mockResolvedValue(true),
      }),
    }).mockReturnValueOnce({
      populate: jest.fn().mockReturnThis(),
      session: jest.fn().mockResolvedValue({
        toSafeObject: () => ({ _id: ftId, status: "CANCELLED" }),
      }),
    });

    await fundTransferService.cancelFundTransfer(ftId, companyId, workspaceId, userId, { reason: "Oops" });

    expect(valSpy).toHaveBeenCalledWith(branchId, companyId, denoms, { session: fakeSession });
    expect(subSpy).toHaveBeenCalledWith(branchId, companyId, denoms, userId, { session: fakeSession });
    expect(cancelJvSpy).toHaveBeenCalledWith(
      jvId,
      companyId,
      workspaceId,
      userId,
      expect.objectContaining({ session: fakeSession })
    );
  });

  it("withdrawFromBankDepositSlip rejects notes not present in the deposit bag", async () => {
    const fakeSession = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);

    jest.spyOn(BankDepositSlip, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        slipNumber: "BDS-001",
        status: "PREPARED",
        amount: 1000,
        denominations: [{ denomination: 500, quantity: 2, subtotal: 1000 }],
        withdrawals: [],
      }),
    });

    await expect(
      bankDepositSlipService.withdrawFromBankDepositSlip(workspaceId, companyId, userId, {
        slipId: new mongoose.Types.ObjectId(),
        amount: 200,
        denominations: [{ denomination: 200, quantity: 1 }],
      })
    ).rejects.toThrow(/Insufficient ₹200 notes in deposit bag/i);
  });

  it("confirmDeposit scopes BankAccount lookup to companyId & workspaceId and rejects fully withdrawn slip", async () => {
    const fakeSession = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);

    jest.spyOn(BankDepositSlip, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        status: "PREPARED",
        amount: 1000,
        withdrawals: [{ amount: 1000 }],
      }),
    });

    await expect(
      bankDepositSlipService.confirmDeposit(
        new mongoose.Types.ObjectId(),
        companyId,
        workspaceId,
        userId,
        {}
      )
    ).rejects.toThrow(/entire slip balance/i);

    jest.spyOn(BankDepositSlip, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        status: "PREPARED",
        amount: 1000,
        toBankAccountId: new mongoose.Types.ObjectId(),
        withdrawals: [{ amount: 300 }],
      }),
    });
    const bankSpy = jest.spyOn(BankAccount, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(null),
    });

    await expect(
      bankDepositSlipService.confirmDeposit(
        new mongoose.Types.ObjectId(),
        companyId,
        workspaceId,
        userId,
        {}
      )
    ).rejects.toThrow(/Bank account not found/i);

    expect(bankSpy).toHaveBeenCalledWith(
      expect.objectContaining({ companyId, workspaceId })
    );
  });
});

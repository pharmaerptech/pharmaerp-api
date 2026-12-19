import mongoose from "mongoose";
import ApiError from "../../../../utils/ApiError.js";
import JournalVoucher from "../models/journalVoucher.model.js";
import journalVoucherRepository from "../repositories/journalVoucher.repository.js";
import journalLineRepository from "../repositories/journalLine.repository.js";
import financialPeriodRepository from "../../financial-periods/repositories/financialPeriod.repository.js";
import voucherNumberService from "./voucherNumber.service.js";
import journalPostingService from "./journalPosting.service.js";
import { VOUCHER_STATUS } from "../constants/voucherStatus.constant.js";
import { VOUCHER_TYPE } from "../constants/voucherType.constant.js";

const extractAccountId = (raw) => {
  const id = raw && typeof raw === "object" && raw._id ? raw._id : raw;
  return id ? id._id || id : raw;
};

const reverseJournalVoucher = async (
  voucherId,
  companyId,
  workspaceId,
  userId,
  options = {}
) => {
  const providedSession = options.session;
  const session = providedSession || (await mongoose.startSession());
  if (!providedSession) {
    session.startTransaction();
  }

  try {
    const originalVoucher =
      await journalVoucherRepository.findVoucherByIdCompanyAndWorkspace(
        voucherId,
        companyId,
        workspaceId,
        { session }
      );

    if (!originalVoucher) {
      throw new ApiError(404, "Original Journal Voucher not found");
    }

    if (originalVoucher.status !== VOUCHER_STATUS.POSTED) {
      throw new ApiError(400, "Only posted journal vouchers can be reversed");
    }

    const existingReversal = await JournalVoucher.findOne({
      companyId,
      workspaceId,
      reversedFromVoucherId: originalVoucher._id,
    }).session(session);

    if (existingReversal) {
      throw new ApiError(409, "A reversal voucher already exists for this journal voucher");
    }

    const reversalDate = options.voucherDate ? new Date(options.voucherDate) : new Date();
    const reason = String(options.reason || "Adjustment").trim() || "Adjustment";
    const targetOriginalStatus = options.targetStatus || VOUCHER_STATUS.REVERSED;

    // Validate reversal period is open before creating entries
    await financialPeriodRepository.assertPeriodOpen(companyId, workspaceId, reversalDate, {
      session,
    });

    // Atomically claim POSTED -> REVERSED (or CANCELLED when called from journalCancellationService)
    const claimedOriginal = await JournalVoucher.findOneAndUpdate(
      {
        _id: originalVoucher._id,
        companyId,
        workspaceId,
        status: VOUCHER_STATUS.POSTED,
      },
      {
        $set: {
          status: targetOriginalStatus,
          ...(targetOriginalStatus === VOUCHER_STATUS.CANCELLED
            ? {
                cancelledAt: new Date(),
                cancelledBy: userId,
                cancellationReason: reason,
              }
            : {}),
        },
      },
      { session, new: true }
    );

    if (!claimedOriginal) {
      throw new ApiError(409, "Original Journal Voucher was already reversed or cancelled");
    }

    const originalLines = await journalLineRepository.findLinesByVoucherId(voucherId, {
      session,
    });

    if (!originalLines || originalLines.length < 2) {
      throw new ApiError(400, "Original voucher lines not found or invalid");
    }

    // 1. Generate unique voucher number for reversal
    const voucherNumber = await voucherNumberService.generateVoucherNumber(
      companyId,
      workspaceId,
      VOUCHER_TYPE.JOURNAL,
      { session }
    );

    // 2. Create Reversal Voucher Header
    const reversalPayload = {
      workspaceId,
      companyId,
      voucherNumber,
      voucherDate: reversalDate,
      voucherType: VOUCHER_TYPE.JOURNAL,
      referenceNumber: `REV-${originalVoucher.voucherNumber}`,
      reversedFromVoucherId: originalVoucher._id,
      narration: `Reversal entry for voucher ${originalVoucher.voucherNumber}. Reason: ${reason}.`,
      totalDebit: originalVoucher.totalDebit,
      totalCredit: originalVoucher.totalCredit,
      status: VOUCHER_STATUS.DRAFT,
      createdBy: userId,
    };

    const reversalVoucher = await journalVoucherRepository.createVoucher(reversalPayload, {
      session,
    });

    // 3. Reverse lines: swap debits and credits, extract raw ObjectId & preserve original narration
    const reversalLinesPayload = originalLines.map((line) => ({
      workspaceId,
      companyId,
      voucherId: reversalVoucher._id,
      accountId: extractAccountId(line.accountId),
      debit: line.credit,
      credit: line.debit,
      narration: `Reversal of ${originalVoucher.voucherNumber}${
        line.narration ? `: ${line.narration}` : ""
      }`,
    }));

    const createdLines = await journalLineRepository.createLines(reversalLinesPayload, {
      session,
    });

    // 4. Post the reversal voucher and capture fresh POSTED snapshot (fixes stale DRAFT return bug!)
    const postedReversal = await journalPostingService.postJournalVoucher(
      reversalVoucher._id,
      companyId,
      workspaceId,
      userId,
      {
        session,
        preLoadedVoucher: reversalVoucher,
        preLoadedLines: createdLines,
      }
    );

    if (!providedSession) {
      await session.commitTransaction();
    }

    return {
      ...postedReversal,
      lines: createdLines.map((l) => l.toSafeObject()),
    };
  } catch (error) {
    if (!providedSession && (typeof session.inTransaction === "function" ? session.inTransaction() : true)) {
      await session.abortTransaction();
    }
    throw error;
  } finally {
    if (!providedSession) {
      session.endSession();
    }
  }
};

export default {
  reverseJournalVoucher,
};

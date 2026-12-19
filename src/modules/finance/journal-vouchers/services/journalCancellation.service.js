import mongoose from "mongoose";
import ApiError from "../../../../utils/ApiError.js";
import JournalVoucher from "../models/journalVoucher.model.js";
import journalVoucherRepository from "../repositories/journalVoucher.repository.js";
import journalLineRepository from "../repositories/journalLine.repository.js";
import journalReversalService from "./journalReversal.service.js";
import financialPeriodRepository from "../../financial-periods/repositories/financialPeriod.repository.js";
import { VOUCHER_STATUS } from "../constants/voucherStatus.constant.js";

/**
 * Cancels a journal voucher with strict period lock checks, atomic status claim, and audit fields.
 * For POSTED vouchers, posts an immutable compensating reversal entry (preserving original Ledger rows).
 */
const cancelJournalVoucher = async (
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
    const voucher = await journalVoucherRepository.findVoucherByIdCompanyAndWorkspace(
      voucherId,
      companyId,
      workspaceId,
      { session }
    );

    if (!voucher) {
      throw new ApiError(404, "Journal Voucher not found");
    }

    if (
      voucher.status === VOUCHER_STATUS.CANCELLED ||
      voucher.status === VOUCHER_STATUS.REVERSED
    ) {
      throw new ApiError(400, "Voucher is already cancelled or reversed");
    }

    const reason = String(options.reason || "Cancelled").trim() || "Cancelled";

    // Enforce period lock check on original voucher date before cancelling
    await financialPeriodRepository.assertPeriodOpen(
      companyId,
      workspaceId,
      voucher.voucherDate || new Date(),
      { session }
    );

    const lines = await journalLineRepository.findLinesByVoucherId(voucherId, {
      session,
    });

    let reversalVoucher = null;
    let updatedVoucher = null;

    if (voucher.status === VOUCHER_STATUS.POSTED) {
      // Immutable compensating reversal entry — original Ledger rows remain intact for full audit trail
      reversalVoucher = await journalReversalService.reverseJournalVoucher(
        voucherId,
        companyId,
        workspaceId,
        userId,
        {
          session,
          reason,
          voucherDate: options.reversalDate || new Date(),
          targetStatus: VOUCHER_STATUS.CANCELLED,
        }
      );

      updatedVoucher = await journalVoucherRepository.findVoucherByIdCompanyAndWorkspace(
        voucherId,
        companyId,
        workspaceId,
        { session }
      );
    } else {
      // Atomically claim non-posted voucher -> CANCELLED
      updatedVoucher = await JournalVoucher.findOneAndUpdate(
        {
          _id: voucher._id,
          companyId,
          workspaceId,
          status: {
            $nin: [
              VOUCHER_STATUS.POSTED,
              VOUCHER_STATUS.CANCELLED,
              VOUCHER_STATUS.REVERSED,
            ],
          },
        },
        {
          $set: {
            status: VOUCHER_STATUS.CANCELLED,
            cancelledAt: new Date(),
            cancelledBy: userId,
            cancellationReason: reason,
          },
        },
        { session, new: true }
      );

      if (!updatedVoucher) {
        throw new ApiError(409, "Voucher status changed concurrently and could not be cancelled");
      }
    }

    if (!providedSession) {
      await session.commitTransaction();
    }

    const voucherObj = updatedVoucher.toSafeObject();
    voucherObj.lines = lines.map((l) => l.toSafeObject());
    if (reversalVoucher) {
      voucherObj.reversalVoucherId = reversalVoucher._id;
      voucherObj.reversalVoucherNumber = reversalVoucher.voucherNumber;
    }
    return voucherObj;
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
  cancelJournalVoucher,
};

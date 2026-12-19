import mongoose from "mongoose";
import ApiError from "../../../../../../utils/ApiError.js";
import cashTransactionRepository from "../repositories/cashTransaction.repository.js";
import {
  CASH_TRANSACTION_DIRECTION,
  CASH_TRANSACTION_STATUS,
  CASH_SETTLEMENT_STATUS,
  CASH_SOURCE_TYPE,
  PARENT_OWNED_CASH_SOURCE_TYPES,
} from "../constants/cashTransaction.constant.js";

import BranchCash from "../../branch-cash/models/branchCash.model.js";
import branchCashRepository from "../../branch-cash/repositories/branchCash.repository.js";
import { validateDenominationArray } from "../../branch-cash/utils/denomination.util.js";
import Account from "../../../../chart-of-accounts/models/account.model.js";
import journalVoucherRepository from "../../../../journal-vouchers/repositories/journalVoucher.repository.js";
import journalLineRepository from "../../../../journal-vouchers/repositories/journalLine.repository.js";
import journalPostingService from "../../../../journal-vouchers/services/journalPosting.service.js";
import journalCancellationService from "../../../../journal-vouchers/services/journalCancellation.service.js";
import { VOUCHER_TYPE } from "../../../../journal-vouchers/constants/voucherType.constant.js";
import voucherNumberService from "../../../../journal-vouchers/services/voucherNumber.service.js";
import BusinessDay from "../../../../../operations/business-days/businessDay.model.js";
import { Shift } from "../../../../../operations/shifts/shift.model.js";
import {
  isBusinessDayForTodayIST,
  isShiftForTodayIST,
} from "../../../../../operations/shared/sessionDate.js";

import findOrCreateSystemAccount, {
  getCounterCashClearingAccount,
} from "../../../shared/findOrCreateSystemAccount.js";

// ---------------------------------------------------------------------------
// CREATE CASH TRANSACTION
// ---------------------------------------------------------------------------
const createCashTransaction = async (workspaceId, companyId, userId, payload, options = {}) => {
  const {
    transactionDate,
    transactionType,
    direction,
    amount,
    referenceNumber,
    narration,
    counterpartyAccountId,
    denominations,
    branchId,
    partition = "running",
    sourceType = CASH_SOURCE_TYPE.DIRECT_CASH,
    sourceId = null,
    voucherType = VOUCHER_TYPE.JOURNAL,
  } = payload;

  const numericAmount = Math.round((Number(amount) || 0) * 100) / 100;
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw new ApiError(400, "Cash transaction amount must be greater than zero");
  }

  const providedSession = options.session;
  const session = providedSession || (await mongoose.startSession());

  if (!providedSession) {
    session.startTransaction();
  }

  try {
    // 1. Verify BranchCash exists
    const branchCash =
      payload.preLoadedBranchCash ||
      (await BranchCash.findOne({
        branchId,
        companyId,
        workspaceId,
        isActive: true,
      }).session(session));

    if (!branchCash) {
      throw new ApiError(400, "Branch Cash not found or inactive");
    }

    const isDirectBranchCash = payload.postDirectlyToBranchCash === true;
    let cashLedgerAccountId = branchCash.ledgerAccountId;
    let settlementStatus = CASH_SETTLEMENT_STATUS.DIRECT;

    if (!isDirectBranchCash) {
      const counterCashAccount = await getCounterCashClearingAccount(
        workspaceId,
        companyId,
        userId,
        session
      );
      cashLedgerAccountId = counterCashAccount._id;
      settlementStatus = CASH_SETTLEMENT_STATUS.PENDING_DAY_CLOSE;
    }

    let resolvedShiftId = payload.shiftId || null;
    let resolvedBusinessDayId = payload.businessDayId || null;

    if (!isDirectBranchCash && branchId) {
      if (!resolvedBusinessDayId) {
        const activeDay = await BusinessDay.findOne({
          workspaceId,
          companyId,
          branchId,
          status: { $in: ["open", "closing"] },
        })
          .select("_id istDate date businessDate status")
          .session(session);
        if (activeDay && isBusinessDayForTodayIST(activeDay)) {
          resolvedBusinessDayId = activeDay._id;
        }
      }
      if (!resolvedShiftId) {
        const activeShift = await Shift.findOne({
          workspaceId,
          companyId,
          branchId,
          status: { $in: ["open", "closing"] },
        })
          .select("_id businessDayId istDate date status")
          .session(session);
        if (activeShift && isShiftForTodayIST(activeShift)) {
          resolvedShiftId = activeShift._id;
          if (!resolvedBusinessDayId && activeShift.businessDayId) {
            resolvedBusinessDayId = activeShift.businessDayId;
          }
        }
      }
    }

    // 2. Resolve & strictly validate active denominations BEFORE any GL posting or balance mutation!
    let activeDenominations = [];
    const hasExplicitDenoms =
      Array.isArray(denominations) &&
      denominations.some((d) => Number(d?.quantity !== undefined ? d.quantity : d?.count) > 0);

    if (hasExplicitDenoms) {
      const { denominations: validated } = validateDenominationArray(denominations, {
        expectedAmount: payload.skipDenomSumMatch ? null : numericAmount,
        requireNonEmpty: true,
        label: "cash denominations",
      });
      activeDenominations = validated;
    } else if (numericAmount > 0) {
      activeDenominations = branchCashRepository.decomposeCashAmount(numericAmount);
    }

    // Pre-flight sufficiency check on the EXACT activeDenominations that will be subtracted
    if (direction === CASH_TRANSACTION_DIRECTION.DEBIT && activeDenominations.length > 0) {
      if (partition === "running") {
        await branchCashRepository.validateSufficientRunningDenominations(
          branchId,
          companyId,
          activeDenominations,
          { session }
        );
      } else {
        await branchCashRepository.validateSufficientFrozenDenominations(
          branchId,
          companyId,
          activeDenominations,
          { session }
        );
      }
    }

    // 3. Resolve counterparty (offset) ledger account
    let offsetLedgerAccountId = null;
    if (counterpartyAccountId) {
      const acct = await Account.findOne({
        _id: counterpartyAccountId,
        companyId,
        isDeleted: false,
      }).session(session);
      if (!acct) throw new ApiError(400, "Counterparty account not found");
      offsetLedgerAccountId = acct._id;
    } else if (transactionType === "EXPENSE") {
      const expenseAccount = await findOrCreateSystemAccount(
        workspaceId,
        companyId,
        userId,
        "CASH_EXPENSE",
        "Cash Expenses",
        "EXPENSE",
        "EXPENSE",
        "CASH_EXPENSE_GRP",
        "Cash Expenses",
        session
      );
      offsetLedgerAccountId = expenseAccount._id;
    } else if (transactionType === "PETTY_CASH") {
      const pettyAccount = await findOrCreateSystemAccount(
        workspaceId,
        companyId,
        userId,
        "PETTY_CASH_EXP",
        "Petty Cash Expenses",
        "EXPENSE",
        "EXPENSE",
        "PETTY_CASH_GRP",
        "Petty Cash",
        session
      );
      offsetLedgerAccountId = pettyAccount._id;
    } else {
      throw new ApiError(
        400,
        `counterpartyAccountId is required for transaction type: ${transactionType}`
      );
    }

    // 4. Generate atomic transaction & voucher numbers
    const transactionNumber =
      payload.transactionNumber ||
      (await cashTransactionRepository.getNextTransactionNumber(companyId, workspaceId, {
        session,
      }));

    let journalVoucherId = payload.existingJournalVoucherId || null;

    // Allow parent modules (e.g., Expense) to pass their own already-posted JV so there is zero double-entry!
    if (!journalVoucherId && !payload.skipJournalPosting) {
      const voucherNumber =
        payload.voucherNumber ||
        (await voucherNumberService.generateVoucherNumber(companyId, workspaceId, voucherType, {
          session,
        }));

      const txNarration = narration || `${transactionType} - ${transactionNumber}`;
      const lines =
        direction === CASH_TRANSACTION_DIRECTION.CREDIT
          ? [
              {
                workspaceId,
                companyId,
                accountId: cashLedgerAccountId,
                debit: numericAmount,
                credit: 0,
                narration: txNarration,
              },
              {
                workspaceId,
                companyId,
                accountId: offsetLedgerAccountId,
                debit: 0,
                credit: numericAmount,
                narration: txNarration,
              },
            ]
          : [
              {
                workspaceId,
                companyId,
                accountId: offsetLedgerAccountId,
                debit: numericAmount,
                credit: 0,
                narration: txNarration,
              },
              {
                workspaceId,
                companyId,
                accountId: cashLedgerAccountId,
                debit: 0,
                credit: numericAmount,
                narration: txNarration,
              },
            ];

      const journalVoucher = await journalVoucherRepository.createVoucher(
        {
          workspaceId,
          companyId,
          voucherNumber,
          voucherDate: new Date(transactionDate),
          voucherType,
          referenceNumber: referenceNumber || null,
          narration: txNarration,
          totalDebit: numericAmount,
          totalCredit: numericAmount,
          createdBy: userId,
        },
        { session }
      );

      const savedLines = await journalLineRepository.createLines(
        lines.map((l) => ({ ...l, voucherId: journalVoucher._id })),
        { session }
      );

      await journalPostingService.postJournalVoucher(
        journalVoucher._id,
        companyId,
        workspaceId,
        userId,
        { session, preLoadedVoucher: journalVoucher, preLoadedLines: savedLines }
      );
      journalVoucherId = journalVoucher._id;
    }

    // 5. Update branch cash running/frozen denomination balance
    if (activeDenominations.length > 0) {
      if (direction === CASH_TRANSACTION_DIRECTION.CREDIT) {
        if (partition === "running") {
          await branchCashRepository.addRunningDenominations(
            branchId,
            companyId,
            activeDenominations,
            userId,
            { session, workspaceId }
          );
        } else {
          await branchCashRepository.addFrozenDenominations(
            branchId,
            companyId,
            activeDenominations,
            userId,
            { session }
          );
        }
      } else {
        if (partition === "running") {
          await branchCashRepository.subtractRunningDenominations(
            branchId,
            companyId,
            activeDenominations,
            userId,
            { session }
          );
        } else {
          await branchCashRepository.subtractFrozenDenominations(
            branchId,
            companyId,
            activeDenominations,
            userId,
            { session }
          );
        }
      }
    }

    // 6. Save authoritative CashTransaction record
    const cashTransaction = await cashTransactionRepository.createCashTransaction(
      {
        workspaceId,
        companyId,
        transactionNumber,
        transactionDate: new Date(transactionDate),
        branchId,
        cashPartition: partition,
        sourceType,
        sourceId,
        transactionType,
        direction,
        amount: numericAmount,
        referenceNumber: referenceNumber || null,
        narration: narration || null,
        counterpartyAccountId: offsetLedgerAccountId,
        journalVoucherId,
        cashLedgerAccountId,
        settlementStatus,
        shiftId: resolvedShiftId,
        businessDayId: resolvedBusinessDayId,
        denominations: activeDenominations,
        status: CASH_TRANSACTION_STATUS.POSTED,
        postedAt: new Date(),
        postedBy: userId,
        createdBy: userId,
      },
      { session }
    );

    if (!providedSession) {
      await session.commitTransaction();
    }

    return getCashTransactionById(
      cashTransaction._id,
      companyId,
      workspaceId,
      providedSession ? { session } : {}
    );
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

// ---------------------------------------------------------------------------
// GET CASH TRANSACTIONS (LIST)
// ---------------------------------------------------------------------------
const getCashTransactions = async (workspaceId, companyId, query = {}) => {
  const { page, limit, sort, sortBy, sortOrder, all, ...filters } = query;
  const result = await cashTransactionRepository.getCashTransactions(
    workspaceId,
    companyId,
    filters,
    { page, limit, sort, sortBy, sortOrder, all: all === "true" || all === true }
  );

  return {
    cashTransactions: result.cashTransactions.map((ct) => ct.toSafeObject()),
    total: result.total,
    summary: result.summary,
    page: result.page,
    limit: result.limit,
  };
};

// ---------------------------------------------------------------------------
// GET CASH TRANSACTION BY ID
// ---------------------------------------------------------------------------
const getCashTransactionById = async (id, companyId, workspaceId, options = {}) => {
  const cashTransaction =
    await cashTransactionRepository.findCashTransactionByIdCompanyAndWorkspace(
      id,
      companyId,
      workspaceId,
      options
    );
  if (!cashTransaction) {
    throw new ApiError(404, "Cash Transaction not found");
  }
  return cashTransaction.toSafeObject();
};

// ---------------------------------------------------------------------------
// CANCEL CASH TRANSACTION (Parent-Owns-Child + Settled/Closing Guards)
// ---------------------------------------------------------------------------
const cancelCashTransaction = async (
  id,
  companyId,
  workspaceId,
  userId,
  payload = {},
  options = {}
) => {
  const providedSession = options.session;
  const session = providedSession || (await mongoose.startSession());
  if (!providedSession) {
    session.startTransaction();
  }

  try {
    const cashTransaction = await mongoose
      .model("CashTransaction")
      .findOne({ _id: id, companyId, workspaceId, isDeleted: false })
      .session(session);

    if (!cashTransaction) {
      throw new ApiError(404, "Cash Transaction not found");
    }

    if (cashTransaction.status === CASH_TRANSACTION_STATUS.CANCELLED) {
      throw new ApiError(400, "Cash Transaction is already cancelled");
    }

    // Parent-Owns-Child guard: prevent cancelling child CashTransactions independently from treasury UI/API
    if (
      !options.allowParentCancel &&
      cashTransaction.sourceType &&
      PARENT_OWNED_CASH_SOURCE_TYPES.has(cashTransaction.sourceType)
    ) {
      throw new ApiError(
        409,
        `Cannot cancel this cash transaction directly because it belongs to ${cashTransaction.sourceType}. Cancel it from the parent record instead.`
      );
    }

    if (cashTransaction.settlementStatus === CASH_SETTLEMENT_STATUS.SETTLED) {
      const err = new ApiError(
        409,
        "Cannot cancel a cash transaction that has already been settled in Business Day Close."
      );
      err.code = "CASH_TRANSACTION_ALREADY_SETTLED";
      throw err;
    }

    // Block cancelling a pending running-drawer transaction whose Shift or BusinessDay is closing/closed
    if (
      !options.skipSessionGuard &&
      cashTransaction.cashPartition === "running" &&
      cashTransaction.settlementStatus === CASH_SETTLEMENT_STATUS.PENDING_DAY_CLOSE
    ) {
      if (cashTransaction.businessDayId) {
        const day = await BusinessDay.findById(cashTransaction.businessDayId)
          .select("status")
          .session(session);
        if (day && day.status !== "open") {
          const err = new ApiError(
            409,
            day.status === "closing"
              ? "Cannot cancel: Business Day closing is currently in progress."
              : "Cannot cancel: Business Day is already closed."
          );
          err.code =
            day.status === "closing"
              ? "BUSINESS_DAY_CLOSING_IN_PROGRESS"
              : "BUSINESS_DAY_CLOSED";
          throw err;
        }
      }
      if (cashTransaction.shiftId) {
        const shift = await Shift.findById(cashTransaction.shiftId)
          .select("status")
          .session(session);
        if (shift && shift.status !== "open") {
          const err = new ApiError(
            409,
            shift.status === "closing"
              ? "Cannot cancel: Shift closing is currently in progress."
              : "Cannot cancel: Shift is already closed."
          );
          err.code =
            shift.status === "closing"
              ? "SHIFT_CLOSING_IN_PROGRESS"
              : "SHIFT_CLOSED";
          throw err;
        }
      }
    }

    if (cashTransaction.status === CASH_TRANSACTION_STATUS.POSTED) {
      const denoms = Array.isArray(cashTransaction.denominations)
        ? cashTransaction.denominations
        : [];
      const partition = cashTransaction.cashPartition || "running";

      if (denoms.length > 0 && cashTransaction.branchId) {
        if (cashTransaction.direction === CASH_TRANSACTION_DIRECTION.CREDIT) {
          // Validate sufficiency BEFORE subtracting on CREDIT cancel (never clamp to 0!)
          if (partition === "running") {
            await branchCashRepository.validateSufficientRunningDenominations(
              cashTransaction.branchId,
              companyId,
              denoms,
              { session }
            );
            await branchCashRepository.subtractRunningDenominations(
              cashTransaction.branchId,
              companyId,
              denoms,
              userId,
              { session }
            );
          } else {
            await branchCashRepository.validateSufficientFrozenDenominations(
              cashTransaction.branchId,
              companyId,
              denoms,
              { session }
            );
            await branchCashRepository.subtractFrozenDenominations(
              cashTransaction.branchId,
              companyId,
              denoms,
              userId,
              { session }
            );
          }
        } else {
          if (partition === "running") {
            await branchCashRepository.addRunningDenominations(
              cashTransaction.branchId,
              companyId,
              denoms,
              userId,
              { session, workspaceId }
            );
          } else {
            await branchCashRepository.addFrozenDenominations(
              cashTransaction.branchId,
              companyId,
              denoms,
              userId,
              { session }
            );
          }
        }
      }

      if (cashTransaction.journalVoucherId && !options.skipJournalCancel) {
        await journalCancellationService.cancelJournalVoucher(
          cashTransaction.journalVoucherId,
          companyId,
          workspaceId,
          userId,
          { session, reason: payload?.reason || "Cash transaction cancelled" }
        );
      }
    }

    await mongoose.model("CashTransaction").updateOne(
      { _id: cashTransaction._id },
      {
        $set: {
          status: CASH_TRANSACTION_STATUS.CANCELLED,
          cancelledAt: new Date(),
          cancelledBy: userId,
          cancellationReason: payload?.reason || null,
        },
      },
      { session }
    );

    if (!providedSession) {
      await session.commitTransaction();
    }

    return getCashTransactionById(
      cashTransaction._id,
      companyId,
      workspaceId,
      providedSession ? { session } : {}
    );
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
  createCashTransaction,
  getCashTransactions,
  getCashTransactionById,
  cancelCashTransaction,
};

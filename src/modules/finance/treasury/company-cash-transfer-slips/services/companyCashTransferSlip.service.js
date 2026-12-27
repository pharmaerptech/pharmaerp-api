import mongoose from "mongoose";
import ApiError from "../../../../../utils/ApiError.js";
import Branch from "../../../../organization/branches/models/branch.model.js";
import { BRANCH_STATUS } from "../../../../organization/branches/constants/branch.constant.js";
import memberAccessService from "../../../../core/access-control/services/memberAccess.service.js";
import { getTodayISTString, getISTParts } from "../../../../../utils/istDate.js";
import {
  round2,
  validateDenominationArray,
} from "../../cash-management/branch-cash/utils/denomination.util.js";
import branchCashRepository from "../../cash-management/branch-cash/repositories/branchCash.repository.js";
import branchCashService from "../../cash-management/branch-cash/services/branchCash.service.js";
import cashTransactionRepository from "../../cash-management/cash-transactions/repositories/cashTransaction.repository.js";
import CashTransaction from "../../cash-management/cash-transactions/models/cashTransaction.model.js";
import {
  CASH_TRANSACTION_TYPE,
  CASH_TRANSACTION_DIRECTION,
  CASH_TRANSACTION_STATUS,
  CASH_SETTLEMENT_STATUS,
  CASH_SOURCE_TYPE,
} from "../../cash-management/cash-transactions/constants/cashTransaction.constant.js";
import companyCashRepository from "../../cash-management/company-cash/repositories/companyCash.repository.js";
import companyCashService from "../../cash-management/company-cash/services/companyCash.service.js";
import companyCashTransactionRepository from "../../cash-management/company-cash/repositories/companyCashTransaction.repository.js";
import {
  COMPANY_CASH_LEDGER_ACTION,
  COMPANY_CASH_SOURCE_TYPE,
  COMPANY_CASH_TX_DIRECTION,
  COMPANY_CASH_TX_STATUS,
} from "../../cash-management/company-cash/constants/companyCash.constant.js";
import journalVoucherService from "../../../journal-vouchers/services/journalVoucher.service.js";
import journalCancellationService from "../../../journal-vouchers/services/journalCancellation.service.js";
import { VOUCHER_TYPE } from "../../../journal-vouchers/constants/voucherType.constant.js";
import { VOUCHER_STATUS } from "../../../journal-vouchers/constants/voucherStatus.constant.js";
import { getCompanyCashInTransitAccount } from "../../shared/findOrCreateSystemAccount.js";
import companyCashTransferSlipRepository from "../repositories/companyCashTransferSlip.repository.js";
import CompanyCashTransferSlip from "../models/companyCashTransferSlip.model.js";
import { COMPANY_CASH_TRANSFER_STATUS } from "../constants/companyCashTransferSlip.constant.js";

const extractRefId = (ref) => {
  if (!ref) return "";
  return ref._id ? String(ref._id) : String(ref);
};

const assertSingleCompanyId = (companyId) => {
  if (!companyId || companyId === "all" || !mongoose.Types.ObjectId.isValid(companyId)) {
    throw new ApiError(400, "Please select a single company for Company Cash transfer operations.");
  }
  return companyId;
};

const resolveSlipVoucherDate = (rawDate) => {
  if (!rawDate) return new Date();
  if (rawDate instanceof Date) return rawDate;
  const trimmed = String(rawDate).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    if (trimmed === getTodayISTString()) return new Date();
    const { hour, minute, second } = getISTParts(new Date());
    const [y, m, d] = trimmed.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d, hour, minute, second) - 5.5 * 60 * 60 * 1000);
  }
  return new Date(rawDate);
};

const assertDenominationExactMatch = (expected = [], received = []) => {
  const expMap = new Map();
  for (const d of expected || []) {
    const qty = Number(d.quantity) || 0;
    if (qty > 0) expMap.set(Number(d.denomination), (expMap.get(Number(d.denomination)) || 0) + qty);
  }
  const recMap = new Map();
  for (const d of received || []) {
    const qty = Number(d.quantity) || 0;
    if (qty > 0) recMap.set(Number(d.denomination), (recMap.get(Number(d.denomination)) || 0) + qty);
  }
  const allDenoms = new Set([...expMap.keys(), ...recMap.keys()]);
  for (const denom of allDenoms) {
    const expQty = expMap.get(denom) || 0;
    const recQty = recMap.get(denom) || 0;
    if (expQty !== recQty) {
      throw new ApiError(
        400,
        `Counted ₹${denom} notes (${recQty}) do not match Transfer Slip (${expQty}). Use Reject / Return Slip if physical cash differs.`,
      );
    }
  }
};

const resolveAccess = async (
  workspaceId,
  userId,
  reqContext = {},
  action = "view",
  target = {},
) => {
  const workLevel = String(reqContext.workLevel || "").toLowerCase();
  const isStore = workLevel === "store";

  if (action === "confirm" || action === "reject") {
    if (isStore) {
      throw new ApiError(
        403,
        "Only Company Head Office (Business level) can confirm or reject incoming Company Cash transfers.",
      );
    }
    return null;
  }

  if (!isStore) return null;

  const actorBranchId = reqContext.branchId ? extractRefId(reqContext.branchId) : null;
  if (!actorBranchId) {
    throw new ApiError(400, "Active branch context is required at Store level.");
  }

  const hasAccess = await memberAccessService.hasBranchAccess(
    workspaceId,
    userId,
    actorBranchId,
  );
  if (!hasAccess) {
    throw new ApiError(403, "You do not have access to this branch.");
  }

  const fromId = extractRefId(target.fromBranchId);
  if (action === "create" || action === "cancel" || (action === "view" && fromId)) {
    if (!fromId || fromId !== actorBranchId) {
      throw new ApiError(
        403,
        "At Store level, you can only access or dispatch Company Cash transfers for your active store branch.",
      );
    }
  }

  return actorBranchId;
};

const createSlip = async (
  workspaceId,
  companyId,
  userId,
  payload = {},
  reqContext = {},
) => {
  assertSingleCompanyId(companyId);

  const fromBranchId =
    payload.fromBranchId ||
    (String(reqContext.workLevel || "").toLowerCase() === "store" ? reqContext.branchId : null);

  if (!fromBranchId || !mongoose.Types.ObjectId.isValid(fromBranchId)) {
    throw new ApiError(400, "Source branch ID is required.");
  }

  await resolveAccess(workspaceId, userId, reqContext, "create", { fromBranchId });

  const parsedAmount = round2(payload.amount);
  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    throw new ApiError(400, "Transfer amount must be greater than zero.");
  }

  const { denominations: processedDenoms } = validateDenominationArray(
    payload.denominations || [],
    {
      expectedAmount: parsedAmount,
      requireNonEmpty: true,
      label: "transfer slip denominations",
    },
  );

  if (payload.idempotencyKey) {
    const existing = await companyCashTransferSlipRepository.findByIdempotencyKey(
      companyId,
      workspaceId,
      payload.idempotencyKey,
    );
    if (existing) return existing.toSafeObject();
  }

  const fromBranch = await Branch.findOne({
    _id: fromBranchId,
    companyId,
    workspaceId,
    isDeleted: false,
    status: BRANCH_STATUS.ACTIVE,
  });
  if (!fromBranch) {
    throw new ApiError(404, "Source branch not found or inactive.");
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const fromBranchCash = await branchCashRepository.findByBranchId(
      fromBranchId,
      companyId,
      { session },
    );
    if (!fromBranchCash || !fromBranchCash.ledgerAccountId) {
      throw new ApiError(
        400,
        `Branch cash is not initialized for source branch (${fromBranch.name}).`,
      );
    }

    // Strictly deduct from Source Branch FROZEN reserve (NO shift or BusinessDay gate)
    await branchCashService.deductFromFrozen(
      fromBranchId,
      companyId,
      userId,
      parsedAmount,
      processedDenoms,
      { session },
    );

    const transitAccount = await getCompanyCashInTransitAccount(
      workspaceId,
      companyId,
      userId,
      session,
    );

    const slipNumber = await companyCashTransferSlipRepository.getNextSlipNumber(
      companyId,
      workspaceId,
      { session },
    );

    const now = new Date();
    const carrierSuffix = payload.carrierName ? ` (Carrier: ${payload.carrierName})` : "";

    await branchCashRepository.pushFrozenLedgerEntry(
      fromBranchId,
      companyId,
      {
        action: "company_transfer_out",
        amount: parsedAmount,
        note: `Company Cash Transfer Slip ${slipNumber} dispatched from ${fromBranch.name} to Company HQ${carrierSuffix}`,
        userId,
        date: now,
      },
      { session },
    );

    const voucherNarration =
      payload.narration ||
      `Company Cash Transfer ${slipNumber}: ${fromBranch.name} (Reserve) → Company HQ (In Transit)`;

    const dispatchVoucher = await journalVoucherService.createJournalVoucher(
      workspaceId,
      companyId,
      userId,
      {
        voucherDate: resolveSlipVoucherDate(payload.slipDate),
        voucherType: VOUCHER_TYPE.CONTRA,
        referenceNumber: slipNumber,
        narration: voucherNarration,
        status: VOUCHER_STATUS.POSTED,
        lines: [
          {
            accountId: transitAccount._id,
            debit: parsedAmount,
            credit: 0,
            narration: voucherNarration,
          },
          {
            accountId: fromBranchCash.ledgerAccountId,
            debit: 0,
            credit: parsedAmount,
            narration: voucherNarration,
          },
        ],
      },
      { session },
    );

    const slip = await companyCashTransferSlipRepository.createSlip(
      {
        workspaceId,
        companyId,
        fromBranchId,
        sourcePartition: "frozen",
        slipNumber,
        slipDate: new Date(payload.slipDate),
        amount: parsedAmount,
        denominations: processedDenoms,
        carrierName: payload.carrierName ? String(payload.carrierName).trim() : null,
        bagSealReference: payload.bagSealReference ? String(payload.bagSealReference).trim() : null,
        narration: payload.narration ? String(payload.narration).trim() : null,
        status: COMPANY_CASH_TRANSFER_STATUS.PREPARED,
        dispatchJournalVoucherId: dispatchVoucher._id,
        idempotencyKey: payload.idempotencyKey ? String(payload.idempotencyKey).trim() : null,
        createdBy: userId,
      },
      { session },
    );

    const dispatchTxNo = await cashTransactionRepository.getNextTransactionNumber(
      companyId,
      workspaceId,
      { session },
    );

    const [dispatchCashTx] = await CashTransaction.create(
      [
        {
          workspaceId,
          companyId,
          branchId: fromBranchId,
          transactionNumber: dispatchTxNo,
          transactionDate: now,
          cashPartition: "frozen",
          sourceType: CASH_SOURCE_TYPE.COMPANY_CASH_TRANSFER_SLIP,
          sourceId: slip._id,
          transactionType: CASH_TRANSACTION_TYPE.CASH_OUT,
          direction: CASH_TRANSACTION_DIRECTION.DEBIT,
          amount: parsedAmount,
          referenceNumber: slipNumber,
          narration: voucherNarration,
          counterpartyAccountId: transitAccount._id,
          cashLedgerAccountId: fromBranchCash.ledgerAccountId,
          settlementStatus: CASH_SETTLEMENT_STATUS.DIRECT,
          shiftId: null,
          businessDayId: null,
          denominations: processedDenoms,
          journalVoucherId: dispatchVoucher._id,
          status: CASH_TRANSACTION_STATUS.POSTED,
          postedAt: now,
          postedBy: userId,
          createdBy: userId,
        },
      ],
      { session },
    );

    await CompanyCashTransferSlip.updateOne(
      { _id: slip._id },
      { $set: { dispatchCashTransactionId: dispatchCashTx._id } },
      { session },
    );

    await session.commitTransaction();
    return getSlipById(slip._id, companyId, workspaceId, {});
  } catch (error) {
    if (typeof session.inTransaction === "function" ? session.inTransaction() : true) {
      await session.abortTransaction();
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

const confirmReceipt = async (
  slipId,
  workspaceId,
  companyId,
  userId,
  payload = {},
  reqContext = {},
) => {
  assertSingleCompanyId(companyId);
  await resolveAccess(workspaceId, userId, reqContext, "confirm");

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const slip = await companyCashTransferSlipRepository.findById(
      slipId,
      companyId,
      workspaceId,
      { session },
    );
    if (!slip) {
      throw new ApiError(404, "Company Cash Transfer Slip not found.");
    }
    if (slip.status !== COMPANY_CASH_TRANSFER_STATUS.PREPARED) {
      throw new ApiError(
        409,
        `Company Cash Transfer Slip is already '${slip.status}' and cannot be confirmed again.`,
      );
    }

    const verifiedDenoms =
      Array.isArray(payload.receivedDenominations) && payload.receivedDenominations.length > 0
        ? validateDenominationArray(payload.receivedDenominations, {
            expectedAmount: slip.amount,
            requireNonEmpty: true,
            label: "received denominations",
          }).denominations
        : validateDenominationArray(slip.denominations, {
            expectedAmount: slip.amount,
            requireNonEmpty: true,
            label: "slip denominations",
          }).denominations;

    assertDenominationExactMatch(slip.denominations, verifiedDenoms);

    const now = new Date();
    const claimed = await companyCashTransferSlipRepository.claimPreparedSlip(
      slipId,
      companyId,
      workspaceId,
      {
        status: COMPANY_CASH_TRANSFER_STATUS.RECEIVED,
        receivedDenominations: verifiedDenoms,
        receivedAt: now,
        receivedBy: userId,
        receiptNote: payload.receiptNote ? String(payload.receiptNote).trim() : null,
      },
      { session },
    );
    if (!claimed) {
      throw new ApiError(
        409,
        "Company Cash Transfer Slip was already processed on another device.",
      );
    }

    // Auto-initialize CompanyCash idempotently (NO shift / BusinessDay required at HQ)
    const companyCash = await companyCashService.initializeCompanyCash(
      workspaceId,
      companyId,
      userId,
      { session },
    );
    const companyCashLedgerId = companyCash.ledgerAccountId?._id || companyCash.ledgerAccountId;

    await companyCashRepository.addDenominations(companyId, verifiedDenoms, userId, { session });

    const transitAccount = await getCompanyCashInTransitAccount(
      workspaceId,
      companyId,
      userId,
      session,
    );

    const fromBranchId = slip.fromBranchId?._id || slip.fromBranchId;
    const fromBranchName = slip.fromBranchId?.name || "Branch";
    const receiptNarration =
      payload.receiptNote ||
      `Company Cash Transfer ${slip.slipNumber} received from ${fromBranchName} into Company Cash`;

    const receiptVoucher = await journalVoucherService.createJournalVoucher(
      workspaceId,
      companyId,
      userId,
      {
        voucherDate: now,
        voucherType: VOUCHER_TYPE.CONTRA,
        referenceNumber: slip.slipNumber,
        narration: receiptNarration,
        status: VOUCHER_STATUS.POSTED,
        lines: [
          {
            accountId: companyCashLedgerId,
            debit: slip.amount,
            credit: 0,
            narration: receiptNarration,
          },
          {
            accountId: transitAccount._id,
            debit: 0,
            credit: slip.amount,
            narration: receiptNarration,
          },
        ],
      },
      { session },
    );

    const cctNo = await companyCashTransactionRepository.getNextTransactionNumber(
      companyId,
      workspaceId,
      { session },
    );

    const companyCashTx = await companyCashTransactionRepository.createTransaction(
      {
        workspaceId,
        companyId,
        transactionNumber: cctNo,
        transactionDate: now,
        direction: COMPANY_CASH_TX_DIRECTION.CREDIT,
        sourceType: COMPANY_CASH_SOURCE_TYPE.BRANCH_TRANSFER_IN,
        sourceId: slip._id,
        branchId: fromBranchId,
        amount: slip.amount,
        denominations: verifiedDenoms,
        referenceNumber: slip.slipNumber,
        narration: receiptNarration,
        counterpartyAccountId: transitAccount._id,
        cashLedgerAccountId: companyCashLedgerId,
        journalVoucherId: receiptVoucher._id,
        status: COMPANY_CASH_TX_STATUS.POSTED,
        createdBy: userId,
      },
      { session },
    );

    await companyCashRepository.pushCashLedgerEntry(
      companyId,
      {
        action: COMPANY_CASH_LEDGER_ACTION.BRANCH_TRANSFER_IN,
        amount: slip.amount,
        note: receiptNarration,
        referenceNumber: slip.slipNumber,
        userId,
        date: now,
      },
      { session },
    );

    await CompanyCashTransferSlip.updateOne(
      { _id: slip._id },
      {
        $set: {
          receiptJournalVoucherId: receiptVoucher._id,
          receiptCompanyCashTransactionId: companyCashTx._id,
        },
      },
      { session },
    );

    await session.commitTransaction();
    return getSlipById(slip._id, companyId, workspaceId, {});
  } catch (error) {
    if (typeof session.inTransaction === "function" ? session.inTransaction() : true) {
      await session.abortTransaction();
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

const reversePreparedSlipToFrozen = async (
  slipId,
  workspaceId,
  companyId,
  userId,
  mode,
  reason,
  reqContext = {},
) => {
  assertSingleCompanyId(companyId);
  if (mode === "REJECT") {
    await resolveAccess(workspaceId, userId, reqContext, "reject");
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const slip = await companyCashTransferSlipRepository.findById(
      slipId,
      companyId,
      workspaceId,
      { session },
    );
    if (!slip) {
      throw new ApiError(404, "Company Cash Transfer Slip not found.");
    }
    if (slip.status === COMPANY_CASH_TRANSFER_STATUS.RECEIVED) {
      throw new ApiError(
        400,
        "Cannot cancel or reject a Company Cash Transfer Slip that has already been received into Company Cash.",
      );
    }
    if (slip.status !== COMPANY_CASH_TRANSFER_STATUS.PREPARED) {
      throw new ApiError(409, `Company Cash Transfer Slip is already '${slip.status}'.`);
    }

    await resolveAccess(
      workspaceId,
      userId,
      reqContext,
      mode === "REJECT" ? "reject" : "cancel",
      slip,
    );

    const now = new Date();
    const updateFields =
      mode === "REJECT"
        ? {
            status: COMPANY_CASH_TRANSFER_STATUS.REJECTED,
            rejectedAt: now,
            rejectedBy: userId,
            rejectionReason: reason || null,
          }
        : {
            status: COMPANY_CASH_TRANSFER_STATUS.CANCELLED,
            cancelledAt: now,
            cancelledBy: userId,
            cancellationReason: reason || null,
          };

    const claimed = await companyCashTransferSlipRepository.claimPreparedSlip(
      slipId,
      companyId,
      workspaceId,
      updateFields,
      { session },
    );
    if (!claimed) {
      throw new ApiError(
        409,
        "Company Cash Transfer Slip was already processed on another device.",
      );
    }

    let reversalJvId = null;
    if (slip.dispatchJournalVoucherId) {
      const dispatchJvId = slip.dispatchJournalVoucherId?._id || slip.dispatchJournalVoucherId;
      const cancelResult = await journalCancellationService.cancelJournalVoucher(
        dispatchJvId,
        companyId,
        workspaceId,
        userId,
        {
          session,
          reason:
            reason ||
            `Company Cash Transfer Slip ${slip.slipNumber} ${
              mode === "REJECT" ? "rejected by Company HQ" : "cancelled"
            }`,
        },
      );
      reversalJvId = cancelResult?.reversalVoucherId || dispatchJvId;
    }

    const fromBranchId = slip.fromBranchId?._id || slip.fromBranchId;
    const fromBranchName = slip.fromBranchId?.name || "Branch";

    await branchCashRepository.addFrozenDenominations(
      fromBranchId,
      companyId,
      slip.denominations,
      userId,
      { session },
    );

    const returnNarration = `Company Cash Transfer Slip ${slip.slipNumber} ${
      mode === "REJECT" ? "rejected by HQ & returned" : "cancelled & returned"
    } to ${fromBranchName} Frozen Reserve${reason ? `: ${reason}` : ""}`;

    await branchCashRepository.pushFrozenLedgerEntry(
      fromBranchId,
      companyId,
      {
        action: mode === "REJECT" ? "company_transfer_rejected" : "company_transfer_cancelled",
        amount: slip.amount,
        note: returnNarration,
        userId,
        date: now,
      },
      { session },
    );

    // Sequential awaits inside Mongoose 9 ClientSession (never Promise.all)
    const fromBranchCash = await branchCashRepository.findByBranchId(fromBranchId, companyId, {
      session,
    });
    const transitAccount = await getCompanyCashInTransitAccount(
      workspaceId,
      companyId,
      userId,
      session,
    );
    const returnTxNo = await cashTransactionRepository.getNextTransactionNumber(
      companyId,
      workspaceId,
      { session },
    );

    const [reversalCashTx] = await CashTransaction.create(
      [
        {
          workspaceId,
          companyId,
          branchId: fromBranchId,
          transactionNumber: returnTxNo,
          transactionDate: now,
          cashPartition: "frozen",
          sourceType: CASH_SOURCE_TYPE.COMPANY_CASH_TRANSFER_SLIP,
          sourceId: slip._id,
          transactionType: CASH_TRANSACTION_TYPE.CASH_IN,
          direction: CASH_TRANSACTION_DIRECTION.CREDIT,
          amount: slip.amount,
          referenceNumber: slip.slipNumber,
          narration: returnNarration,
          counterpartyAccountId: transitAccount._id,
          cashLedgerAccountId: fromBranchCash?.ledgerAccountId || transitAccount._id,
          settlementStatus: CASH_SETTLEMENT_STATUS.DIRECT,
          shiftId: null,
          businessDayId: null,
          denominations: slip.denominations,
          journalVoucherId: reversalJvId,
          status: CASH_TRANSACTION_STATUS.POSTED,
          postedAt: now,
          postedBy: userId,
          createdBy: userId,
        },
      ],
      { session },
    );

    await CompanyCashTransferSlip.updateOne(
      { _id: slip._id },
      {
        $set: {
          reversalCashTransactionId: reversalCashTx._id,
          ...(reversalJvId ? { reversalJournalVoucherId: reversalJvId } : {}),
        },
      },
      { session },
    );

    await session.commitTransaction();
    return getSlipById(slip._id, companyId, workspaceId, {});
  } catch (error) {
    if (typeof session.inTransaction === "function" ? session.inTransaction() : true) {
      await session.abortTransaction();
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

const rejectSlip = (slipId, workspaceId, companyId, userId, payload, reqContext) =>
  reversePreparedSlipToFrozen(
    slipId,
    workspaceId,
    companyId,
    userId,
    "REJECT",
    payload?.reason,
    reqContext,
  );

const cancelSlip = (slipId, workspaceId, companyId, userId, payload, reqContext) =>
  reversePreparedSlipToFrozen(
    slipId,
    workspaceId,
    companyId,
    userId,
    "CANCEL",
    payload?.reason,
    reqContext,
  );

const getSlips = async (workspaceId, companyId, query = {}, reqContext = {}) => {
  const actorBranchId = await resolveAccess(workspaceId, reqContext.userId, reqContext, "list");
  const { page, limit, all, ...filters } = query;
  const effectiveCompanyId = query.companyId && query.companyId !== "all" ? query.companyId : companyId;
  const effectiveFilters = actorBranchId
    ? { ...filters, fromBranchId: actorBranchId, branchId: actorBranchId }
    : filters;

  const result = await companyCashTransferSlipRepository.getSlips(
    workspaceId,
    effectiveCompanyId,
    effectiveFilters,
    { page, limit, all: all === "true" || all === true },
  );

  return {
    slips: result.slips.map((s) => s.toSafeObject()),
    total: result.total,
    page: result.page,
    limit: result.limit,
    hasMore: result.hasMore,
    summary: result.summary,
  };
};

const getSlipById = async (slipId, companyId, workspaceId, reqContext = {}) => {
  const slip = await companyCashTransferSlipRepository.findById(slipId, companyId, workspaceId);
  if (!slip) {
    throw new ApiError(404, "Company Cash Transfer Slip not found.");
  }
  if (reqContext?.workLevel) {
    await resolveAccess(workspaceId, reqContext.userId, reqContext, "view", slip);
  }
  return slip.toSafeObject();
};

const getCashInTransit = async (workspaceId, companyId, query = {}, reqContext = {}) => {
  const actorBranchId = await resolveAccess(workspaceId, reqContext.userId, reqContext, "list");
  return companyCashTransferSlipRepository.getCashInTransitSlips(workspaceId, companyId, {
    branchId: actorBranchId || query.branchId || null,
    page: query.page,
    limit: query.limit,
  });
};

const getPendingOutgoing = async (workspaceId, companyId, query = {}, reqContext = {}) => {
  const actorBranchId = await resolveAccess(workspaceId, reqContext.userId, reqContext, "list");
  return companyCashTransferSlipRepository.getPendingOutgoingSummary(
    workspaceId,
    companyId,
    actorBranchId || query.branchId || null,
  );
};

export default {
  createSlip,
  confirmReceipt,
  rejectSlip,
  cancelSlip,
  getSlips,
  getSlipById,
  getCashInTransit,
  getPendingOutgoing,
};

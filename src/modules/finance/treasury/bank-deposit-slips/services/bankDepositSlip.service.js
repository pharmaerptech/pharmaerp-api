import mongoose from "mongoose";
import ApiError from "../../../../../utils/ApiError.js";
import bankDepositSlipRepository from "../repositories/bankDepositSlip.repository.js";
import {
  BANK_DEPOSIT_SLIP_STATUS,
  CASH_IN_TRANSIT_ACCOUNT_CODE,
  CASH_IN_TRANSIT_ACCOUNT_NAME,
  CASH_IN_TRANSIT_GROUP_CODE,
  CASH_IN_TRANSIT_GROUP_NAME,
} from "../constants/bankDepositSlip.constant.js";

import BankAccount from "../../bank-management/bank-accounts/models/bankAccount.model.js";
import branchCashRepository from "../../cash-management/branch-cash/repositories/branchCash.repository.js";
import branchCashService from "../../cash-management/branch-cash/services/branchCash.service.js";

import journalLineRepository from "../../../journal-vouchers/repositories/journalLine.repository.js";
import journalPostingService from "../../../journal-vouchers/services/journalPosting.service.js";
import journalCancellationService from "../../../journal-vouchers/services/journalCancellation.service.js";
import { VOUCHER_TYPE } from "../../../journal-vouchers/constants/voucherType.constant.js";
import voucherNumberService from "../../../journal-vouchers/services/voucherNumber.service.js";
import journalVoucherRepository from "../../../journal-vouchers/repositories/journalVoucher.repository.js";

import findOrCreateSystemAccount from "../../shared/findOrCreateSystemAccount.js";

// ─────────────────────────────────────────────────────────────────────────────
// PRIVATE HELPERS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Resolve the BranchCash for a branch and return it.
 * Bank deposit slips only source from the FROZEN partition.
 */
const resolveBranchCash = async (branchId, companyId, session) => {
  const branchCash = await branchCashRepository.findByBranchId(
    branchId,
    companyId,
    { session }
  );
  if (!branchCash) {
    throw new ApiError(
      400,
      "Branch cash not found. Cannot create deposit slip — branch cash not initialized."
    );
  }
  return branchCash;
};

import { getTodayISTString, getISTParts } from "../../../../../utils/istDate.js";
import { validateDenominationArray, toDenominationMap } from "../../cash-management/branch-cash/utils/denomination.util.js";

/**
 * Resolve the active BankAccount document (strictly tenant-scoped!).
 */
const resolveBankAccount = async (bankAccountId, companyId, workspaceId, session) => {
  const bankAccount = await BankAccount.findOne({
    _id: bankAccountId,
    companyId,
    workspaceId,
    isDeleted: false,
    isActive: true,
  }).session(session);
  if (!bankAccount) {
    throw new ApiError(400, "Bank account not found or inactive");
  }
  return bankAccount;
};

/**
 * Retrieve (or auto-create) the Cash-In-Transit suspense system account.
 * This account sits between the cash counter and the bank during the transit period.
 */
const getCashInTransitAccount = async (
  workspaceId,
  companyId,
  userId,
  session,
) => {
  return findOrCreateSystemAccount(
    workspaceId,
    companyId,
    userId,
    CASH_IN_TRANSIT_ACCOUNT_CODE,
    CASH_IN_TRANSIT_ACCOUNT_NAME,
    "ASSET",       // nature: asset account (matches ACCOUNT_NATURE.ASSET / ACCOUNT_GROUP_NATURE.ASSET)
    "CASH",        // category
    CASH_IN_TRANSIT_GROUP_CODE,
    CASH_IN_TRANSIT_GROUP_NAME,
    session,
  );
};

/**
 * Resolves a slip date for ledger posting: if given a date-only "YYYY-MM-DD" string
 * for today, attaches the current posting timestamp instead of midnight 00:00:00Z so
 * same-day chronological sequence (e.g. Branch Cash OB -> Bank Deposit) is preserved.
 */
export const resolveSlipVoucherDate = (rawDate) => {
  if (!rawDate) return new Date();
  if (rawDate instanceof Date) return rawDate;
  const trimmed = String(rawDate).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const todayIst = getTodayISTString();
    if (trimmed === todayIst) {
      return new Date();
    }
    const { hour, minute, second } = getISTParts(new Date());
    const [y, m, d] = trimmed.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d, hour, minute, second) - 5.5 * 60 * 60 * 1000);
  }
  return new Date(rawDate);
};

/**
 * Create + post a CONTRA journal voucher.
 * Lines: [{ accountId, debit, credit, narration }]
 */
const createAndPostContraVoucher = async (
  workspaceId,
  companyId,
  userId,
  voucherDate,
  narration,
  referenceNumber,
  lines,
  session,
) => {
  const voucherNumber = await voucherNumberService.generateVoucherNumber(
    companyId,
    workspaceId,
    VOUCHER_TYPE.CONTRA,
    { session },
  );

  const totalDebit = lines.reduce((s, l) => s + l.debit, 0);
  const totalCredit = lines.reduce((s, l) => s + l.credit, 0);

  const voucher = await journalVoucherRepository.createVoucher(
    {
      workspaceId,
      companyId,
      voucherNumber,
      voucherDate: resolveSlipVoucherDate(voucherDate),
      voucherType: VOUCHER_TYPE.CONTRA,
      referenceNumber: referenceNumber || null,
      narration,
      totalDebit,
      totalCredit,
      createdBy: userId,
    },
    { session },
  );

  const linesWithVoucher = lines.map((l) => ({
    ...l,
    workspaceId,
    companyId,
    voucherId: voucher._id,
  }));
  await journalLineRepository.createLines(linesWithVoucher, { session });

  await journalPostingService.postJournalVoucher(
    voucher._id,
    companyId,
    workspaceId,
    userId,
    { session },
  );

  return voucher;
};

// ─────────────────────────────────────────────────────────────────────────────
// CREATE BANK DEPOSIT SLIP  (Status → PREPARED)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Creates a bank deposit slip and immediately:
 *   1. Validates denomination sufficiency in the cash account.
 *   2. Deducts denominations from the cash account balance.
 *   3. Stores denominations directly on the deposit slip.
 *   4. Posts Step-1 CONTRA journal: Cash A/c Cr | Cash In Transit A/c Dr
 *   5. Auto-links the open shift (same as FundTransfer).
 *
 * @param {string} workspaceId
 * @param {string} companyId
 * @param {string} userId
 * @param {object} payload
 * @returns {object} Populated BankDepositSlip document
 */
const createBankDepositSlip = async (
  workspaceId,
  companyId,
  userId,
  payload,
) => {
  const {
    slipDate,
    branchId,              // NEW: branch identifies the source (frozen cash)
    toBankAccountId,
    amount,
    denominations,         // required: breakdown of notes in the bag
    depositBagReference,
    bankBranchName,
    narration,
  } = payload;

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    // ── 1. Resolve branch cash (frozen partition) and bank account (tenant-scoped!) ─
    const branchCash = await resolveBranchCash(branchId, companyId, session);
    await resolveBankAccount(toBankAccountId, companyId, workspaceId, session);

    // ── 2. PRE-FLIGHT: validate denomination sufficiency in FROZEN partition ─
    const { denominations: processedDenominations } = validateDenominationArray(
      denominations || [],
      { expectedAmount: amount, requireNonEmpty: true, label: "deposit slip denominations" }
    );
    await branchCashRepository.validateSufficientFrozenDenominations(
      branchId,
      companyId,
      processedDenominations,
      { session },
    );

    // ── 3. Get / auto-create Cash In Transit system account ────────────────
    const cashInTransitAccount = await getCashInTransitAccount(
      workspaceId,
      companyId,
      userId,
      session,
    );

    // ── 4. Generate slip number ────────────────────────────────────────────
    const slipNumber = await bankDepositSlipRepository.getNextSlipNumber(
      companyId,
      workspaceId,
      { session },
    );

    // ── 5. Deduct from FROZEN cash partition & record frozenLedger audit entry ─
    await branchCashService.deductFromFrozen(
      branchId,
      companyId,
      userId,
      amount,
      processedDenominations,
      { session },
    );
    await branchCashRepository.pushFrozenLedgerEntry(
      branchId,
      companyId,
      {
        action: "deposit_to_slip",
        amount,
        note: narration || `Sealed into deposit slip ${slipNumber}`,
        shiftId: null,
        userId,
        date: new Date(),
      },
      { session },
    );

    // ── 7. Step-1 Journal: Frozen Cash Ledger Cr → Cash In Transit Dr ──────
    const voucherNarration =
      narration ||
      `Bank Deposit Slip ${slipNumber}: Frozen Cash → Bank (In Transit)`;

    const preparationVoucher = await createAndPostContraVoucher(
      workspaceId,
      companyId,
      userId,
      slipDate,
      voucherNarration,
      slipNumber,
      [
        {
          accountId: cashInTransitAccount._id,
          debit: amount,
          credit: 0,
          narration: voucherNarration,
        },
        {
          // Use BranchCash.ledgerAccountId (the branch-level cash account)
          accountId: branchCash.ledgerAccountId,
          debit: 0,
          credit: amount,
          narration: voucherNarration,
        },
      ],
      session,
    );

    // ── 8. Auto-link open Business Day (required) ─────────────────────────
    let resolvedBusinessDayId = payload.businessDayId || null;

    if (!resolvedBusinessDayId && branchId) {
      try {
        const { BusinessDay } = await import(
          "../../../../operations/business-days/businessDay.model.js"
        );
        const { isBusinessDayForTodayIST } = await import(
          "../../../../operations/shared/sessionDate.js"
        );
        const activeBusinessDay = await BusinessDay.findOne({
          companyId,
          workspaceId,
          branchId,
          status: "open",
        })
          .select("_id status istDate businessDate")
          .session(session);
        if (activeBusinessDay) {
          if (!isBusinessDayForTodayIST(activeBusinessDay)) {
            const err = new ApiError(
              409,
              "Cannot create Bank Deposit Slip: open Business Day expired at 12:00 AM IST and is on hold until closed."
            );
            err.code = "BUSINESS_DAY_EXPIRED_MIDNIGHT";
            throw err;
          }
          resolvedBusinessDayId = activeBusinessDay._id;
        } else {
          throw new ApiError(
            400,
            "A Bank Deposit Slip can only be created during an open Business Day. " +
            "Please open a Business Day for this branch first."
          );
        }
      } catch (bdErr) {
        if (bdErr instanceof ApiError) throw bdErr;
        console.warn(
          "[BankDepositSlip] Could not auto-link business day:",
          bdErr.message,
        );
      }
    }

    // ── 9. Save the BankDepositSlip record ────────────────────────────────
    const slip = await bankDepositSlipRepository.createSlip(
      {
        workspaceId,
        companyId,
        branchId,
        businessDayId: resolvedBusinessDayId,
        slipNumber,
        slipDate: new Date(slipDate),
        fromCashAccountId: null,      // deprecated — not set for new slips
        toBankAccountId,
        amount,
        depositBagReference: depositBagReference || null,
        bankBranchName: bankBranchName || null,
        denominations: processedDenominations,
        status: BANK_DEPOSIT_SLIP_STATUS.PREPARED,
        preparationJournalVoucherId: preparationVoucher._id,
        narration: narration || null,
        createdBy: userId,
      },
      { session },
    );

    await session.commitTransaction();

    return getBankDepositSlipById(slip._id, companyId, workspaceId);
  } catch (error) {
    if (typeof session.inTransaction === "function" ? session.inTransaction() : true) {
      await session.abortTransaction();
    }
    throw error;
  } finally {
    session.endSession();
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// CONFIRM DEPOSIT  (Status: PREPARED → DEPOSITED)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Confirms that the bank has physically received the deposited cash.
 * Posts Step-2 CONTRA journal for REMAINING bag amount (after any partial withdrawals!).
 */
const confirmDeposit = async (
  slipId,
  companyId,
  workspaceId,
  userId,
  payload,
) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const slip = await mongoose
      .model("BankDepositSlip")
      .findOne({ _id: slipId, companyId, workspaceId, isDeleted: false })
      .session(session);

    if (!slip) {
      throw new ApiError(404, "Bank Deposit Slip not found");
    }
    if (slip.status !== BANK_DEPOSIT_SLIP_STATUS.PREPARED) {
      throw new ApiError(
        400,
        `Cannot confirm deposit: slip is in status '${slip.status}'. Only PREPARED slips can be confirmed.`,
      );
    }

    const totalWithdrawn = (slip.withdrawals || []).reduce(
      (s, w) => s + (Number(w.amount) || 0), 0
    );
    const remainingAmount = Math.round((Number(slip.amount) - totalWithdrawn) * 100) / 100;
    if (remainingAmount <= 0.005) {
      throw new ApiError(
        400,
        "Cannot confirm deposit: entire slip balance has already been withdrawn."
      );
    }

    // Resolve bank account ledger ID (tenant-scoped!)
    const bankAccount = await resolveBankAccount(slip.toBankAccountId, companyId, workspaceId, session);

    // Get Cash In Transit system account
    const cashInTransitAccount = await getCashInTransitAccount(
      workspaceId,
      companyId,
      userId,
      session,
    );

    const confirmedDate = payload.depositConfirmedDate || new Date();
    const narration =
      slip.narration ||
      `Bank Deposit Slip ${slip.slipNumber}: Cash In Transit → Bank (Cleared)`;

    // Step-2 Journal: Cash In Transit A/c Cr → Bank A/c Dr (for remainingAmount!)
    const depositVoucher = await createAndPostContraVoucher(
      workspaceId,
      companyId,
      userId,
      confirmedDate,
      narration,
      payload.bankReferenceNumber || slip.slipNumber,
      [
        {
          accountId: bankAccount.ledgerAccountId,
          debit: remainingAmount,
          credit: 0,
          narration,
        },
        {
          accountId: cashInTransitAccount.ledgerAccountId || cashInTransitAccount._id,
          debit: 0,
          credit: remainingAmount,
          narration,
        },
      ],
      session,
    );

    // Update slip status
    slip.status = BANK_DEPOSIT_SLIP_STATUS.DEPOSITED;
    slip.depositedAt = new Date();
    slip.depositedBy = userId;
    slip.bankReferenceNumber = payload.bankReferenceNumber || null;
    slip.depositConfirmedDate = new Date(confirmedDate);
    slip.depositJournalVoucherId = depositVoucher._id;
    await slip.save({ session });

    await session.commitTransaction();

    return getBankDepositSlipById(slip._id, companyId, workspaceId);
  } catch (error) {
    if (typeof session.inTransaction === "function" ? session.inTransaction() : true) {
      await session.abortTransaction();
    }
    throw error;
  } finally {
    session.endSession();
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// CANCEL  (Status → CANCELLED)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Cancels a bank deposit slip.
 *
 * Reversal logic (order matters for accounting correctness):
 *   - PREPARED:  cancel preparationJournalVoucherId → return denominations to cash account.
 *   - DEPOSITED: cancel depositJournalVoucherId first, then preparationJournalVoucherId
 *                → return denominations to cash account.
 *
 * @param {string} slipId
 * @param {string} companyId
 * @param {string} workspaceId
 * @param {string} userId
 * @param {object} payload  { reason }
 */
const cancelBankDepositSlip = async (
  slipId,
  companyId,
  workspaceId,
  userId,
  payload,
) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const slip = await mongoose
      .model("BankDepositSlip")
      .findOne({ _id: slipId, companyId, workspaceId, isDeleted: false })
      .session(session);

    if (!slip) {
      throw new ApiError(404, "Bank Deposit Slip not found");
    }
    if (slip.status === BANK_DEPOSIT_SLIP_STATUS.CANCELLED) {
      throw new ApiError(400, "Bank Deposit Slip is already cancelled");
    }

    // Cancel Step-2 journal first (if it was deposited) INSIDE the same transaction
    if (
      slip.status === BANK_DEPOSIT_SLIP_STATUS.DEPOSITED &&
      slip.depositJournalVoucherId
    ) {
      await journalCancellationService.cancelJournalVoucher(
        slip.depositJournalVoucherId,
        companyId,
        workspaceId,
        userId,
        { session, reason: payload?.reason || "Bank deposit slip cancelled" },
      );
    }

    const totalWithdrawn = (slip.withdrawals || []).reduce(
      (s, w) => s + (Number(w.amount) || 0), 0,
    );
    const remainingAmount = Math.round((Number(slip.amount) - totalWithdrawn) * 100) / 100;

    if (totalWithdrawn <= 0.005) {
      if (slip.preparationJournalVoucherId) {
        await journalCancellationService.cancelJournalVoucher(
          slip.preparationJournalVoucherId,
          companyId,
          workspaceId,
          userId,
          { session, reason: payload?.reason || "Bank deposit slip cancelled" },
        );
      }
    } else if (remainingAmount > 0.005) {
      const branchCash = await resolveBranchCash(slip.branchId, companyId, session);
      const cashInTransitAccount = await getCashInTransitAccount(
        workspaceId, companyId, userId, session,
      );
      await createAndPostContraVoucher(
        workspaceId,
        companyId,
        userId,
        new Date(),
        `Cancel remaining balance of BDS ${slip.slipNumber}: ${payload?.reason || "Cancelled"}`,
        slip.slipNumber,
        [
          {
            accountId: branchCash.ledgerAccountId,
            debit: remainingAmount,
            credit: 0,
            narration: `Return un-withdrawn cash from cancelled BDS ${slip.slipNumber}`,
          },
          {
            accountId: cashInTransitAccount._id,
            debit: 0,
            credit: remainingAmount,
            narration: `Clear remaining CIT from cancelled BDS ${slip.slipNumber}`,
          },
        ],
        session,
      );
    }

    const originalDenoms = slip.denominations && slip.denominations.length > 0 ? slip.denominations : [];
    if (originalDenoms.length > 0 && remainingAmount > 0) {
      // Compute which denominations to return based on withdrawal sub-totals
      // If no partial withdrawals occurred, return everything.
      let denominationsToReturn = originalDenoms;

      if (totalWithdrawn > 0) {
        // Aggregate withdrawn denominations to subtract from total
        const withdrawnDenomMap = new Map();
        for (const w of (slip.withdrawals || [])) {
          for (const d of (w.denominations || [])) {
            const key = Number(d.denomination);
            withdrawnDenomMap.set(key, (withdrawnDenomMap.get(key) || 0) + Number(d.quantity));
          }
        }
        // Subtract withdrawn from original denominations
        denominationsToReturn = originalDenoms
          .map((d) => {
            const withdrawn = withdrawnDenomMap.get(Number(d.denomination)) || 0;
            const returnQty = Math.max(0, Number(d.quantity) - withdrawn);
            return { denomination: Number(d.denomination), quantity: returnQty };
          })
          .filter((d) => d.quantity > 0);
      }

      if (denominationsToReturn.length > 0) {
        const branchCashRepo = (await import("../../cash-management/branch-cash/repositories/branchCash.repository.js")).default;
        await branchCashRepo.addFrozenDenominations(
          slip.branchId,
          slip.companyId,
          denominationsToReturn,
          userId,
          { session },
        );
      }
    }

    // Update slip
    slip.status = BANK_DEPOSIT_SLIP_STATUS.CANCELLED;
    slip.cancelledAt = new Date();
    slip.cancelledBy = userId;
    slip.cancellationReason = payload?.reason || null;
    await slip.save({ session });

    await session.commitTransaction();

    return getBankDepositSlipById(slip._id, companyId, workspaceId);
  } catch (error) {
    if (typeof session.inTransaction === "function" ? session.inTransaction() : true) {
      await session.abortTransaction();
    }
    throw error;
  } finally {
    session.endSession();
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// READ OPERATIONS
// ─────────────────────────────────────────────────────────────────────────────

const getBankDepositSlips = async (workspaceId, companyId, query = {}) => {
  const { page, limit, sort, all, ...filters } = query;
  const result = await bankDepositSlipRepository.getSlips(
    workspaceId,
    companyId,
    filters,
    { page, limit, sort, all: all === "true" || all === true },
  );

  return {
    bankDepositSlips: result.slips.map((s) => s.toSafeObject()),
    total: result.total,
    page: result.page,
    limit: result.limit,
  };
};

const getBankDepositSlipById = async (id, companyId, workspaceId) => {
  const slip =
    await bankDepositSlipRepository.findSlipByIdCompanyAndWorkspace(
      id,
      companyId,
      workspaceId,
    );
  if (!slip) {
    throw new ApiError(404, "Bank Deposit Slip not found");
  }
  return slip.toSafeObject();
};

// PARTIAL WITHDRAW FROM BANK DEPOSIT SLIP

/**
 * Withdraw partial cash from a PREPARED BDS before deposit.
 *
 * Rules:
 *   - Slip must be PREPARED.
 *   - Withdrawal amount must not exceed remainingAmount.
 *   - Denominations required (no scalar-only).
 *   - Journal: Dr Cash-Payments / Cr Cash-In-Transit
 *   - Entry appended to slip.withdrawals[].
 */
const withdrawFromBankDepositSlip = async (workspaceId, companyId, userId, payload) => {
  const { slipId, amount, denominations = [], narration } = payload;

  if (!denominations || denominations.length === 0) {
    throw new ApiError(400, "Denomination breakdown is required for BDS withdrawal.");
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const slip = await mongoose
      .model("BankDepositSlip")
      .findOne({ _id: slipId, companyId, workspaceId, isDeleted: false })
      .session(session);

    if (!slip) throw new ApiError(404, "Bank Deposit Slip not found");
    if (slip.status !== BANK_DEPOSIT_SLIP_STATUS.PREPARED) {
      throw new ApiError(
        400,
        `Cannot withdraw from slip in status '${slip.status}'. Only PREPARED slips allow withdrawals.`,
      );
    }

    // Validate positive finite amount + denomination breakdown + exact remaining bag denominations
    const numericAmount = Math.round((Number(amount) || 0) * 100) / 100;
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      throw new ApiError(400, "Withdrawal amount must be greater than zero.");
    }
    const { denominations: processedDenoms } = validateDenominationArray(denominations, {
      expectedAmount: numericAmount,
      requireNonEmpty: true,
      label: "BDS withdrawal denominations",
    });

    const remainingMap = toDenominationMap(slip.denominations || []);
    for (const w of slip.withdrawals || []) {
      const wMap = toDenominationMap(w.denominations || []);
      for (const [denom, qty] of wMap.entries()) {
        remainingMap.set(denom, (remainingMap.get(denom) || 0) - qty);
      }
    }
    for (const d of processedDenoms) {
      const avail = remainingMap.get(d.denomination) || 0;
      if (avail < d.quantity) {
        throw new ApiError(
          400,
          `Insufficient ₹${d.denomination} notes in deposit bag: need ${d.quantity}, have ${Math.max(0, avail)}.`
        );
      }
    }

    const alreadyWithdrawn = (slip.withdrawals || []).reduce(
      (s, w) => s + (Number(w.amount) || 0), 0,
    );
    const remainingAmount = slip.amount - alreadyWithdrawn;
    if (numericAmount > remainingAmount + 0.01) {
      throw new ApiError(
        400,
        `Cannot withdraw Rs.${numericAmount}: only Rs.${remainingAmount.toFixed(2)} remains in this slip.`,
      );
    }

    // Journal: Dr Cash-Payments / Cr Cash-In-Transit (PAYMENT voucher!)
    const cashInTransitAccount = await getCashInTransitAccount(workspaceId, companyId, userId, session);
    const cashPaymentsAccount  = await findOrCreateSystemAccount(
      workspaceId, companyId, userId,
      "SYS-CASH-PAYMENTS", "Cash Payments", "EXPENSE", "EXPENSE",
      "SYS-MISC-EXPENSE", "Miscellaneous Expenses", session,
    );

    const wdNarration = narration || `Partial withdrawal from BDS ${slip.slipNumber}`;
    const wdVoucherNumber = await voucherNumberService.generateVoucherNumber(
      companyId, workspaceId, VOUCHER_TYPE.PAYMENT, { session }
    );
    const withdrawalVoucher = await journalVoucherRepository.createVoucher(
      {
        workspaceId,
        companyId,
        voucherNumber: wdVoucherNumber,
        voucherDate: resolveSlipVoucherDate(new Date()),
        voucherType: VOUCHER_TYPE.PAYMENT,
        referenceNumber: slip.slipNumber,
        narration: wdNarration,
        totalDebit: numericAmount,
        totalCredit: numericAmount,
        createdBy: userId,
      },
      { session }
    );
    await journalLineRepository.createLines(
      [
        { workspaceId, companyId, voucherId: withdrawalVoucher._id, accountId: cashPaymentsAccount._id, debit: numericAmount, credit: 0, narration: wdNarration },
        { workspaceId, companyId, voucherId: withdrawalVoucher._id, accountId: cashInTransitAccount._id, debit: 0, credit: numericAmount, narration: wdNarration },
      ],
      { session }
    );
    await journalPostingService.postJournalVoucher(
      withdrawalVoucher._id, companyId, workspaceId, userId, { session }
    );

    slip.withdrawals = slip.withdrawals || [];
    slip.withdrawals.push({
      amount: numericAmount,
      denominations: processedDenoms,
      journalVoucherId: withdrawalVoucher._id,
      withdrawnBy: userId,
      withdrawnAt: new Date(),
      narration: narration || null,
    });
    await slip.save({ session });

    await session.commitTransaction();

    return getBankDepositSlipById(slip._id, companyId, workspaceId);
  } catch (error) {
    if (typeof session.inTransaction === "function" ? session.inTransaction() : true) {
      await session.abortTransaction();
    }
    throw error;
  } finally {
    session.endSession();
  }
};

// CASH IN TRANSIT (company-scope read)

/**
 * Returns all PREPARED BDS across the company (or filtered by branchId).
 * Each slip has remainingAmount = amount - SUM(withdrawals[].amount) computed.
 * Used by the read-only CIT page (no branch restriction by default).
 */
const getCashInTransit = async (workspaceId, companyId, query = {}) => {
  const { page = 1, limit = 50, branchId } = query;

  const filters = { status: BANK_DEPOSIT_SLIP_STATUS.PREPARED };
  if (branchId) filters.branchId = branchId;

  const result = await bankDepositSlipRepository.getSlips(
    workspaceId, companyId, filters,
    { page, limit, sort: "-slipDate", all: false },
  );

  const slips = result.slips.map((s) => {
    const obj = s.toSafeObject();
    const totalWithdrawn = (s.withdrawals || []).reduce(
      (acc, w) => acc + (Number(w.amount) || 0), 0,
    );
    obj.remainingAmount = s.amount - totalWithdrawn;
    obj.totalWithdrawn  = totalWithdrawn;
    return obj;
  });

  const totalCIT = slips.reduce((sum, s) => sum + s.remainingAmount, 0);

  return {
    cashInTransit: slips,
    totalCIT,
    total: result.total,
    page: result.page,
    limit: result.limit,
  };
};

// ─────────────────────────────────────────────────────────────────────────────

export default {
  createBankDepositSlip,
  confirmDeposit,
  cancelBankDepositSlip,
  withdrawFromBankDepositSlip,
  getCashInTransit,
  getBankDepositSlips,
  getBankDepositSlipById,
};

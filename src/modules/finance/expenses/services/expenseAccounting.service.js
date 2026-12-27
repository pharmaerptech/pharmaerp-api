import mongoose from "mongoose";
import ApiError from "../../../../utils/ApiError.js";
import Account from "../../chart-of-accounts/models/account.model.js";
import AccountBalance from "../../account-balances/models/accountBalance.model.js";
import BankAccount from "../../treasury/bank-management/bank-accounts/models/bankAccount.model.js";
import BankTransaction from "../../treasury/bank-management/bank-transactions/models/bankTransaction.model.js";
import {
  BANK_TRANSACTION_TYPE,
  BANK_TRANSACTION_DIRECTION,
  BANK_TRANSACTION_STATUS,
  BANK_TRANSACTION_PAYMENT_MODE,
  BANK_TRANSACTION_CATEGORY,
} from "../../treasury/bank-management/bank-transactions/constants/bankTransaction.constant.js";
import CashTransaction from "../../treasury/cash-management/cash-transactions/models/cashTransaction.model.js";
import cashTransactionService from "../../treasury/cash-management/cash-transactions/services/cashTransaction.service.js";
import {
  CASH_TRANSACTION_TYPE,
  CASH_TRANSACTION_DIRECTION,
  CASH_SETTLEMENT_STATUS,
  CASH_SOURCE_TYPE,
} from "../../treasury/cash-management/cash-transactions/constants/cashTransaction.constant.js";
import BranchCash from "../../treasury/cash-management/branch-cash/models/branchCash.model.js";
import branchCashRepository from "../../treasury/cash-management/branch-cash/repositories/branchCash.repository.js";
import CompanyCash from "../../treasury/cash-management/company-cash/models/companyCash.model.js";
import CompanyCashTransaction from "../../treasury/cash-management/company-cash/models/companyCashTransaction.model.js";
import companyCashRepository from "../../treasury/cash-management/company-cash/repositories/companyCash.repository.js";
import companyCashTransactionRepository from "../../treasury/cash-management/company-cash/repositories/companyCashTransaction.repository.js";
import {
  COMPANY_CASH_LEDGER_ACTION,
  COMPANY_CASH_SOURCE_TYPE,
  COMPANY_CASH_TX_DIRECTION,
  COMPANY_CASH_TX_STATUS,
} from "../../treasury/cash-management/company-cash/constants/companyCash.constant.js";
import { validateDenominationArray } from "../../treasury/cash-management/branch-cash/utils/denomination.util.js";
import findOrCreateSystemAccount, {
  getCounterCashClearingAccount,
} from "../../treasury/shared/findOrCreateSystemAccount.js";
import sequenceCounterService from "../../shared/sequenceCounter.service.js";
import {
  assertActiveTodaySession,
  isBusinessDayForTodayIST,
  isShiftForTodayIST,
} from "../../../operations/shared/sessionGuard.js";
import { BusinessDay } from "../../../operations/business-days/businessDay.model.js";
import { Shift } from "../../../operations/shifts/shift.model.js";
import { getISTParts } from "../../../../utils/istDate.js";
import {
  EXPENSE_PAYMENT_SOURCE_TYPE,
  EXPENSE_CASH_PARTITION,
  EXPENSE_PAYMENT_MODE,
  EXPENSE_CATEGORY_KIND,
} from "../constants/expense.constant.js";
import { maskAccountNumber } from "./expensePaymentSource.service.js";

export const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Computes exact 2-decimal ex-GST taxable amount, CGST/SGST/IGST split, and total payable.
 */
export const computeExpenseAmounts = ({
  baseAmount,
  isGstApplied = false,
  gstInclusive = false,
  gstRate = 0,
  isInterState = false,
  roundOffAmount = 0,
}) => {
  const base = round2(baseAmount);
  if (!Number.isFinite(base) || base <= 0) {
    throw new ApiError(400, "Expense amount must be greater than zero.");
  }

  const rate = isGstApplied ? Number(gstRate) || 0 : 0;
  let taxableAmount = base;
  let gstAmount = 0;

  if (isGstApplied && rate > 0) {
    if (gstInclusive) {
      taxableAmount = round2((base * 100) / (100 + rate));
      gstAmount = round2(base - taxableAmount);
    } else {
      taxableAmount = base;
      gstAmount = round2((base * rate) / 100);
    }
  }

  let cgstAmount = 0;
  let sgstAmount = 0;
  let igstAmount = 0;
  if (gstAmount > 0) {
    if (isInterState) {
      igstAmount = gstAmount;
    } else {
      cgstAmount = round2(gstAmount / 2);
      sgstAmount = round2(gstAmount - cgstAmount);
    }
  }

  const roundOff = round2(roundOffAmount || 0);
  const totalAmount = round2(taxableAmount + gstAmount + roundOff);
  if (totalAmount <= 0) {
    throw new ApiError(400, "Total expense amount must be greater than zero.");
  }

  return {
    baseAmount: base,
    isGstApplied: Boolean(isGstApplied && rate > 0),
    gstInclusive: Boolean(gstInclusive),
    gstRate: rate,
    isInterState: Boolean(isInterState),
    taxableAmount,
    cgstAmount,
    sgstAmount,
    igstAmount,
    gstAmount,
    roundOffAmount: roundOff,
    totalAmount,
  };
};

export const resolveExpensePayableAccount = async (
  workspaceId,
  companyId,
  userId,
  categoryKind,
  session = null
) => {
  if (categoryKind === EXPENSE_CATEGORY_KIND.SALARY) {
    return findOrCreateSystemAccount(
      workspaceId,
      companyId,
      userId,
      "SALARY-PAYABLE",
      "Salaries Payable",
      "LIABILITY",
      "LIABILITY",
      "CURRENT_LIABILITIES",
      "Current Liabilities",
      session
    );
  }
  return findOrCreateSystemAccount(
    workspaceId,
    companyId,
    userId,
    "SYS-EXPENSE-PAYABLE",
    "Accrued Expenses Payable",
    "LIABILITY",
    "LIABILITY",
    "CURRENT_LIABILITIES",
    "Current Liabilities",
    session
  );
};

export const resolveInputGstAccount = async (workspaceId, companyId, userId, session = null) =>
  findOrCreateSystemAccount(
    workspaceId,
    companyId,
    userId,
    "TAX-PAYABLE",
    "GST Tax Payable",
    "LIABILITY",
    "GST",
    "CURRENT_LIABILITIES",
    "Current Liabilities",
    session
  );

export const resolveRoundingAccount = async (workspaceId, companyId, userId, session = null) =>
  findOrCreateSystemAccount(
    workspaceId,
    companyId,
    userId,
    "MISC-EXPENSE",
    "Miscellaneous Operating Expenses",
    "EXPENSE",
    "EXPENSE",
    "OPERATING_EXPENSES",
    "Operating Expenses",
    session
  );

const mapExpenseModeToBankType = (mode) => {
  switch (mode) {
    case EXPENSE_PAYMENT_MODE.UPI:
      return { type: BANK_TRANSACTION_TYPE.UPI, mode: BANK_TRANSACTION_PAYMENT_MODE.UPI };
    case EXPENSE_PAYMENT_MODE.NEFT:
      return { type: BANK_TRANSACTION_TYPE.NEFT, mode: BANK_TRANSACTION_PAYMENT_MODE.NEFT };
    case EXPENSE_PAYMENT_MODE.RTGS:
      return { type: BANK_TRANSACTION_TYPE.RTGS, mode: BANK_TRANSACTION_PAYMENT_MODE.RTGS };
    case EXPENSE_PAYMENT_MODE.IMPS:
      return { type: BANK_TRANSACTION_TYPE.IMPS, mode: BANK_TRANSACTION_PAYMENT_MODE.IMPS };
    case EXPENSE_PAYMENT_MODE.CHEQUE:
      return { type: BANK_TRANSACTION_TYPE.CHEQUE, mode: BANK_TRANSACTION_PAYMENT_MODE.CHEQUE };
    case EXPENSE_PAYMENT_MODE.CARD:
      return { type: BANK_TRANSACTION_TYPE.OTHER, mode: BANK_TRANSACTION_PAYMENT_MODE.OTHER };
    case EXPENSE_PAYMENT_MODE.BANK_TRANSFER:
    default:
      return { type: BANK_TRANSACTION_TYPE.WITHDRAWAL, mode: BANK_TRANSACTION_PAYMENT_MODE.OTHER };
  }
};

/**
 * Computes signed ledger balance for a company BankAccount (`dr` positive, `cr` negative).
 */
export const getBankAccountAvailableBalance = async ({
  workspaceId,
  companyId,
  bankAccount,
  session = null,
}) => {
  const ledgerId = bankAccount?.ledgerAccountId?._id || bankAccount?.ledgerAccountId;
  if (!ledgerId) return 0;

  let balQuery = AccountBalance.findOne({
    accountId: ledgerId,
    companyId: bankAccount.companyId || companyId,
    workspaceId,
  }).select("balance balanceType");
  if (session) balQuery = balQuery.session(session);
  const balDoc = await balQuery.lean();

  if (balDoc) {
    const abs = round2(balDoc.balance || 0);
    const type = String(balDoc.balanceType || "dr").toLowerCase();
    return type === "dr" ? abs : -abs;
  }

  let accQuery = Account.findById(ledgerId).select("openingBalance openingBalanceType");
  if (session) accQuery = accQuery.session(session);
  const accDoc = await accQuery.lean();
  if (accDoc) {
    const abs = round2(accDoc.openingBalance || 0);
    const type = String(accDoc.openingBalanceType || "dr").toLowerCase();
    return type === "dr" ? abs : -abs;
  }
  return 0;
};

/**
 * Resolves the credit ledger account & pre-validates payment source BEFORE posting JV.
 */
export const preparePaymentSource = async ({
  workspaceId,
  companyId,
  userId,
  paymentInput,
  fallbackBranchId = null,
  isBusinessLevel = false,
  directCashPosting = false,
  session = null,
}) => {
  const payAmount = round2(paymentInput.amount);
  if (!Number.isFinite(payAmount) || payAmount <= 0) {
    throw new ApiError(400, "Payment amount must be greater than zero.");
  }

  if (paymentInput.sourceType === EXPENSE_PAYMENT_SOURCE_TYPE.COMPANY_CASH) {
    if (!isBusinessLevel) {
      throw new ApiError(403, "Only Business HQ users can pay using Company Cash.");
    }

    const companyCash = await CompanyCash.findOne({
      workspaceId,
      companyId,
      isActive: true,
    }).session(session);
    if (!companyCash || !companyCash.ledgerAccountId) {
      throw new ApiError(
        400,
        "Company Cash is not initialized for this company. Initialize Company Cash first."
      );
    }

    const { denominations: cleanDenoms } = validateDenominationArray(
      paymentInput.denominations || [],
      {
        expectedAmount: payAmount,
        requireNonEmpty: true,
        label: "company cash denominations",
      }
    );

    await companyCashRepository.validateSufficientDenominations(
      companyId,
      cleanDenoms,
      { session }
    );

    return {
      sourceType: EXPENSE_PAYMENT_SOURCE_TYPE.COMPANY_CASH,
      cashPartition: null,
      directCashPosting: true,
      paymentMode: EXPENSE_PAYMENT_MODE.CASH,
      payAmount,
      branchId: paymentInput.branchId || fallbackBranchId || null,
      branchCash: null,
      companyCash,
      denominations: cleanDenoms,
      creditAccountId: companyCash.ledgerAccountId,
      settlementStatus: null,
      shiftId: null,
      businessDayId: null,
      bankAccount: null,
      bankAccountSnapshot: null,
    };
  }

  if (paymentInput.sourceType === EXPENSE_PAYMENT_SOURCE_TYPE.CASH_COUNTER) {
    const partition = paymentInput.cashPartition || EXPENSE_CASH_PARTITION.RUNNING;
    if (partition === EXPENSE_CASH_PARTITION.FROZEN && !isBusinessLevel) {
      throw new ApiError(403, "Only Business HQ users can pay expenses from the Branch Vault (Frozen Cash).");
    }

    const branchId = paymentInput.branchId || fallbackBranchId;
    if (!branchId || !mongoose.Types.ObjectId.isValid(branchId)) {
      throw new ApiError(400, "A valid store branch is required to pay from Cash Counter.");
    }

    const branchCash = await BranchCash.findOne({
      workspaceId,
      companyId,
      branchId,
      isActive: true,
    }).session(session);
    if (!branchCash) {
      throw new ApiError(400, "Cash Counter is not initialized for this store branch.");
    }

    const { denominations: cleanDenoms } = validateDenominationArray(
      paymentInput.denominations || [],
      {
        expectedAmount: payAmount,
        requireNonEmpty: true,
        label: "cash denominations",
      }
    );

    let shift = null;
    let businessDay = null;
    let creditAccountId = branchCash.ledgerAccountId;
    let settlementStatus = CASH_SETTLEMENT_STATUS.DIRECT;

    if (partition === EXPENSE_CASH_PARTITION.RUNNING) {
      if (directCashPosting) {
        // Direct salary/advance Cash posting: NEVER wait for Shift or BusinessDay open/close!
        // Still guard mid-"closing" drawer count locks and attach active today session IDs if open.
        const activeDay = await BusinessDay.findOne({
          branchId,
          ...(companyId ? { companyId } : {}),
          status: { $in: ["open", "closing"] },
        })
          .select("_id status istDate businessDate")
          .session(session);
        if (activeDay?.status === "closing") {
          const err = new ApiError(
            409,
            "Business Day closing is currently in progress. Wait a moment or pay via Bank Account."
          );
          err.code = "BUSINESS_DAY_CLOSING_IN_PROGRESS";
          throw err;
        }

        const activeShift = await Shift.findOne({
          branchId,
          ...(companyId ? { companyId } : {}),
          status: { $in: ["open", "closing"] },
        })
          .select("_id status istDate date businessDayId")
          .session(session);
        if (activeShift?.status === "closing") {
          const err = new ApiError(
            409,
            "Shift closing is currently in progress. Wait a moment or pay via Bank Account."
          );
          err.code = "SHIFT_CLOSING_IN_PROGRESS";
          throw err;
        }

        if (activeDay && activeDay.status === "open" && isBusinessDayForTodayIST(activeDay)) {
          businessDay = activeDay;
        }
        if (activeShift && activeShift.status === "open" && isShiftForTodayIST(activeShift)) {
          shift = activeShift;
        }

        await branchCashRepository.validateSufficientRunningDenominations(
          branchId,
          companyId,
          cleanDenoms,
          { session }
        );
        // Post straight to dedicated Branch Cash (BCASH-*) ledger account with DIRECT status!
        creditAccountId = branchCash.ledgerAccountId;
        settlementStatus = CASH_SETTLEMENT_STATUS.DIRECT;
      } else {
        const active = await assertActiveTodaySession({
          branchId,
          companyId,
          operationLabel: "pay cash expense",
          session,
          requireShift: true,
          requireBusinessDay: true,
        });
        shift = active.shift;
        businessDay = active.businessDay;

        await branchCashRepository.validateSufficientRunningDenominations(
          branchId,
          companyId,
          cleanDenoms,
          { session }
        );
        const counterCashAccount = await getCounterCashClearingAccount(
          workspaceId,
          companyId,
          userId,
          session
        );
        creditAccountId = counterCashAccount._id;
        settlementStatus = CASH_SETTLEMENT_STATUS.PENDING_DAY_CLOSE;
      }
    } else {
      await branchCashRepository.validateSufficientFrozenDenominations(
        branchId,
        companyId,
        cleanDenoms,
        { session }
      );
    }

    return {
      sourceType: EXPENSE_PAYMENT_SOURCE_TYPE.CASH_COUNTER,
      cashPartition: partition,
      directCashPosting: Boolean(
        directCashPosting || partition === EXPENSE_CASH_PARTITION.FROZEN
      ),
      paymentMode: EXPENSE_PAYMENT_MODE.CASH,
      payAmount,
      branchId,
      branchCash,
      denominations: cleanDenoms,
      creditAccountId,
      settlementStatus,
      shiftId: shift?._id || null,
      businessDayId: businessDay?._id || null,
      bankAccount: null,
      bankAccountSnapshot: null,
    };
  }

  // BANK_ACCOUNT source — zero shift/business day dependency!
  const bankAccountId = paymentInput.bankAccountId;
  if (!bankAccountId || !mongoose.Types.ObjectId.isValid(bankAccountId)) {
    throw new ApiError(400, "A valid bank account is required for bank payments.");
  }

  const bankAccount = await BankAccount.findOne({
    _id: bankAccountId,
    workspaceId,
    companyId,
    isDeleted: false,
    isActive: true,
  })
    .populate("bankMasterId", "name shortName")
    .session(session);

  if (!bankAccount) {
    throw new ApiError(404, "Selected bank account was not found or is inactive.");
  }
  if (!bankAccount.ledgerAccountId) {
    throw new ApiError(400, "Selected bank account has no linked ledger account.");
  }

  const availableBalance = await getBankAccountAvailableBalance({
    workspaceId,
    companyId,
    bankAccount,
    session,
  });
  if (payAmount > availableBalance + 0.005) {
    const bankLabel = bankAccount.bankMasterId?.name || bankAccount.accountName || "Bank Account";
    throw new ApiError(
      400,
      `Insufficient balance in ${bankLabel} (${maskAccountNumber(bankAccount.accountNumber)}). Available: ₹${availableBalance.toFixed(
        2
      )}, Requested: ₹${payAmount.toFixed(2)}.`
    );
  }

  return {
    sourceType: EXPENSE_PAYMENT_SOURCE_TYPE.BANK_ACCOUNT,
    cashPartition: null,
    paymentMode: paymentInput.paymentMode || EXPENSE_PAYMENT_MODE.BANK_TRANSFER,
    payAmount,
    availableBalance,
    branchId: paymentInput.branchId || fallbackBranchId || null,
    branchCash: null,
    denominations: [],
    creditAccountId: bankAccount.ledgerAccountId,
    settlementStatus: null,
    shiftId: null,
    businessDayId: null,
    bankAccount,
    bankAccountSnapshot: {
      accountName: bankAccount.accountName || "",
      bankName: bankAccount.bankMasterId?.name || bankAccount.accountName || "",
      maskedAccountNumber: maskAccountNumber(bankAccount.accountNumber),
      ledgerAccountId: bankAccount.ledgerAccountId,
    },
  };
};

/**
 * Records the authoritative CashTransaction or BankTransaction AFTER the JV is created & posted.
 * Zero piggybacking on Shift.manualWithdrawals — Shift reads CashTransaction(sourceType: EXPENSE/EXPENSE_PAYMENT) directly!
 */
export const recordPaymentTreasuryEntry = async ({
  workspaceId,
  companyId,
  userId,
  expense,
  prepared,
  journalVoucher,
  expenseAccountId,
  sourceType,
  companyCashSourceType = null,
  voucherDate,
  referenceNumber = "",
  chequeNumber = "",
  chequeDate = null,
  note = "",
  session,
}) => {
  if (prepared.sourceType === EXPENSE_PAYMENT_SOURCE_TYPE.COMPANY_CASH) {
    await companyCashRepository.subtractDenominations(
      companyId,
      prepared.denominations,
      userId,
      { session }
    );

    const resolvedSourceType =
      companyCashSourceType ||
      (sourceType === CASH_SOURCE_TYPE.EXPENSE_PAYMENT
        ? COMPANY_CASH_SOURCE_TYPE.EXPENSE_PAYMENT
        : COMPANY_CASH_SOURCE_TYPE.EXPENSE);

    const ledgerAction =
      resolvedSourceType === COMPANY_CASH_SOURCE_TYPE.SALARY_ADVANCE
        ? COMPANY_CASH_LEDGER_ACTION.SALARY_ADVANCE
        : resolvedSourceType === COMPANY_CASH_SOURCE_TYPE.SALARY
          ? COMPANY_CASH_LEDGER_ACTION.SALARY
          : COMPANY_CASH_LEDGER_ACTION.EXPENSE;

    const cctNo = await companyCashTransactionRepository.getNextTransactionNumber(
      companyId,
      workspaceId,
      { session }
    );

    const cct = await companyCashTransactionRepository.createTransaction(
      {
        workspaceId,
        companyId,
        transactionNumber: cctNo,
        transactionDate: voucherDate,
        direction: COMPANY_CASH_TX_DIRECTION.DEBIT,
        sourceType: resolvedSourceType,
        sourceId: expense._id,
        branchId: prepared.branchId || expense.branchId || null,
        amount: prepared.payAmount,
        denominations: prepared.denominations,
        referenceNumber: referenceNumber || expense.expenseNumber,
        narration: note || `Expense ${expense.expenseNumber}: ${expense.title}`,
        counterpartyAccountId: expenseAccountId,
        cashLedgerAccountId: prepared.creditAccountId,
        journalVoucherId: journalVoucher._id,
        status: COMPANY_CASH_TX_STATUS.POSTED,
        createdBy: userId,
      },
      { session }
    );

    await companyCashRepository.pushCashLedgerEntry(
      companyId,
      {
        action: ledgerAction,
        amount: prepared.payAmount,
        note: note || `Expense ${expense.expenseNumber}: ${expense.title}`,
        referenceNumber: cct.transactionNumber,
        userId,
        date: voucherDate,
      },
      { session }
    );

    return {
      cashTransactionId: null,
      companyCashTransactionId: cct._id,
      bankTransactionId: null,
    };
  }

  if (prepared.sourceType === EXPENSE_PAYMENT_SOURCE_TYPE.CASH_COUNTER) {
    const ct = await cashTransactionService.createCashTransaction(
      workspaceId,
      companyId,
      userId,
      {
        transactionDate: voucherDate,
        transactionType: CASH_TRANSACTION_TYPE.EXPENSE,
        direction: CASH_TRANSACTION_DIRECTION.DEBIT,
        amount: prepared.payAmount,
        referenceNumber: referenceNumber || expense.expenseNumber,
        narration: note || `Expense ${expense.expenseNumber}: ${expense.title}`,
        counterpartyAccountId: expenseAccountId,
        denominations: prepared.denominations,
        branchId: prepared.branchId,
        partition: prepared.cashPartition,
        sourceType, // CASH_SOURCE_TYPE.EXPENSE or CASH_SOURCE_TYPE.EXPENSE_PAYMENT
        sourceId: expense._id,
        postDirectlyToBranchCash: Boolean(
          prepared.directCashPosting ||
            prepared.cashPartition === EXPENSE_CASH_PARTITION.FROZEN
        ),
        preLoadedBranchCash: prepared.branchCash,
        existingJournalVoucherId: journalVoucher._id,
        shiftId: prepared.shiftId,
        businessDayId: prepared.businessDayId,
      },
      { session }
    );

    if (prepared.cashPartition === EXPENSE_CASH_PARTITION.FROZEN) {
      await branchCashRepository.pushFrozenLedgerEntry(
        prepared.branchId,
        companyId,
        {
          action: "withdrawal",
          amount: prepared.payAmount,
          note: note || `Expense ${expense.expenseNumber}: ${expense.title}`,
          shiftId: null,
          userId,
          date: voucherDate,
        },
        { session }
      );
    }

    return { cashTransactionId: ct._id, bankTransactionId: null };
  }

  // BANK_ACCOUNT: write directly via repository inside the same transaction (avoids broken bankTransaction.service bugs!)
  const { type, mode } = mapExpenseModeToBankType(prepared.paymentMode);
  const year = getISTParts(new Date()).year;
  const txNo = await sequenceCounterService.generateFormattedNumber(companyId, "BT", "BT", {
    year,
    padLength: 5,
    session,
  });

  const [bt] = await BankTransaction.create(
    [
      {
        workspaceId,
        companyId,
        transactionNumber: txNo,
        transactionDate: voucherDate,
        bankAccountId: prepared.bankAccount._id,
        transactionType: type,
        paymentMode: mode,
        category: BANK_TRANSACTION_CATEGORY.DIRECT_EXPENSE,
        direction: BANK_TRANSACTION_DIRECTION.DEBIT,
        amount: prepared.payAmount,
        referenceNumber: referenceNumber || chequeNumber || expense.expenseNumber,
        narration: note || `Expense ${expense.expenseNumber}: ${expense.title}`,
        counterpartyAccountId: expenseAccountId,
        journalVoucherId: journalVoucher._id,
        status: BANK_TRANSACTION_STATUS.POSTED,
        postedAt: new Date(),
        postedBy: userId,
        createdBy: userId,
      },
    ],
    { session }
  );

  return { cashTransactionId: null, bankTransactionId: bt._id };
};

/**
 * Checks whether a POSTED expense is legally cancellable (returns block reason + machine code).
 */
export const evaluateCancellationEligibility = async (expense, { session = null } = {}) => {
  if (!expense) {
    return { canCancel: false, blockCode: "NOT_FOUND", blockReason: "Expense not found." };
  }
  if (expense.status === "CANCELLED") {
    return { canCancel: false, blockCode: "ALREADY_CANCELLED", blockReason: "Expense is already cancelled." };
  }
  if (expense.status === "DRAFT") {
    return { canCancel: true, blockCode: null, blockReason: null };
  }

  const activePayments = (expense.payments || []).filter((p) => p.status !== "CANCELLED");
  for (const p of activePayments) {
    if (p.sourceType === EXPENSE_PAYMENT_SOURCE_TYPE.CASH_COUNTER && p.cashTransactionId) {
      let ctQuery = CashTransaction.findById(p.cashTransactionId).select(
        "settlementStatus status shiftId businessDayId"
      );
      if (session) ctQuery = ctQuery.session(session);
      const ct = await ctQuery.lean();

      if (ct?.settlementStatus === CASH_SETTLEMENT_STATUS.SETTLED) {
        return {
          canCancel: false,
          blockCode: "EXPENSE_CASH_ALREADY_SETTLED",
          blockReason:
            "A cash payment on this expense has already been consolidated in Business Day Close. Post a reversing adjustment Journal Voucher instead.",
        };
      }

      if (p.cashPartition === EXPENSE_CASH_PARTITION.RUNNING) {
        const isDirectCash = ct?.settlementStatus === CASH_SETTLEMENT_STATUS.DIRECT;
        const bdId = ct?.businessDayId || p.businessDayId;
        if (bdId) {
          let bdQ = BusinessDay.findById(bdId).select("status");
          if (session) bdQ = bdQ.session(session);
          const bd = await bdQ.lean();
          if (bd && (isDirectCash ? bd.status === "closing" : bd.status !== "open")) {
            return {
              canCancel: false,
              blockCode:
                bd.status === "closing"
                  ? "BUSINESS_DAY_CLOSING_IN_PROGRESS"
                  : "BUSINESS_DAY_CLOSED",
              blockReason:
                bd.status === "closing"
                  ? "Business Day closing is currently in progress. Try again after aborting or post a reversing Journal Voucher."
                  : "The Business Day for this cash expense is already closed. Post a reversing adjustment Journal Voucher instead.",
            };
          }
        }
        const shId = ct?.shiftId || p.shiftId;
        if (shId) {
          let shQ = Shift.findById(shId).select("status");
          if (session) shQ = shQ.session(session);
          const sh = await shQ.lean();
          if (sh && (isDirectCash ? sh.status === "closing" : sh.status !== "open")) {
            return {
              canCancel: false,
              blockCode:
                sh.status === "closing" ? "SHIFT_CLOSING_IN_PROGRESS" : "SHIFT_CLOSED",
              blockReason:
                sh.status === "closing"
                  ? "Shift closing is currently in progress. Abort shift closing first or post a reversing Journal Voucher."
                  : "The Shift for this cash expense is already closed. Post a reversing adjustment Journal Voucher instead.",
            };
          }
        }
      }
    }
  }

  return { canCancel: true, blockCode: null, blockReason: null };
};

export const resolveStaffAdvanceAccount = async (
  workspaceId,
  companyId,
  userId,
  session = null
) => {
  return findOrCreateSystemAccount(
    workspaceId,
    companyId,
    userId,
    "STAFF-SALARY-ADVANCE",
    "Staff Salary Advances",
    "ASSET",
    "EXPENSE",
    "CURRENT_ASSETS",
    "Current Assets",
    session
  );
};

/**
 * Validates and prepares single (CASH or BANK) or dual (SPLIT: Cash + Bank) salary payment sources.
 */
export const prepareSalaryPayments = async ({
  workspaceId,
  companyId,
  userId,
  netPayable,
  paymentSplitMode = "CASH",
  cashPayment = null,
  bankPayment = null,
  fallbackBranchId = null,
  isBusinessLevel = false,
  session = null,
}) => {
  const target = round2(netPayable);
  if (target <= 0) {
    return {
      preparedCash: null,
      preparedBank: null,
      preparedList: [],
      cashAmount: 0,
      bankAmount: 0,
    };
  }

  if (paymentSplitMode === "CASH" || paymentSplitMode === "COMPANY_CASH") {
    if (!cashPayment) {
      throw new ApiError(400, "Cash payment details are required for Cash payout.");
    }
    if (isBusinessLevel && cashPayment.sourceType === EXPENSE_PAYMENT_SOURCE_TYPE.CASH_COUNTER) {
      throw new ApiError(
        400,
        "At Company level, salary cash payments must use Company Cash instead of Branch Cash."
      );
    }
    const resolvedCashSourceType = isBusinessLevel
      ? EXPENSE_PAYMENT_SOURCE_TYPE.COMPANY_CASH
      : paymentSplitMode === "COMPANY_CASH" ||
          cashPayment.sourceType === EXPENSE_PAYMENT_SOURCE_TYPE.COMPANY_CASH
        ? EXPENSE_PAYMENT_SOURCE_TYPE.COMPANY_CASH
        : EXPENSE_PAYMENT_SOURCE_TYPE.CASH_COUNTER;

    const preparedCash = await preparePaymentSource({
      workspaceId,
      companyId,
      userId,
      paymentInput: {
        ...cashPayment,
        sourceType: resolvedCashSourceType,
        cashPartition:
          resolvedCashSourceType === EXPENSE_PAYMENT_SOURCE_TYPE.COMPANY_CASH
            ? null
            : cashPayment.cashPartition,
        paymentMode: EXPENSE_PAYMENT_MODE.CASH,
        amount: target,
      },
      fallbackBranchId,
      isBusinessLevel,
      directCashPosting: true,
      session,
    });
    return {
      preparedCash,
      preparedBank: null,
      preparedList: [preparedCash],
      cashAmount: preparedCash.payAmount,
      bankAmount: 0,
    };
  }

  if (paymentSplitMode === "BANK") {
    if (!bankPayment) {
      throw new ApiError(400, "Bank Account payment details are required for Bank payout.");
    }
    const preparedBank = await preparePaymentSource({
      workspaceId,
      companyId,
      userId,
      paymentInput: {
        ...bankPayment,
        sourceType: EXPENSE_PAYMENT_SOURCE_TYPE.BANK_ACCOUNT,
        amount: target,
      },
      fallbackBranchId,
      isBusinessLevel,
      session,
    });
    return {
      preparedCash: null,
      preparedBank,
      preparedList: [preparedBank],
      cashAmount: 0,
      bankAmount: preparedBank.payAmount,
    };
  }

  if (paymentSplitMode === "SPLIT") {
    const cashAmt = round2(cashPayment?.amount || 0);
    const bankAmt = round2(bankPayment?.amount || 0);

    if (cashAmt <= 0 || bankAmt <= 0) {
      throw new ApiError(
        400,
        isBusinessLevel
          ? "Split payment requires both Company Cash and Bank Account amounts greater than zero."
          : "Split payment requires both Cash Counter and Bank Account amounts greater than zero."
      );
    }
    if (Math.abs(round2(cashAmt + bankAmt) - target) > 0.01) {
      throw new ApiError(
        400,
        `Cash (₹${cashAmt.toFixed(2)}) + Bank (₹${bankAmt.toFixed(
          2
        )}) must equal Net Payable (₹${target.toFixed(2)}).`
      );
    }

    if (isBusinessLevel && cashPayment?.sourceType === EXPENSE_PAYMENT_SOURCE_TYPE.CASH_COUNTER) {
      throw new ApiError(
        400,
        "At Company level, salary cash payments must use Company Cash instead of Branch Cash."
      );
    }

    const splitCashSourceType = isBusinessLevel
      ? EXPENSE_PAYMENT_SOURCE_TYPE.COMPANY_CASH
      : cashPayment?.sourceType === EXPENSE_PAYMENT_SOURCE_TYPE.COMPANY_CASH
        ? EXPENSE_PAYMENT_SOURCE_TYPE.COMPANY_CASH
        : EXPENSE_PAYMENT_SOURCE_TYPE.CASH_COUNTER;

    const preparedCash = await preparePaymentSource({
      workspaceId,
      companyId,
      userId,
      paymentInput: {
        ...cashPayment,
        sourceType: splitCashSourceType,
        cashPartition:
          splitCashSourceType === EXPENSE_PAYMENT_SOURCE_TYPE.COMPANY_CASH
            ? null
            : cashPayment?.cashPartition,
        paymentMode: EXPENSE_PAYMENT_MODE.CASH,
        amount: cashAmt,
      },
      fallbackBranchId,
      isBusinessLevel,
      directCashPosting: true,
      session,
    });

    const preparedBank = await preparePaymentSource({
      workspaceId,
      companyId,
      userId,
      paymentInput: {
        ...bankPayment,
        sourceType: EXPENSE_PAYMENT_SOURCE_TYPE.BANK_ACCOUNT,
        amount: bankAmt,
      },
      fallbackBranchId,
      isBusinessLevel,
      session,
    });

    return {
      preparedCash,
      preparedBank,
      preparedList: [preparedCash, preparedBank],
      cashAmount: preparedCash.payAmount,
      bankAmount: preparedBank.payAmount,
    };
  }

  throw new ApiError(400, "Invalid salary payment mode. Use CASH, BANK, or SPLIT.");
};

export { CompanyCashTransaction };

export default {
  round2,
  computeExpenseAmounts,
  resolveExpensePayableAccount,
  resolveStaffAdvanceAccount,
  resolveInputGstAccount,
  resolveRoundingAccount,
  getBankAccountAvailableBalance,
  preparePaymentSource,
  prepareSalaryPayments,
  recordPaymentTreasuryEntry,
  evaluateCancellationEligibility,
  CASH_SOURCE_TYPE,
};

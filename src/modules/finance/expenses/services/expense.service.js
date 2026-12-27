import mongoose from "mongoose";
import ApiError from "../../../../utils/ApiError.js";
import Account from "../../chart-of-accounts/models/account.model.js";
import JournalLine from "../../journal-vouchers/models/journalLine.model.js";
import JournalVoucher from "../../journal-vouchers/models/journalVoucher.model.js";
import journalVoucherService from "../../journal-vouchers/services/journalVoucher.service.js";
import journalCancellationService from "../../journal-vouchers/services/journalCancellation.service.js";
import financialPeriodRepository from "../../financial-periods/repositories/financialPeriod.repository.js";
import { VOUCHER_TYPE } from "../../journal-vouchers/constants/voucherType.constant.js";
import { VOUCHER_STATUS } from "../../journal-vouchers/constants/voucherStatus.constant.js";
import cashTransactionService from "../../treasury/cash-management/cash-transactions/services/cashTransaction.service.js";
import { CASH_SOURCE_TYPE } from "../../treasury/cash-management/cash-transactions/constants/cashTransaction.constant.js";
import CompanyCashTransaction from "../../treasury/cash-management/company-cash/models/companyCashTransaction.model.js";
import companyCashRepository from "../../treasury/cash-management/company-cash/repositories/companyCash.repository.js";
import {
  COMPANY_CASH_LEDGER_ACTION,
  COMPANY_CASH_TX_STATUS,
} from "../../treasury/cash-management/company-cash/constants/companyCash.constant.js";
import BankTransaction from "../../treasury/bank-management/bank-transactions/models/bankTransaction.model.js";
import { BANK_TRANSACTION_STATUS } from "../../treasury/bank-management/bank-transactions/constants/bankTransaction.constant.js";
import sequenceCounterService from "../../shared/sequenceCounter.service.js";
import { getISTDateString, getISTDayBounds, getISTParts } from "../../../../utils/istDate.js";
import Employee from "../../../employees/models/employee.model.js";
import employeeLedgerService from "../../../employees/services/employeeLedger.service.js";
import Expense from "../models/expense.model.js";
import ExpenseCategory from "../models/expenseCategory.model.js";
import expenseRepository from "../repositories/expense.repository.js";
import expenseCategoryService from "./expenseCategory.service.js";
import expenseAccountingService, { round2 } from "./expenseAccounting.service.js";
import {
  EXPENSE_STATUS,
  EXPENSE_PAYMENT_STATUS,
  EXPENSE_PAYMENT_SOURCE_TYPE,
  EXPENSE_PAYMENT_RECORD_STATUS,
  EXPENSE_CATEGORY_KIND,
} from "../constants/expense.constant.js";

const buildActor = (user) => ({
  id: user?._id || user?.id || null,
  name: user?.fullName || user?.name || [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim() || "",
  email: user?.email || "",
});

/**
 * Preserves current time-of-day when given a YYYY-MM-DD date string (Phase 41/45 rule).
 */
export const resolveExpenseDate = (rawDate) => {
  if (!rawDate) return { date: new Date(), istDate: getISTDateString(new Date()) };
  if (rawDate instanceof Date) return { date: rawDate, istDate: getISTDateString(rawDate) };
  const trimmed = String(rawDate).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const todayIst = getISTDateString(new Date());
    if (trimmed === todayIst) {
      return { date: new Date(), istDate: trimmed };
    }
    const nowParts = getISTParts(new Date());
    const bounds = getISTDayBounds(trimmed);
    const msOffset =
      ((nowParts.hour * 60 + nowParts.minute) * 60 + nowParts.second) * 1000;
    return {
      date: new Date(bounds.startOfDay.getTime() + msOffset),
      istDate: trimmed,
    };
  }
  const d = new Date(rawDate);
  if (Number.isNaN(d.getTime())) {
    throw new ApiError(400, "Invalid expenseDate format");
  }
  return { date: d, istDate: getISTDateString(d) };
};

const resolveCategoryAndAccount = async ({
  workspaceId,
  companyId,
  categoryId,
  expenseAccountId,
  isStoreLevel,
  session,
}) => {
  let category = null;
  let account = null;

  if (categoryId) {
    category = await ExpenseCategory.findOne({
      _id: categoryId,
      workspaceId,
      companyId,
      isDeleted: false,
    }).session(session);
    if (!category) throw new ApiError(404, "Expense category not found.");
    if (category.status !== "active") {
      throw new ApiError(400, `Expense category '${category.categoryName}' is inactive.`);
    }
    if (isStoreLevel && !category.isStoreAllowed) {
      throw new ApiError(403, `Expense category '${category.categoryName}' is restricted to Business HQ.`);
    }
    account = await Account.findOne({
      _id: category.ledgerAccountId,
      workspaceId,
      companyId,
      isDeleted: false,
    }).session(session);
  } else if (expenseAccountId) {
    if (isStoreLevel) {
      throw new ApiError(403, "Direct ledger account selection is restricted to Business HQ.");
    }
    account = await Account.findOne({
      _id: expenseAccountId,
      workspaceId,
      companyId,
      isDeleted: false,
    }).session(session);
  }

  expenseCategoryService.assertValidOperatingExpenseAccount(account);

  return {
    category,
    account,
    categoryNameSnapshot: category?.categoryName || account.accountName,
    categoryKind: category?.categoryKind || EXPENSE_CATEGORY_KIND.GENERAL,
  };
};

const buildExpenseCreationLines = async ({
  workspaceId,
  companyId,
  userId,
  amounts,
  expenseAccountId,
  categoryKind,
  preparedPayment,
  narration,
  session,
}) => {
  const lines = [
    {
      accountId: String(expenseAccountId),
      debit: amounts.taxableAmount,
      credit: 0,
      narration,
    },
  ];

  if (amounts.gstAmount > 0) {
    const taxAccount = await expenseAccountingService.resolveInputGstAccount(
      workspaceId,
      companyId,
      userId,
      session
    );
    lines.push({
      accountId: String(taxAccount._id),
      debit: amounts.gstAmount,
      credit: 0,
      narration: `Input GST (${amounts.gstRate}%) — ${narration}`,
    });
  }

  if (Math.abs(amounts.roundOffAmount) >= 0.01) {
    const roundAcc = await expenseAccountingService.resolveRoundingAccount(
      workspaceId,
      companyId,
      userId,
      session
    );
    lines.push({
      accountId: String(roundAcc._id),
      debit: amounts.roundOffAmount > 0 ? amounts.roundOffAmount : 0,
      credit: amounts.roundOffAmount < 0 ? Math.abs(amounts.roundOffAmount) : 0,
      narration: `Round-off — ${narration}`,
    });
  }

  const paidNow = preparedPayment ? preparedPayment.payAmount : 0;
  const dueNow = round2(amounts.totalAmount - paidNow);

  if (paidNow > 0 && preparedPayment) {
    lines.push({
      accountId: String(preparedPayment.creditAccountId),
      debit: 0,
      credit: paidNow,
      narration: `Paid via ${preparedPayment.paymentMode} — ${narration}`,
    });
  }

  let payableAccountId = null;
  if (dueNow > 0.005) {
    const payableAcc = await expenseAccountingService.resolveExpensePayableAccount(
      workspaceId,
      companyId,
      userId,
      categoryKind,
      session
    );
    payableAccountId = payableAcc._id;
    lines.push({
      accountId: String(payableAcc._id),
      debit: 0,
      credit: dueNow,
      narration: `Payable — ${narration}`,
    });
  }

  return { lines, paidNow, dueNow: Math.max(0, dueNow), payableAccountId };
};

const derivePaymentStatus = (paidAmount, totalAmount) => {
  if (paidAmount <= 0.005) return EXPENSE_PAYMENT_STATUS.UNPAID;
  if (totalAmount - paidAmount <= 0.005) return EXPENSE_PAYMENT_STATUS.PAID;
  return EXPENSE_PAYMENT_STATUS.PARTIAL;
};

// ─────────────────────────────────────────────────────────────────────────────
// CREATE EXPENSE (DRAFT or POSTED + Optional Initial Full/Partial Payment)
// ─────────────────────────────────────────────────────────────────────────────
const createExpense = async (
  workspaceId,
  companyId,
  user,
  payload,
  { branchId = null, isStoreLevel = false } = {}
) => {
  if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
    throw new ApiError(400, "Select a single company before recording an expense.");
  }
  const actor = buildActor(user);

  // Idempotency replay check before starting a write transaction
  if (payload.idempotencyKey) {
    const existing = await expenseRepository.findByIdempotencyKey(
      companyId,
      payload.idempotencyKey
    );
    if (existing) {
      return getExpenseById(existing._id, workspaceId, companyId);
    }
  }

  const effectiveBranchId = isStoreLevel ? branchId : payload.branchId || branchId || null;
  if (isStoreLevel && !effectiveBranchId) {
    throw new ApiError(400, "An active store branch is required to record a store expense.");
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const { date: expenseDate, istDate } = resolveExpenseDate(payload.expenseDate);
    const targetStatus = payload.status || EXPENSE_STATUS.POSTED;

    // Validate open financial period (always on POSTED)
    let period = null;
    if (targetStatus === EXPENSE_STATUS.POSTED) {
      period = await financialPeriodRepository.assertPeriodOpen(
        companyId,
        workspaceId,
        expenseDate,
        { session }
      );
    } else {
      period = await financialPeriodRepository.findPeriodByDate(
        companyId,
        workspaceId,
        expenseDate,
        "YEAR",
        { session }
      );
    }

    const { category, account, categoryNameSnapshot, categoryKind } =
      await resolveCategoryAndAccount({
        workspaceId,
        companyId,
        categoryId: payload.categoryId || null,
        expenseAccountId: payload.expenseAccountId || null,
        isStoreLevel,
        session,
      });

    const amounts = expenseAccountingService.computeExpenseAmounts({
      baseAmount: payload.baseAmount,
      isGstApplied: payload.isGstApplied,
      gstInclusive: payload.gstInclusive,
      gstRate: payload.gstRate,
      isInterState: payload.isInterState,
      roundOffAmount: payload.roundOffAmount,
    });

    const settlementMode = payload.settlementMode || "FULL";
    let preparedPayment = null;

    if (targetStatus === EXPENSE_STATUS.POSTED && settlementMode !== "UNPAID") {
      if (!payload.initialPayment) {
        throw new ApiError(
          400,
          "Payment details (Cash Counter or Bank Account) are required for FULL or PARTIAL settlement."
        );
      }
      const payAmt =
        settlementMode === "FULL"
          ? amounts.totalAmount
          : round2(payload.initialPayment.amount);

      if (payAmt > amounts.totalAmount + 0.005) {
        throw new ApiError(
          400,
          `Initial payment (₹${payAmt.toFixed(2)}) cannot exceed total expense (₹${amounts.totalAmount.toFixed(2)}).`
        );
      }

      preparedPayment = await expenseAccountingService.preparePaymentSource({
        workspaceId,
        companyId,
        userId: actor.id,
        paymentInput: { ...payload.initialPayment, amount: payAmt },
        fallbackBranchId: effectiveBranchId,
        isBusinessLevel: !isStoreLevel,
        directCashPosting: categoryKind === EXPENSE_CATEGORY_KIND.SALARY,
        session,
      });
    }

    const year = getISTParts(expenseDate).year;
    const expenseNumber = await sequenceCounterService.generateFormattedNumber(
      companyId,
      "EXPENSE_DOC",
      "EXP",
      { year, padLength: 5, session }
    );

    const paidNow = preparedPayment ? preparedPayment.payAmount : 0;
    const dueNow = round2(amounts.totalAmount - paidNow);
    const paymentStatus = derivePaymentStatus(paidNow, amounts.totalAmount);

    const expenseDoc = await expenseRepository.createExpense(
      {
        workspaceId,
        companyId,
        branchId: effectiveBranchId,
        expenseNumber,
        expenseDate,
        istDate,
        financialPeriodId: period?._id || null,
        categoryId: category?._id || null,
        categoryNameSnapshot,
        categoryKind,
        expenseAccountId: account._id,
        expenseAccountCodeSnapshot: account.accountCode,
        expenseAccountNameSnapshot: account.accountName,
        title: payload.title.trim(),
        notes: payload.notes || "",
        payeeName: payload.payeeName || "",
        payeePhone: payload.payeePhone || "",
        payeeGstin: payload.payeeGstin || "",
        billReferenceNumber: payload.billReferenceNumber || "",
        periodMeta: payload.periodMeta || {},
        ...amounts,
        paidAmount: targetStatus === EXPENSE_STATUS.POSTED ? paidNow : 0,
        dueAmount: targetStatus === EXPENSE_STATUS.POSTED ? Math.max(0, dueNow) : amounts.totalAmount,
        status: targetStatus,
        paymentStatus: targetStatus === EXPENSE_STATUS.POSTED ? paymentStatus : EXPENSE_PAYMENT_STATUS.UNPAID,
        payments: [],
        createdFromLevel: isStoreLevel ? "store" : "business",
        idempotencyKey: payload.idempotencyKey || null,
        tags: payload.tags || [],
        postedAt: targetStatus === EXPENSE_STATUS.POSTED ? new Date() : null,
        postedBy: targetStatus === EXPENSE_STATUS.POSTED ? actor.id : null,
        postedByName: targetStatus === EXPENSE_STATUS.POSTED ? actor.name : "",
        createdBy: actor.id,
        createdByName: actor.name,
        createdByEmail: actor.email,
      },
      { session }
    );

    if (targetStatus === EXPENSE_STATUS.POSTED) {
      const narration = `Expense ${expenseNumber}: ${payload.title.trim()}${
        payload.payeeName ? ` (${payload.payeeName})` : ""
      }`;

      const { lines, payableAccountId } = await buildExpenseCreationLines({
        workspaceId,
        companyId,
        userId: actor.id,
        amounts,
        expenseAccountId: account._id,
        categoryKind,
        preparedPayment,
        narration,
        session,
      });

      const jv = await journalVoucherService.createJournalVoucher(
        workspaceId,
        companyId,
        actor.id,
        {
          lines,
          voucherDate: expenseDate,
          voucherType: VOUCHER_TYPE.EXPENSE,
          referenceNumber: payload.billReferenceNumber || expenseNumber,
          narration,
          status: VOUCHER_STATUS.POSTED,
        },
        { session }
      );

      expenseDoc.journalVoucherId = jv._id;
      expenseDoc.journalVoucherNumber = jv.voucherNumber;
      expenseDoc.payableAccountId = payableAccountId;

      if (preparedPayment) {
        const treasuryIds = await expenseAccountingService.recordPaymentTreasuryEntry({
          workspaceId,
          companyId,
          userId: actor.id,
          expense: expenseDoc,
          prepared: preparedPayment,
          journalVoucher: jv,
          expenseAccountId: account._id,
          sourceType: CASH_SOURCE_TYPE.EXPENSE,
          voucherDate: expenseDate,
          referenceNumber: payload.initialPayment.referenceNumber || expenseNumber,
          chequeNumber: payload.initialPayment.chequeNumber || "",
          chequeDate: payload.initialPayment.chequeDate || null,
          note: payload.initialPayment.note || narration,
          session,
        });

        expenseDoc.payments.push({
          paidAt: payload.initialPayment.paidAt ? new Date(payload.initialPayment.paidAt) : expenseDate,
          istDate,
          amount: preparedPayment.payAmount,
          sourceType: preparedPayment.sourceType,
          cashPartition: preparedPayment.cashPartition,
          paymentMode: preparedPayment.paymentMode,
          branchId: preparedPayment.branchId,
          bankAccountId: preparedPayment.bankAccount?._id || null,
          bankAccountSnapshot: preparedPayment.bankAccountSnapshot || {},
          denominations: preparedPayment.denominations,
          referenceNumber: payload.initialPayment.referenceNumber || "",
          chequeNumber: payload.initialPayment.chequeNumber || "",
          chequeDate: payload.initialPayment.chequeDate || null,
          note: payload.initialPayment.note || "",
          shiftId: preparedPayment.shiftId,
          businessDayId: preparedPayment.businessDayId,
          cashTransactionId: treasuryIds.cashTransactionId || null,
          companyCashTransactionId: treasuryIds.companyCashTransactionId || null,
          bankTransactionId: treasuryIds.bankTransactionId || null,
          journalVoucherId: jv._id,
          journalVoucherNumber: jv.voucherNumber,
          status: EXPENSE_PAYMENT_RECORD_STATUS.POSTED,
          createdBy: actor.id,
          createdByName: actor.name,
        });
      }

      await expenseDoc.save({ session });
    }

    await session.commitTransaction();

    return getExpenseById(expenseDoc._id, workspaceId, companyId);
  } catch (err) {
    if (typeof session.inTransaction === "function" ? session.inTransaction() : true) {
      await session.abortTransaction();
    }
    throw err;
  } finally {
    session.endSession();
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST DRAFT EXPENSE
// ─────────────────────────────────────────────────────────────────────────────
const postDraftExpense = async (
  expenseId,
  workspaceId,
  companyId,
  user,
  payload = {},
  { branchId = null, isStoreLevel = false } = {}
) => {
  if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
    throw new ApiError(400, "Select a single company before posting an expense.");
  }
  const actor = buildActor(user);
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const expense = await Expense.findOne({
      _id: expenseId,
      workspaceId,
      companyId,
      isDeleted: false,
    }).session(session);
    if (!expense) throw new ApiError(404, "Expense not found.");
    if (isStoreLevel && branchId && String(expense.branchId) !== String(branchId)) {
      throw new ApiError(403, "You can only post expenses belonging to your active store branch.");
    }
    if (expense.status !== EXPENSE_STATUS.DRAFT) {
      throw new ApiError(400, `Only DRAFT expenses can be posted (current status: ${expense.status}).`);
    }

    const period = await financialPeriodRepository.assertPeriodOpen(
      companyId,
      workspaceId,
      expense.expenseDate,
      { session }
    );

    const settlementMode = payload.settlementMode || "UNPAID";
    let preparedPayment = null;
    if (settlementMode !== "UNPAID") {
      if (!payload.initialPayment) {
        throw new ApiError(400, "Payment details are required for FULL or PARTIAL settlement.");
      }
      const payAmt =
        settlementMode === "FULL"
          ? expense.totalAmount
          : round2(payload.initialPayment.amount);
      if (payAmt > expense.totalAmount + 0.005) {
        throw new ApiError(400, "Payment amount exceeds expense total.");
      }
      preparedPayment = await expenseAccountingService.preparePaymentSource({
        workspaceId,
        companyId,
        userId: actor.id,
        paymentInput: { ...payload.initialPayment, amount: payAmt },
        fallbackBranchId: expense.branchId || branchId,
        isBusinessLevel: !isStoreLevel,
        directCashPosting:
          expense.categoryKind === EXPENSE_CATEGORY_KIND.SALARY || Boolean(expense.employeeId),
        session,
      });
    }

    const narration = `Expense ${expense.expenseNumber}: ${expense.title}${
      expense.payeeName ? ` (${expense.payeeName})` : ""
    }`;

    const amounts = {
      taxableAmount: expense.taxableAmount,
      gstAmount: expense.gstAmount,
      gstRate: expense.gstRate,
      roundOffAmount: expense.roundOffAmount,
      totalAmount: expense.totalAmount,
    };

    const { lines, paidNow, dueNow, payableAccountId } = await buildExpenseCreationLines({
      workspaceId,
      companyId,
      userId: actor.id,
      amounts,
      expenseAccountId: expense.expenseAccountId,
      categoryKind: expense.categoryKind,
      preparedPayment,
      narration,
      session,
    });

    const jv = await journalVoucherService.createJournalVoucher(
      workspaceId,
      companyId,
      actor.id,
      {
        lines,
        voucherDate: expense.expenseDate,
        voucherType: VOUCHER_TYPE.EXPENSE,
        referenceNumber: expense.billReferenceNumber || expense.expenseNumber,
        narration,
        status: VOUCHER_STATUS.POSTED,
      },
      { session }
    );

    expense.financialPeriodId = period?._id || expense.financialPeriodId;
    expense.journalVoucherId = jv._id;
    expense.journalVoucherNumber = jv.voucherNumber;
    expense.payableAccountId = payableAccountId;
    expense.status = EXPENSE_STATUS.POSTED;
    expense.paidAmount = paidNow;
    expense.dueAmount = dueNow;
    expense.paymentStatus = derivePaymentStatus(paidNow, expense.totalAmount);
    expense.postedAt = new Date();
    expense.postedBy = actor.id;
    expense.postedByName = actor.name;

    if (preparedPayment) {
      const treasuryIds = await expenseAccountingService.recordPaymentTreasuryEntry({
        workspaceId,
        companyId,
        userId: actor.id,
        expense,
        prepared: preparedPayment,
        journalVoucher: jv,
        expenseAccountId: expense.expenseAccountId,
        sourceType: CASH_SOURCE_TYPE.EXPENSE,
        voucherDate: expense.expenseDate,
        referenceNumber: payload.initialPayment.referenceNumber || expense.expenseNumber,
        chequeNumber: payload.initialPayment.chequeNumber || "",
        chequeDate: payload.initialPayment.chequeDate || null,
        note: payload.initialPayment.note || narration,
        session,
      });

      expense.payments.push({
        paidAt: new Date(),
        istDate: getISTDateString(new Date()),
        amount: preparedPayment.payAmount,
        sourceType: preparedPayment.sourceType,
        cashPartition: preparedPayment.cashPartition,
        paymentMode: preparedPayment.paymentMode,
        branchId: preparedPayment.branchId,
        bankAccountId: preparedPayment.bankAccount?._id || null,
        bankAccountSnapshot: preparedPayment.bankAccountSnapshot || {},
        denominations: preparedPayment.denominations,
        referenceNumber: payload.initialPayment.referenceNumber || "",
        chequeNumber: payload.initialPayment.chequeNumber || "",
        chequeDate: payload.initialPayment.chequeDate || null,
        note: payload.initialPayment.note || "",
        shiftId: preparedPayment.shiftId,
        businessDayId: preparedPayment.businessDayId,
        cashTransactionId: treasuryIds.cashTransactionId || null,
        companyCashTransactionId: treasuryIds.companyCashTransactionId || null,
        bankTransactionId: treasuryIds.bankTransactionId || null,
        journalVoucherId: jv._id,
        journalVoucherNumber: jv.voucherNumber,
        status: EXPENSE_PAYMENT_RECORD_STATUS.POSTED,
        createdBy: actor.id,
        createdByName: actor.name,
      });
    }

    await expense.save({ session });
    await session.commitTransaction();

    return getExpenseById(expense._id, workspaceId, companyId);
  } catch (err) {
    if (typeof session.inTransaction === "function" ? session.inTransaction() : true) {
      await session.abortTransaction();
    }
    throw err;
  } finally {
    session.endSession();
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// UPDATE EXPENSE (Full edit for DRAFT; metadata-only lock for POSTED!)
// ─────────────────────────────────────────────────────────────────────────────
const updateExpense = async (
  expenseId,
  workspaceId,
  companyId,
  user,
  payload,
  { branchId = null, isStoreLevel = false } = {}
) => {
  if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
    throw new ApiError(400, "Select a single company before updating an expense.");
  }
  const actor = buildActor(user);

  const expense = await Expense.findOne({
    _id: expenseId,
    workspaceId,
    companyId,
    isDeleted: false,
  });
  if (!expense) throw new ApiError(404, "Expense not found.");
  if (isStoreLevel && branchId && String(expense.branchId) !== String(branchId)) {
    throw new ApiError(403, "You can only edit expenses belonging to your active store branch.");
  }
  if (expense.status === EXPENSE_STATUS.CANCELLED) {
    throw new ApiError(400, "Cancelled expenses cannot be modified.");
  }

  // Always editable non-financial metadata
  if (payload.title !== undefined) expense.title = payload.title.trim();
  if (payload.notes !== undefined) expense.notes = payload.notes || "";
  if (payload.payeeName !== undefined) expense.payeeName = payload.payeeName || "";
  if (payload.payeePhone !== undefined) expense.payeePhone = payload.payeePhone || "";
  if (payload.payeeGstin !== undefined) expense.payeeGstin = payload.payeeGstin || "";
  if (payload.billReferenceNumber !== undefined) expense.billReferenceNumber = payload.billReferenceNumber || "";
  if (payload.periodMeta !== undefined) expense.periodMeta = payload.periodMeta || {};
  if (payload.tags !== undefined) expense.tags = payload.tags || [];

  // Financial fields strictly editable on DRAFT only
  if (expense.status === EXPENSE_STATUS.DRAFT) {
    if (payload.expenseDate !== undefined) {
      const { date, istDate } = resolveExpenseDate(payload.expenseDate);
      expense.expenseDate = date;
      expense.istDate = istDate;
    }
    if (payload.branchId !== undefined && !isStoreLevel) {
      expense.branchId = payload.branchId || null;
    }
    if (payload.categoryId !== undefined || payload.expenseAccountId !== undefined) {
      const resolved = await resolveCategoryAndAccount({
        workspaceId,
        companyId,
        categoryId: payload.categoryId !== undefined ? payload.categoryId : expense.categoryId,
        expenseAccountId:
          payload.expenseAccountId !== undefined
            ? payload.expenseAccountId
            : expense.expenseAccountId,
        isStoreLevel,
        session: null,
      });
      expense.categoryId = resolved.category?._id || null;
      expense.categoryNameSnapshot = resolved.categoryNameSnapshot;
      expense.categoryKind = resolved.categoryKind;
      expense.expenseAccountId = resolved.account._id;
      expense.expenseAccountCodeSnapshot = resolved.account.accountCode;
      expense.expenseAccountNameSnapshot = resolved.account.accountName;
    }

    const financialTouched =
      payload.baseAmount !== undefined ||
      payload.isGstApplied !== undefined ||
      payload.gstInclusive !== undefined ||
      payload.gstRate !== undefined ||
      payload.isInterState !== undefined ||
      payload.roundOffAmount !== undefined;
    if (financialTouched) {
      const amounts = expenseAccountingService.computeExpenseAmounts({
        baseAmount: payload.baseAmount ?? expense.baseAmount,
        isGstApplied: payload.isGstApplied ?? expense.isGstApplied,
        gstInclusive: payload.gstInclusive ?? expense.gstInclusive,
        gstRate: payload.gstRate ?? expense.gstRate,
        isInterState: payload.isInterState ?? expense.isInterState,
        roundOffAmount: payload.roundOffAmount ?? expense.roundOffAmount,
      });
      Object.assign(expense, amounts);
      expense.dueAmount = amounts.totalAmount;
    }
  } else {
    // Reject attempts to alter financial fields on a POSTED expense
    const forbiddenFields = [
      "baseAmount",
      "isGstApplied",
      "gstInclusive",
      "gstRate",
      "isInterState",
      "roundOffAmount",
      "categoryId",
      "expenseAccountId",
      "expenseDate",
    ];
    for (const f of forbiddenFields) {
      if (payload[f] !== undefined) {
        throw new ApiError(
          400,
          `Financial field '${f}' is locked once an expense is POSTED. Cancel and recreate the expense to change amounts, dates, or ledger accounts.`
        );
      }
    }
  }

  expense.updatedBy = actor.id;
  expense.updatedByName = actor.name;
  expense.updatedByEmail = actor.email;
  await expense.save();

  return getExpenseById(expense._id, workspaceId, companyId);
};

// ─────────────────────────────────────────────────────────────────────────────
// RECORD SUBSEQUENT PAYMENT (UNPAID / PARTIAL -> PARTIAL / PAID)
// ─────────────────────────────────────────────────────────────────────────────
const payExpense = async (
  expenseId,
  workspaceId,
  companyId,
  user,
  paymentInput,
  { branchId = null, isStoreLevel = false } = {}
) => {
  if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
    throw new ApiError(400, "Select a single company before paying an expense.");
  }
  const actor = buildActor(user);

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const expense = await Expense.findOne({
      _id: expenseId,
      workspaceId,
      companyId,
      isDeleted: false,
    }).session(session);
    if (!expense) throw new ApiError(404, "Expense not found.");
    if (isStoreLevel && branchId && expense.branchId && String(expense.branchId) !== String(branchId)) {
      throw new ApiError(403, "You can only pay expenses belonging to your active store branch.");
    }
    if (expense.status !== EXPENSE_STATUS.POSTED) {
      throw new ApiError(400, "Only POSTED expenses can accept payments.");
    }
    const currentDue = round2(expense.dueAmount);
    if (currentDue <= 0.005 || expense.paymentStatus === EXPENSE_PAYMENT_STATUS.PAID) {
      throw new ApiError(400, "This expense is already fully paid.");
    }

    const payAmt = round2(paymentInput.amount);
    if (!Number.isFinite(payAmt) || payAmt <= 0) {
      throw new ApiError(400, "Payment amount must be greater than zero.");
    }
    if (payAmt > currentDue + 0.005) {
      throw new ApiError(
        400,
        `Payment amount (₹${payAmt.toFixed(2)}) exceeds pending due (₹${currentDue.toFixed(2)}).`
      );
    }

    const payDate = paymentInput.paidAt ? new Date(paymentInput.paidAt) : new Date();
    const payIstDate = getISTDateString(payDate);

    const prepared = await expenseAccountingService.preparePaymentSource({
      workspaceId,
      companyId,
      userId: actor.id,
      paymentInput: { ...paymentInput, amount: payAmt },
      fallbackBranchId: expense.branchId || branchId,
      isBusinessLevel: !isStoreLevel,
      directCashPosting:
        expense.categoryKind === EXPENSE_CATEGORY_KIND.SALARY || Boolean(expense.employeeId),
      session,
    });

    // Resolve payable account (employee personal ledger if employee voucher, else COA fallback)
    let linkedEmployee = null;
    if (expense.employeeId) {
      linkedEmployee = await Employee.findOne({
        _id: expense.employeeId,
        workspaceId,
        isDeleted: false,
      }).session(session);
    }

    let payableAccountId = expense.payableAccountId;
    if (!payableAccountId && linkedEmployee) {
      const empAccount = await employeeLedgerService.ensureEmployeeLedgerAccount(
        linkedEmployee,
        workspaceId,
        companyId,
        actor.id,
        session
      );
      payableAccountId = empAccount?._id || linkedEmployee.ledgerAccountId;
      if (payableAccountId) {
        expense.payableAccountId = payableAccountId;
      }
    }

    if (!payableAccountId) {
      const payableAcc = await expenseAccountingService.resolveExpensePayableAccount(
        workspaceId,
        companyId,
        actor.id,
        expense.categoryKind,
        session
      );
      payableAccountId = payableAcc._id;
      expense.payableAccountId = payableAccountId;
    }

    const narration = `Payment for Expense ${expense.expenseNumber}: ${expense.title}`;
    const jv = await journalVoucherService.createJournalVoucher(
      workspaceId,
      companyId,
      actor.id,
      {
        lines: [
          {
            accountId: String(payableAccountId),
            debit: payAmt,
            credit: 0,
            narration: `Clear payable — ${narration}`,
          },
          {
            accountId: String(prepared.creditAccountId),
            debit: 0,
            credit: payAmt,
            narration: `Paid via ${prepared.paymentMode} — ${narration}`,
          },
        ],
        voucherDate: payDate,
        voucherType: VOUCHER_TYPE.PAYMENT,
        referenceNumber: paymentInput.referenceNumber || expense.expenseNumber,
        narration,
        status: VOUCHER_STATUS.POSTED,
      },
      { session }
    );

    const treasuryIds = await expenseAccountingService.recordPaymentTreasuryEntry({
      workspaceId,
      companyId,
      userId: actor.id,
      expense,
      prepared,
      journalVoucher: jv,
      expenseAccountId: payableAccountId,
      sourceType: CASH_SOURCE_TYPE.EXPENSE_PAYMENT,
      voucherDate: payDate,
      referenceNumber: paymentInput.referenceNumber || expense.expenseNumber,
      chequeNumber: paymentInput.chequeNumber || "",
      chequeDate: paymentInput.chequeDate || null,
      note: paymentInput.note || narration,
      session,
    });

    expense.payments.push({
      paidAt: payDate,
      istDate: payIstDate,
      amount: payAmt,
      sourceType: prepared.sourceType,
      cashPartition: prepared.cashPartition,
      paymentMode: prepared.paymentMode,
      branchId: prepared.branchId,
      bankAccountId: prepared.bankAccount?._id || null,
      bankAccountSnapshot: prepared.bankAccountSnapshot || {},
      denominations: prepared.denominations,
      referenceNumber: paymentInput.referenceNumber || "",
      chequeNumber: paymentInput.chequeNumber || "",
      chequeDate: paymentInput.chequeDate || null,
      note: paymentInput.note || "",
      shiftId: prepared.shiftId,
      businessDayId: prepared.businessDayId,
      cashTransactionId: treasuryIds.cashTransactionId || null,
      companyCashTransactionId: treasuryIds.companyCashTransactionId || null,
      bankTransactionId: treasuryIds.bankTransactionId || null,
      journalVoucherId: jv._id,
      journalVoucherNumber: jv.voucherNumber,
      status: EXPENSE_PAYMENT_RECORD_STATUS.POSTED,
      createdBy: actor.id,
      createdByName: actor.name,
    });

    expense.paidAmount = round2(expense.paidAmount + payAmt);
    expense.dueAmount = Math.max(0, round2(expense.totalAmount - expense.paidAmount));
    expense.paymentStatus = derivePaymentStatus(expense.paidAmount, expense.totalAmount);
    expense.updatedBy = actor.id;
    expense.updatedByName = actor.name;
    expense.updatedByEmail = actor.email;

    await expense.save({ session });
    if (linkedEmployee && linkedEmployee.ledgerAccountId) {
      await employeeLedgerService.syncEmployeeAdvanceBalanceFromLedger(linkedEmployee, {
        session,
      });
    }
    await session.commitTransaction();

    return getExpenseById(expense._id, workspaceId, companyId);
  } catch (err) {
    if (typeof session.inTransaction === "function" ? session.inTransaction() : true) {
      await session.abortTransaction();
    }
    throw err;
  } finally {
    session.endSession();
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// CANCEL / VOID EXPENSE (Atomic Reversal w/ Settled & Closing Guards)
// ─────────────────────────────────────────────────────────────────────────────
const cancelExpense = async (
  expenseId,
  workspaceId,
  companyId,
  user,
  reason,
  { branchId = null, isStoreLevel = false } = {}
) => {
  if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
    throw new ApiError(400, "Select a single company before cancelling an expense.");
  }
  const actor = buildActor(user);

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const expense = await Expense.findOne({
      _id: expenseId,
      workspaceId,
      companyId,
      isDeleted: false,
    }).session(session);
    if (!expense) throw new ApiError(404, "Expense not found.");
    if (isStoreLevel && branchId && String(expense.branchId) !== String(branchId)) {
      throw new ApiError(403, "You can only cancel expenses belonging to your active store branch.");
    }

    const eligibility = await expenseAccountingService.evaluateCancellationEligibility(expense, {
      session,
    });
    if (!eligibility.canCancel) {
      const err = new ApiError(409, eligibility.blockReason);
      err.code = eligibility.blockCode;
      throw err;
    }

    if (expense.status === EXPENSE_STATUS.POSTED) {
      const cancelledJvIds = new Set();

      // 1. Reverse treasury entries (CashTransaction / BankTransaction) atomically
      for (const p of expense.payments || []) {
        if (p.status === EXPENSE_PAYMENT_RECORD_STATUS.CANCELLED) continue;

        if (p.cashTransactionId) {
          await cashTransactionService.cancelCashTransaction(
            p.cashTransactionId,
            companyId,
            workspaceId,
            actor.id,
            { reason },
            { session, allowParentCancel: true, skipJournalCancel: true }
          );
        }

        if (p.companyCashTransactionId) {
          if (Array.isArray(p.denominations) && p.denominations.length > 0) {
            await companyCashRepository.addDenominations(
              companyId,
              p.denominations,
              actor.id,
              { session }
            );
          }
          await CompanyCashTransaction.updateOne(
            { _id: p.companyCashTransactionId, companyId, workspaceId },
            {
              $set: {
                status: COMPANY_CASH_TX_STATUS.CANCELLED,
                cancelledAt: new Date(),
                cancelledBy: actor.id,
                cancellationReason: reason,
              },
            },
            { session }
          );
          await companyCashRepository.pushCashLedgerEntry(
            companyId,
            {
              action: COMPANY_CASH_LEDGER_ACTION.REVERSAL,
              amount: p.amount,
              note: `Cancelled ${expense.expenseNumber}: ${reason}`,
              referenceNumber: expense.expenseNumber,
              userId: actor.id,
              date: new Date(),
            },
            { session }
          );
        }

        if (p.bankTransactionId) {
          await BankTransaction.updateOne(
            { _id: p.bankTransactionId, companyId, workspaceId },
            {
              $set: {
                status: BANK_TRANSACTION_STATUS.CANCELLED,
                cancelledAt: new Date(),
                cancelledBy: actor.id,
                cancellationReason: reason,
              },
            },
            { session }
          );
        }

        // Cancel separate payment JVs (skip primary creation JV until step 2 to avoid double-cancel)
        if (
          p.journalVoucherId &&
          String(p.journalVoucherId) !== String(expense.journalVoucherId) &&
          !cancelledJvIds.has(String(p.journalVoucherId))
        ) {
          await journalCancellationService.cancelJournalVoucher(
            p.journalVoucherId,
            companyId,
            workspaceId,
            actor.id,
            { session, reason }
          );
          cancelledJvIds.add(String(p.journalVoucherId));
        }

        p.status = EXPENSE_PAYMENT_RECORD_STATUS.CANCELLED;
        p.cancelledAt = new Date();
        p.cancelledBy = actor.id;
      }

      // 2. Cancel primary creation/accrual JV via immutable compensating reversal entry!
      if (expense.journalVoucherId && !cancelledJvIds.has(String(expense.journalVoucherId))) {
        await journalCancellationService.cancelJournalVoucher(
          expense.journalVoucherId,
          companyId,
          workspaceId,
          actor.id,
          { session, reason }
        );
      }
    }

    if (expense.status === EXPENSE_STATUS.POSTED && expense.employeeId && expense.salaryMeta?.paymentNature) {
      const emp = await Employee.findOne({ _id: expense.employeeId }).session(session);
      if (emp) {
        const nature = expense.salaryMeta.paymentNature;
        if (emp.ledgerAccountId) {
          if (nature === "ADVANCE" || nature === "SALARY_ADVANCE") {
            const advanceIssued = round2(expense.paidAmount || expense.totalAmount || 0);
            if (Number(emp.advanceBalance || 0) + 0.01 < advanceIssued) {
              throw new ApiError(
                409,
                "Cannot cancel this salary advance because part of it has already been recovered in a subsequent salary voucher. Cancel the recovering salary voucher first."
              );
            }
          }
          await employeeLedgerService.syncEmployeeAdvanceBalanceFromLedger(emp, {
            session,
            persist: false,
          });
        } else {
          if (nature === "ADVANCE" || nature === "SALARY_ADVANCE") {
            const advanceIssued = round2(expense.paidAmount || expense.totalAmount || 0);
            if (Number(emp.advanceBalance || 0) + 0.01 < advanceIssued) {
              throw new ApiError(
                409,
                "Cannot cancel this salary advance because part of it has already been recovered in a subsequent salary voucher. Cancel the recovering salary voucher first."
              );
            }
            emp.advanceBalance = round2(Math.max(0, Number(emp.advanceBalance || 0) - advanceIssued));
          } else if (Number(expense.salaryMeta.advanceRecoveredAmount || 0) > 0) {
            emp.advanceBalance = round2(
              Number(emp.advanceBalance || 0) + Number(expense.salaryMeta.advanceRecoveredAmount || 0)
            );
          }
        }

        if (nature === "SALARY" || nature === "MONTHLY_SALARY") {
          const latestRemaining = await Expense.findOne({
            workspaceId,
            employeeId: emp._id,
            _id: { $ne: expense._id },
            isDeleted: false,
            status: { $ne: EXPENSE_STATUS.CANCELLED },
            "salaryMeta.paymentNature": { $in: ["SALARY", "MONTHLY_SALARY"] },
          })
            .sort({ expenseDate: -1 })
            .select("expenseDate salaryMeta.payPeriodMonth")
            .session(session);

          emp.lastSalaryPaidAt = latestRemaining?.expenseDate || null;
          emp.lastSalaryPeriodMonth = latestRemaining?.salaryMeta?.payPeriodMonth || null;
        }

        await emp.save({ session });
      }
    }

    expense.status = EXPENSE_STATUS.CANCELLED;
    expense.cancelledAt = new Date();
    expense.cancelledBy = actor.id;
    expense.cancelledByName = actor.name;
    expense.cancelReason = reason;
    expense.updatedBy = actor.id;
    expense.updatedByName = actor.name;
    expense.updatedByEmail = actor.email;

    await expense.save({ session });
    await session.commitTransaction();

    return getExpenseById(expense._id, workspaceId, companyId);
  } catch (err) {
    if (typeof session.inTransaction === "function" ? session.inTransaction() : true) {
      await session.abortTransaction();
    }
    throw err;
  } finally {
    session.endSession();
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// SOFT-DELETE DRAFT ONLY
// ─────────────────────────────────────────────────────────────────────────────
const deleteDraftExpense = async (
  expenseId,
  workspaceId,
  companyId,
  user,
  { branchId = null, isStoreLevel = false } = {}
) => {
  if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
    throw new ApiError(400, "Select a single company before deleting an expense.");
  }
  const expense = await Expense.findOne({
    _id: expenseId,
    workspaceId,
    companyId,
    isDeleted: false,
  });
  if (!expense) throw new ApiError(404, "Expense not found.");
  if (isStoreLevel && branchId && String(expense.branchId) !== String(branchId)) {
    throw new ApiError(403, "You can only delete draft expenses belonging to your active store branch.");
  }
  if (expense.status !== EXPENSE_STATUS.DRAFT) {
    throw new ApiError(
      400,
      "Only DRAFT expenses can be deleted. Use Cancel Expense to reverse a POSTED expense."
    );
  }

  expense.isDeleted = true;
  expense.deletedAt = new Date();
  expense.deletedBy = user?._id || user?.id || null;
  await expense.save();

  return { deleted: true, _id: expense._id };
};

// ─────────────────────────────────────────────────────────────────────────────
// READS (LIST, DETAIL w/ JV LINES, EXPENSE LEDGER)
// ─────────────────────────────────────────────────────────────────────────────
const listExpenses = async (
  workspaceId,
  companyId,
  query = {},
  { branchId = null, isStoreLevel = false } = {}
) => {
  const effectiveBranchId = isStoreLevel ? branchId : query.branchId;
  return expenseRepository.listExpenses(
    workspaceId,
    companyId,
    { ...query, branchId: effectiveBranchId },
    {
      page: query.page,
      limit: query.limit,
      sortBy: query.sortBy,
      sortOrder: query.sortOrder,
    }
  );
};

const getExpenseById = async (
  expenseId,
  workspaceId,
  companyId = null,
  { branchId = null, isStoreLevel = false } = {}
) => {
  const expense = await expenseRepository.findById(expenseId, workspaceId, companyId);
  if (!expense) throw new ApiError(404, "Expense not found.");
  if (
    isStoreLevel &&
    branchId &&
    expense.branchId &&
    String(expense.branchId._id || expense.branchId) !== String(branchId)
  ) {
    throw new ApiError(403, "You can only view expenses belonging to your active store branch.");
  }

  const obj = expense.toSafeObject();

  // Attach linked Journal Voucher lines (accrual + subsequent payments)
  const voucherIds = [
    ...new Set(
      [
        expense.journalVoucherId,
        ...(expense.payments || []).map((p) => p.journalVoucherId),
      ]
        .filter(Boolean)
        .map(String)
    ),
  ];

  let journalVouchers = [];
  if (voucherIds.length > 0) {
    const [vouchers, lines] = await Promise.all([
      JournalVoucher.find({ _id: { $in: voucherIds } })
        .select("voucherNumber voucherDate voucherType status totalDebit totalCredit narration referenceNumber reversedFromVoucherId")
        .lean(),
      JournalLine.find({ voucherId: { $in: voucherIds } })
        .populate("accountId", "accountCode accountName accountNature accountCategory accountGroupId")
        .lean(),
    ]);
    const linesByVoucher = new Map();
    for (const l of lines) {
      const k = String(l.voucherId);
      if (!linesByVoucher.has(k)) linesByVoucher.set(k, []);
      linesByVoucher.get(k).push(l);
    }
    journalVouchers = vouchers.map((v) => ({
      ...v,
      lines: linesByVoucher.get(String(v._id)) || [],
    }));
  }

  const eligibility = await expenseAccountingService.evaluateCancellationEligibility(expense);

  return {
    ...obj,
    journalVouchers,
    canCancel: eligibility.canCancel,
    cancelBlockCode: eligibility.blockCode,
    cancelBlockReason: eligibility.blockReason,
  };
};

export default {
  resolveExpenseDate,
  createExpense,
  postDraftExpense,
  updateExpense,
  payExpense,
  cancelExpense,
  deleteDraftExpense,
  listExpenses,
  getExpenseById,
};

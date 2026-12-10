import mongoose from "mongoose";
import { BusinessDay } from "./businessDay.model.js";
import { Shift } from "../shifts/shift.model.js";
import ApiError from "../../../utils/ApiError.js";
import BankAccount from "../../finance/treasury/bank-management/bank-accounts/models/bankAccount.model.js";
import bankTransactionService from "../../finance/treasury/bank-management/bank-transactions/services/bankTransaction.service.js";
import findOrCreateSystemAccount, {
  getUpiClearingAccount,
  getCounterCashClearingAccount,
  getSalesClearingAccount,
  getSalesReturnsAccount,
} from "../../finance/treasury/shared/findOrCreateSystemAccount.js";
import accountRepository from "../../finance/chart-of-accounts/repositories/account.repository.js";
import SalesInvoice from "../../sales/invoices/models/invoice.model.js";
import SalesReturn from "../../sales/returns/models/salesReturn.model.js";
import CashTransaction from "../../finance/treasury/cash-management/cash-transactions/models/cashTransaction.model.js";
import {
  CASH_TRANSACTION_DIRECTION,
  CASH_TRANSACTION_STATUS,
  CASH_SETTLEMENT_STATUS,
} from "../../finance/treasury/cash-management/cash-transactions/constants/cashTransaction.constant.js";
import branchCashRepository from "../../finance/treasury/cash-management/branch-cash/repositories/branchCash.repository.js";
import journalVoucherService from "../../finance/journal-vouchers/services/journalVoucher.service.js";
import voucherNumberService from "../../finance/journal-vouchers/services/voucherNumber.service.js";
import { VOUCHER_TYPE } from "../../finance/journal-vouchers/constants/voucherType.constant.js";
import { VOUCHER_STATUS } from "../../finance/journal-vouchers/constants/voucherStatus.constant.js";
import {
  BANK_TRANSACTION_TYPE,
  BANK_TRANSACTION_DIRECTION,
  BANK_TRANSACTION_STATUS,
  BANK_TRANSACTION_PAYMENT_MODE,
  BANK_TRANSACTION_CATEGORY,
} from "../../finance/treasury/bank-management/bank-transactions/constants/bankTransaction.constant.js";

// ── Date helpers ─────────────────────────────────────────────────────────────

/**
 * Normalise any date value to midnight UTC (canonical business date).
 * Accepts YYYY-MM-DD string, Date object, or timestamp.
 * Avoids timezone drift by parsing YYYY-MM-DD components directly into UTC.
 */
const toCanonicalDate = (input) => {
  if (!input) {
    const d = new Date();
    return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  }
  if (typeof input === "string") {
    const match = input.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (match) {
      const year = parseInt(match[1], 10);
      const month = parseInt(match[2], 10) - 1;
      const day = parseInt(match[3], 10);
      return new Date(Date.UTC(year, month, day));
    }
  }
  if (input instanceof Date && !Number.isNaN(input.getTime())) {
    return new Date(Date.UTC(input.getUTCFullYear(), input.getUTCMonth(), input.getUTCDate()));
  }
  const d = new Date(input);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

/**
 * Returns today's canonical date (midnight UTC).
 * If clientDate (e.g. "2026-10-08") is provided, normalizes that date.
 */
const todayCanonical = (clientDate) => {
  if (clientDate) {
    return toCanonicalDate(clientDate);
  }
  const d = new Date();
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
};

/**
 * Returns tomorrow's canonical date (midnight UTC).
 */
const tomorrowCanonical = (clientDate) => {
  const base = todayCanonical(clientDate);
  const t = new Date(base.getTime());
  t.setUTCDate(t.getUTCDate() + 1);
  return t;
};

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Returns the currently OPEN BusinessDay for a branch, or null.
 * Used as a shared guard across Shift and BankDepositSlip services.
 */
export const getOpenBusinessDay = async (branchId) => {
  return BusinessDay.findOne({ branchId, status: { $in: ["open", "closing"] } });
};

/**
 * Returns the suggested businessDate for the next Business Day opening.
 *
 * Logic:
 *   - If no BusinessDay exists for today → suggest today.
 *   - If today's BusinessDay is already closed → suggest tomorrow.
 *   - If a BusinessDay is already open → no suggestion (caller handles this).
 *
 * @returns {{ suggestedDate: Date, reason: string }}
 */
export const getSuggestedBusinessDate = async (branchId, clientDate) => {
  const today = todayCanonical(clientDate);
  const tomorrow = tomorrowCanonical(clientDate);

  const openDay = await BusinessDay.findOne({
    branchId,
    status: { $in: ["open", "closing"] },
  }).lean();
  if (openDay) {
    return {
      suggestedDate: null,
      reason: openDay.status === "closing"
        ? "A Business Day is currently in the closing process. Please complete or abort day closing before opening a new one."
        : "A Business Day is already open. Close it before opening a new one.",
      hasOpenDay: true,
      openDayId: openDay._id,
      openDayBusinessDate: openDay.businessDate,
      todayDate: today,
      tomorrowDate: tomorrow,
    };
  }

  const todayDay = await BusinessDay.findOne({
    branchId,
    businessDate: today,
    status: { $ne: "cancelled" },
  }).lean();

  if (!todayDay || todayDay.status === "open") {
    return {
      suggestedDate: today,
      reason: "Ready to start today's business day operations.",
      hasOpenDay: false,
      todayDate: today,
      tomorrowDate: tomorrow,
      isTodayClosed: false,
    };
  }

  // Today is already closed → suggest tomorrow
  return {
    suggestedDate: tomorrow,
    reason: "Today is already closed. Opening for tomorrow.",
    hasOpenDay: false,
    todayDate: today,
    tomorrowDate: tomorrow,
    isTodayClosed: true,
  };
};

/**
 * Opens a new Business Day for a branch.
 *
 * Rules enforced:
 *   1. No other BusinessDay can be OPEN for this branch.
 *   2. businessDate must be today or tomorrow only (past dates and dates beyond tomorrow strictly disallowed).
 *
 * @param {object} data
 * @param {string} data.workspaceId
 * @param {string} data.companyId
 * @param {string} data.branchId
 * @param {Date}   data.businessDate  - The logical date (validated: today or tomorrow)
 * @param {string} [data.clientDate]  - Local calendar date string from client
 * @param {string} data.createdBy
 * @param {string} [data.note]
 */
export const openBusinessDay = async (data) => {
  const { workspaceId, companyId, branchId, businessDate, clientDate, createdBy, note } = data;

  // Guard 1: Only one active (open or closing) Business Day per branch
  const existingActive = await BusinessDay.findOne({
    branchId,
    status: { $in: ["open", "closing"] },
  });
  if (existingActive) {
    if (existingActive.status === "closing") {
      throw new ApiError(
        400,
        `A Business Day is currently in the closing process for this branch (${existingActive.businessDayNo}). ` +
        `Please complete or abort day closing before opening a new one.`
      );
    }
    throw new ApiError(
      400,
      `A Business Day is already open for this branch (${existingActive.businessDayNo}). ` +
      `Please close it before opening a new one.`
    );
  }

  // Guard 2: Enforce strict sequential date logic (only Today or Tomorrow)
  const suggestion = await getSuggestedBusinessDate(branchId, clientDate);
  
  if (suggestion.hasOpenDay) {
    throw new ApiError(400, suggestion.reason);
  }

  const canonical = toCanonicalDate(businessDate);
  const today = todayCanonical(clientDate);
  const tomorrow = tomorrowCanonical(clientDate);

  if (canonical.getTime() < today.getTime()) {
    throw new ApiError(
      400,
      `Cannot open a Business Day for past dates or yesterday. You can only open for today or tomorrow.`
    );
  }

  if (canonical.getTime() > tomorrow.getTime()) {
    throw new ApiError(
      400,
      `Cannot open a Business Day beyond tomorrow. You can only open for today or tomorrow.`
    );
  }

  const existingForDate = await BusinessDay.findOne({
    branchId,
    businessDate: canonical,
    status: { $ne: "cancelled" },
  });

  if (existingForDate) {
    throw new ApiError(
      400,
      `A Business Day for this date (${canonical.toISOString().split("T")[0]}) already exists with status: ${existingForDate.status}.`
    );
  }

  const businessDayNo = `BD-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 100)}`;

  const businessDay = await BusinessDay.create({
    workspaceId,
    companyId,
    branchId,
    businessDate: canonical,
    actualOpenedAt: new Date(),
    businessDayNo,
    status: "open",
    createdBy,
    note: note || "",
  });

  return businessDay;
};

/**
 * Aggregates all net UPI collections across shifts of a Business Day grouped by bank account.
 * Supports sales invoices, customer advances, and customer credit settlements.
 *
 * @param {object} businessDay
 * @param {Array} shifts
 * @returns {Promise<{ bankTotalsMap: Map<string, object>, defaultBank: object }>}
 */
export const aggregateBusinessDayUpiCollections = async (businessDay, shifts = []) => {
  const defaultBank =
    (await BankAccount.findOne({
      companyId: businessDay.companyId,
      workspaceId: businessDay.workspaceId,
      isDeleted: false,
      isActive: true,
      isPrimary: true,
    })) ||
    (await BankAccount.findOne({
      companyId: businessDay.companyId,
      workspaceId: businessDay.workspaceId,
      isDeleted: false,
      isActive: true,
    }));

  const bankTotalsMap = new Map();

  for (const shift of shifts) {
    // If shift was already settled historically, skip it
    if (shift.upiSettlementStatus === "SETTLED") continue;

    // 1. Sales UPI breakdown
    for (const item of (shift.upiBreakdown || [])) {
      const amt = Number(item.totalAmount || 0);
      if (amt <= 0) continue;
      const bankId = item.bankAccountId
        ? String(item.bankAccountId)
        : (defaultBank ? String(defaultBank._id) : null);
      if (!bankId) continue;

      if (!bankTotalsMap.has(bankId)) {
        bankTotalsMap.set(bankId, {
          bankAccountId: bankId,
          bankName: item.bankName || defaultBank?.bankMasterId?.name || defaultBank?.accountName || "Bank Account",
          accountNumber: item.accountNumber || defaultBank?.accountNumber || "",
          totalAmount: 0,
          transactionCount: 0,
          billCount: 0,
        });
      }
      const entry = bankTotalsMap.get(bankId);
      entry.totalAmount += amt;
      entry.transactionCount += Number(item.transactionCount || 0);
      entry.billCount += Number(item.billCount || 0);
    }

    // 2. Customer Advance & Credit Settlement UPI breakdown
    for (const item of (shift.advanceCreditUpiBreakdown || [])) {
      const amt = Number(item.totalAmount || 0);
      if (amt <= 0) continue;
      const bankId = item.bankAccountId
        ? String(item.bankAccountId)
        : (defaultBank ? String(defaultBank._id) : null);
      if (!bankId) continue;

      if (!bankTotalsMap.has(bankId)) {
        bankTotalsMap.set(bankId, {
          bankAccountId: bankId,
          bankName: item.bankName || defaultBank?.bankMasterId?.name || defaultBank?.accountName || "Bank Account",
          accountNumber: item.accountNumber || defaultBank?.accountNumber || "",
          totalAmount: 0,
          transactionCount: 0,
          billCount: 0,
        });
      }
      const entry = bankTotalsMap.get(bankId);
      entry.totalAmount += amt;
      entry.transactionCount += Number(item.transactionCount || 0);
    }

    // 3. Fallback: If bankTotalsMap is empty for this shift but shift recorded positive UPI collections
    const shiftTotalRecordedUpi = Math.round(
      Number(
        shift.actualClosingUpiAmount ||
        shift.expectedClosingUpiAmount ||
        ((Number(shift.salesUpiTotal || 0)) + (Number(shift.advanceUpiTotal || 0)) + (Number(shift.creditUpiTotal || 0)))
      ) * 100
    ) / 100;

    const currentShiftMappedAmt = (shift.upiBreakdown || []).reduce((sum, u) => sum + Number(u.totalAmount || 0), 0) +
      (shift.advanceCreditUpiBreakdown || []).reduce((sum, u) => sum + Number(u.totalAmount || 0), 0);

    if (currentShiftMappedAmt === 0 && shiftTotalRecordedUpi > 0 && defaultBank?._id) {
      const defaultBankId = String(defaultBank._id);
      if (!bankTotalsMap.has(defaultBankId)) {
        bankTotalsMap.set(defaultBankId, {
          bankAccountId: defaultBankId,
          bankName: defaultBank?.bankMasterId?.name || defaultBank?.accountName || "Bank Account",
          accountNumber: defaultBank?.accountNumber || "",
          totalAmount: 0,
          transactionCount: 0,
          billCount: 0,
        });
      }
      const entry = bankTotalsMap.get(defaultBankId);
      entry.totalAmount += shiftTotalRecordedUpi;
      entry.transactionCount += 1;
      entry.billCount += 1;
    }
  }

  return { bankTotalsMap, defaultBank };
};

/**
 * Consolidate all PENDING_DAY_CLOSE counter CashTransactions for a Business Day
 * into a single net Journal Voucher transferring the day's net cash movement
 * from SYS-COUNTER-CASH (Daily Counter Cash Clearing) into Branch Cash (BCASH-xxxx).
 */
export const consolidateBusinessDayCash = async (businessDay, userId, options = {}) => {
  if (!businessDay || businessDay.cashSettlementStatus === "SETTLED") {
    return businessDay;
  }

  const providedSession = options.session || null;
  const session = providedSession || (await mongoose.startSession());
  if (!providedSession) {
    session.startTransaction();
  }

  try {
    const now = new Date();
    const dayEnd = businessDay.actualClosedAt || now;
    const round2 = (n) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;

    const pendingTxs = await CashTransaction.find({
      workspaceId: businessDay.workspaceId,
      companyId: businessDay.companyId,
      branchId: businessDay.branchId,
      status: CASH_TRANSACTION_STATUS.POSTED,
      settlementStatus: CASH_SETTLEMENT_STATUS.PENDING_DAY_CLOSE,
      isDeleted: false,
      $or: [
        { businessDayId: businessDay._id },
        { businessDayId: null, transactionDate: { $lte: dayEnd } },
      ],
    }).session(session);

    if (!pendingTxs || pendingTxs.length === 0) {
      if (!providedSession) {
        await session.commitTransaction();
        session.endSession();
      }
      businessDay.cashSettlementStatus = "NOT_APPLICABLE";
      businessDay.cashSettledAt = now;
      businessDay.cashSettledBy = userId;
      businessDay.cashSettlementVoucherId = null;
      businessDay.cashSettlementSummary = {
        grossCashIn: 0,
        grossCashOut: 0,
        netCash: 0,
        transactionCount: 0,
      };
      return businessDay;
    }

    let rawIn = 0;
    let rawOut = 0;
    const txIds = [];

    for (const tx of pendingTxs) {
      txIds.push(tx._id);
      const amt = Math.abs(Number(tx.amount || 0));
      if (tx.direction === CASH_TRANSACTION_DIRECTION.CREDIT) {
        rawIn += amt;
      } else {
        rawOut += amt;
      }
    }

    const grossCashIn = round2(rawIn);
    const grossCashOut = round2(rawOut);
    const netCash = round2(grossCashIn - grossCashOut);

    let voucherId = null;

    if (Math.abs(netCash) > 0.005) {
      const branchCash = await branchCashRepository.findByBranchId(
        businessDay.branchId,
        businessDay.companyId,
        { session }
      );
      if (!branchCash?.ledgerAccountId) {
        throw new ApiError(400, "Branch Cash ledger account not found for Business Day cash consolidation");
      }

      const counterCashAccount = await getCounterCashClearingAccount(
        businessDay.workspaceId,
        businessDay.companyId,
        userId,
        session
      );
      if (!counterCashAccount?._id) {
        throw new ApiError(400, "Daily Counter Cash Clearing account could not be resolved");
      }

      const absNet = round2(Math.abs(netCash));
      const voucherNumber = await voucherNumberService.generateVoucherNumber(
        businessDay.companyId,
        businessDay.workspaceId,
        VOUCHER_TYPE.JOURNAL,
        { session }
      );

      const signPrefix = netCash >= 0 ? "+" : "-";
      const narration = `Business Day ${businessDay.businessDayNo} Net Counter Cash Settlement (In: ₹${grossCashIn.toFixed(2)}, Out: ₹${grossCashOut.toFixed(2)}, Net: ${signPrefix}₹${absNet.toFixed(2)} across ${pendingTxs.length} txns)`;

      const debitAccountId =
        netCash > 0 ? branchCash.ledgerAccountId.toString() : counterCashAccount._id.toString();
      const creditAccountId =
        netCash > 0 ? counterCashAccount._id.toString() : branchCash.ledgerAccountId.toString();

      const jv = await journalVoucherService.createJournalVoucher(
        businessDay.workspaceId,
        businessDay.companyId,
        userId,
        {
          voucherNumber,
          voucherDate: dayEnd,
          voucherType: VOUCHER_TYPE.JOURNAL,
          referenceNumber: `BD-${businessDay.businessDayNo}`,
          narration,
          status: VOUCHER_STATUS.POSTED,
          lines: [
            {
              accountId: debitAccountId,
              debit: absNet,
              credit: 0,
              narration,
            },
            {
              accountId: creditAccountId,
              debit: 0,
              credit: absNet,
              narration,
            },
          ],
        },
        { session }
      );

      voucherId = jv._id;
    }

    await CashTransaction.updateMany(
      {
        _id: { $in: txIds },
        settlementStatus: CASH_SETTLEMENT_STATUS.PENDING_DAY_CLOSE,
      },
      {
        $set: {
          settlementStatus: CASH_SETTLEMENT_STATUS.SETTLED,
          settledAt: now,
          dayClosingVoucherId: voucherId,
          businessDayId: businessDay._id,
        },
      },
      { session }
    );

    if (!providedSession) {
      await session.commitTransaction();
      session.endSession();
    }

    businessDay.cashSettlementStatus = "SETTLED";
    businessDay.cashSettledAt = now;
    businessDay.cashSettledBy = userId;
    businessDay.cashSettlementVoucherId = voucherId;
    businessDay.cashSettlementSummary = {
      grossCashIn,
      grossCashOut,
      netCash,
      transactionCount: pendingTxs.length,
    };

    return businessDay;
  } catch (error) {
    if (!providedSession) {
      try {
        await session.abortTransaction();
      } catch {}
      session.endSession();
    }
    throw error;
  }
};

const resolveSystemAccountByCode = async (
  workspaceId,
  companyId,
  userId,
  code,
  name,
  nature,
  category,
  groupCode,
  groupName,
  session
) => {
  return (
    (await accountRepository.findAccountByCode(companyId, code, { session })) ||
    findOrCreateSystemAccount(
      workspaceId,
      companyId,
      userId,
      code,
      name,
      nature,
      category,
      groupCode,
      groupName,
      session
    )
  );
};

const aggregateSalesDocs = (docs = [], absValues = false) => {
  let grandTotal = 0;
  let tax = 0;
  let cogs = 0;
  for (const doc of docs || []) {
    const rawTotal = Number(doc?.grandTotal || 0);
    const rawTax = Number(doc?.tax || 0);
    grandTotal += absValues ? Math.abs(rawTotal) : rawTotal;
    tax += absValues ? Math.abs(rawTax) : rawTax;
    if (Array.isArray(doc?.items)) {
      for (const item of doc.items) {
        const rawCost = Number(item?.totalCost || 0);
        cogs += absValues ? Math.abs(rawCost) : rawCost;
      }
    }
  }
  return { grandTotal, tax, cogs, count: (docs || []).length };
};

/**
 * Consolidate all clearing-routed Sales Invoices and Sales Returns for a Business Day
 * into ONE balanced Journal Voucher that zeroes SYS-SALES-CLEARING and splits
 * ex-GST Sales Revenue (SALES-REVENUE), ex-GST Sales Returns (SALES-RETURNS),
 * and net Output GST (TAX-PAYABLE).
 */
export const consolidateBusinessDaySales = async (businessDay, userId, options = {}) => {
  if (!businessDay || businessDay.salesSettlementStatus === "SETTLED") {
    return businessDay;
  }

  const providedSession = options.session || null;
  const session = providedSession || (await mongoose.startSession());
  if (!providedSession) {
    session.startTransaction();
  }

  try {
    const now = new Date();
    const round2 = (n) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;

    // MongoDB replica sets reject concurrent Promise.all queries on a single ClientSession
    // (especially while TxnState is STARTING_TRANSACTION → error code 117). Run sequentially.
    const invoices = await SalesInvoice.find({
      businessDayId: businessDay._id,
      isDeleted: false,
      status: { $nin: ["Cancelled", "cancelled"] },
      isSalesClearing: true,
    })
      .select("invoiceNo grandTotal tax items")
      .session(session)
      .lean();

    const returns = await SalesReturn.find({
      businessDayId: businessDay._id,
      isDeleted: false,
      status: { $nin: ["Cancelled", "cancelled"] },
      isSalesClearing: true,
    })
      .select("returnNo invoiceNo grandTotal tax items")
      .session(session)
      .lean();

    if ((!invoices || invoices.length === 0) && (!returns || returns.length === 0)) {
      if (!providedSession) {
        await session.commitTransaction();
        session.endSession();
      }
      businessDay.salesSettlementStatus = "NOT_APPLICABLE";
      businessDay.salesSettledAt = now;
      businessDay.salesSettledBy = userId;
      businessDay.salesSettlementVoucherId = null;
      businessDay.salesSettlementSummary = {
        grossSalesGrandTotal: 0,
        grossSalesTaxable: 0,
        grossSalesTax: 0,
        grossSalesCogs: 0,
        invoiceCount: 0,
        returnGrandTotal: 0,
        returnTaxable: 0,
        returnTax: 0,
        returnCogs: 0,
        returnCount: 0,
        netSalesRevenue: 0,
        netOutputGst: 0,
        netCogs: 0,
        grossProfit: 0,
      };
      return businessDay;
    }

    const salesAgg = aggregateSalesDocs(invoices, false);
    const returnAgg = aggregateSalesDocs(returns, true);

    const grossSalesGrandTotal = round2(salesAgg.grandTotal);
    const grossSalesTax = round2(salesAgg.tax);
    const grossSalesTaxable = round2(grossSalesGrandTotal - grossSalesTax);
    const grossSalesCogs = round2(salesAgg.cogs);

    const returnGrandTotal = round2(returnAgg.grandTotal);
    const returnTax = round2(returnAgg.tax);
    const returnTaxable = round2(returnGrandTotal - returnTax);
    const returnCogs = round2(returnAgg.cogs);

    const netSalesRevenue = round2(grossSalesTaxable - returnTaxable);
    const netOutputGst = round2(grossSalesTax - returnTax);
    const netCogs = round2(grossSalesCogs - returnCogs);
    const grossProfit = round2(netSalesRevenue - netCogs);
    const netClearingAmount = round2(grossSalesGrandTotal - returnGrandTotal);

    const salesClearingAccount = await getSalesClearingAccount(
      businessDay.workspaceId,
      businessDay.companyId,
      userId,
      session
    );
    const salesRevenueAccount = await resolveSystemAccountByCode(
      businessDay.workspaceId,
      businessDay.companyId,
      userId,
      "SALES-REVENUE",
      "Sales Revenue",
      "INCOME",
      "SALES",
      "OPERATING_REVENUE",
      "Operating Revenue",
      session
    );
    const salesReturnsAccount =
      returnTaxable !== 0
        ? await getSalesReturnsAccount(
            businessDay.workspaceId,
            businessDay.companyId,
            userId,
            session
          )
        : null;
    const taxAccount =
      netOutputGst !== 0
        ? await resolveSystemAccountByCode(
            businessDay.workspaceId,
            businessDay.companyId,
            userId,
            "TAX-PAYABLE",
            "Sales Tax / GST Payable",
            "LIABILITY",
            "GST",
            "CURRENT_LIABILITIES",
            "Current Liabilities",
            session
          )
        : null;

    const lines = [];
    const dayRef = businessDay.businessDayNo || businessDay._id;

    if (netClearingAmount > 0 && salesClearingAccount) {
      lines.push({
        accountId: salesClearingAccount._id.toString(),
        debit: netClearingAmount,
        credit: 0,
        narration: `Clear Daily Sales Clearing (${salesAgg.count} sales, ${returnAgg.count} returns) for BD ${dayRef}`,
      });
    } else if (netClearingAmount < 0 && salesClearingAccount) {
      lines.push({
        accountId: salesClearingAccount._id.toString(),
        debit: 0,
        credit: Math.abs(netClearingAmount),
        narration: `Clear Net Sales Return Clearing (${salesAgg.count} sales, ${returnAgg.count} returns) for BD ${dayRef}`,
      });
    }

    if (grossSalesTaxable > 0 && salesRevenueAccount) {
      lines.push({
        accountId: salesRevenueAccount._id.toString(),
        debit: 0,
        credit: grossSalesTaxable,
        narration: `Consolidated Sales Revenue (Ex-GST, ${salesAgg.count} invoices) for BD ${dayRef}`,
      });
    } else if (grossSalesTaxable < 0 && salesRevenueAccount) {
      lines.push({
        accountId: salesRevenueAccount._id.toString(),
        debit: Math.abs(grossSalesTaxable),
        credit: 0,
        narration: `Consolidated Sales Revenue adjustment for BD ${dayRef}`,
      });
    }

    if (returnTaxable > 0 && salesReturnsAccount) {
      lines.push({
        accountId: salesReturnsAccount._id.toString(),
        debit: returnTaxable,
        credit: 0,
        narration: `Consolidated Sales Returns (Ex-GST, ${returnAgg.count} returns) for BD ${dayRef}`,
      });
    } else if (returnTaxable < 0 && salesReturnsAccount) {
      lines.push({
        accountId: salesReturnsAccount._id.toString(),
        debit: 0,
        credit: Math.abs(returnTaxable),
        narration: `Consolidated Sales Returns adjustment for BD ${dayRef}`,
      });
    }

    if (netOutputGst > 0 && taxAccount) {
      lines.push({
        accountId: taxAccount._id.toString(),
        debit: 0,
        credit: netOutputGst,
        narration: `Net Output GST (Sales Tax ₹${grossSalesTax.toFixed(2)} - Return Tax ₹${returnTax.toFixed(2)}) for BD ${dayRef}`,
      });
    } else if (netOutputGst < 0 && taxAccount) {
      lines.push({
        accountId: taxAccount._id.toString(),
        debit: Math.abs(netOutputGst),
        credit: 0,
        narration: `Net Output GST reversal for BD ${dayRef}`,
      });
    }

    // Reconcile any 0.01 float rounding artifact cleanly into the Sales Revenue line
    const totalDebit = round2(lines.reduce((s, l) => s + Number(l.debit || 0), 0));
    const totalCredit = round2(lines.reduce((s, l) => s + Number(l.credit || 0), 0));
    const diff = round2(totalDebit - totalCredit);
    if (diff !== 0 && salesRevenueAccount) {
      const salesLine = lines.find((l) => l.accountId === salesRevenueAccount._id.toString());
      if (salesLine && salesLine.credit > 0 && salesLine.credit + diff >= 0) {
        salesLine.credit = round2(salesLine.credit + diff);
      } else if (diff > 0) {
        lines.push({
          accountId: salesRevenueAccount._id.toString(),
          debit: 0,
          credit: diff,
          narration: `Rounding adjustment for BD ${dayRef}`,
        });
      } else {
        lines.push({
          accountId: salesRevenueAccount._id.toString(),
          debit: Math.abs(diff),
          credit: 0,
          narration: `Rounding adjustment for BD ${dayRef}`,
        });
      }
    }

    let voucherId = null;
    if (lines.length >= 2) {
      const voucherNumber = await voucherNumberService.generateVoucherNumber(
        businessDay.companyId,
        businessDay.workspaceId,
        VOUCHER_TYPE.JOURNAL,
        { session }
      );

      const createdJv = await journalVoucherService.createJournalVoucher(
        businessDay.workspaceId,
        businessDay.companyId,
        userId,
        {
          voucherNumber,
          voucherDate: businessDay.businessDate || now,
          voucherType: VOUCHER_TYPE.JOURNAL,
          referenceNumber: `BD-${dayRef}`,
          narration: `Business Day ${dayRef} Consolidated Sales Revenue (Ex-GST ₹${grossSalesTaxable.toFixed(2)}, Returns ₹${returnTaxable.toFixed(2)}, Output GST ₹${netOutputGst.toFixed(2)})`,
          status: VOUCHER_STATUS.POSTED,
          lines,
        },
        { session }
      );
      voucherId = createdJv?._id || null;
    }

    if (!providedSession) {
      await session.commitTransaction();
      session.endSession();
    }

    businessDay.salesSettlementStatus = lines.length >= 2 ? "SETTLED" : "NOT_APPLICABLE";
    businessDay.salesSettledAt = now;
    businessDay.salesSettledBy = userId;
    businessDay.salesSettlementVoucherId = voucherId;
    businessDay.salesSettlementSummary = {
      grossSalesGrandTotal,
      grossSalesTaxable,
      grossSalesTax,
      grossSalesCogs,
      invoiceCount: salesAgg.count,
      returnGrandTotal,
      returnTaxable,
      returnTax,
      returnCogs,
      returnCount: returnAgg.count,
      netSalesRevenue,
      netOutputGst,
      netCogs,
      grossProfit,
    };

    return businessDay;
  } catch (error) {
    if (!providedSession) {
      try {
        await session.abortTransaction();
      } catch {}
      session.endSession();
    }
    throw error;
  }
};

/**
 * Closes a Business Day.
 *
 * On close:
 *   - Verifies no linked Shift is still 'open'.
 *   - Aggregates all financial data from linked Shifts.
 *   - Stores per-shift cash breakdown in cashByShift[].
 *   - Sets status: 'closed' and records actualClosedAt.
 *
 * @param {string} businessDayId
 * @param {string} userId
 * @param {object} payload
 * @param {number} [payload.actualClosingCashAmount]
 * @param {Array}  [payload.closingDenominations]
 * @param {string} [payload.note]
 */
export const closeBusinessDay = async (businessDayId, userId, payload = {}) => {
  const { actualClosingCashAmount, closingDenominations = [], note } = payload;

  const businessDay = await BusinessDay.findById(businessDayId);
  if (!businessDay) throw new ApiError(404, "Business Day not found");
  if (businessDay.status === "closed") throw new ApiError(400, "Business Day is already closed");
  if (businessDay.status === "cancelled") throw new ApiError(400, "Cancelled Business Day cannot be closed");

  // Guard: All linked shifts must be closed
  const activeShifts = await Shift.find({
    businessDayId: businessDay._id,
    status: { $in: ["open", "closing"] },
  });
  if (activeShifts.length > 0) {
    throw new ApiError(
      400,
      `Cannot close the Business Day. ${activeShifts.length} shift(s) are still active (open or closing). ` +
      `Please close all shifts first.`
    );
  }

  // Fetch all shifts that belong to this Business Day
  const shifts = await Shift.find({
    businessDayId: businessDay._id,
    status: { $ne: "cancelled" },
  }).sort({ openedAt: 1 });

  // ── Aggregate financial data from all shifts ──────────────────────────────
  let openingTotal = 0;
  let openingDenominations = [];
  let expectedTotal = 0;
  let closingDenominationsFromShifts = [];
  let totalFundWithdrawals = 0;
  let totalFundDeposits = 0;
  let totalManualDeposits = 0;
  let totalManualWithdrawals = 0;
  const cashByShift = [];

  if (shifts.length > 0) {
    const firstShift = shifts[0];
    const lastShift = shifts[shifts.length - 1];

    openingTotal = firstShift.openingFloatAmount || 0;
    openingDenominations = firstShift.openingDenominations || [];
    expectedTotal = lastShift.expectedClosingCashAmount || 0;
    closingDenominationsFromShifts = lastShift.closingDenominations || [];

    totalFundWithdrawals = shifts.reduce((sum, s) => sum + (s.totalFundWithdrawals || 0), 0);
    totalFundDeposits = shifts.reduce((sum, s) => sum + (s.totalFundDeposits || 0), 0);

    for (const s of shifts) {
      const shiftDeposits = (s.manualDeposits || []).reduce((acc, d) => acc + (d.amount || 0), 0);
      const shiftWithdrawals = (s.manualWithdrawals || [])
        .filter((w) => w.source === "running")
        .reduce((acc, w) => acc + (w.amount || 0), 0);

      totalManualDeposits += shiftDeposits;
      totalManualWithdrawals += shiftWithdrawals;

      cashByShift.push({
        shiftId:      s._id,
        shiftName:    s.shiftName || "",
        shiftNo:      s.shiftNo || "",
        openingFloat: s.openingFloatAmount || 0,
        cashSales:    s.cashSalesTotal || 0,
        deposits:     shiftDeposits,
        withdrawals:  shiftWithdrawals,
        expectedCash: s.expectedClosingCashAmount || 0,
        actualCash:   s.actualClosingCashAmount || 0,
      });
    }
  }

  // Use provided actualClosingCashAmount if given, else use last shift's amount
  const finalActualCash =
    actualClosingCashAmount !== undefined && actualClosingCashAmount !== null
      ? Number(actualClosingCashAmount)
      : (shifts[shifts.length - 1]?.actualClosingCashAmount || 0);

  const finalClosingDenominations =
    closingDenominations.length > 0 ? closingDenominations : closingDenominationsFromShifts;

  // ── Write all aggregated data to Business Day ─────────────────────────────
  businessDay.status = "closed";
  businessDay.actualClosedAt = new Date();
  businessDay.closedBy = userId;

  businessDay.openingFloatAmount = openingTotal;
  businessDay.openingDenominations = openingDenominations;
  businessDay.expectedClosingCashAmount = expectedTotal;
  businessDay.actualClosingCashAmount = finalActualCash;
  businessDay.closingDenominations = finalClosingDenominations;
  businessDay.cashDifferenceAmount = finalActualCash - expectedTotal;
  businessDay.totalFundWithdrawals = totalFundWithdrawals;
  businessDay.totalFundDeposits = totalFundDeposits;
  businessDay.totalManualDeposits = totalManualDeposits;
  businessDay.totalManualWithdrawals = totalManualWithdrawals;
  businessDay.cashByShift = cashByShift;

  // ── Consolidated UPI Settlement across all shifts ─────────────────────────
  if (businessDay.upiSettlementStatus !== "SETTLED") {
    try {
      const { bankTotalsMap } = await aggregateBusinessDayUpiCollections(businessDay, shifts);

      const upiClearingAccount = await getUpiClearingAccount(
        businessDay.workspaceId,
        businessDay.companyId,
        userId
      );

      const now = new Date();
      const settlementTxDate = now;
      const upiSettlementTransactions = [];
      const upiBankBreakdown = [];
      let grandTotalUpiAmount = 0;
      let grandTotalUpiTransactions = 0;

      for (const [bankId, bankData] of bankTotalsMap.entries()) {
        const netAmount = Math.round(Number(bankData.totalAmount) * 100) / 100;
        if (netAmount <= 0) continue;

        const totalTxCount = bankData.transactionCount || bankData.billCount || 1;
        grandTotalUpiAmount += netAmount;
        grandTotalUpiTransactions += totalTxCount;

        const settlementPayload = {
          transactionDate: settlementTxDate,
          bankAccountId: bankId,
          transactionType: BANK_TRANSACTION_TYPE.UPI,
          paymentMode: BANK_TRANSACTION_PAYMENT_MODE.UPI,
          category: BANK_TRANSACTION_CATEGORY.UPI_SETTLEMENT,
          direction: BANK_TRANSACTION_DIRECTION.CREDIT,
          amount: netAmount,
          referenceNumber: `BD-${businessDay.businessDayNo}`,
          narration: `Business Day ${businessDay.businessDayNo} UPI Settlement (${totalTxCount} payments across ${shifts.length} shifts)`,
          counterpartyAccountId: upiClearingAccount?._id || null,
          businessDayId: businessDay._id,
          status: BANK_TRANSACTION_STATUS.POSTED,
        };

        const createdBt = await bankTransactionService.createBankTransaction(
          businessDay.workspaceId,
          businessDay.companyId,
          userId,
          settlementPayload
        );

        if (createdBt?._id) {
          upiSettlementTransactions.push(createdBt._id);
        }

        upiBankBreakdown.push({
          bankAccountId: bankId,
          bankName: bankData.bankName,
          accountNumber: bankData.accountNumber,
          totalAmount: netAmount,
          transactionCount: totalTxCount,
          billCount: bankData.billCount || totalTxCount,
          bankTransactionId: createdBt?._id || null,
        });
      }

      businessDay.upiSettlementStatus = "SETTLED";
      businessDay.upiSettledAt = now;
      businessDay.upiSettledBy = userId;
      businessDay.totalUpiAmount = Math.round(grandTotalUpiAmount * 100) / 100;
      businessDay.totalUpiTransactions = grandTotalUpiTransactions;
      businessDay.upiBankBreakdown = upiBankBreakdown;
      businessDay.upiSettlementTransactions = upiSettlementTransactions;

      // Mark all linked shifts as SETTLED
      if (shifts.length > 0) {
        await Shift.updateMany(
          { _id: { $in: shifts.map((s) => s._id) } },
          { $set: { upiSettlementStatus: "SETTLED", upiSettledAt: now } }
        );
      }
    } catch (upiSettleErr) {
      console.error("[BusinessDay] Error settling consolidated UPI bank transactions at business day close:", upiSettleErr);
    }
  }

  // ── Consolidated Counter Cash Settlement across all shifts ────────────────
  await consolidateBusinessDayCash(businessDay, userId);

  // ── Consolidated Sales Revenue & Output GST Settlement across the day ──────
  await consolidateBusinessDaySales(businessDay, userId);

  if (note) businessDay.note = note;

  await businessDay.save();
  return businessDay;
};

/**
 * Cancels a Business Day.
 * Only allowed if status is 'open' (not 'closed').
 */
export const cancelBusinessDay = async (businessDayId, userId, note) => {
  const businessDay = await BusinessDay.findById(businessDayId);
  if (!businessDay) throw new ApiError(404, "Business Day not found");
  if (businessDay.status === "closed") {
    throw new ApiError(400, "A closed Business Day cannot be cancelled");
  }

  businessDay.status = "cancelled";
  businessDay.actualClosedAt = new Date();
  businessDay.closedBy = userId;
  if (note) businessDay.note = note;

  await businessDay.save();
  return businessDay;
};

export const initiateBusinessDayClose = async (businessDayId, userId) => {
  const businessDay = await BusinessDay.findById(businessDayId);
  if (!businessDay) throw new ApiError(404, "Business Day not found");
  if (businessDay.status === "closed") throw new ApiError(400, "Business Day is already closed");
  if (businessDay.status === "cancelled") throw new ApiError(400, "Cancelled Business Day cannot be closed");

  // Guard: Verify all linked shifts are closed
  const activeShifts = await Shift.find({
    businessDayId: businessDay._id,
    status: { $in: ["open", "closing"] },
  });
  if (activeShifts.length > 0) {
    throw new ApiError(
      400,
      `Cannot initiate closing for Business Day. ${activeShifts.length} shift(s) are still active (open or closing). Please close all shifts first.`
    );
  }

  if (businessDay.status === "closing") {
    return businessDay.populate("closingInitiatedBy", "fullName firstName lastName email");
  }

  businessDay.status = "closing";
  businessDay.closingInitiatedAt = new Date();
  businessDay.closingInitiatedBy = userId;
  await businessDay.save();

  return businessDay.populate("closingInitiatedBy", "fullName firstName lastName email");
};

export const abortBusinessDayClose = async (businessDayId, userId, userRole) => {
  const businessDay = await BusinessDay.findById(businessDayId);
  if (!businessDay) throw new ApiError(404, "Business Day not found");
  if (businessDay.status !== "closing") {
    throw new ApiError(400, "Business Day is not currently in closing state");
  }

  businessDay.status = "open";
  businessDay.closingInitiatedAt = null;
  businessDay.closingInitiatedBy = null;
  await businessDay.save();

  return businessDay;
};

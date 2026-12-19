import mongoose from "mongoose";

/**
 * BusinessDay — Proactive session model for a pharmacy's operating day.
 *
 * Lifecycle:
 *   OPEN   → Created at the start of the day by a manager.
 *            All Shifts and Bank Deposit Slips created during the day
 *            are linked to this record via businessDayId.
 *
 *   CLOSED → Closed after the last shift ends.
 *            All financial aggregation (cash totals, shift breakdown)
 *            is populated at close time.
 *
 *   CANCELLED → Voided. No financial operations.
 *
 * Date Model (Strict Same-Day IST — Asia/Kolkata, UTC+05:30):
 *   - actualOpenedAt  : Real UTC timestamp when the "Open Business Day" button was clicked.
 *   - businessDate    : Canonical midnight IST (00:00:00.000 IST) for today's real IST date.
 *                       Always equals the real IST calendar date (never yesterday or tomorrow).
 *   - istDate         : Explicit "YYYY-MM-DD" IST calendar date key (e.g. "2026-12-18").
 *   - actualClosedAt  : Real UTC timestamp when closed manually or by midnight auto-close cron.
 *
 * Key Rules (enforced at API & cron level):
 *   1. Only ONE BusinessDay per branch can have status === 'open' or 'closing' at a time.
 *   2. businessDate / istDate MUST strictly match today's real IST calendar date (no yesterday, no tomorrow).
 *   3. Cannot close a BusinessDay if any linked Shift is still 'open' or 'closing'.
 *   4. At 12:00:00 AM IST, any unclosed session from an earlier IST date is expired/blocked for billing,
 *      and midnight cron auto-closes active shifts first (23:58 IST) then the BusinessDay (23:59 IST).
 */
const businessDaySchema = new mongoose.Schema(
  {
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Workspace",
      required: true,
      index: true,
    },
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
      index: true,
    },
    branchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      required: true,
      index: true,
    },
    financialPeriodId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "FinancialPeriod",
      default: null,
      index: true,
    },

    // ── 3-Date System ─────────────────────────────────────────────────────────

    /** The canonical IST calendar date (00:00:00.000 IST stored as UTC).
     *  Used for all accounting, reporting, and financial grouping. */
    businessDate: {
      type: Date,
      required: true,
      index: true,
    },

    /** Explicit IST calendar date key ("YYYY-MM-DD") for strict same-day equality & uniqueness. */
    istDate: {
      type: String,
      trim: true,
      index: true,
    },

    /** Real UTC timestamp when the Business Day was opened (button clicked). */
    actualOpenedAt: {
      type: Date,
      default: Date.now,
    },

    /** Real UTC timestamp when the Business Day was closed (button clicked).
     *  Null while still open. */
    actualClosedAt: {
      type: Date,
      default: null,
    },

    // ── Identification ────────────────────────────────────────────────────────

    /** Auto-generated identifier: BD-{timestamp}-{rand} */
    businessDayNo: {
      type: String,
      trim: true,
      index: true,
    },

    // ── Status ────────────────────────────────────────────────────────────────

    status: {
      type: String,
      enum: ["open", "closing", "closed", "cancelled"],
      default: "open",
      index: true,
    },
    closingInitiatedAt: {
      type: Date,
      default: null,
    },
    closingInitiatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    // ── Audit ─────────────────────────────────────────────────────────────────

    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    closedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    autoClosed: {
      type: Boolean,
      default: false,
      index: true,
    },
    autoClosedAt: {
      type: Date,
      default: null,
    },
    autoCloseReason: {
      type: String,
      trim: true,
      default: "",
    },

    // ── Shifts ────────────────────────────────────────────────────────────────

    /** Array of Shift IDs that belong to this Business Day.
     *  Populated incrementally as each shift is opened. */
    shifts: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Shift",
      },
    ],

    // ── Financial Aggregation (populated at CLOSE time) ───────────────────────
    // These fields are empty while the day is OPEN.
    // They are calculated and written when closeBusinessDay() is called.

    openingFloatAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    expectedClosingCashAmount: {
      type: Number,
      default: 0,
    },
    actualClosingCashAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    openingDenominations: [
      {
        denomination: { type: Number },
        count: { type: Number },
        amount: { type: Number },
      },
    ],
    closingDenominations: [
      {
        denomination: { type: Number },
        count: { type: Number },
        amount: { type: Number },
      },
    ],
    totalFundWithdrawals: {
      type: Number,
      default: 0,
    },
    totalFundDeposits: {
      type: Number,
      default: 0,
    },
    /** Aggregated manual deposit totals across all shifts for this day. */
    totalManualDeposits: { type: Number, default: 0 },
    /** Aggregated manual withdrawal totals across all shifts for this day (running + frozen split). */
    totalManualWithdrawals: { type: Number, default: 0 },
    totalManualWithdrawalsRunning: { type: Number, default: 0 },
    totalManualWithdrawalsFrozen: { type: Number, default: 0 },
    totalFrozenCash: { type: Number, default: 0 },
    cashExpenseTotal: { type: Number, default: 0 },
    cashExpenseCount: { type: Number, default: 0 },
    cashPurchaseTotal: { type: Number, default: 0 },
    cashPurchaseCount: { type: Number, default: 0 },
    otherCashInTotal: { type: Number, default: 0 },
    otherCashOutTotal: { type: Number, default: 0 },
    /** Per-shift cash breakdown — populated when Business Day is closed. */
    cashByShift: [
      {
        shiftId:       { type: mongoose.Schema.Types.ObjectId, ref: "Shift" },
        shiftName:     { type: String, default: "" },
        shiftNo:       { type: String, default: "" },
        openingFloat:  { type: Number, default: 0 },
        cashSales:     { type: Number, default: 0 },
        advanceCash:   { type: Number, default: 0 },
        creditCash:    { type: Number, default: 0 },
        returnCash:    { type: Number, default: 0 },
        cashExpenses:  { type: Number, default: 0 },
        cashPurchases: { type: Number, default: 0 },
        deposits:      { type: Number, default: 0 },
        withdrawals:   { type: Number, default: 0 },
        frozenAtClose: { type: Number, default: 0 },
        carryForward:  { type: Number, default: 0 },
        cashDiff:      { type: Number, default: 0 },
        expectedCash:  { type: Number, default: 0 },
        actualCash:    { type: Number, default: 0 },
      },
    ],
    cashDifferenceAmount: {
      type: Number,
      default: 0,
    },

    // ── Consolidated UPI Settlement (populated at Business Day Close) ──────────
    upiSettlementStatus: {
      type: String,
      enum: ["PENDING", "SETTLED", "NOT_APPLICABLE"],
      default: "PENDING",
      index: true,
    },
    upiSettledAt: {
      type: Date,
      default: null,
    },
    upiSettledBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    totalUpiAmount: {
      type: Number,
      default: 0,
    },
    totalUpiTransactions: {
      type: Number,
      default: 0,
    },
    upiBankBreakdown: [
      {
        bankAccountId: { type: mongoose.Schema.Types.ObjectId, ref: "BankAccount" },
        bankName: { type: String, default: "" },
        accountNumber: { type: String, default: "" },
        totalAmount: { type: Number, default: 0 },
        transactionCount: { type: Number, default: 0 },
        billCount: { type: Number, default: 0 },
        bankTransactionId: { type: mongoose.Schema.Types.ObjectId, ref: "BankTransaction", default: null },
      },
    ],
    upiSettlementTransactions: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "BankTransaction",
      },
    ],

    // ── Consolidated Counter Cash Settlement (populated at Business Day Close) ─
    cashSettlementStatus: {
      type: String,
      enum: ["PENDING", "SETTLED", "NOT_APPLICABLE"],
      default: "PENDING",
      index: true,
    },
    cashSettledAt: {
      type: Date,
      default: null,
    },
    cashSettledBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    cashSettlementVoucherId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "JournalVoucher",
      default: null,
    },
    cashSettlementSummary: {
      grossCashIn: { type: Number, default: 0 },
      grossCashOut: { type: Number, default: 0 },
      netCash: { type: Number, default: 0 },
      transactionCount: { type: Number, default: 0 },
    },

    // ── Consolidated Sales Revenue & Output GST Settlement (Business Day Close) ──
    salesSettlementStatus: {
      type: String,
      enum: ["PENDING", "SETTLED", "NOT_APPLICABLE"],
      default: "PENDING",
      index: true,
    },
    salesSettledAt: {
      type: Date,
      default: null,
    },
    salesSettledBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    salesSettlementVoucherId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "JournalVoucher",
      default: null,
    },
    salesSettlementSummary: {
      grossSalesGrandTotal: { type: Number, default: 0 },
      grossSalesTaxable: { type: Number, default: 0 },
      grossSalesTax: { type: Number, default: 0 },
      grossSalesCogs: { type: Number, default: 0 },
      invoiceCount: { type: Number, default: 0 },
      returnGrandTotal: { type: Number, default: 0 },
      returnTaxable: { type: Number, default: 0 },
      returnTax: { type: Number, default: 0 },
      returnCogs: { type: Number, default: 0 },
      returnCount: { type: Number, default: 0 },
      netSalesRevenue: { type: Number, default: 0 },
      netOutputGst: { type: Number, default: 0 },
      netCogs: { type: Number, default: 0 },
      grossProfit: { type: Number, default: 0 },
    },

    // ── Notes ─────────────────────────────────────────────────────────────────
    note: {
      type: String,
      trim: true,
      default: "",
    },
  },
  { timestamps: true }
);

// ── Indexes ───────────────────────────────────────────────────────────────────

/**
 * Prevent two ACTIVE (open or closing) Business Days for the same branch simultaneously.
 * This is a partial unique index — it only applies to records where status is 'open' or 'closing'.
 */
businessDaySchema.index(
  { branchId: 1, status: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ["open", "closing"] } },
    name: "unique_active_business_day_per_branch",
  }
);

/** Fast lookup: all Business Days for a branch sorted by businessDate. */
businessDaySchema.index({ branchId: 1, businessDate: -1 });

/** Company-level reporting index. */
businessDaySchema.index({ companyId: 1, businessDate: -1 });

/** Strict one non-cancelled Business Day per branch per IST calendar date. */
businessDaySchema.index(
  { branchId: 1, istDate: 1 },
  {
    unique: true,
    partialFilterExpression: {
      istDate: { $type: "string" },
      status: { $in: ["open", "closing", "closed"] },
    },
    name: "unique_ist_date_business_day_per_branch",
  }
);

export const BusinessDay = mongoose.model("BusinessDay", businessDaySchema);
export default BusinessDay;

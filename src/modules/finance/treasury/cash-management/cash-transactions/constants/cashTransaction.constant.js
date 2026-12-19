export const CASH_TRANSACTION_TYPE = {
  CASH_IN: "CASH_IN",           // Cash received (e.g. customer payment)
  CASH_OUT: "CASH_OUT",         // Cash paid out (e.g. vendor payment)
  EXPENSE: "EXPENSE",           // Direct expense paid from cash
  PETTY_CASH: "PETTY_CASH",     // Small petty cash expense
  ADJUSTMENT: "ADJUSTMENT",     // Adjustment for cash discrepancy
  OTHER: "OTHER",
};

export const CASH_TRANSACTION_DIRECTION = {
  CREDIT: "CREDIT",  // Money coming in (cash balance increases)
  DEBIT: "DEBIT",    // Money going out (cash balance decreases)
};

export const CASH_TRANSACTION_STATUS = {
  DRAFT: "DRAFT",
  POSTED: "POSTED",
  CANCELLED: "CANCELLED",
};

export const CASH_SETTLEMENT_STATUS = {
  PENDING_DAY_CLOSE: "PENDING_DAY_CLOSE",
  SETTLED: "SETTLED",
  DIRECT: "DIRECT",
};

/**
 * Authoritative parent-module attribution for CashTransaction rows.
 * Used both by Shift expectedCash math (avoiding double-counting & fake manualWithdrawals)
 * and by Parent-Owns-Child cancellation guards.
 */
export const CASH_SOURCE_TYPE = {
  SALES_INVOICE: "SALES_INVOICE",
  SALES_RETURN: "SALES_RETURN",
  CUSTOMER_ADVANCE: "CUSTOMER_ADVANCE",
  CUSTOMER_CREDIT: "CUSTOMER_CREDIT",
  EXPENSE: "EXPENSE",
  EXPENSE_PAYMENT: "EXPENSE_PAYMENT",
  PURCHASE_BILL: "PURCHASE_BILL",
  PURCHASE_PAYMENT: "PURCHASE_PAYMENT",
  MANUAL_DEPOSIT: "MANUAL_DEPOSIT",
  MANUAL_WITHDRAWAL: "MANUAL_WITHDRAWAL",
  SHIFT_ADJUSTMENT: "SHIFT_ADJUSTMENT",
  DIRECT_CASH: "DIRECT_CASH",
  LEGACY_UNCLASSIFIED: "LEGACY_UNCLASSIFIED",
};

export const PARENT_OWNED_CASH_SOURCE_TYPES = new Set([
  CASH_SOURCE_TYPE.SALES_INVOICE,
  CASH_SOURCE_TYPE.SALES_RETURN,
  CASH_SOURCE_TYPE.CUSTOMER_ADVANCE,
  CASH_SOURCE_TYPE.CUSTOMER_CREDIT,
  CASH_SOURCE_TYPE.EXPENSE,
  CASH_SOURCE_TYPE.EXPENSE_PAYMENT,
  CASH_SOURCE_TYPE.PURCHASE_BILL,
  CASH_SOURCE_TYPE.PURCHASE_PAYMENT,
  CASH_SOURCE_TYPE.MANUAL_DEPOSIT,
  CASH_SOURCE_TYPE.MANUAL_WITHDRAWAL,
  CASH_SOURCE_TYPE.SHIFT_ADJUSTMENT,
]);

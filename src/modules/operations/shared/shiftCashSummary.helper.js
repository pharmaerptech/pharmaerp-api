import CashTransaction from "../../finance/treasury/cash-management/cash-transactions/models/cashTransaction.model.js";
import {
  CASH_TRANSACTION_DIRECTION,
  CASH_TRANSACTION_STATUS,
  CASH_SOURCE_TYPE,
} from "../../finance/treasury/cash-management/cash-transactions/constants/cashTransaction.constant.js";

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export const DRAWER_TX_SOURCE_TYPES = [
  CASH_SOURCE_TYPE.EXPENSE,
  CASH_SOURCE_TYPE.EXPENSE_PAYMENT,
  CASH_SOURCE_TYPE.PURCHASE_BILL,
  CASH_SOURCE_TYPE.PURCHASE_PAYMENT,
  CASH_SOURCE_TYPE.DIRECT_CASH,
  CASH_SOURCE_TYPE.LEGACY_UNCLASSIFIED,
];

/**
 * Queries running-partition POSTED CashTransactions attributable to this shift
 * for operational cash buckets that are NOT already counted in sales, returns,
 * customer advances/credits, manual deposits/withdrawals, or shift adjustments.
 *
 * Returns authoritative totals — zero piggybacking on Shift.manualWithdrawals!
 */
export const fetchShiftOperationalCashBuckets = async (
  shift,
  { endTime = new Date(), session = null } = {}
) => {
  if (!shift || !shift._id) {
    return {
      cashExpenseTotal: 0,
      cashExpenseCount: 0,
      cashPurchaseTotal: 0,
      cashPurchaseCount: 0,
      otherCashInTotal: 0,
      otherCashOutTotal: 0,
    };
  }

  const query = {
    workspaceId: shift.workspaceId,
    companyId: shift.companyId,
    ...(shift.branchId ? { branchId: shift.branchId } : {}),
    cashPartition: "running",
    status: CASH_TRANSACTION_STATUS.POSTED,
    isDeleted: false,
    sourceType: { $in: DRAWER_TX_SOURCE_TYPES },
    $or: [
      { shiftId: shift._id },
      {
        shiftId: null,
        transactionDate: {
          $gte: shift.openedAt || shift.createdAt || new Date(0),
          $lte: endTime,
        },
      },
    ],
  };

  let findQuery = CashTransaction.find(query).select(
    "sourceType transactionType direction amount shiftId"
  );
  if (session && typeof findQuery.session === "function") {
    findQuery = findQuery.session(session);
  }
  const txs = typeof findQuery.lean === "function" ? await findQuery.lean() : await findQuery;

  let cashExpenseTotal = 0;
  let cashExpenseCount = 0;
  let cashPurchaseTotal = 0;
  let cashPurchaseCount = 0;
  let otherCashInTotal = 0;
  let otherCashOutTotal = 0;

  for (const tx of txs || []) {
    // Extra safety if query returned another shift's doc
    if (tx.shiftId && String(tx.shiftId) !== String(shift._id)) continue;

    const amt = Number(tx.amount) || 0;
    const isDebit = tx.direction === CASH_TRANSACTION_DIRECTION.DEBIT;
    const signedOut = isDebit ? amt : -amt;

    if (
      tx.sourceType === CASH_SOURCE_TYPE.EXPENSE ||
      tx.sourceType === CASH_SOURCE_TYPE.EXPENSE_PAYMENT ||
      (tx.sourceType === CASH_SOURCE_TYPE.LEGACY_UNCLASSIFIED &&
        (tx.transactionType === "EXPENSE" || tx.transactionType === "PETTY_CASH"))
    ) {
      cashExpenseTotal = round2(cashExpenseTotal + signedOut);
      cashExpenseCount += 1;
    } else if (
      tx.sourceType === CASH_SOURCE_TYPE.PURCHASE_BILL ||
      tx.sourceType === CASH_SOURCE_TYPE.PURCHASE_PAYMENT
    ) {
      cashPurchaseTotal = round2(cashPurchaseTotal + signedOut);
      cashPurchaseCount += 1;
    } else if (
      tx.sourceType === CASH_SOURCE_TYPE.DIRECT_CASH ||
      (tx.sourceType === CASH_SOURCE_TYPE.LEGACY_UNCLASSIFIED &&
        (tx.transactionType === "CASH_IN" ||
          tx.transactionType === "CASH_OUT" ||
          tx.transactionType === "OTHER"))
    ) {
      if (isDebit) {
        otherCashOutTotal = round2(otherCashOutTotal + amt);
      } else {
        otherCashInTotal = round2(otherCashInTotal + amt);
      }
    }
  }

  return {
    cashExpenseTotal: Math.max(0, cashExpenseTotal),
    cashExpenseCount,
    cashPurchaseTotal: Math.max(0, cashPurchaseTotal),
    cashPurchaseCount,
    otherCashInTotal,
    otherCashOutTotal,
  };
};

/**
 * Canonical Expected Drawer Cash formula shared by Shift close, Shift preview,
 * and Business Day preview/summary.
 */
export const computeExpectedDrawerCash = ({
  openingFloatAmount = 0,
  totalCashSales = 0,
  advanceCashTotal = 0,
  creditCashTotal = 0,
  manualDeposits = [],
  manualWithdrawals = [],
  cashExpenseTotal = 0,
  cashPurchaseTotal = 0,
  otherCashInTotal = 0,
  otherCashOutTotal = 0,
}) => {
  const totalManualDeposits = round2(
    (manualDeposits || []).reduce((s, d) => s + (Number(d?.amount) || 0), 0)
  );
  const totalManualWithdrawalsRunning = round2(
    (manualWithdrawals || [])
      .filter((w) => w?.source === "running")
      .reduce((s, w) => s + (Number(w?.amount) || 0), 0)
  );

  const expectedCash = round2(
    (Number(openingFloatAmount) || 0) +
      (Number(totalCashSales) || 0) +
      (Number(advanceCashTotal) || 0) +
      (Number(creditCashTotal) || 0) +
      totalManualDeposits -
      totalManualWithdrawalsRunning -
      (Number(cashExpenseTotal) || 0) -
      (Number(cashPurchaseTotal) || 0) +
      (Number(otherCashInTotal) || 0) -
      (Number(otherCashOutTotal) || 0)
  );

  return {
    expectedCash,
    totalManualDeposits,
    totalManualWithdrawalsRunning,
  };
};

export default {
  DRAWER_TX_SOURCE_TYPES,
  fetchShiftOperationalCashBuckets,
  computeExpectedDrawerCash,
};

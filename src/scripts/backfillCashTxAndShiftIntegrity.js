/**
 * Dry-runnable audit & backfill script for legacy CashTransactions and Shift/BCASH integrity.
 * Usage:
 *   node src/scripts/backfillCashTxAndShiftIntegrity.js          # dry-run (read-only audit report)
 *   node src/scripts/backfillCashTxAndShiftIntegrity.js --apply  # apply safe classifications
 */
import dotenv from "dotenv";
import mongoose from "mongoose";
import connectDB from "../config/database.js";
import CashTransaction from "../modules/finance/treasury/cash-management/cash-transactions/models/cashTransaction.model.js";
import BranchCash from "../modules/finance/treasury/cash-management/branch-cash/models/branchCash.model.js";
import Account from "../modules/finance/chart-of-accounts/models/account.model.js";
import JournalVoucher from "../modules/finance/journal-vouchers/models/journalVoucher.model.js";
import {
  CASH_SETTLEMENT_STATUS,
  CASH_SOURCE_TYPE,
} from "../modules/finance/treasury/cash-management/cash-transactions/constants/cashTransaction.constant.js";

dotenv.config();

const APPLY = process.argv.includes("--apply");

const classifyLegacyCashTx = (tx, counterCashIds, bcashIds) => {
  const narration = String(tx.narration || "").toLowerCase();
  const ref = String(tx.referenceNumber || "");
  let sourceType = tx.sourceType || CASH_SOURCE_TYPE.LEGACY_UNCLASSIFIED;

  if (sourceType === CASH_SOURCE_TYPE.LEGACY_UNCLASSIFIED) {
    if (narration.includes("purchase bill") || ref.startsWith("PB-")) {
      sourceType = CASH_SOURCE_TYPE.PURCHASE_BILL;
    } else if (narration.includes("sales return") || ref.startsWith("RET-") || ref.startsWith("SR-")) {
      sourceType = CASH_SOURCE_TYPE.SALES_RETURN;
    } else if (narration.includes("invoice") && tx.transactionType === "CASH_IN") {
      sourceType = CASH_SOURCE_TYPE.SALES_INVOICE;
    } else if (narration.includes("shift") && tx.transactionType === "ADJUSTMENT") {
      sourceType = CASH_SOURCE_TYPE.SHIFT_ADJUSTMENT;
    } else if (tx.transactionType === "EXPENSE" || tx.transactionType === "PETTY_CASH") {
      sourceType = CASH_SOURCE_TYPE.EXPENSE;
    }
  }

  let fixedSettlementStatus = null;
  if (
    tx.settlementStatus === CASH_SETTLEMENT_STATUS.PENDING_DAY_CLOSE &&
    tx.cashLedgerAccountId &&
    bcashIds.has(String(tx.cashLedgerAccountId))
  ) {
    fixedSettlementStatus = CASH_SETTLEMENT_STATUS.DIRECT;
  }

  return {
    sourceType,
    fixedSettlementStatus,
    needsLedgerFlag:
      !tx.cashLedgerAccountId &&
      sourceType === CASH_SOURCE_TYPE.PURCHASE_BILL &&
      tx.settlementStatus === CASH_SETTLEMENT_STATUS.PENDING_DAY_CLOSE,
    isCounterCash: tx.cashLedgerAccountId && counterCashIds.has(String(tx.cashLedgerAccountId)),
  };
};

const run = async () => {
  await connectDB();

  const counterCashAccounts = await Account.find({ accountCode: "SYS-COUNTER-CASH", isDeleted: false }).select("_id").lean();
  const branchCashDocs = await BranchCash.find({ isActive: true }).select("ledgerAccountId").lean();
  const counterCashIds = new Set(counterCashAccounts.map((a) => String(a._id)));
  const bcashIds = new Set(branchCashDocs.map((b) => String(b.ledgerAccountId)).filter(Boolean));

  const txs = await CashTransaction.find({ isDeleted: false }).lean();
  let unclassifiedCount = 0;
  let suspectedDoubleSweepCount = 0;
  let updatedCount = 0;

  for (const tx of txs) {
    const info = classifyLegacyCashTx(tx, counterCashIds, bcashIds);
    if (tx.sourceType === CASH_SOURCE_TYPE.LEGACY_UNCLASSIFIED || !tx.sourceType) {
      unclassifiedCount += 1;
    }
    if (info.needsLedgerFlag || info.fixedSettlementStatus) {
      suspectedDoubleSweepCount += 1;
    }

    if (APPLY) {
      const updates = {};
      if ((!tx.sourceType || tx.sourceType === CASH_SOURCE_TYPE.LEGACY_UNCLASSIFIED) && info.sourceType !== CASH_SOURCE_TYPE.LEGACY_UNCLASSIFIED) {
        updates.sourceType = info.sourceType;
      }
      if (info.fixedSettlementStatus) {
        updates.settlementStatus = info.fixedSettlementStatus;
      }
      if (Object.keys(updates).length > 0) {
        await CashTransaction.updateOne({ _id: tx._id }, { $set: updates });
        updatedCount += 1;
      }
    }
  }

  // Also check any legacy JournalVoucher double-sweep risks
  const pendingLegacyPurchaseTxs = await CashTransaction.countDocuments({
    isDeleted: false,
    settlementStatus: CASH_SETTLEMENT_STATUS.PENDING_DAY_CLOSE,
    cashLedgerAccountId: null,
    narration: /Purchase Bill/i,
  });

  console.log("=== CashTransaction & Shift Integrity Audit ===");
  console.log(`Mode: ${APPLY ? "APPLY" : "DRY-RUN (no writes)"}`);
  console.log(`Total CashTransactions scanned: ${txs.length}`);
  console.log(`Unclassified sourceType rows: ${unclassifiedCount}`);
  console.log(`Suspected BCASH double-sweep rows: ${suspectedDoubleSweepCount}`);
  console.log(`Legacy PurchaseBill rows with null cashLedgerAccountId & PENDING_DAY_CLOSE: ${pendingLegacyPurchaseTxs}`);
  console.log(`Rows updated: ${updatedCount}`);

  // Touch JournalVoucher import check only for operator awareness
  const jvCount = await JournalVoucher.countDocuments({});
  console.log(`Total JournalVouchers present: ${jvCount}`);

  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error("Backfill audit failed:", err);
  await mongoose.disconnect();
  process.exit(1);
});

/**
 * Audit & backfill script to sync SequenceCounter floors with existing documents
 * across BankTransaction, CashTransaction, Expense/Salary, and Employee collections.
 *
 * Usage:
 *   node src/scripts/sync-sequence-counters.js          # dry-run (default)
 *   node src/scripts/sync-sequence-counters.js --apply  # apply $max floor updates
 */
import dotenv from "dotenv";
import mongoose from "mongoose";
import connectDB from "../config/database.js";
import SequenceCounter from "../modules/finance/shared/sequenceCounter.model.js";
import { advanceCounterFloor } from "../modules/finance/shared/sequenceCounter.service.js";
import BankTransaction from "../modules/finance/treasury/bank-management/bank-transactions/models/bankTransaction.model.js";
import CashTransaction from "../modules/finance/treasury/cash-management/cash-transactions/models/cashTransaction.model.js";
import Expense from "../modules/finance/expenses/models/expense.model.js";
import Employee from "../modules/employees/models/employee.model.js";

dotenv.config();

const APPLY = process.argv.includes("--apply");

const SCAN_TARGETS = [
  {
    model: BankTransaction,
    field: "transactionNumber",
    includeDeleted: true,
    prefixToScope: { BT: "BT" },
  },
  {
    model: CashTransaction,
    field: "transactionNumber",
    includeDeleted: true,
    prefixToScope: { CT: "CT", ADJ: "ADJ" },
  },
  {
    model: Expense,
    field: "expenseNumber",
    includeDeleted: false,
    prefixToScope: { EXP: "EXPENSE_DOC", SAL: "SALARY_DOC" },
  },
  {
    model: Employee,
    field: "employeeCode",
    includeDeleted: false,
    prefixToScope: { EMP: "EMPLOYEE" },
  },
];

const CODE_PATTERN = /^([A-Z]+)-(\d{4})-(\d+)$/i;

export const computeCounterFloorsFromDocs = (docs = [], field, prefixToScope = {}) => {
  const floors = new Map();
  for (const doc of docs) {
    if (!doc?.companyId) continue;
    const match = String(doc[field] || "").trim().match(CODE_PATTERN);
    if (!match) continue;
    const prefix = match[1].toUpperCase();
    const scope = prefixToScope[prefix];
    if (!scope) continue;
    const year = Number(match[2]);
    const seq = parseInt(match[3], 10);
    if (!Number.isFinite(year) || !Number.isFinite(seq) || seq <= 0) continue;

    const key = `${String(doc.companyId)}|${scope}|${year}`;
    const existing = floors.get(key);
    if (!existing || seq > existing.maxSeq) {
      floors.set(key, {
        companyId: String(doc.companyId),
        scope,
        year,
        maxSeq: seq,
      });
    }
  }
  return Array.from(floors.values());
};

const run = async () => {
  await connectDB();

  let scannedFloors = 0;
  let updatedCount = 0;
  const staleEntries = [];

  for (const target of SCAN_TARGETS) {
    const query = target.includeDeleted ? {} : { isDeleted: false };
    const rows = await target.model
      .find(query)
      .select({ companyId: 1, [target.field]: 1, _id: 0 })
      .lean();

    const floors = computeCounterFloorsFromDocs(rows, target.field, target.prefixToScope);
    for (const entry of floors) {
      scannedFloors += 1;
      const existingCounter = await SequenceCounter.findOne({
        companyId: new mongoose.Types.ObjectId(entry.companyId),
        scope: entry.scope,
        year: entry.year,
      }).lean();

      const currentSeq = Number(existingCounter?.seq || 0);
      if (currentSeq < entry.maxSeq) {
        staleEntries.push({
          ...entry,
          previousSeq: currentSeq,
        });
        if (APPLY) {
          await advanceCounterFloor(entry.companyId, entry.scope, entry.year, entry.maxSeq);
          updatedCount += 1;
        }
      }
    }
  }

  console.log(`\n🔢 SequenceCounter Sync (${APPLY ? "LIVE" : "DRY RUN"})`);
  console.log(`   Scanned (company, scope, year) groups: ${scannedFloors}`);
  console.log(`   Out-of-sync counters found: ${staleEntries.length}`);
  if (staleEntries.length > 0) {
    console.table(staleEntries);
  }
  if (APPLY) {
    console.log(`   ✅ Updated SequenceCounters: ${updatedCount}`);
  } else {
    console.log("   ℹ️ Re-run with --apply to persist SequenceCounter updates.");
  }

  await mongoose.disconnect();
};

const isDirectRun =
  process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));
if (isDirectRun) {
  run().catch(async (err) => {
    console.error("SequenceCounter sync failed:", err);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
}

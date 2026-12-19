/**
 * Migration Script: Strict Same-Day IST BusinessDay & Shift Backfill + Expired Catch-Up
 *
 * Idempotently:
 * 1. Backfills `istDate` ("YYYY-MM-DD" in Asia/Kolkata) on all legacy BusinessDay documents
 *    while guarding against `unique_ist_date_business_day_per_branch` duplicate-key collisions.
 * 2. Backfills `istDate` ("YYYY-MM-DD" in Asia/Kolkata) on all legacy Shift documents.
 * 3. Runs `runExpiredSessionCatchUp()` to safely auto-close any unclosed BusinessDay / Shift
 *    sessions whose IST date is strictly earlier than today's IST date.
 *
 * Usage:
 *   node src/scripts/migrate-ist-business-days-and-shifts.js --dry-run
 *   node src/scripts/migrate-ist-business-days-and-shifts.js
 */

import mongoose from "mongoose";
import env from "../config/env.js";
import { BusinessDay } from "../modules/operations/business-days/businessDay.model.js";
import { Shift } from "../modules/operations/shifts/shift.model.js";
import { runExpiredSessionCatchUp } from "../modules/operations/services/midnightAutoClose.service.js";
import { getISTDateString } from "../utils/istDate.js";
// Register schemas referenced via .populate() during standalone catch-up execution
import "../modules/core/users/models/user.model.js";
import "../modules/parties/customers/models/customer.model.js";
import "../modules/platform/global-catalog/bank-master/models/bankMaster.model.js";
import "../modules/organization/branches/models/branch.model.js";
import "../modules/organization/companies/models/company.model.js";
import "../modules/organization/workspaces/models/workspace.model.js";

const ACTIVE_OR_CLOSED_STATUSES = new Set(["open", "closing", "closed"]);
const ACTIVE_SESSION_STATUSES = new Set(["open", "closing"]);

const parseFlags = () => {
  const args = new Set(process.argv.slice(2));
  return {
    dryRun: args.has("--dry-run"),
  };
};

const toBranchKey = (branchId, istDate) => `${String(branchId || "")}|${istDate}`;

/**
 * Executes the IST backfill and expired session catch-up migration.
 */
export async function runMigration({
  dryRun = false,
  BusinessDayModel = BusinessDay,
  ShiftModel = Shift,
  runExpiredSessionCatchUpFn = runExpiredSessionCatchUp,
  now = new Date(),
} = {}) {
  const todayIST = getISTDateString(now);

  const allBusinessDays = await BusinessDayModel.find({})
    .sort({ actualOpenedAt: 1, createdAt: 1 })
    .lean();

  // Pre-seed unique non-cancelled (branchId, istDate) pairs already present in DB
  const seenBranchIstKeys = new Set();
  for (const bd of allBusinessDays) {
    if (bd.istDate && ACTIVE_OR_CLOSED_STATUSES.has(bd.status)) {
      seenBranchIstKeys.add(toBranchKey(bd.branchId, bd.istDate));
    }
  }

  let businessDaysUpdated = 0;
  let businessDaysAlreadySet = 0;
  let businessDaysSkippedDuplicates = 0;
  let expiredBusinessDaysPendingCatchUp = 0;
  const skippedDuplicateIds = [];

  for (const bd of allBusinessDays) {
    const resolvedIstDate =
      bd.istDate || getISTDateString(bd.businessDate || bd.actualOpenedAt || bd.createdAt);

    if (
      ACTIVE_SESSION_STATUSES.has(bd.status) &&
      resolvedIstDate &&
      resolvedIstDate < todayIST
    ) {
      expiredBusinessDaysPendingCatchUp += 1;
    }

    if (bd.istDate) {
      businessDaysAlreadySet += 1;
      continue;
    }

    if (!resolvedIstDate) {
      continue;
    }

    const isEnforcedStatus = ACTIVE_OR_CLOSED_STATUSES.has(bd.status);
    const key = toBranchKey(bd.branchId, resolvedIstDate);

    if (isEnforcedStatus && seenBranchIstKeys.has(key)) {
      businessDaysSkippedDuplicates += 1;
      skippedDuplicateIds.push({
        businessDayId: String(bd._id),
        branchId: String(bd.branchId || ""),
        istDate: resolvedIstDate,
        status: bd.status,
      });
      continue;
    }

    if (isEnforcedStatus) {
      seenBranchIstKeys.add(key);
    }

    if (!dryRun) {
      await BusinessDayModel.updateOne({ _id: bd._id }, { $set: { istDate: resolvedIstDate } });
    }
    businessDaysUpdated += 1;
  }

  const allShifts = await ShiftModel.find({})
    .sort({ openedAt: 1, createdAt: 1 })
    .lean();

  let shiftsUpdated = 0;
  let shiftsAlreadySet = 0;
  let expiredShiftsPendingCatchUp = 0;

  for (const sh of allShifts) {
    const resolvedIstDate =
      sh.istDate || getISTDateString(sh.date || sh.businessDate || sh.openedAt || sh.createdAt);

    if (
      ACTIVE_SESSION_STATUSES.has(sh.status) &&
      resolvedIstDate &&
      resolvedIstDate < todayIST
    ) {
      expiredShiftsPendingCatchUp += 1;
    }

    if (sh.istDate) {
      shiftsAlreadySet += 1;
      continue;
    }

    if (!resolvedIstDate) {
      continue;
    }

    if (!dryRun) {
      await ShiftModel.updateOne({ _id: sh._id }, { $set: { istDate: resolvedIstDate } });
    }
    shiftsUpdated += 1;
  }

  let catchUpResult = null;
  if (!dryRun) {
    catchUpResult = await runExpiredSessionCatchUpFn();
  }

  return {
    dryRun,
    todayIST,
    businessDayCount: allBusinessDays.length,
    businessDaysUpdated,
    businessDaysAlreadySet,
    businessDaysSkippedDuplicates,
    skippedDuplicateIds,
    expiredBusinessDaysPendingCatchUp,
    shiftCount: allShifts.length,
    shiftsUpdated,
    shiftsAlreadySet,
    expiredShiftsPendingCatchUp,
    catchUpResult,
  };
}

async function main() {
  const { dryRun } = parseFlags();
  const mongoUri = env.DB_URI || process.env.DB_URI || process.env.MONGODB_URI;

  if (!mongoUri) {
    console.error("MongoDB connection string (DB_URI) not configured.");
    process.exit(1);
  }

  console.log(
    `\n🚀 Starting Strict IST BusinessDay & Shift Migration (${dryRun ? "DRY RUN" : "LIVE"})...`
  );

  await mongoose.connect(mongoUri);
  try {
    const result = await runMigration({ dryRun });
    console.log(
      `\n📋 Today IST: ${result.todayIST}` +
        `\n   BusinessDays scanned: ${result.businessDayCount} (updated=${result.businessDaysUpdated}, alreadySet=${result.businessDaysAlreadySet}, skippedDuplicates=${result.businessDaysSkippedDuplicates}, expiredPending=${result.expiredBusinessDaysPendingCatchUp})` +
        `\n   Shifts scanned: ${result.shiftCount} (updated=${result.shiftsUpdated}, alreadySet=${result.shiftsAlreadySet}, expiredPending=${result.expiredShiftsPendingCatchUp})`
    );
    if (result.skippedDuplicateIds.length > 0) {
      console.warn("\n⚠️ Skipped duplicate non-cancelled BusinessDay records (kept partial index clean):");
      console.table(result.skippedDuplicateIds);
    }
    if (result.catchUpResult) {
      console.log("\n⏰ Expired session catch-up result:", JSON.stringify(result.catchUpResult, null, 2));
    }
    console.log(`\n✅ Done (${dryRun ? "DRY RUN — no DB writes made" : "LIVE DB UPDATED"}).`);
  } finally {
    await mongoose.disconnect();
  }
}

const isDirectExecution =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop());

if (isDirectExecution) {
  main().catch((err) => {
    console.error("❌ Migration failed:", err);
    process.exit(1);
  });
}

/**
 * Idempotent Legacy Cleanup Script: Audit & Remove Inter-Branch Cash Transfer Slip Artifacts
 *
 * Usage:
 *   node src/scripts/cleanupLegacyBranchCashTransfers.js                        # dry-run (default)
 *   node src/scripts/cleanupLegacyBranchCashTransfers.js --execute              # apply cleanup
 *   node src/scripts/cleanupLegacyBranchCashTransfers.js --execute --drop-collection
 *   node src/scripts/cleanupLegacyBranchCashTransfers.js --execute --force-skip-prepared
 */
import dotenv from "dotenv";
import mongoose from "mongoose";

dotenv.config();

const shouldExecute = process.argv.includes("--execute");
const dropCollection = process.argv.includes("--drop-collection");
const forceSkipPrepared = process.argv.includes("--force-skip-prepared");

const LEGACY_PERMISSIONS = [
  "cash-transfer-slip:view",
  "cash-transfer-slip:create",
  "cash-transfer-slip:update",
];

const run = async () => {
  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!mongoUri) {
    throw new Error("MONGO_URI / MONGODB_URI not configured in environment.");
  }

  await mongoose.connect(mongoUri);
  const db = mongoose.connection.db;
  console.log(
    `[Legacy CSL Cleanup] Connected. Mode: ${shouldExecute ? "EXECUTE" : "DRY-RUN"}`,
  );

  // 1. Audit legacy cashtransferslips collection
  const collections = await db.listCollections({ name: "cashtransferslips" }).toArray();
  const hasSlipCollection = collections.length > 0;
  let preparedCount = 0;
  let totalSlipCount = 0;

  if (hasSlipCollection) {
    const slipsCol = db.collection("cashtransferslips");
    totalSlipCount = await slipsCol.countDocuments({ isDeleted: { $ne: true } });
    const preparedDocs = await slipsCol
      .find({ status: "PREPARED", isDeleted: { $ne: true } })
      .project({ slipNumber: 1, amount: 1, fromBranchId: 1, toBranchId: 1 })
      .toArray();
    preparedCount = preparedDocs.length;

    if (preparedCount > 0) {
      const preparedSum = preparedDocs.reduce((s, d) => s + (Number(d.amount) || 0), 0);
      console.warn(
        `[Legacy CSL Cleanup] WARNING: ${preparedCount} PREPARED branch-to-branch slip(s) totalling ₹${preparedSum} found:`,
        preparedDocs.map((d) => `${d.slipNumber} (₹${d.amount})`).join(", "),
      );
      if (shouldExecute && !forceSkipPrepared) {
        throw new Error(
          "Aborting execution because PREPARED branch-to-branch slips remain unconfirmed. Settle or pass --force-skip-prepared.",
        );
      }
    }

    console.log(
      `[Legacy CSL Cleanup] cashtransferslips collection: ${totalSlipCount} total active doc(s), ${preparedCount} PREPARED.`,
    );

    if (shouldExecute && dropCollection) {
      await slipsCol.drop();
      console.log("[Legacy CSL Cleanup] Dropped cashtransferslips collection.");
    }
  } else {
    console.log("[Legacy CSL Cleanup] cashtransferslips collection does not exist.");
  }

  // 2. Audit SYS-BRANCH-CASH-TRANSIT system account(s)
  const accountsCol = db.collection("accounts");
  const balancesCol = db.collection("accountbalances");
  const transitAccounts = await accountsCol
    .find({ accountCode: "SYS-BRANCH-CASH-TRANSIT", isDeleted: false })
    .project({ _id: 1, companyId: 1, accountName: 1 })
    .toArray();

  let deactivatedAccounts = 0;
  for (const acc of transitAccounts) {
    const bal = await balancesCol.findOne({ accountId: acc._id });
    const currentBal = Number(bal?.balance || 0);
    console.log(
      `[Legacy CSL Cleanup] SYS-BRANCH-CASH-TRANSIT (${acc._id}, company ${acc.companyId}): balance=${currentBal}`,
    );

    if (currentBal !== 0) {
      console.warn(
        `[Legacy CSL Cleanup] Skipping deactivation for ${acc._id} because balance is non-zero (${currentBal}).`,
      );
      continue;
    }

    if (shouldExecute) {
      await accountsCol.updateOne(
        { _id: acc._id },
        { $set: { isDeleted: true, status: "INACTIVE" } },
      );
      deactivatedAccounts += 1;
    }
  }

  // 3. Audit Roles holding legacy cash-transfer-slip:* permissions
  const rolesCol = db.collection("roles");
  const affectedRoles = await rolesCol.countDocuments({
    permissions: { $in: LEGACY_PERMISSIONS },
  });
  console.log(
    `[Legacy CSL Cleanup] Roles containing legacy cash-transfer-slip:* permissions: ${affectedRoles}`,
  );

  let updatedRoles = 0;
  if (shouldExecute && affectedRoles > 0) {
    const pullRes = await rolesCol.updateMany(
      { permissions: { $in: LEGACY_PERMISSIONS } },
      { $pullAll: { permissions: LEGACY_PERMISSIONS } },
    );
    updatedRoles = pullRes.modifiedCount || 0;
  }

  console.log(
    `[Legacy CSL Cleanup] Summary: preparedSlips=${preparedCount}, transitAccountsFound=${transitAccounts.length}, deactivatedAccounts=${deactivatedAccounts}, rolesUpdated=${updatedRoles}`,
  );

  await mongoose.disconnect();
};

run().catch((err) => {
  console.error("[Legacy CSL Cleanup] Failed:", err?.message || err);
  process.exit(1);
});

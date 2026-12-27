/**
 * Idempotent Backfill Script: Initialize CompanyCash for Existing Companies
 * Usage:
 *   node src/scripts/initializeCompanyCashForExistingCompanies.js            # dry-run (default)
 *   node src/scripts/initializeCompanyCashForExistingCompanies.js --apply    # writes changes
 */
import dotenv from "dotenv";
import mongoose from "mongoose";
import Company from "../modules/organization/companies/models/company.model.js";
import CompanyCash from "../modules/finance/treasury/cash-management/company-cash/models/companyCash.model.js";
import companyCashService from "../modules/finance/treasury/cash-management/company-cash/services/companyCash.service.js";

dotenv.config();

const shouldApply = process.argv.includes("--apply");

const run = async () => {
  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!mongoUri) {
    throw new Error("MONGO_URI / MONGODB_URI not configured in environment.");
  }

  await mongoose.connect(mongoUri);
  console.log(`[CompanyCash Backfill] Connected. Mode: ${shouldApply ? "APPLY" : "DRY-RUN"}`);

  const companies = await Company.find({ isDeleted: false })
    .select("_id workspaceId name createdBy")
    .lean();

  let missingCount = 0;
  let createdCount = 0;

  for (const co of companies) {
    const existing = await CompanyCash.findOne({ companyId: co._id }).select("_id").lean();
    if (existing) {
      continue;
    }
    missingCount += 1;
    console.log(` - Missing CompanyCash for "${co.name}" (${co._id})`);

    if (shouldApply) {
      await companyCashService.initializeCompanyCash(
        co.workspaceId,
        co._id,
        co.createdBy,
        { companyName: co.name },
      );
      createdCount += 1;
    }
  }

  console.log(
    `[CompanyCash Backfill] Total companies: ${companies.length}, Missing: ${missingCount}, Created: ${createdCount}`,
  );
  await mongoose.disconnect();
};

run().catch((err) => {
  console.error("[CompanyCash Backfill] Failed:", err);
  process.exit(1);
});

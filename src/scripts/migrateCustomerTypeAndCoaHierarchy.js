/**
 * Database Migration Script (Phase 39):
 *   1. Migrates legacy Customer `customerType` values (`retail`, `wholesale`, `hospital`, `clinic`,
 *      `corporate`, `walk_in`, `other`) into canonical `customerType` (`"B2C"` | `"B2B"`) +
 *      `customerCategory` (`"retail"`, `"wholesale"`, `"hospital"`, `"clinic"`, `"corporate"`, `"walk_in"`, `"other"`).
 *   2. Promotes `BANK_ACCOUNTS` and `SUNDRY_DEBTORS` to root Asset groups (`parentGroupId: null`)
 *      and ensures `SUNDRY_DEBTORS_B2C` and `SUNDRY_DEBTORS_B2B` subgroups exist under `SUNDRY_DEBTORS`.
 *   3. Re-parents customer ledger `Account`s into `SUNDRY_DEBTORS_B2C` (B2C) or `SUNDRY_DEBTORS_B2B` (B2B).
 *   4. Optionally (`--prune-unused-b2c-ledgers`) clears `ledgerAccountId` and deletes empty zero-activity
 *      B2C customer ledger accounts (including `CUST-WALKIN`) that have 0 Ledger & 0 JournalLine entries.
 *   5. Safely removes legacy empty `PETTY-CASH` / `COUNTER-CASH` accounts and `CASH_BANK` parent group.
 *
 * Safe by default: runs in `--dry-run` mode unless `--apply` is explicitly passed.
 *
 * Usage:
 *   node src/scripts/migrateCustomerTypeAndCoaHierarchy.js --dry-run
 *   node src/scripts/migrateCustomerTypeAndCoaHierarchy.js --apply
 *   node src/scripts/migrateCustomerTypeAndCoaHierarchy.js --apply --prune-unused-b2c-ledgers
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import mongoose from "mongoose";
import dotenv from "dotenv";

import Company from "../modules/organization/companies/models/company.model.js";
import Customer from "../modules/parties/customers/models/customer.model.js";
import AccountGroup from "../modules/finance/chart-of-accounts/models/accountGroup.model.js";
import Account from "../modules/finance/chart-of-accounts/models/account.model.js";
import AccountBalance from "../modules/finance/account-balances/models/accountBalance.model.js";
import Ledger from "../modules/finance/ledger/models/ledger.model.js";
import JournalLine from "../modules/finance/journal-vouchers/models/journalLine.model.js";
import accountGroupRepository from "../modules/finance/chart-of-accounts/repositories/accountGroup.repository.js";
import {
  CUSTOMER_CATEGORY,
  CUSTOMER_TYPE,
  isValidGstNumber,
} from "../modules/parties/customers/constants/customer.constant.js";

dotenv.config();

const VALID_CATEGORIES = new Set(Object.values(CUSTOMER_CATEGORY));

export const parseMigrationArgs = (argv = []) => {
  let dryRun = true;
  let pruneUnusedB2cLedgers = false;
  let companyId = null;

  for (const arg of argv) {
    if (arg === "--apply") dryRun = false;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--prune-unused-b2c-ledgers") pruneUnusedB2cLedgers = true;
    else if (arg.startsWith("--company-id=")) {
      companyId = arg.split("=")[1]?.trim() || null;
    }
  }

  return { dryRun, pruneUnusedB2cLedgers, companyId };
};

export const classifyLegacyCustomer = (customerDoc = {}) => {
  const rawType = String(customerDoc.customerType || "").trim();
  const rawTypeUpper = rawType.toUpperCase();
  const rawTypeLower = rawType.toLowerCase();
  const rawCat = String(customerDoc.customerCategory || "").trim().toLowerCase();
  const hasValidGst = isValidGstNumber(customerDoc.gstNumber);

  const isWalkIn = Boolean(
    customerDoc.isWalkIn ||
      customerDoc.customerCode === "WALK-IN" ||
      rawCat === CUSTOMER_CATEGORY.WALK_IN ||
      rawTypeLower === CUSTOMER_CATEGORY.WALK_IN
  );

  if (isWalkIn) {
    return {
      customerType: CUSTOMER_TYPE.B2C,
      customerCategory: CUSTOMER_CATEGORY.WALK_IN,
      isWalkIn: true,
    };
  }

  if (rawTypeUpper === CUSTOMER_TYPE.B2B || rawTypeUpper === CUSTOMER_TYPE.B2C) {
    const resolvedCategory = VALID_CATEGORIES.has(rawCat)
      ? rawCat
      : rawTypeUpper === CUSTOMER_TYPE.B2B
        ? CUSTOMER_CATEGORY.WHOLESALE
        : CUSTOMER_CATEGORY.RETAIL;
    return {
      customerType: rawTypeUpper,
      customerCategory: resolvedCategory,
      isWalkIn: false,
    };
  }

  const normalizedCategory = VALID_CATEGORIES.has(rawCat)
    ? rawCat
    : VALID_CATEGORIES.has(rawTypeLower)
      ? rawTypeLower
      : CUSTOMER_CATEGORY.RETAIL;

  let resolvedType = CUSTOMER_TYPE.B2C;
  if (rawTypeLower === CUSTOMER_CATEGORY.WHOLESALE) {
    resolvedType = CUSTOMER_TYPE.B2B;
  } else if (hasValidGst) {
    resolvedType = CUSTOMER_TYPE.B2B;
  }

  return {
    customerType: resolvedType,
    customerCategory: normalizedCategory,
    isWalkIn: false,
  };
};

const ensureSubgroup = async ({
  workspaceId,
  companyId,
  groupCode,
  groupName,
  parentGroupId,
  dryRun,
}) => {
  let group = await accountGroupRepository.findGroupByCode(companyId, groupCode);
  if (!group && !dryRun) {
    group = await accountGroupRepository.createGroup({
      workspaceId,
      companyId,
      groupCode,
      groupName,
      nature: "ASSET",
      parentGroupId,
      isSystemGroup: true,
    });
  } else if (group && parentGroupId && String(group.parentGroupId || "") !== String(parentGroupId)) {
    if (!dryRun) {
      await AccountGroup.updateOne({ _id: group._id }, { $set: { parentGroupId } });
    }
  }
  return group;
};

export const migrateCompanyCustomersAndCoa = async ({
  workspaceId,
  companyId,
  dryRun = true,
  pruneUnusedB2cLedgers = false,
}) => {
  const summary = {
    companyId: String(companyId),
    dryRun,
    customersScanned: 0,
    customersMigrated: 0,
    b2bMissingGstWarnings: 0,
    bankAccountsPromotedToRoot: 0,
    sundryDebtorsPromotedToRoot: 0,
    b2cLedgersAssigned: 0,
    b2bLedgersAssigned: 0,
    unusedB2cLedgersPruned: 0,
    legacyCashAccountsRemoved: 0,
    cashBankGroupsRemoved: 0,
  };

  // 1. Scan & classify all company customers
  const customers = await Customer.find({
    companyId,
    isDeleted: { $ne: true },
  }).lean();

  summary.customersScanned = customers.length;

  const b2bCustomerLedgerIds = [];
  const b2cCustomersWithLedger = [];

  for (const cust of customers) {
    const next = classifyLegacyCustomer(cust);
    if (next.customerType === CUSTOMER_TYPE.B2B && !isValidGstNumber(cust.gstNumber)) {
      summary.b2bMissingGstWarnings++;
    }

    const needsCustomerUpdate =
      cust.customerType !== next.customerType ||
      cust.customerCategory !== next.customerCategory ||
      Boolean(cust.isWalkIn) !== next.isWalkIn;

    if (needsCustomerUpdate) {
      summary.customersMigrated++;
      if (!dryRun) {
        const updateSet = {
          customerType: next.customerType,
          customerCategory: next.customerCategory,
        };
        if (next.isWalkIn) {
          updateSet.isWalkIn = true;
          updateSet.isSystemCustomer = true;
        }
        await Customer.updateOne({ _id: cust._id }, { $set: updateSet });
      }
    }

    if (cust.ledgerAccountId) {
      if (next.customerType === CUSTOMER_TYPE.B2B) {
        b2bCustomerLedgerIds.push(cust.ledgerAccountId);
      } else {
        b2cCustomersWithLedger.push({
          customerId: cust._id,
          ledgerAccountId: cust.ledgerAccountId,
        });
      }
    }
  }

  // 2. Promote BANK_ACCOUNTS and SUNDRY_DEBTORS to root & ensure B2C/B2B subgroups
  const bankGroup = await accountGroupRepository.findGroupByCode(companyId, "BANK_ACCOUNTS");
  if (bankGroup && bankGroup.parentGroupId) {
    summary.bankAccountsPromotedToRoot = 1;
    if (!dryRun) {
      await AccountGroup.updateOne({ _id: bankGroup._id }, { $set: { parentGroupId: null } });
    }
  }

  let sundryDebtors = await accountGroupRepository.findGroupByCode(companyId, "SUNDRY_DEBTORS");
  if (!sundryDebtors && !dryRun) {
    sundryDebtors = await accountGroupRepository.createGroup({
      workspaceId,
      companyId,
      groupCode: "SUNDRY_DEBTORS",
      groupName: "Sundry Debtors",
      nature: "ASSET",
      parentGroupId: null,
      isSystemGroup: true,
    });
  } else if (sundryDebtors && sundryDebtors.parentGroupId) {
    summary.sundryDebtorsPromotedToRoot = 1;
    if (!dryRun) {
      await AccountGroup.updateOne({ _id: sundryDebtors._id }, { $set: { parentGroupId: null } });
    }
  }

  const sundryB2c = await ensureSubgroup({
    workspaceId,
    companyId,
    groupCode: "SUNDRY_DEBTORS_B2C",
    groupName: "Sundry Debtors - B2C",
    parentGroupId: sundryDebtors?._id || null,
    dryRun,
  });

  const sundryB2b = await ensureSubgroup({
    workspaceId,
    companyId,
    groupCode: "SUNDRY_DEBTORS_B2B",
    groupName: "Sundry Debtors - B2B",
    parentGroupId: sundryDebtors?._id || null,
    dryRun,
  });

  // 3. Optionally prune zero-activity B2C customer ledger accounts
  const prunedB2cAccountIdStrings = new Set();
  if (pruneUnusedB2cLedgers && b2cCustomersWithLedger.length > 0) {
    const candidateAccountIds = b2cCustomersWithLedger.map((x) => x.ledgerAccountId);
    const candidateAccounts = await Account.find({
      _id: { $in: candidateAccountIds },
      isDeleted: { $ne: true },
    })
      .select("_id openingBalance")
      .lean();

    const zeroObAccountIds = candidateAccounts
      .filter((a) => Number(a.openingBalance || 0) === 0)
      .map((a) => a._id);

    if (zeroObAccountIds.length > 0) {
      const [ledgerUsedIds, jvUsedIds] = await Promise.all([
        Ledger.distinct("accountId", { companyId, accountId: { $in: zeroObAccountIds } }),
        JournalLine.distinct("accountId", { accountId: { $in: zeroObAccountIds } }),
      ]);

      const activeIdSet = new Set([
        ...ledgerUsedIds.map((id) => String(id)),
        ...jvUsedIds.map((id) => String(id)),
      ]);

      const unusedIds = zeroObAccountIds.filter((id) => !activeIdSet.has(String(id)));
      unusedIds.forEach((id) => prunedB2cAccountIdStrings.add(String(id)));
      summary.unusedB2cLedgersPruned = unusedIds.length;

      if (!dryRun && unusedIds.length > 0) {
        const unusedCustIds = b2cCustomersWithLedger
          .filter((x) => prunedB2cAccountIdStrings.has(String(x.ledgerAccountId)))
          .map((x) => x.customerId);

        if (unusedCustIds.length > 0) {
          await Customer.updateMany(
            { _id: { $in: unusedCustIds } },
            { $set: { ledgerAccountId: null } }
          );
        }
        await AccountBalance.deleteMany({ accountId: { $in: unusedIds } });
        await Account.deleteMany({ _id: { $in: unusedIds } });
      }
    }
  }

  // 4. Re-parent active B2B and B2C customer ledger accounts into their respective subgroups
  const remainingB2cLedgerIds = b2cCustomersWithLedger
    .map((x) => x.ledgerAccountId)
    .filter((id) => !prunedB2cAccountIdStrings.has(String(id)));

  if (b2bCustomerLedgerIds.length > 0) {
    summary.b2bLedgersAssigned = b2bCustomerLedgerIds.length;
    if (!dryRun && sundryB2b?._id) {
      await Account.updateMany(
        { _id: { $in: b2bCustomerLedgerIds } },
        { $set: { accountGroupId: sundryB2b._id } }
      );
    }
  }

  if (remainingB2cLedgerIds.length > 0) {
    summary.b2cLedgersAssigned = remainingB2cLedgerIds.length;
    if (!dryRun && sundryB2c?._id) {
      await Account.updateMany(
        { _id: { $in: remainingB2cLedgerIds } },
        { $set: { accountGroupId: sundryB2c._id } }
      );
    }
  }

  // 5. Remove empty legacy PETTY-CASH and COUNTER-CASH accounts
  for (const legacyCode of ["PETTY-CASH", "COUNTER-CASH"]) {
    const legacyAcc = await Account.findOne({ companyId, accountCode: legacyCode, isDeleted: { $ne: true } });
    if (!legacyAcc || Number(legacyAcc.openingBalance || 0) !== 0) continue;

    const [hasLedger, hasJv] = await Promise.all([
      Ledger.distinct("accountId", { companyId, accountId: legacyAcc._id }),
      JournalLine.distinct("accountId", { accountId: legacyAcc._id }),
    ]);

    if (hasLedger.length === 0 && hasJv.length === 0) {
      summary.legacyCashAccountsRemoved++;
      if (!dryRun) {
        await AccountBalance.deleteMany({ accountId: legacyAcc._id });
        await Account.deleteMany({ _id: legacyAcc._id });
      }
    }
  }

  // 6. Remove CASH_BANK group if no remaining child groups or accounts reference it
  const cashBankGroup = await accountGroupRepository.findGroupByCode(companyId, "CASH_BANK");
  if (cashBankGroup) {
    const [childGroupCount, childAccountCount] = await Promise.all([
      AccountGroup.countDocuments({ companyId, parentGroupId: cashBankGroup._id, isDeleted: false }),
      Account.countDocuments({ companyId, accountGroupId: cashBankGroup._id, isDeleted: false }),
    ]);

    if (childGroupCount === 0 && childAccountCount === 0) {
      summary.cashBankGroupsRemoved = 1;
      if (!dryRun) {
        await AccountGroup.updateOne({ _id: cashBankGroup._id }, { $set: { isDeleted: true } });
      }
    }
  }

  return summary;
};

export const runCustomerAndCoaMigration = async (argv = process.argv.slice(2)) => {
  const opts = parseMigrationArgs(argv);
  const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!mongoUri) {
    throw new Error("MONGODB_URI not set in environment.");
  }

  await mongoose.connect(mongoUri);
  console.log(
    `Connected to MongoDB (dryRun=${opts.dryRun}, pruneUnusedB2cLedgers=${opts.pruneUnusedB2cLedgers})`
  );

  try {
    const companyQuery = { isDeleted: { $ne: true } };
    if (opts.companyId) companyQuery._id = opts.companyId;
    const companies = await Company.find(companyQuery).lean();

    const companyResults = [];
    for (const company of companies) {
      const res = await migrateCompanyCustomersAndCoa({
        workspaceId: company.workspaceId,
        companyId: company._id,
        dryRun: opts.dryRun,
        pruneUnusedB2cLedgers: opts.pruneUnusedB2cLedgers,
      });
      companyResults.push(res);
    }

    const report = { opts, companyResults };
    console.log("Migration Summary:", JSON.stringify(report, null, 2));
    return report;
  } finally {
    await mongoose.disconnect();
  }
};

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  runCustomerAndCoaMigration().catch((err) => {
    console.error("Migration script failed:", err);
    process.exit(1);
  });
}

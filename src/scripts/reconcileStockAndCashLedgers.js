/**
 * Migration & Reconciliation Script:
 *   1. Backfills Batch.unitCost from linked PurchaseBills (or falls back to Batch.rate / Batch.pts).
 *   2. Marks pre-cutover CashTransactions as settlementStatus: "DIRECT" so the first Business Day close
 *      after deployment does NOT double-count cash transactions that already posted to BCASH-xxxx.
 *   3. Reconciles historical Medicine Stock (INVENTORY-STOCK) vs COGS ledgers in either:
 *        --mode=reclassify (default): moves historical PURCHASE / PURCHASE_RETURN / CREDIT_NOTE lines
 *                                     from COGS -> INVENTORY-STOCK and optionally (--backfill-sales)
 *                                     posts missing Sales / SalesReturn COGS JVs.
 *        --mode=cutover: posts one Opening Medicine Stock valuation JV (DR INVENTORY-STOCK / CR COGS)
 *                        matching current physical on-hand stock at unitCost.
 *
 * Safe by default: runs in --dry-run mode unless --apply is explicitly passed.
 *
 * Usage:
 *   node src/scripts/reconcileStockAndCashLedgers.js --dry-run
 *   node src/scripts/reconcileStockAndCashLedgers.js --apply --mode=reclassify --backfill-sales
 *   node src/scripts/reconcileStockAndCashLedgers.js --apply --mode=cutover
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import mongoose from "mongoose";
import dotenv from "dotenv";

import Batch from "../modules/catalog/products/models/batch.model.js";
import PurchaseBill from "../modules/catalog/purchase-bills/models/purchaseBill.model.js";
import CashTransaction from "../modules/finance/treasury/cash-management/cash-transactions/models/cashTransaction.model.js";
import Company from "../modules/organization/companies/models/company.model.js";
import Account from "../modules/finance/chart-of-accounts/models/account.model.js";
import AccountBalance from "../modules/finance/account-balances/models/accountBalance.model.js";
import JournalVoucher from "../modules/finance/journal-vouchers/models/journalVoucher.model.js";
import JournalLine from "../modules/finance/journal-vouchers/models/journalLine.model.js";
import Ledger from "../modules/finance/ledger/models/ledger.model.js";
import SalesInvoice from "../modules/sales/invoices/models/invoice.model.js";
import SalesReturn from "../modules/sales/returns/models/salesReturn.model.js";

import inventoryAccountingService from "../modules/finance/inventory-accounting/inventoryAccounting.service.js";
import ledgerService from "../modules/finance/ledger/services/ledger.service.js";
import journalVoucherService from "../modules/finance/journal-vouchers/services/journalVoucher.service.js";
import { VOUCHER_TYPE } from "../modules/finance/journal-vouchers/constants/voucherType.constant.js";
import { VOUCHER_STATUS } from "../modules/finance/journal-vouchers/constants/voucherStatus.constant.js";

dotenv.config();

export const parseCliArgs = (argv = []) => {
  let dryRun = true;
  let mode = "reclassify";
  let backfillSales = false;
  let companyId = null;

  for (const arg of argv) {
    if (arg === "--apply") dryRun = false;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--backfill-sales") backfillSales = true;
    else if (arg.startsWith("--mode=")) {
      const m = arg.split("=")[1]?.trim().toLowerCase();
      if (m === "cutover" || m === "reclassify") mode = m;
    } else if (arg.startsWith("--company-id=")) {
      companyId = arg.split("=")[1]?.trim() || null;
    }
  }

  return { dryRun, mode, backfillSales, companyId };
};

export const markPreCutoverCashTransactionsDirect = async ({
  CashTransactionModel = CashTransaction,
  companyId = null,
  dryRun = true,
} = {}) => {
  const filter = {
    ...(companyId ? { companyId } : {}),
    $or: [{ settlementStatus: { $exists: false } }, { settlementStatus: null }],
  };

  const matchedCount = await CashTransactionModel.countDocuments(filter);
  if (dryRun || matchedCount === 0) {
    return { matchedCount, modifiedCount: 0, dryRun };
  }

  const res = await CashTransactionModel.updateMany(filter, {
    $set: { settlementStatus: "DIRECT" },
  });
  return {
    matchedCount,
    modifiedCount: res?.modifiedCount ?? matchedCount,
    dryRun: false,
  };
};

export const backfillBatchUnitCosts = async ({
  BatchModel = Batch,
  PurchaseBillModel = PurchaseBill,
  companyId = null,
  dryRun = true,
} = {}) => {
  const query = {
    isDeleted: { $ne: true },
    $or: [{ unitCost: { $exists: false } }, { unitCost: { $lte: 0 } }, { unitCost: null }],
  };
  if (companyId) query.companyId = companyId;

  const batches = await BatchModel.find(query).lean();
  if (!batches || batches.length === 0) {
    return { scanned: 0, plannedUpdates: 0, updatedCount: 0, dryRun };
  }

  const billIds = [...new Set(batches.map((b) => b.purchaseBillId).filter(Boolean).map(String))];
  const billMap = new Map();
  if (billIds.length > 0) {
    const bills = await PurchaseBillModel.find({ _id: { $in: billIds } }).lean();
    for (const bill of bills || []) {
      billMap.set(String(bill._id), bill);
    }
  }

  const bulkOps = [];
  for (const batch of batches) {
    let resolvedCost = 0;
    if (batch.purchaseBillId && billMap.has(String(batch.purchaseBillId))) {
      const bill = billMap.get(String(batch.purchaseBillId));
      const matchedItem = (bill.items || []).find(
        (it) =>
          (it.productId && batch.product && String(it.productId) === String(batch.product)) &&
          (!it.batch || !batch.batchNo || String(it.batch) === String(batch.batchNo))
      );
      if (matchedItem) {
        resolvedCost = inventoryAccountingService.computePurchaseItemUnitCost(matchedItem, bill);
      }
    }

    if (resolvedCost <= 0) {
      resolvedCost =
        Number(batch.rate || 0) > 0
          ? Number(batch.rate)
          : Number(batch.pts || 0) > 0
            ? Number(batch.pts)
            : 0;
    }

    resolvedCost = inventoryAccountingService.round4(resolvedCost);
    if (resolvedCost > 0) {
      bulkOps.push({
        updateOne: {
          filter: { _id: batch._id },
          update: { $set: { unitCost: resolvedCost } },
        },
      });
    }
  }

  if (dryRun || bulkOps.length === 0) {
    return {
      scanned: batches.length,
      plannedUpdates: bulkOps.length,
      updatedCount: 0,
      dryRun,
    };
  }

  const bulkRes = await BatchModel.bulkWrite(bulkOps);
  return {
    scanned: batches.length,
    plannedUpdates: bulkOps.length,
    updatedCount: bulkRes?.modifiedCount ?? bulkOps.length,
    dryRun: false,
  };
};

const rebuildAccountBalanceFromLedger = async (account, companyId, workspaceId) => {
  const agg = await Ledger.aggregate([
    {
      $match: {
        accountId: account._id,
        companyId: account.companyId || companyId,
        workspaceId: account.workspaceId || workspaceId,
      },
    },
    {
      $group: {
        _id: null,
        debitTotal: { $sum: { $ifNull: ["$debit", 0] } },
        creditTotal: { $sum: { $ifNull: ["$credit", 0] } },
      },
    },
  ]);

  const openingAmt = Number(account.openingBalance || 0);
  const openDr = account.openingBalanceType === "cr" ? 0 : openingAmt;
  const openCr = account.openingBalanceType === "cr" ? openingAmt : 0;
  const debitTotal = inventoryAccountingService.round2(openDr + Number(agg[0]?.debitTotal || 0));
  const creditTotal = inventoryAccountingService.round2(openCr + Number(agg[0]?.creditTotal || 0));
  const net = inventoryAccountingService.round2(Math.abs(debitTotal - creditTotal));
  const balanceType = debitTotal >= creditTotal ? "dr" : "cr";

  await AccountBalance.updateOne(
    {
      accountId: account._id,
      companyId: account.companyId || companyId,
      workspaceId: account.workspaceId || workspaceId,
    },
    {
      $set: {
        debitTotal,
        creditTotal,
        balance: net,
        balanceType,
      },
    },
    { upsert: true }
  );
};

export const reconcileCompanyStockLedgers = async (company, options = {}) => {
  const { dryRun = true, mode = "reclassify", backfillSales = false } = options;
  const workspaceId = company.workspaceId;
  const companyId = company._id;

  const { inventoryAccount, cogsAccount } =
    await inventoryAccountingService.resolveInventoryAccounts(workspaceId, companyId, company.createdBy || null);

  if (
    !dryRun &&
    inventoryAccount?.accountCode === "INVENTORY-STOCK" &&
    inventoryAccount.accountName === "Inventory Stock"
  ) {
    await Account.updateOne(
      { _id: inventoryAccount._id },
      { $set: { accountName: "Medicine Stock" } }
    );
  }

  if (!inventoryAccount || !cogsAccount) {
    return { companyId: String(companyId), skipped: true, reason: "Missing inventory or COGS account" };
  }

  if (mode === "cutover") {
    const refNo = `CUTOVER-MED-STOCK-${companyId}`;
    const existing = await JournalVoucher.findOne({ companyId, referenceNumber: refNo, status: "POSTED" }).lean();
    if (existing) {
      return { companyId: String(companyId), mode, skipped: true, reason: "Cutover already posted" };
    }

    const batches = await Batch.find({
      workspaceId,
      isDeleted: { $ne: true },
      unitCost: { $gt: 0 },
    })
      .select("batchQty scrapQty unitCost")
      .lean();

    const totalStockValue = inventoryAccountingService.round2(
      (batches || []).reduce(
        (sum, b) => sum + Math.max(0, Number(b.batchQty || 0) + Number(b.scrapQty || 0)) * Number(b.unitCost || 0),
        0
      )
    );

    if (!dryRun && totalStockValue > 0) {
      await inventoryAccountingService.postInventoryCostVoucher({
        voucherDate: new Date(),
        referenceNumber: refNo,
        narration: `Cutover Opening Medicine Stock Valuation for ${company.name || companyId}`,
        totalCost: totalStockValue,
        workspaceId,
        companyId,
        userId: company.createdBy || null,
        isReversal: true,
      });
    }

    return { companyId: String(companyId), mode, totalStockValue, dryRun };
  }

  // Reclassify mode: move historical PURCHASE / PURCHASE_RETURN / CREDIT_NOTE lines from COGS -> INVENTORY-STOCK
  const purchaseVouchers = await JournalVoucher.find({
    workspaceId,
    companyId,
    voucherType: { $in: [VOUCHER_TYPE.PURCHASE, VOUCHER_TYPE.PURCHASE_RETURN, "CREDIT_NOTE"] },
    status: VOUCHER_STATUS.POSTED,
  })
    .select("_id voucherNumber")
    .lean();

  const voucherIds = purchaseVouchers.map((v) => v._id);
  let reclassifiedLines = 0;
  let reclassifiedLedgers = 0;

  if (voucherIds.length > 0) {
    reclassifiedLines = await JournalLine.countDocuments({
      voucherId: { $in: voucherIds },
      accountId: cogsAccount._id,
    });
    reclassifiedLedgers = await Ledger.countDocuments({
      voucherId: { $in: voucherIds },
      accountId: cogsAccount._id,
    });

    if (!dryRun && reclassifiedLines > 0) {
      await JournalLine.updateMany(
        { voucherId: { $in: voucherIds }, accountId: cogsAccount._id },
        { $set: { accountId: inventoryAccount._id } }
      );
    }
    if (!dryRun && reclassifiedLedgers > 0) {
      await Ledger.updateMany(
        { voucherId: { $in: voucherIds }, accountId: cogsAccount._id },
        { $set: { accountId: inventoryAccount._id } }
      );
    }
  }

  let backfilledSalesCount = 0;
  let backfilledReturnCount = 0;

  if (backfillSales) {
    const invoices = await SalesInvoice.find({
      workspaceId,
      companyId,
      status: { $ne: "Cancelled" },
      isDeleted: { $ne: true },
    })
      .select("_id invoiceNo branchId date items")
      .lean();

    for (const inv of invoices) {
      const hasCogs = await JournalVoucher.exists({
        companyId,
        referenceNumber: inv.invoiceNo,
        narration: /Cost of Goods Sold/i,
        status: VOUCHER_STATUS.POSTED,
      });
      if (hasCogs) continue;

      const { totalCost } = await inventoryAccountingService.computeSaleItemsCogs(
        inv.items || [],
        inv.branchId,
        workspaceId,
        { preferItemCostPrice: true }
      );
      if (totalCost > 0) {
        backfilledSalesCount++;
        if (!dryRun) {
          await inventoryAccountingService.postInventoryCostVoucher({
            voucherDate: inv.date || new Date(),
            referenceNumber: inv.invoiceNo,
            narration: `Cost of Goods Sold backfill for Invoice ${inv.invoiceNo}`,
            totalCost,
            workspaceId,
            companyId,
            userId: company.createdBy || null,
            isReversal: false,
          });
        }
      }
    }

    const salesReturns = await SalesReturn.find({
      workspaceId,
      companyId,
      isDeleted: { $ne: true },
    })
      .select("_id invoiceNo returnNo branchId date items")
      .lean();

    for (const ret of salesReturns) {
      const refNo = ret.invoiceNo || ret.returnNo;
      const hasRestock = await JournalVoucher.exists({
        companyId,
        referenceNumber: refNo,
        narration: /Inventory Restock/i,
        status: VOUCHER_STATUS.POSTED,
      });
      if (hasRestock) continue;

      const { totalCost } = await inventoryAccountingService.computeSaleItemsCogs(
        ret.items || [],
        ret.branchId,
        workspaceId,
        { preferItemCostPrice: true }
      );
      if (totalCost > 0) {
        backfilledReturnCount++;
        if (!dryRun) {
          await inventoryAccountingService.postInventoryCostVoucher({
            voucherDate: ret.date || new Date(),
            referenceNumber: refNo,
            narration: `Inventory Restock backfill for Sales Return ${refNo}`,
            totalCost,
            workspaceId,
            companyId,
            userId: company.createdBy || null,
            isReversal: true,
          });
        }
      }
    }
  }

  if (!dryRun && (reclassifiedLedgers > 0 || backfilledSalesCount > 0 || backfilledReturnCount > 0)) {
    await ledgerService.recalculateLedger(inventoryAccount._id, companyId, workspaceId);
    await ledgerService.recalculateLedger(cogsAccount._id, companyId, workspaceId);
    await rebuildAccountBalanceFromLedger(inventoryAccount, companyId, workspaceId);
    await rebuildAccountBalanceFromLedger(cogsAccount, companyId, workspaceId);
  }

  return {
    companyId: String(companyId),
    mode,
    reclassifiedLines,
    reclassifiedLedgers,
    backfilledSalesCount,
    backfilledReturnCount,
    dryRun,
  };
};

export const runReconciliation = async (argv = process.argv.slice(2)) => {
  const opts = parseCliArgs(argv);
  const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!mongoUri) {
    throw new Error("MONGODB_URI not set in environment.");
  }

  await mongoose.connect(mongoUri);
  console.log(`Connected to MongoDB (dryRun=${opts.dryRun}, mode=${opts.mode}, backfillSales=${opts.backfillSales})`);

  try {
    const cashRes = await markPreCutoverCashTransactionsDirect({
      companyId: opts.companyId,
      dryRun: opts.dryRun,
    });
    const batchRes = await backfillBatchUnitCosts({
      companyId: opts.companyId,
      dryRun: opts.dryRun,
    });

    const companyQuery = { isDeleted: { $ne: true } };
    if (opts.companyId) companyQuery._id = opts.companyId;
    const companies = await Company.find(companyQuery).lean();

    const companyResults = [];
    for (const company of companies) {
      const res = await reconcileCompanyStockLedgers(company, opts);
      companyResults.push(res);
    }

    const summary = { opts, cashRes, batchRes, companyResults };
    console.log("Reconciliation Summary:", JSON.stringify(summary, null, 2));
    return summary;
  } finally {
    await mongoose.disconnect();
  }
};

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  runReconciliation().catch((err) => {
    console.error("Reconciliation script failed:", err);
    process.exit(1);
  });
}

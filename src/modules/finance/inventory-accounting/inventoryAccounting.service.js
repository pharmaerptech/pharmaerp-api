import Batch from "../../catalog/products/models/batch.model.js";
import WorkspaceProduct from "../../catalog/products/models/workspaceProduct.model.js";
import Account from "../chart-of-accounts/models/account.model.js";
import findOrCreateSystemAccount from "../treasury/shared/findOrCreateSystemAccount.js";
import journalVoucherService from "../journal-vouchers/services/journalVoucher.service.js";
import { VOUCHER_TYPE } from "../journal-vouchers/constants/voucherType.constant.js";
import { VOUCHER_STATUS } from "../journal-vouchers/constants/voucherStatus.constant.js";

/**
 * Round a currency amount to 2 decimal places.
 */
export const round2 = (value) =>
  Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

/**
 * Round a per-unit stock valuation cost to 4 decimal places.
 */
export const round4 = (value) =>
  Math.round((Number(value || 0) + Number.EPSILON) * 10000) / 10000;

const findAccountWithSession = async (query, session) => {
  const q = Account.findOne(query);
  if (session && q && typeof q.session === "function") {
    return q.session(session);
  }
  return q;
};

/**
 * Compute per-unit landed purchase cost across (qty + freeQty),
 * incorporating bill-level extra discount proportions when present.
 */
export const computePurchaseItemUnitCost = (item = {}, bill = {}) => {
  const qty = Number(item.qty || 0);
  const freeQty = Number(item.freeQty || 0);
  const totalQty = qty + freeQty;

  if (totalQty <= 0) {
    return round4(item.unitCost || item.rate || item.pts || 0);
  }

  const rawRate = Number(item.rate || item.pts || 0);
  const baseAmount =
    Number(item.amount || 0) > 0 ? Number(item.amount) : qty * rawRate;

  const taxableSubtotal = Number(bill.taxableSubtotal || 0);
  const taxableAfterExtra = Number(bill.taxableAfterExtraDisc || 0);
  const discountRatio =
    taxableSubtotal > 0 && taxableAfterExtra > 0 && taxableAfterExtra !== taxableSubtotal
      ? taxableAfterExtra / taxableSubtotal
      : 1;

  const effectiveAmount = baseAmount * discountRatio;
  return round4(effectiveAmount / totalQty);
};

/**
 * Blend existing batch valuation with incoming stock cost using weighted average.
 */
export const computeWeightedAverageUnitCost = (
  existingQty,
  existingUnitCost,
  incomingQty,
  incomingUnitCost
) => {
  const exQty = Math.max(0, Number(existingQty || 0));
  const exCost = Number(existingUnitCost || 0);
  const inQty = Number(incomingQty || 0);
  const inCost = Number(incomingUnitCost || 0);

  if (inQty <= 0) {
    return exCost > 0 ? round4(exCost) : round4(inCost);
  }
  if (exQty <= 0 || exCost <= 0) {
    return round4(inCost);
  }
  if (inCost <= 0) {
    return round4(exCost);
  }

  return round4(((exQty * exCost) + (inQty * inCost)) / (exQty + inQty));
};

/**
 * Resolve Medicine Stock (Asset), COGS (Expense), GST, and Expired Stock Loss accounts.
 */
export const resolveInventoryAccounts = async (
  workspaceId,
  companyId,
  userId = null,
  options = {}
) => {
  const { session = null } = options;
  const actorId = userId || workspaceId;

  let inventoryAccount =
    (await findAccountWithSession(
      { workspaceId, companyId, accountCode: "INVENTORY-STOCK" },
      session
    )) ||
    (await findAccountWithSession(
      { workspaceId, companyId, accountCode: "MEDICINE-STOCK" },
      session
    )) ||
    (await findAccountWithSession(
      { workspaceId, companyId, accountName: { $regex: /medicine\s*stock/i } },
      session
    )) ||
    (await findAccountWithSession(
      { workspaceId, companyId, accountCategory: "INVENTORY" },
      session
    ));

  if (!inventoryAccount) {
    inventoryAccount = await findOrCreateSystemAccount(
      workspaceId,
      companyId,
      actorId,
      "INVENTORY-STOCK",
      "Medicine Stock",
      "ASSET",
      "INVENTORY",
      "CURRENT_ASSETS",
      "Current Assets",
      session
    );
  }

  let cogsAccount =
    (await findAccountWithSession(
      { workspaceId, companyId, accountCode: "COGS" },
      session
    )) ||
    (await findAccountWithSession(
      { workspaceId, companyId, accountCategory: "PURCHASE" },
      session
    ));

  if (!cogsAccount) {
    cogsAccount = await findOrCreateSystemAccount(
      workspaceId,
      companyId,
      actorId,
      "COGS",
      "Cost of Goods Sold",
      "EXPENSE",
      "PURCHASE",
      "COGS_GROUP",
      "Cost of Goods Sold",
      session
    );
  }

  let taxAccount =
    (await findAccountWithSession(
      { workspaceId, companyId, accountCode: "TAX-PAYABLE" },
      session
    )) ||
    (await findAccountWithSession(
      { workspaceId, companyId, accountCategory: "GST" },
      session
    ));

  if (!taxAccount) {
    taxAccount = await findOrCreateSystemAccount(
      workspaceId,
      companyId,
      actorId,
      "TAX-PAYABLE",
      "Sales Tax / GST Payable",
      "LIABILITY",
      "GST",
      "CURRENT_LIABILITIES",
      "Current Liabilities",
      session
    );
  }

  let stockLossAccount =
    (await findAccountWithSession(
      { workspaceId, companyId, accountCode: "EXPIRED-STOCK-LOSS" },
      session
    )) ||
    (await findAccountWithSession(
      {
        workspaceId,
        companyId,
        accountName: { $regex: /expired.*stock|stock\s*write[- ]?off/i },
      },
      session
    ));

  if (!stockLossAccount) {
    stockLossAccount = await findOrCreateSystemAccount(
      workspaceId,
      companyId,
      actorId,
      "EXPIRED-STOCK-LOSS",
      "Expired & Damaged Stock Write-off",
      "EXPENSE",
      "EXPENSE",
      "OPERATING_EXPENSES",
      "Operating Expenses",
      session
    );
  }

  return {
    inventoryAccount,
    cogsAccount,
    taxAccount,
    stockLossAccount,
  };
};

/**
 * Compute COGS valuation for sold/returned line items from Batch.unitCost
 * with fallbacks to Batch.rate, Batch.pts, and WorkspaceProduct.pts.
 */
export const computeSaleItemsCogs = async (
  items = [],
  branchId,
  workspaceId,
  options = {}
) => {
  const { session = null, preferItemCostPrice = false } = options;
  if (!Array.isArray(items) || items.length === 0) {
    return { totalCost: 0, itemCosts: [] };
  }

  const batchIds = [];
  const productIds = [];
  const batchNos = [];

  for (const item of items) {
    if (item?.batchId) batchIds.push(item.batchId);
    const prodId = item?.productId || item?.product;
    if (prodId) productIds.push(prodId);
    const bNo = item?.batchNo || item?.batch;
    if (bNo) batchNos.push(bNo);
  }

  const batchOr = [];
  if (batchIds.length > 0) batchOr.push({ _id: { $in: batchIds } });
  if (productIds.length > 0 && batchNos.length > 0) {
    batchOr.push({
      product: { $in: productIds },
      batchNo: { $in: batchNos },
    });
  }

  let batches = [];
  if (batchOr.length > 0) {
    const batchQuery = { workspaceId };
    if (branchId) batchQuery.branchId = branchId;
    batchQuery.$or = batchOr;

    batches = await Batch.find(batchQuery)
      .select("_id product batchNo unitCost rate pts")
      .session(session)
      .lean();
  }

  let workspaceProducts = [];
  if (productIds.length > 0) {
    workspaceProducts = await WorkspaceProduct.find({
      workspaceId,
      product: { $in: productIds },
    })
      .select("product pts rate")
      .session(session)
      .lean();
  }

  const batchById = new Map();
  const batchByProductNo = new Map();
  for (const b of batches || []) {
    if (b?._id) batchById.set(String(b._id), b);
    if (b?.product && b?.batchNo) {
      batchByProductNo.set(`${String(b.product)}::${String(b.batchNo)}`, b);
    }
  }

  const wpByProductId = new Map();
  for (const wp of workspaceProducts || []) {
    if (wp?.product) wpByProductId.set(String(wp.product), wp);
  }

  let rawTotalCost = 0;
  const itemCosts = items.map((item) => {
    const prodId = item?.productId || item?.product;
    const bNo = item?.batchNo || item?.batch;
    const matchedBatch =
      (item?.batchId ? batchById.get(String(item.batchId)) : null) ||
      (prodId && bNo
        ? batchByProductNo.get(`${String(prodId)}::${String(bNo)}`)
        : null);

    const matchedWp = prodId ? wpByProductId.get(String(prodId)) : null;

    let resolvedUnitCost = 0;
    if (preferItemCostPrice && Number(item?.costPrice || 0) > 0) {
      resolvedUnitCost = Number(item.costPrice);
    }
    if (resolvedUnitCost <= 0 && matchedBatch) {
      resolvedUnitCost =
        Number(matchedBatch.unitCost || 0) > 0
          ? Number(matchedBatch.unitCost)
          : Number(matchedBatch.rate || 0) > 0
            ? Number(matchedBatch.rate)
            : Number(matchedBatch.pts || 0);
    }
    if (resolvedUnitCost <= 0 && matchedWp) {
      resolvedUnitCost =
        Number(matchedWp.pts || 0) > 0
          ? Number(matchedWp.pts)
          : Number(matchedWp.rate || 0);
    }
    if (resolvedUnitCost <= 0) {
      resolvedUnitCost = Number(
        item?.costPrice || item?.unitCost || item?.rate || item?.pts || 0
      );
    }

    const totalQty =
      Number(item?.qty ?? item?.quantity ?? item?.returnQty ?? 0) +
      Number(item?.freeQty || 0);
    const costPrice = round4(resolvedUnitCost);
    const totalCost = round2(costPrice * totalQty);
    rawTotalCost += totalCost;

    return {
      productId: prodId || null,
      batchId: matchedBatch?._id || item?.batchId || null,
      batchNo: matchedBatch?.batchNo || bNo || null,
      qty: totalQty,
      costPrice,
      totalCost,
    };
  });

  return {
    totalCost: round2(rawTotalCost),
    itemCosts,
  };
};

/**
 * Post perpetual Inventory Stock <-> COGS journal voucher.
 * Sale (isReversal=false): DR COGS / CR INVENTORY-STOCK
 * Return (isReversal=true): DR INVENTORY-STOCK / CR COGS
 */
export const postInventoryCostVoucher = async ({
  voucherNumber = null,
  voucherDate = new Date(),
  referenceNumber = null,
  narration,
  totalCost,
  workspaceId,
  companyId,
  userId = null,
  isReversal = false,
  session = null,
}) => {
  const amount = round2(totalCost);
  if (amount <= 0) return null;

  const { inventoryAccount, cogsAccount } = await resolveInventoryAccounts(
    workspaceId,
    companyId,
    userId,
    { session }
  );
  if (!inventoryAccount || !cogsAccount) return null;

  const debitAccountId = isReversal
    ? inventoryAccount._id.toString()
    : cogsAccount._id.toString();
  const creditAccountId = isReversal
    ? cogsAccount._id.toString()
    : inventoryAccount._id.toString();

  const payload = {
    ...(voucherNumber ? { voucherNumber } : {}),
    voucherDate,
    voucherType: VOUCHER_TYPE.JOURNAL,
    referenceNumber,
    narration,
    status: VOUCHER_STATUS.POSTED,
    lines: [
      {
        accountId: debitAccountId,
        debit: amount,
        credit: 0,
        narration,
      },
      {
        accountId: creditAccountId,
        debit: 0,
        credit: amount,
        narration,
      },
    ],
  };

  return journalVoucherService.createJournalVoucher(
    workspaceId,
    companyId,
    userId,
    payload,
    session ? { session } : {}
  );
};

export default {
  round2,
  round4,
  computePurchaseItemUnitCost,
  computeWeightedAverageUnitCost,
  resolveInventoryAccounts,
  computeSaleItemsCogs,
  postInventoryCostVoucher,
};

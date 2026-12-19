import mongoose from "mongoose";
import ApiError from "../../../../utils/ApiError.js";
import invoiceRepository from "../repositories/invoice.repository.js";
import { getBranchInitials } from "../../../../utils/branchInitials.js";
import customerRepository from "../../../parties/customers/repositories/customer.repository.js";
import customerService from "../../../parties/customers/services/customer.service.js";
import branchRepository from "../../../organization/branches/repositories/branch.repository.js";
import financialPeriodRepository from "../../../finance/financial-periods/repositories/financialPeriod.repository.js";
import Batch from "../../../catalog/products/models/batch.model.js";
import ProductFacility from "../../../catalog/products/models/productFacility.model.js";
import gstLedgerRepository from "../../../finance/gst-ledger/repositories/gstLedger.repository.js";
import Company from "../../../organization/companies/models/company.model.js";
import journalVoucherService from "../../../finance/journal-vouchers/services/journalVoucher.service.js";
import journalPostingService from "../../../finance/journal-vouchers/services/journalPosting.service.js";
import JournalLine from "../../../finance/journal-vouchers/models/journalLine.model.js";
import accountRepository from "../../../finance/chart-of-accounts/repositories/account.repository.js";
import cashTransactionService from "../../../finance/treasury/cash-management/cash-transactions/services/cashTransaction.service.js";

import bankTransactionService from "../../../finance/treasury/bank-management/bank-transactions/services/bankTransaction.service.js";
import BankAccount from "../../../finance/treasury/bank-management/bank-accounts/models/bankAccount.model.js";
import PaymentQr from "../../../finance/treasury/payment-qr/models/paymentQr.model.js";
import {
  getUpiClearingAccount,
  getCounterCashClearingAccount,
  getSalesClearingAccount,
} from "../../../finance/treasury/shared/findOrCreateSystemAccount.js";

import voucherNumberService from "../../../finance/journal-vouchers/services/voucherNumber.service.js";
import cashTransactionRepository from "../../../finance/treasury/cash-management/cash-transactions/repositories/cashTransaction.repository.js";
import SalesInvoice from "../models/invoice.model.js";
import GstLedger from "../../../finance/gst-ledger/models/gstLedger.model.js";
import JournalVoucher from "../../../finance/journal-vouchers/models/journalVoucher.model.js";
import Ledger from "../../../finance/ledger/models/ledger.model.js";
import branchCashRepository from "../../../finance/treasury/cash-management/branch-cash/repositories/branchCash.repository.js";
import CashTransaction from "../../../finance/treasury/cash-management/cash-transactions/models/cashTransaction.model.js";
import BankTransaction from "../../../finance/treasury/bank-management/bank-transactions/models/bankTransaction.model.js";
import { Shift } from "../../../operations/shifts/shift.model.js";
import { BusinessDay } from "../../../operations/business-days/businessDay.model.js";
import CustomerAdvanceTransaction from "../../../parties/customers/models/customerAdvanceTransaction.model.js";
import CustomerCreditTransaction from "../../../parties/customers/models/customerCreditTransaction.model.js";
import customerAdvanceService from "../../../parties/customers/services/customerAdvance.service.js";
import interCompanyService from "../../../inter-company/services/interCompany.service.js";
import { CUSTOMER_TRANSACTION_TYPE, CREDIT_STATUS } from "../../../parties/customers/constants/customer.constant.js";
import Customer from "../../../parties/customers/models/customer.model.js";
import creditNoteService from "../../credit-notes/services/creditNote.service.js";
import { resolveCustomerHistoryScope } from "../../../parties/customers/helpers/customerHistoryScope.js";
import inventoryAccountingService from "../../../finance/inventory-accounting/inventoryAccounting.service.js";
import { parseISTTransactionDate } from "../../../../utils/businessDate.js";
import { getISTFinancialYearCode, getISTParts } from "../../../../utils/istDate.js";
import {
  assertActiveTodaySession,
  isBusinessDayForTodayIST,
  isShiftForTodayIST,
  getSessionISTDate,
} from "../../../operations/shared/sessionGuard.js";

const snapshotInvoiceItemsCost = async (items = [], branchId, workspaceId, session = null) => {
  if (!Array.isArray(items) || items.length === 0) {
    return { items, totalCost: 0 };
  }
  const { totalCost, itemCosts } = await inventoryAccountingService.computeSaleItemsCogs(
    items,
    branchId,
    workspaceId,
    { session }
  );
  const enriched = items.map((item, idx) => {
    const costInfo = itemCosts[idx];
    if (costInfo && item && typeof item === "object") {
      item.costPrice = costInfo.costPrice;
      item.totalCost = costInfo.totalCost;
    }
    return item;
  });
  return { items: enriched, totalCost };
};

const isCreditNotePayment = (pType) => {
  const s = String(pType || "").toLowerCase().replace(/[\s_-]/g, "");
  return s === "creditnote";
};

/**
 * Format expiry dates cleanly (e.g. 2027-08 -> 08/27, or preserve 08/27)
 */
export const formatExpiryDate = (val) => {
  if (!val || val === "—" || val === "-" || val === "null" || val === "undefined") return "—";
  const str = String(val).trim();
  if (!str) return "—";
  // Already in MM/YY or MM/YYYY format
  if (/^\d{1,2}\/\d{2,4}$/.test(str)) {
    const parts = str.split("/");
    const mm = parts[0].padStart(2, "0");
    const yy = parts[1].length === 4 ? parts[1].slice(-2) : parts[1];
    return `${mm}/${yy}`;
  }
  // YYYY-MM format like "2027-08"
  if (/^\d{4}-\d{2}$/.test(str)) {
    const [yyyy, mm] = str.split("-");
    return `${mm}/${yyyy.slice(-2)}`;
  }
  // ISO Date or parseable Date string
  const dateObj = new Date(str);
  if (!isNaN(dateObj.getTime())) {
    const mm = String(dateObj.getMonth() + 1).padStart(2, "0");
    const yy = String(dateObj.getFullYear()).slice(-2);
    return `${mm}/${yy}`;
  }
  return str;
};

/**
 * Enrich invoice items with batch expiry dates, pack & rack by querying Batch model
 */
export const enrichInvoiceItemsWithBatchExpiry = async (invoices, workspaceId) => {
  if (!Array.isArray(invoices) || invoices.length === 0) return invoices;

  const missingBatchLookups = [];
  for (const inv of invoices) {
    for (const item of (inv.items || [])) {
      const exp = item.expiry || item.expiryDate || item.expDate;
      const prodId = item.productId || item._id;
      const bNo = item.batch || item.batchNo;
      if ((!exp || exp === "—" || exp === "-") && prodId && bNo) {
        missingBatchLookups.push({
          product: mongoose.Types.ObjectId.isValid(prodId) ? new mongoose.Types.ObjectId(prodId) : prodId,
          batchNo: String(bNo).trim(),
        });
      }
    }
  }

  const batchLookupMap = new Map();
  if (missingBatchLookups.length > 0 && workspaceId) {
    try {
      const validProdIds = Array.from(
        new Set(
          missingBatchLookups
            .filter((b) => mongoose.Types.ObjectId.isValid(b.product))
            .map((b) => b.product.toString())
        )
      ).map((id) => new mongoose.Types.ObjectId(id));

      const batchNumbers = Array.from(new Set(missingBatchLookups.map((b) => b.batchNo)));

      if (validProdIds.length > 0 && batchNumbers.length > 0) {
        const foundBatches = await Batch.find({
          workspaceId: new mongoose.Types.ObjectId(workspaceId),
          product: { $in: validProdIds },
          batchNo: { $in: batchNumbers },
          isDeleted: false,
        })
          .select("_id product batchNo expiryDate mrp rate pack rack")
          .lean();

        foundBatches.forEach((b) => {
          const key = `${b.product.toString()}_${b.batchNo.toString().trim().toUpperCase()}`;
          batchLookupMap.set(key, b);
        });
      }
    } catch (err) {
      console.warn("enrichInvoiceItemsWithBatchExpiry: Batch lookup error:", err.message);
    }
  }

  for (const inv of invoices) {
    if (Array.isArray(inv.items)) {
      inv.items = inv.items.map((item) => {
        const prodId = item.productId || item._id;
        const bNo = item.batch || item.batchNo || "";
        const batchKey = prodId && bNo ? `${prodId.toString()}_${bNo.toString().trim().toUpperCase()}` : null;
        const batchDoc = batchKey ? batchLookupMap.get(batchKey) : null;

        const rawExpiry = item.expiry || item.expiryDate || item.expDate || batchDoc?.expiryDate || "";
        const expiryFormatted = formatExpiryDate(rawExpiry);

        return {
          ...item,
          id: item.id || item._id || prodId,
          productId: prodId,
          name: item.name || item.productName || item.workspaceProduct?.name || "Product",
          batch: bNo,
          batchNo: bNo,
          batchId: item.batchId || batchDoc?._id || null,
          expiry: expiryFormatted,
          expiryDate: expiryFormatted,
          pack: item.pack || batchDoc?.pack || item.workspaceProduct?.pack || "PCS",
          rack: item.rack || batchDoc?.rack || item.workspaceProduct?.rack || "",
          rate: Number(item.rate ?? item.price ?? item.rateC ?? item.mrp ?? 0),
          price: Number(item.price ?? item.rate ?? 0),
          mrp: Number(item.mrp ?? batchDoc?.mrp ?? 0),
          disc: Number(item.disc ?? 0),
          gst: Number(item.gst ?? item.tax ?? 5),
          tax: Number(item.tax ?? item.gst ?? 5),
        };
      });
    }
  }

  return invoices;
};

/**
 * Validates that all cash payments have explicit denomination breakdowns
 * and that received - returned exactly equals the cash amount.
 */

const revertCashTransactionsForInvoice = async (
  invoiceNo,
  companyId,
  userId,
  session,
  refundDenominations = null,
  branchId = null,
  customerChangeDenominations = null
) => {
  const processedRefundDenoms = (Array.isArray(refundDenominations) ? refundDenominations : [])
    .map((d) => ({
      denomination: Number(d.denomination || d.val || d.note || 0),
      quantity: Number(d.quantity || d.count || d.qty || 0),
    }))
    .filter((d) => d.denomination > 0 && d.quantity > 0);

  const processedCustomerChangeDenoms = (Array.isArray(customerChangeDenominations) ? customerChangeDenominations : [])
    .map((d) => ({
      denomination: Number(d.denomination || d.val || d.note || 0),
      quantity: Number(d.quantity || d.count || d.qty || 0),
    }))
    .filter((d) => d.denomination > 0 && d.quantity > 0);

  if (processedRefundDenoms.length > 0 && (branchId || companyId)) {
    // Staff provided custom refund denominations to pay customer back from branch running cash drawer
    const resolvedBranchId = branchId;
    if (resolvedBranchId) {
      // 1. Subtract cash dispensed to customer from branch running cash drawer
      await branchCashRepository.subtractRunningDenominations(
        resolvedBranchId,
        companyId,
        processedRefundDenoms,
        userId,
        { session }
      );

      // 2. Add change received from customer back into branch running cash drawer (if any)
      if (processedCustomerChangeDenoms.length > 0) {
        await branchCashRepository.addRunningDenominations(
          resolvedBranchId,
          companyId,
          processedCustomerChangeDenoms,
          userId,
          { session }
        );
      }
    }
    // Strictly scope CashTransaction cleanup by workspace/company/branch (fixes cross-company deletion bug!)
    const scopedCtFilter = {
      referenceNumber: invoiceNo,
      ...(companyId ? { companyId } : {}),
      ...(branchId ? { branchId } : {}),
    };
    const existingForGuard = await CashTransaction.find(scopedCtFilter).session(session);
    if (existingForGuard.some((ct) => ct.settlementStatus === "SETTLED")) {
      const err = new ApiError(
        409,
        "Cannot revert cash transactions that have already been settled in Business Day Close."
      );
      err.code = "CASH_TRANSACTION_ALREADY_SETTLED";
      throw err;
    }

    // Soft-cancel linked CashTransactions instead of hard delete for full auditability
    await CashTransaction.updateMany(
      scopedCtFilter,
      {
        $set: {
          status: "CANCELLED",
          cancelledAt: new Date(),
          cancelledBy: userId,
          cancellationReason: "Sales invoice cancelled/updated",
        },
      },
      { session }
    );
  } else {
    // Default fallback: strictly scoped to company/branch and reverse original note counts
    const scopedCtFilter = {
      referenceNumber: invoiceNo,
      ...(companyId ? { companyId } : {}),
      ...(branchId ? { branchId } : {}),
      status: { $ne: "CANCELLED" },
    };
    const cashTxns = await CashTransaction.find(scopedCtFilter).session(session);
    if (cashTxns.some((ct) => ct.settlementStatus === "SETTLED")) {
      const err = new ApiError(
        409,
        "Cannot revert cash transactions that have already been settled in Business Day Close."
      );
      err.code = "CASH_TRANSACTION_ALREADY_SETTLED";
      throw err;
    }
    for (const ct of cashTxns) {
      const processedDenominations = ct.denominations && ct.denominations.length > 0 ? ct.denominations : [];
      if (processedDenominations.length > 0) {
        const partition = ct.cashPartition || "running";
        const resolvedBranchId = ct.branchId || branchId;
        const ctDirection = ct.direction;

        if (ctDirection === "CREDIT") {
          if (partition === "running") {
            await branchCashRepository.validateSufficientRunningDenominations(resolvedBranchId, companyId, processedDenominations, { session });
            await branchCashRepository.subtractRunningDenominations(resolvedBranchId, companyId, processedDenominations, userId, { session });
          } else {
            await branchCashRepository.validateSufficientFrozenDenominations(resolvedBranchId, companyId, processedDenominations, { session });
            await branchCashRepository.subtractFrozenDenominations(resolvedBranchId, companyId, processedDenominations, userId, { session });
          }
        } else {
          if (partition === "running") {
            await branchCashRepository.addRunningDenominations(resolvedBranchId, companyId, processedDenominations, userId, { session });
          } else {
            await branchCashRepository.addFrozenDenominations(resolvedBranchId, companyId, processedDenominations, userId, { session });
          }
        }
      }
    }
    await CashTransaction.updateMany(
      scopedCtFilter,
      {
        $set: {
          status: "CANCELLED",
          cancelledAt: new Date(),
          cancelledBy: userId,
          cancellationReason: "Sales invoice cancelled/updated",
        },
      },
      { session }
    );
  }
};

const validateCashDenominations = (saleData) => {
  const paymentsList = Array.isArray(saleData.payments) ? saleData.payments : [];
  const methodLower = String(saleData.paymentMethod || "").toLowerCase().replace(/[\s_-]/g, "");
  const isCreditMethod = methodLower === "credit";
  const isAdvanceMethod = methodLower === "advance";
  const isCreditNoteMethod = methodLower === "creditnote";

  // Skip cash denomination check if entirely non-cash (Credit, Advance, or CreditNote)
  const allNonCash =
    paymentsList.length > 0 &&
    paymentsList.every((p) => {
      const pType = String(p.paymentType || p.mode || "").toLowerCase().replace(/[\s_-]/g, "");
      return pType === "credit" || pType === "advance" || pType === "creditnote";
    });

  if (allNonCash || ((isCreditMethod || isAdvanceMethod || isCreditNoteMethod) && paymentsList.length === 0)) {
    return;
  }

  const isCashMethod = methodLower === "cash";

  const cashPayments = [];

  if (paymentsList.length > 0) {
    for (const [index, p] of paymentsList.entries()) {
      const pType = String(p.paymentType || p.mode || "").toLowerCase();
      if (pType === "cash") {
        cashPayments.push({
          index,
          amount: Number(p.amount || 0),
          denominations: Array.isArray(p.denominations) && p.denominations.length > 0
            ? p.denominations
            : (index === 0 && Array.isArray(saleData.denominations) ? saleData.denominations : []),
          returnedDenominations: Array.isArray(p.returnedDenominations) && p.returnedDenominations.length > 0
            ? p.returnedDenominations
            : (index === 0 && Array.isArray(saleData.returnedDenominations) ? saleData.returnedDenominations : []),
        });
      }
    }
  } else if (isCashMethod) {
    cashPayments.push({
      index: 0,
      amount: Number(saleData.grandTotal || 0),
      denominations: Array.isArray(saleData.denominations) ? saleData.denominations : [],
      returnedDenominations: Array.isArray(saleData.returnedDenominations) ? saleData.returnedDenominations : [],
    });
  }

  for (const cp of cashPayments) {
    if (cp.amount <= 0) continue;

    const denoms = (Array.isArray(cp.denominations) ? cp.denominations : []).filter(
      d => Number(d.quantity) > 0 && Number(d.denomination) > 0
    );
    const returnedDenoms = (Array.isArray(cp.returnedDenominations) ? cp.returnedDenominations : []).filter(
      d => Number(d.quantity) > 0 && Number(d.denomination) > 0
    );

    if (denoms.length === 0 && cp.amount > 0) {
      const autoDecomposed = branchCashRepository.decomposeCashAmount(cp.amount);
      if (autoDecomposed.length > 0) {
        cp.denominations = autoDecomposed;
        denoms.push(...autoDecomposed);
        if (paymentsList[cp.index]) {
          paymentsList[cp.index].denominations = autoDecomposed;
        }
      }
    }

    if (denoms.length === 0) {
      throw new ApiError(
        400,
        `Cash payment of ₹${cp.amount.toFixed(2)} requires exact denomination breakdown. Please provide customer cash denominations.`
      );
    }

    const receivedTotal = denoms.reduce((sum, d) => sum + (Number(d.denomination) * Number(d.quantity)), 0);
    const returnedTotal = returnedDenoms.reduce((sum, d) => sum + (Number(d.denomination) * Number(d.quantity)), 0);

    if (receivedTotal < cp.amount) {
      throw new ApiError(
        400,
        `Received cash denominations total (₹${receivedTotal.toFixed(2)}) is less than required cash amount (₹${cp.amount.toFixed(2)}).`
      );
    }

    const expectedChange = Math.max(0, receivedTotal - cp.amount);
    if (Math.abs(returnedTotal - expectedChange) > 0.01) {
      throw new ApiError(
        400,
        `Change returned denominations total (₹${returnedTotal.toFixed(2)}) must exactly equal expected change (₹${expectedChange.toFixed(2)}).`
      );
    }

    const netCash = receivedTotal - returnedTotal;
    if (Math.abs(netCash - cp.amount) > 0.01) {
      throw new ApiError(
        400,
        `Net cash denomination total (₹${netCash.toFixed(2)}) does not match cash payment amount (₹${cp.amount.toFixed(2)}).`
      );
    }
  }

  // Backfill denominations to payments list if passed only at root saleData level
  if (Array.isArray(saleData.payments)) {
    const cashRow = saleData.payments.find(p => String(p.paymentType || p.mode || "").toLowerCase() === "cash");
    if (cashRow) {
      if ((!cashRow.denominations || cashRow.denominations.length === 0) && Array.isArray(saleData.denominations) && saleData.denominations.length > 0) {
        cashRow.denominations = saleData.denominations;
      }
      if ((!cashRow.returnedDenominations || cashRow.returnedDenominations.length === 0) && Array.isArray(saleData.returnedDenominations) && saleData.returnedDenominations.length > 0) {
        cashRow.returnedDenominations = saleData.returnedDenominations;
      }
    }
  }
};

/**
 * Enforce strict payment total exact match with bill grand total.
 * When payments array is provided:
 * 1. Every payment row must have amount > 0 and be finite.
 * 2. The sum of all payment mode amounts MUST exactly equal saleData.grandTotal (tolerance 0.01).
 *    Customer cannot pay even a single penny more (overpayment) or less (underpayment) than the bill amount.
 *    Any shortfall must be explicitly allocated to a payment mode such as Credit (Udhar / Pay Later).
 */
export const validatePaymentSplitIntegrity = (saleData) => {
  if (!saleData) return;

  const grandTotal = Math.round(Number(saleData.grandTotal || 0) * 100) / 100;

  if (Array.isArray(saleData.payments) && saleData.payments.length > 0) {
    let totalPaymentAmount = 0;

    for (let i = 0; i < saleData.payments.length; i++) {
      const p = saleData.payments[i];
      const amt = Number(p.amount);
      const mode = p.paymentType || p.mode || `Payment #${i + 1}`;

      if (isNaN(amt) || !isFinite(amt)) {
        throw new ApiError(400, `Invalid payment amount for "${mode}". Must be a valid number.`);
      }

      if (amt < 0) {
        throw new ApiError(400, `Payment amount for "${mode}" cannot be negative (₹${amt.toFixed(2)}).`);
      }

      totalPaymentAmount += amt;
    }

    totalPaymentAmount = Math.round(totalPaymentAmount * 100) / 100;

    if (totalPaymentAmount > grandTotal + 0.01) {
      throw new ApiError(
        400,
        `Total payment amount (₹${totalPaymentAmount.toFixed(2)}) exceeds bill grand total (₹${grandTotal.toFixed(2)}). Customer cannot pay more than the bill amount.`
      );
    }

    if (totalPaymentAmount < grandTotal - 0.01) {
      throw new ApiError(
        400,
        `Total payment amount (₹${totalPaymentAmount.toFixed(2)}) is less than bill grand total (₹${grandTotal.toFixed(2)}). Any unpaid balance must be allocated to Credit (Pay Later / Udhar).`
      );
    }
  }
};

/**
 * Helper to revert inventory for an invoice (add quantities back to Batch & ProductFacility)
 */
const revertInvoiceInventory = async (items, branchId, session) => {
  if (!Array.isArray(items) || items.length === 0) return;
  const batchOps = [];
  const facilityOps = [];
  const resolvedBranchId = branchId || null;

  for (const item of items) {
    const qtyToRevert = Number(item.qty || 0);
    if (qtyToRevert <= 0) continue;

    const rawBatchId = item.batchId || item.batch_id || (item.batch && item.batch._id) || item.batch;
    const productId = item.productId || item.product_id || item.workspaceProductId || item.id;

    if (rawBatchId) {
      batchOps.push({
        updateOne: {
          filter: { _id: rawBatchId },
          update: { $inc: { batchQty: qtyToRevert } },
        },
      });
    }

    if (productId && resolvedBranchId) {
      facilityOps.push({
        updateOne: {
          filter: { product_id: productId, facility_id: resolvedBranchId },
          update: { $inc: { total_qty_available: qtyToRevert, qoh: qtyToRevert, atp: qtyToRevert } },
        },
      });
    }
  }

  if (batchOps.length > 0) {
    await Batch.bulkWrite(batchOps, { session });
  }
  if (facilityOps.length > 0) {
    await ProductFacility.bulkWrite(facilityOps, { session });
  }
};

/**
 * Helper to deduct inventory for an invoice (deduct quantities from Batch & ProductFacility)
 */
const deductInvoiceInventory = async (items, branchId, session) => {
  if (!Array.isArray(items) || items.length === 0) return;
  const batchOps = [];
  const facilityOps = [];
  const resolvedBranchId = branchId || null;

  for (const item of items) {
    const qtyToDeduct = Number(item.qty || 0);
    if (qtyToDeduct <= 0) continue;

    const productId = item.productId || item.product_id || item.workspaceProductId || item.id;
    const rawBatchId = item.batchId || item.batch_id || (item.batch && item.batch._id) || item.batch;

    if (rawBatchId) {
      batchOps.push({
        updateOne: {
          filter: { _id: rawBatchId },
          update: { $inc: { batchQty: -qtyToDeduct } },
        },
      });
    }

    if (productId && resolvedBranchId) {
      facilityOps.push({
        updateOne: {
          filter: { product_id: productId, facility_id: resolvedBranchId },
          update: { $inc: { total_qty_available: -qtyToDeduct, qoh: -qtyToDeduct, atp: -qtyToDeduct } },
        },
      });
    }
  }

  if (batchOps.length > 0) {
    await Batch.bulkWrite(batchOps, { session });
  }
  if (facilityOps.length > 0) {
    await ProductFacility.bulkWrite(facilityOps, { session });
  }
};

/**
 * Helper to delete all financial & treasury entries associated with an invoice (GSTR-1, Cash, Bank, JVs)
 */
const escapeInvoiceRegex = (str) =>
  String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const cleanInvoiceAccountingEntries = async (
  invoiceId,
  invoiceNo,
  companyId,
  userId,
  session,
  refundDenominations = null,
  branchId = null,
  customerChangeDenominations = null
) => {
  // 1. Delete GSTR-1 entry
  await GstLedger.deleteMany({ voucherId: invoiceId }, { session });

  // 2. Delete Cash Transactions & Revert Denominations (deducting custom refund denominations & adding customer change if specified)
  await revertCashTransactionsForInvoice(
    invoiceNo,
    companyId,
    userId,
    session,
    refundDenominations,
    branchId,
    customerChangeDenominations
  );

  // 3. Collect all Bank Transactions & Linked Journal Vouchers (preserving exact regex safety)
  const escapedInvNo = escapeInvoiceRegex(invoiceNo);
  const invRegex = new RegExp(`(?:^|\\b)${escapedInvNo}(?:\\b|$)`);
  const bankTxQuery = {
    ...(companyId ? { companyId } : {}),
    $or: [
      { referenceNumber: invoiceNo },
      ...(escapedInvNo ? [{ narration: { $regex: invRegex } }] : []),
    ],
  };
  const relatedBankTxs = await BankTransaction.find(bankTxQuery).session(session);
  const btJvIds = relatedBankTxs.map((bt) => bt.journalVoucherId).filter(Boolean);
  await BankTransaction.deleteMany(bankTxQuery, { session });

  // 4. Find all Journal Vouchers linked to this invoice (both BankTransaction-linked and direct)
  const jvOr = [
    { referenceNumber: invoiceNo },
    ...(escapedInvNo ? [{ narration: { $regex: invRegex } }] : []),
    ...(btJvIds.length > 0 ? [{ _id: { $in: btJvIds } }] : []),
  ];
  const jvQuery = {
    ...(companyId ? { companyId } : {}),
    $or: jvOr,
  };
  const relatedJvs = await JournalVoucher.find(jvQuery).session(session);
  const uniqueJvMap = new Map();
  for (const jv of relatedJvs || []) {
    if (jv?._id) uniqueJvMap.set(String(jv._id), jv);
  }
  const uniqueJvs = Array.from(uniqueJvMap.values());
  const allJvIds = uniqueJvs.map((j) => j._id);

  // Reverse AccountBalance & recalculate Ledger for every POSTED voucher before deletion
  for (const jv of uniqueJvs) {
    if (jv.status === "POSTED") {
      const lines = await JournalLine.find({ voucherId: jv._id }).session(session);
      await journalPostingService.reverseJournalVoucherBalances(
        jv,
        lines,
        companyId || jv.companyId,
        jv.workspaceId,
        { session }
      );
    }
  }

  if (allJvIds.length > 0) {
    await JournalLine.deleteMany({ voucherId: { $in: allJvIds } }, { session });
    await JournalVoucher.deleteMany({ _id: { $in: allJvIds } }, { session });
    await Ledger.deleteMany({ voucherId: { $in: allJvIds } }, { session });
  }
};

/**
 * Helper to post all financial accounting, tax ledgers, cash drawer and bank transactions
 */
const postSaleAccounting = async ({
  invoice,
  saleData,
  customer,
  company,
  resolvedBranchId,
  resolvedPaymentQrId,
  salesAccountsResult,
  cashAccountsResult,
  bankAccountsResult,
  primaryBankAccount,
  defaultBankAccount,
  companyId,
  workspaceId,
  user,
  session,
}) => {
  // Resolve any missing reference accounts/company sequentially (avoid concurrent session ops in MongoDB driver)
  const resolvedCompany =
    company || (await Company.findOne({ _id: companyId, workspaceId }).session(session));
  const resolvedSalesAccounts =
    salesAccountsResult ||
    (await accountRepository.getAccounts(workspaceId, companyId, { accountCategory: "SALES" }));
  const resolvedCashAccounts =
    cashAccountsResult ||
    (await accountRepository.getAccounts(workspaceId, companyId, { accountCategory: "CASH" }));
  const resolvedBankAccounts =
    bankAccountsResult ||
    (await accountRepository.getAccounts(workspaceId, companyId, { accountCategory: "BANK" }));
  const resolvedPrimaryBank =
    primaryBankAccount !== undefined
      ? primaryBankAccount
      : await BankAccount.findOne({
          companyId,
          workspaceId,
          isDeleted: false,
          isActive: true,
          isPrimary: true,
        }).session(session);
  const resolvedDefaultBank =
    defaultBankAccount !== undefined
      ? defaultBankAccount
      : await BankAccount.findOne({
          companyId,
          workspaceId,
          isDeleted: false,
          isActive: true,
        }).session(session);

  // 1. Auto-create GSTR-1 Entry for GST Ledger
  try {
    const totalGst = Number(invoice.tax || saleData.tax || 0);
    const halfGst = totalGst / 2;
    const taxableAmt = Number(
      saleData.taxableAmount !== undefined
        ? saleData.taxableAmount
        : (invoice.subtotal || 0) - (invoice.discount || 0)
    );

    const companyGstin = resolvedCompany?.gstin || "";
    const customerGstin = (customer?.gstNumber || customer?.gstin || saleData?.customerGstin || "").trim().toUpperCase();
    const hasCustomerGst = customerGstin.length >= 10;
    const grandTotal = Number(invoice.grandTotal || 0);
    const isIgst = Boolean(
      invoice.isIgst ||
      saleData?.isIgst ||
      (companyGstin && customerGstin && companyGstin.length >= 2 && customerGstin.length >= 2 && companyGstin.slice(0, 2) !== customerGstin.slice(0, 2))
    );

    let groupDescription = "B2C (Small) Invoice";
    if (invoice.isExport || String(invoice.billingMode).toUpperCase() === "EXPORT") {
      groupDescription = "Export Invoices";
    } else if (hasCustomerGst && String(invoice.billingMode).toUpperCase() === "B2B") {
      groupDescription = "B2B";
    } else if (isIgst && grandTotal > 250000) {
      groupDescription = "B2C (Large) Invoice";
    } else if (invoice.isNilRated || (totalGst === 0 && taxableAmt > 0)) {
      groupDescription = "Nil Rated";
    } else {
      groupDescription = "B2C (Small) Invoice";
    }

    await gstLedgerRepository.createGstLedgerEntry({
      workspaceId: invoice.workspaceId,
      companyId: invoice.companyId,
      branchId: invoice.branchId || null,
      partyId: customer._id,
      voucherId: invoice._id,
      voucherNumber: invoice.invoiceNo,
      voucherDate: invoice.date ? new Date(invoice.date) : new Date(),
      gstType: "GSTR-1",
      groupDescription,
      taxableAmount: taxableAmt,
      cgst: isIgst ? 0 : halfGst,
      sgst: isIgst ? 0 : halfGst,
      igst: isIgst ? totalGst : 0,
      totalAmount: grandTotal,
      narration: `Sale Bill ${invoice.invoiceNo} (${invoice.billingMode}) - Customer: ${customer.name || "Customer"}`,
    }, { session });
  } catch (gstErr) {
    console.error("Failed to auto-create GSTR-1 entry for sale bill:", gstErr);
  }

  // 2. Auto-create Journal Vouchers for Sale and Payments
  try {
    const isCashPaid = (String(invoice.paymentMethod).toLowerCase() === "cash" || Number(invoice.cashTendered) > 0) && String(invoice.status).toLowerCase() === "paid" && Number(invoice.grandTotal) > 0;
    const isUpiPaid = String(invoice.paymentMethod).toLowerCase() === "upi" && String(invoice.status).toLowerCase() === "paid" && Number(invoice.grandTotal) > 0;

    const salesClearingAccount =
      resolvedSalesAccounts?.accounts?.find(
        (a) => a.accountCode === "SYS-SALES-CLEARING"
      ) ||
      (await getSalesClearingAccount(
        invoice.workspaceId,
        invoice.companyId,
        user?._id,
        session
      ));

    let salesAccount = salesClearingAccount;
    if (!salesAccount) {
      if (resolvedSalesAccounts?.accounts && resolvedSalesAccounts.accounts.length > 0) {
        const accounts = resolvedSalesAccounts.accounts;
        salesAccount = accounts.find(a => a.accountCode === "SALES-REVENUE") 
                    || accounts.find(a => String(a.accountName).toLowerCase().includes("revenue")) 
                    || accounts[0];
      }
      if (!salesAccount) {
        salesAccount = await accountRepository.findAccountByCode(invoice.companyId, "SALES-REVENUE", { session });
      }
      if (!salesAccount) {
        const anyIncome = await accountRepository.getAccounts(invoice.workspaceId, invoice.companyId, { accountNature: "INCOME" }, { session });
        if (anyIncome?.accounts?.length > 0) {
          salesAccount = anyIncome.accounts[0];
        }
      }
    } else if (invoice && typeof invoice === "object") {
      invoice.isSalesClearing = true;
    }

    if (salesAccount) {
      const paymentsList = Array.isArray(saleData.payments) && saleData.payments.length > 0 
        ? [...saleData.payments]
        : (Array.isArray(invoice.payments) && invoice.payments.length > 0 ? [...invoice.payments] : []);

      const isAdvancePaid = String(invoice.paymentMethod).toLowerCase() === "advance";
      const isCreditSale = String(invoice.paymentMethod).toLowerCase() === "credit" || String(invoice.status).toLowerCase() === "credit";

      if (isCashPaid && paymentsList.length === 0) {
        paymentsList.push({
          paymentType: "cash",
          amount: invoice.grandTotal,
          denominations: Array.isArray(saleData.denominations) ? saleData.denominations : (invoice.denominations || []),
          returnedDenominations: Array.isArray(saleData.returnedDenominations) ? saleData.returnedDenominations : (invoice.returnedDenominations || [])
        });
      } else if (isUpiPaid && paymentsList.length === 0) {
        paymentsList.push({
          paymentType: "upi",
          amount: invoice.grandTotal
        });
      } else if (isAdvancePaid && paymentsList.length === 0) {
        paymentsList.push({
          paymentType: "advance",
          amount: invoice.grandTotal
        });
      } else if (isCreditSale && paymentsList.length === 0) {
        paymentsList.push({
          paymentType: "credit",
          amount: invoice.grandTotal
        });
      } else if (isCreditNotePayment(invoice.paymentMethod) && paymentsList.length === 0) {
        paymentsList.push({
          paymentType: "creditnote",
          amount: invoice.grandTotal
        });
      }

      // Compute credit and advance portions
      let creditPortion = 0;
      let advancePortion = 0;
      for (const p of paymentsList) {
        const pType = String(p.paymentType || p.mode || "").toLowerCase();
        if (pType === "credit") creditPortion += Number(p.amount || 0);
        if (pType === "advance") advancePortion += Number(p.amount || 0);
      }

      // ONLY credit sales require booking a receivable (SALE JV: Customer Dr, Sales Cr).
      // Pure Cash or UPI POS sales settle immediately and NEVER touch customer debtor ledger.
      // NOTE: creditPortion > 0 MUST trigger needsSaleJv even when customer.ledgerAccountId is currently null
      // so that lazy ledger provisioning creates the B2C subgroup ledger during postSaleAccounting.
      let needsSaleJv = creditPortion > 0 ? 1 : 0;
      let needsReceiptJv = 0;
      let needsCashTx = 0;

      for (const p of paymentsList) {
        if (String(p.paymentType || p.mode).toLowerCase() === "cash") {
          needsReceiptJv += 1;
          needsCashTx += 1; // CASH_IN
          let changeAmount = 0;
          const returnedList = p.returnedDenominations || saleData.returnedDenominations || invoice.returnedDenominations;
          if (Array.isArray(returnedList) && returnedList.length > 0) {
            changeAmount = returnedList.reduce((sum, d) => sum + (Number(d.denomination) * Number(d.quantity)), 0);
          }
          if (changeAmount > 0) {
            needsReceiptJv += 1; 
            needsCashTx += 1; // CASH_OUT
          }
        } else if (String(p.paymentType || p.mode).toLowerCase() === "upi") {
          needsReceiptJv += 1; // fallback JV
        } else if (String(p.paymentType || p.mode).toLowerCase() === "advance") {
          needsReceiptJv += 1; // Customer Advance adjustment JV
        } else if (isCreditNotePayment(p.paymentType || p.mode)) {
          needsReceiptJv += 1; // Credit Note redemption JV
        }
      }

      const saleRes = [];
      if (needsSaleJv) {
        const sNum = await voucherNumberService.generateVoucherNumber(invoice.companyId, invoice.workspaceId, "SALE", { session });
        saleRes.push(sNum);
      }

      const receiptRes = [];
      for (let i = 0; i < needsReceiptJv; i++) {
        const rNum = await voucherNumberService.generateVoucherNumber(invoice.companyId, invoice.workspaceId, "JOURNAL", { session });
        receiptRes.push(rNum);
      }

      let baseCashTx = null;
      if (needsCashTx > 0) {
        baseCashTx = await cashTransactionRepository.getNextTransactionNumber(invoice.companyId, invoice.workspaceId, { session });
      }

      const cashTxRes = [];
      
      if (needsCashTx > 0 && baseCashTx) {
        const txParts = baseCashTx.split("-");
        const txPrefix = txParts.slice(0, 2).join("-") + "-";
        const txSeq = parseInt(txParts[txParts.length - 1]) || 1;

        for (let i = 0; i < needsCashTx; i++) {
          cashTxRes.push(`${txPrefix}${String(txSeq + i).padStart(5, "0")}`);
        }
      }

      let receiptIdx = 0, cashTxIdx = 0;
      const preSaleJv = needsSaleJv ? saleRes[0] : null;
      const nextReceiptJv = () => receiptRes[receiptIdx++];
      const nextCashTx = () => cashTxRes[cashTxIdx++];

      // 1. If customer bought on credit, create the SALE JV (Customer -> Sales) for creditPortion ONLY
      if (preSaleJv && creditPortion > 0) {
        let customerLedgerAccountId = customer?.ledgerAccountId;
        if (!customerLedgerAccountId) {
          const customerAccount = await customerAdvanceService.ensureCustomerLedgerAccount(
            customer,
            invoice.workspaceId,
            invoice.companyId,
            user?._id,
            session
          );
          customerLedgerAccountId = customerAccount?._id;
        }

        if (customerLedgerAccountId) {
          const saleJvPayload = {
            voucherNumber: preSaleJv,
            voucherDate: invoice.date || new Date(),
            voucherType: "SALE",
            referenceNumber: invoice.invoiceNo,
            narration: `Credit Sale against Invoice ${invoice.invoiceNo} for ${customer.name || "Customer"}`,
            status: "POSTED",
            lines: [
              {
                accountId: customerLedgerAccountId,
                debit: creditPortion,
                credit: 0,
                narration: `Credit due for Invoice ${invoice.invoiceNo}`
              },
              {
                accountId: salesAccount._id,
                debit: 0,
                credit: creditPortion,
                narration: `Sales from Invoice ${invoice.invoiceNo}`
              }
            ]
          };
          
          try {
            await journalVoucherService.createJournalVoucher(
              invoice.workspaceId,
              invoice.companyId,
              user?._id,
              saleJvPayload,
              { session }
            );
          } catch (jvErr) {
            console.error("--- FAILED TO CREATE CREDIT SALES JV ---", jvErr);
          }
        }
      }

      // Point-of-sale instant settlements (Cash / UPI) and Advance offset directly against Sales Revenue!
      // The customer personal debtor ledger is NEVER debited or credited for Cash or UPI sales.
      const receiptCounterpartyId = salesAccount._id;
      const receiptNarrationSuffix = "Sale";

      for (const payment of paymentsList) {
        try {
          const paymentType = String(payment.paymentType || payment.mode || "").toLowerCase();
        const amount = Number(payment.amount || 0);
        
        if (amount <= 0) continue;

        if (paymentType === "cash") {
          let cashLedgerAccountId = null;
          if (resolvedCashAccounts?.accounts && resolvedCashAccounts.accounts.length > 0) {
            const accounts = resolvedCashAccounts.accounts;
            const bestCash = accounts.find(a => a.accountCode === "SYS-COUNTER-CASH")
                          || accounts.find(a => String(a.accountCode || "").startsWith("BCASH-"))
                          || accounts.find(a => String(a.accountName).toLowerCase().includes("cash"))
                          || accounts[0];
            cashLedgerAccountId = bestCash?._id || null;
          }
          if (!cashLedgerAccountId) {
            const counterCashAcc = await getCounterCashClearingAccount(
              invoice.workspaceId,
              invoice.companyId,
              user?._id,
              session
            );
            cashLedgerAccountId = counterCashAcc?._id || null;
          }

          if (cashLedgerAccountId) {
            let txSuccess = false;
            try {
              let receivedDenoms = Array.isArray(payment.denominations) && payment.denominations.length > 0
                ? payment.denominations
                : (Array.isArray(saleData.denominations) && saleData.denominations.length > 0 ? saleData.denominations : (invoice.denominations || []));
              let returnedDenoms = Array.isArray(payment.returnedDenominations) && payment.returnedDenominations.length > 0
                ? payment.returnedDenominations
                : (Array.isArray(saleData.returnedDenominations) ? saleData.returnedDenominations : (invoice.returnedDenominations || []));
              
              let receivedAmount = receivedDenoms.reduce((sum, d) => sum + (Number(d.denomination) * Number(d.quantity)), 0);

              if (receivedAmount === 0 && receivedDenoms.length === 0) {
                receivedAmount = Number(payment.amount || amount || 0);
              }

              if (receivedAmount > 0 && (receivedDenoms.length === 0 || receivedDenoms.every(d => Number(d.quantity) === 0))) {
                receivedDenoms = branchCashRepository.decomposeCashAmount(receivedAmount);
              }

              let changeAmount = returnedDenoms.reduce((sum, d) => sum + (Number(d.denomination) * Number(d.quantity)), 0);

              // 1. Process CASH_IN for exact received amount
              const cashInPayload = {
                transactionNumber: nextCashTx(),
                voucherNumber: nextReceiptJv(),
                transactionDate: invoice.date || new Date(),
                branchId: resolvedBranchId || invoice.branchId,
                partition: "running",
                transactionType: "CASH_IN",
                direction: "CREDIT",
                amount: receivedAmount,
                referenceNumber: invoice.invoiceNo,
                narration: `Cash Received ${receiptNarrationSuffix} for Invoice ${invoice.invoiceNo}`,
                counterpartyAccountId: receiptCounterpartyId,
                denominations: receivedDenoms,
                shiftId: invoice.shiftId || null,
                businessDayId: invoice.businessDayId || null,
              };

              await cashTransactionService.createCashTransaction(
                invoice.workspaceId,
                invoice.companyId,
                user?._id,
                cashInPayload,
                { session }
              );

              // 2. Process CASH_OUT if change was given
              if (changeAmount > 0) {
                const cashOutPayload = {
                  transactionNumber: nextCashTx(),
                  voucherNumber: nextReceiptJv(),
                  transactionDate: invoice.date || new Date(),
                  branchId: resolvedBranchId || invoice.branchId,
                  partition: "running",
                  transactionType: "CASH_OUT",
                  direction: "DEBIT",
                  amount: changeAmount,
                  referenceNumber: invoice.invoiceNo,
                  narration: `Change Returned for Invoice ${invoice.invoiceNo}`,
                  counterpartyAccountId: receiptCounterpartyId,
                  denominations: returnedDenoms,
                  shiftId: invoice.shiftId || null,
                  businessDayId: invoice.businessDayId || null,
                };

                await cashTransactionService.createCashTransaction(
                  invoice.workspaceId,
                  invoice.companyId,
                  user?._id,
                  cashOutPayload,
                  { session }
                );
              }

              txSuccess = true;
            } catch (ctErr) {
              console.error("Failed to create cash transactions in treasury, falling back to JV:", ctErr);
            }

            if (!txSuccess) {
              const counterCashAcc = await getCounterCashClearingAccount(
                invoice.workspaceId,
                invoice.companyId,
                user?._id,
                session
              );
              const fallbackCashAccId = counterCashAcc?._id || cashLedgerAccountId;
              const fallbackJvPayload = {
                voucherNumber: nextReceiptJv(),
                voucherDate: invoice.date || new Date(),
                voucherType: "RECEIPT",
                referenceNumber: invoice.invoiceNo,
                narration: `Cash ${receiptNarrationSuffix} for Invoice ${invoice.invoiceNo}`,
                status: "POSTED",
                lines: [
                  {
                    accountId: fallbackCashAccId,
                    debit: amount,
                    credit: 0,
                    narration: `Cash Received for Invoice ${invoice.invoiceNo}`
                  },
                  {
                    accountId: receiptCounterpartyId,
                    debit: 0,
                    credit: amount,
                    narration: `Offset for Invoice ${invoice.invoiceNo}`
                  }
                ]
              };
              
              await journalVoucherService.createJournalVoucher(
                invoice.workspaceId,
                invoice.companyId,
                user?._id,
                fallbackJvPayload,
                { session }
              );
            }
          }
        } else if (paymentType === "upi") {
          let bankAccount = null;
          const qrIdToLookup = payment.paymentQrId || resolvedPaymentQrId || invoice.paymentQrId;
          if (qrIdToLookup) {
            const paymentQr = await PaymentQr.findById(qrIdToLookup).session(session);
            if (paymentQr && paymentQr.bankAccountId) {
              bankAccount = await BankAccount.findOne({ _id: paymentQr.bankAccountId, isDeleted: false, isActive: true }).session(session);
            }
          }
          
          if (!bankAccount) {
            bankAccount = resolvedPrimaryBank || resolvedDefaultBank;
          }

          const shouldHoldForShift = Boolean(invoice.shiftId);
          let txSuccess = false;

          if (shouldHoldForShift) {
            // HOLD IN SHIFT:
            // Do NOT create individual BankTransaction in Treasury!
            // Post to SYS-UPI-CLEARING so Sales Revenue is immediately recognized in GL,
            // while the Bank Account balance and Bank Transactions register remain untouched until Shift Close.
            try {
              const upiClearingAccount = await getUpiClearingAccount(
                invoice.workspaceId,
                invoice.companyId,
                user?._id,
                session
              );

              if (upiClearingAccount) {
                const upiJvPayload = {
                  voucherNumber: nextReceiptJv(),
                  voucherDate: invoice.date || new Date(),
                  voucherType: "RECEIPT",
                  referenceNumber: payment.txnRefNo || payment.referenceNo || invoice.invoiceNo,
                  narration: `UPI ${receiptNarrationSuffix} for Invoice ${invoice.invoiceNo} (Shift Held)`,
                  status: "POSTED",
                  lines: [
                    {
                      accountId: upiClearingAccount._id,
                      debit: amount,
                      credit: 0,
                      narration: `UPI Received for Invoice ${invoice.invoiceNo}`,
                    },
                    {
                      accountId: receiptCounterpartyId,
                      debit: 0,
                      credit: amount,
                      narration: `Offset for Invoice ${invoice.invoiceNo}`,
                    },
                  ],
                };

                await journalVoucherService.createJournalVoucher(
                  invoice.workspaceId,
                  invoice.companyId,
                  user?._id,
                  upiJvPayload,
                  { session }
                );
                txSuccess = true;
              }
            } catch (clrErr) {
              console.error("Failed to post UPI Clearing JV for invoice:", clrErr);
            }
          } else if (bankAccount) {
            // Direct sale without open shift (e.g. administrative/back-office invoice)
            try {
              const bankTxPayload = {
                transactionDate: invoice.date || new Date(),
                bankAccountId: bankAccount._id,
                transactionType: "UPI",
                direction: "CREDIT",
                amount: amount,
                referenceNumber: payment.txnRefNo || payment.referenceNo || invoice.invoiceNo,
                narration: `UPI ${receiptNarrationSuffix} for Invoice ${invoice.invoiceNo}`,
                counterpartyAccountId: receiptCounterpartyId,
                shiftId: null,
                status: "POSTED",
              };
              
              await bankTransactionService.createBankTransaction(
                invoice.workspaceId,
                invoice.companyId,
                user?._id,
                bankTxPayload,
                { session }
              );
              txSuccess = true;
            } catch (btErr) {
              console.error("Failed to create direct bank transaction, falling back to JV:", btErr);
            }
          }
          
          if (!txSuccess) {
            let bankLedgerAccountId = bankAccount?.ledgerAccountId;
            if (!bankLedgerAccountId && resolvedBankAccounts?.accounts && resolvedBankAccounts.accounts.length > 0) {
              bankLedgerAccountId = resolvedBankAccounts.accounts[0]._id;
            }
            if (bankLedgerAccountId) {
              const fallbackUpiJvPayload = {
                voucherNumber: nextReceiptJv(),
                voucherDate: invoice.date || new Date(),
                voucherType: "RECEIPT",
                referenceNumber: payment.txnRefNo || payment.referenceNo || invoice.invoiceNo,
                narration: `UPI ${receiptNarrationSuffix} for Invoice ${invoice.invoiceNo}`,
                status: "POSTED",
                lines: [
                  {
                    accountId: bankLedgerAccountId,
                    debit: amount,
                    credit: 0,
                    narration: `UPI Received for Invoice ${invoice.invoiceNo}`
                  },
                  {
                    accountId: receiptCounterpartyId,
                    debit: 0,
                    credit: amount,
                    narration: `Offset for Invoice ${invoice.invoiceNo}`
                  }
                ]
              };
              
              await journalVoucherService.createJournalVoucher(
                invoice.workspaceId,
                invoice.companyId,
                user?._id,
                fallbackUpiJvPayload,
                { session }
              );
            }
          }
        } else if (paymentType === "credit") {
          // No treasury movement for credit sales.
          // The SALE JV (Customer DR, Sales CR) already books the receivable.
          // CustomerCreditTransaction is created in recordCustomerSale.
        } else if (paymentType === "advance") {
          let customerLedgerAccountId = customer?.ledgerAccountId;
          if (!customerLedgerAccountId) {
            const customerAccount = await customerAdvanceService.ensureCustomerLedgerAccount(
              customer,
              invoice.workspaceId,
              invoice.companyId,
              user?._id,
              session
            );
            customerLedgerAccountId = customerAccount?._id;
          }

          const advanceJvPayload = {
            voucherNumber: nextReceiptJv(),
            voucherDate: invoice.date || new Date(),
            voucherType: "CUSTOMER_RECEIPT",
            referenceNumber: invoice.invoiceNo,
            narration: `Payment from Customer Advance for Invoice ${invoice.invoiceNo}`,
            status: "POSTED",
            lines: [
              {
                accountId: customerLedgerAccountId,
                debit: amount,
                credit: 0,
                narration: `Customer Advance applied to Invoice ${invoice.invoiceNo}`,
              },
              {
                accountId: receiptCounterpartyId,
                debit: 0,
                credit: amount,
                narration: `Sales from Invoice ${invoice.invoiceNo} (Customer Advance)`,
              },
            ],
          };

          const advJv = await journalVoucherService.createJournalVoucher(
            invoice.workspaceId,
            invoice.companyId,
            user?._id,
            advanceJvPayload,
            { session }
          );

          const prevBalance = await customerAdvanceService.getAdvanceBalance(
            customer._id,
            invoice.companyId,
            invoice.workspaceId,
            session
          );

          await CustomerAdvanceTransaction.create(
            [
              {
                workspaceId: invoice.workspaceId,
                companyId: invoice.companyId,
                branchId: resolvedBranchId || invoice.branchId,
                customerId: customer._id,
                type: CUSTOMER_TRANSACTION_TYPE.ADVANCE_SETTLED,
                amount: amount,
                balanceAfter: Math.max(0, Math.round((prevBalance - amount) * 100) / 100),
                referenceType: "INVOICE",
                referenceId: invoice._id,
                referenceNumber: invoice.invoiceNo,
                paymentMethod: "Advance",
                journalVoucherId: advJv?._id || null,
                shiftId: invoice.shiftId || null,
                narration: `Advance applied against Invoice ${invoice.invoiceNo}`,
                status: "ACTIVE",
                createdBy: user?._id || null,
              },
            ],
            { session }
          );

          // Decrement customer advance balance on Customer document
          await Customer.findByIdAndUpdate(
            customer._id,
            { $inc: { advanceBalance: -amount } },
            { session }
          );
        } else if (isCreditNotePayment(paymentType)) {
          let customerLedgerAccountId = customer?.ledgerAccountId;
          if (!customerLedgerAccountId) {
            const customerAccount = await customerAdvanceService.ensureCustomerLedgerAccount(
              customer,
              invoice.workspaceId,
              invoice.companyId,
              user?._id,
              session
            );
            customerLedgerAccountId = customerAccount?._id;
          }

          if (customerLedgerAccountId) {
            const creditNoteJvPayload = {
              voucherNumber: nextReceiptJv(),
              voucherDate: invoice.date || new Date(),
              voucherType: "JOURNAL",
              referenceNumber: invoice.invoiceNo,
              narration: `Payment from Credit Note for Invoice ${invoice.invoiceNo}`,
              status: "POSTED",
              lines: [
                {
                  accountId: customerLedgerAccountId,
                  debit: amount,
                  credit: 0,
                  narration: `Credit Note redemption applied to Invoice ${invoice.invoiceNo}`,
                },
                {
                  accountId: receiptCounterpartyId,
                  debit: 0,
                  credit: amount,
                  narration: `Sales from Invoice ${invoice.invoiceNo} (Credit Note)`,
                },
              ],
            };

            await journalVoucherService.createJournalVoucher(
              invoice.workspaceId,
              invoice.companyId,
              user?._id,
              creditNoteJvPayload,
              { session }
            );
          }
        }
      } catch (paymentErr) {
        console.error(
          `Error processing split payment leg (${payment?.paymentType || payment?.mode}) for invoice ${invoice.invoiceNo}:`,
          paymentErr
        );
      }
    }
  }

    // 3. Perpetual Inventory Valuation: DR COGS / CR Medicine Stock (INVENTORY-STOCK)
    if (Array.isArray(invoice.items) && invoice.items.length > 0) {
      const { totalCost } = await snapshotInvoiceItemsCost(
        invoice.items,
        resolvedBranchId || invoice.branchId,
        invoice.workspaceId,
        session
      );
      if (totalCost > 0) {
        if (typeof invoice.markModified === "function") {
          invoice.markModified("items");
        }
        const cogsVoucherNo = await voucherNumberService.generateVoucherNumber(
          invoice.companyId,
          invoice.workspaceId,
          "JOURNAL",
          { session }
        );
        await inventoryAccountingService.postInventoryCostVoucher({
          voucherNumber: cogsVoucherNo,
          voucherDate: invoice.date || new Date(),
          referenceNumber: invoice.invoiceNo,
          narration: `Cost of Goods Sold for Invoice ${invoice.invoiceNo}`,
          totalCost,
          workspaceId: invoice.workspaceId,
          companyId: invoice.companyId,
          userId: user?._id || null,
          isReversal: false,
          session,
        });
      }
    }
  } catch (jvErr) {
    console.error("Error generating journal vouchers for sale bill:", jvErr);
  }
};

const normalizePhone10 = (val) => {
  const digits = String(val || "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits;
};

/**
 * Dynamically resolves whether a Customer represents an active Company
 * anywhere in PharmaERP strictly using the Company's unique phone number
 * (customer.mobile / alternateMobile === company.phones.mobile).
 */
export const resolveInterCompanyBuyerCompany = async ({ currentCompanyId, customer }) => {
  if (!currentCompanyId || !customer) return null;

  const custPhones = [
    normalizePhone10(customer.mobile),
    normalizePhone10(customer.alternateMobile),
  ].filter((p) => p.length >= 7);

  if (custPhones.length === 0) return null;

  const currentCompanyObjId = new mongoose.Types.ObjectId(currentCompanyId);
  const companies = await Company.find({
    _id: { $ne: currentCompanyObjId },
    isDeleted: false,
  })
    .select("_id workspaceId name legalName gstin gstNumber code address phones")
    .lean();

  if (!companies || companies.length === 0) return null;

  const matched =
    companies.find((comp) => {
      const compPhone = normalizePhone10(
        comp.phones?.mobile || comp.phone?.mobile || comp.phone,
      );
      return compPhone.length >= 7 && custPhones.includes(compPhone);
    }) || null;

  if (!matched) return null;

  const isConnected = await interCompanyService.areCompaniesConnected(
    currentCompanyId,
    matched._id,
  );
  return isConnected ? matched : null;
};

const recordCustomerSale = async (customerId, saleData, companyId, workspaceId, user = null, existingSession = null) => {
  // Enforce strict payment total exact match with bill grand total
  validatePaymentSplitIntegrity(saleData);

  // Enforce mandatory cash denomination breakdown
  validateCashDenominations(saleData);

  const _timingStats = [];
  const _startTotal = Date.now();
  let _lastTime = _startTotal;
  const _logTime = (label) => {
    const now = Date.now();
    _timingStats.push(`${label}: ${now - _lastTime}ms`);
    _lastTime = now;
  };

  let session = existingSession || null;

  try {
    _logTime('Validation started');
    
    // Calculate Financial Year string early for prefix (strictly in IST)
    const saleDateObj = parseISTTransactionDate(saleData.date);
    const earlyFyString = getISTFinancialYearCode(saleDateObj);

    // Fetch all required reference data concurrently to eliminate sequential network latency
    let [
      customer,
      activeBranches,
      periods,
      company,
      salesAccountsResult,
      cashAccountsResult,
      bankAccountsResult,
      primaryBankAccount,
      defaultBankAccount
    ] = await Promise.all([
      (customerId
        ? customerRepository.findCustomerById(customerId, companyId, workspaceId)
        : customerRepository.findWalkInCustomer(companyId, workspaceId)),
      branchRepository.getCompanyBranches(companyId),
      financialPeriodRepository.getPeriods(workspaceId, companyId, { isCurrent: true, all: true }),
      Company.findOne({ _id: companyId, workspaceId }),
      accountRepository.getAccounts(workspaceId, companyId, { accountCategory: "SALES" }),
      accountRepository.getAccounts(workspaceId, companyId, { accountCategory: "CASH" }),
      accountRepository.getAccounts(workspaceId, companyId, { accountCategory: "BANK" }),
      BankAccount.findOne({ companyId, workspaceId, isDeleted: false, isActive: true, isPrimary: true }),
      BankAccount.findOne({ companyId, workspaceId, isDeleted: false, isActive: true }),
    ]);

  if (!customer && !customerId) {
    customer = await customerService.findOrCreateWalkInCustomer(workspaceId, companyId, user?._id);
  }

  if (!customer) {
    throw new ApiError(404, "Customer not found");
  }

  // Strictly enforce GSTIN when creating a B2B tax invoice (never silently downgrade to B2C)
  const requestedMode = String(saleData.billingMode || "B2C").toUpperCase();
  const earlyGstin = (customer?.gstNumber || customer?.gstin || saleData.customerGstin || "").trim().toUpperCase();
  const hasEarlyValidGst = earlyGstin.length >= 15 && /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(earlyGstin);
  if (requestedMode === "B2B" && !hasEarlyValidGst) {
    throw new ApiError(
      400,
      "B2B billing requires a customer with a valid 15-character GST Number."
    );
  }

  // Resolve target branch and derive branch initials
  let resolvedBranchId = saleData.branchId || null;
  let targetBranch = null;

  if (Array.isArray(activeBranches) && activeBranches.length > 0) {
    if (resolvedBranchId) {
      targetBranch = activeBranches.find(
        (b) => b._id && b._id.toString() === resolvedBranchId.toString()
      ) || null;
    }
    if (!targetBranch) {
      targetBranch = activeBranches[0];
      resolvedBranchId = targetBranch._id;
    }
  }

  const branchInitials = getBranchInitials(targetBranch);

  let period = periods.periods && periods.periods[0];
  const financialPeriodId = period ? period._id : null;

  let fyString = earlyFyString;
  if (period && period.startDate && period.endDate) {
    const startYear = getISTParts(period.startDate).year;
    const endYear = getISTParts(period.endDate).year;
    fyString = `${startYear.toString().slice(-2)}${endYear.toString().slice(-2)}`;
  }

  const finalInvoicePrefix = `${branchInitials}-${fyString}-`;

  // Fetch the latest invoice strictly scoped to this branch and this branch prefix
  const lastInvoice = await invoiceRepository.getLatestInvoiceByPrefix(
    companyId,
    workspaceId,
    finalInvoicePrefix,
    resolvedBranchId
  );

  let sequenceNo = 1;
  if (lastInvoice && lastInvoice.invoiceNo && lastInvoice.invoiceNo.startsWith(finalInvoicePrefix)) {
    const parts = lastInvoice.invoiceNo.split('-');
    if (parts.length >= 3) {
      const lastSeq = parseInt(parts[parts.length - 1], 10);
      if (!isNaN(lastSeq)) {
        sequenceNo = lastSeq + 1;
      }
    }
  }

  // Ensure generated invoice number never collides with any existing invoice in this branch
  let candidateSeq = sequenceNo;
  let finalInvoiceNo = `${finalInvoicePrefix}${candidateSeq.toString().padStart(4, '0')}`;
  let collision = await invoiceRepository.getInvoiceByInvoiceNo(companyId, workspaceId, finalInvoiceNo, resolvedBranchId);
  while (collision) {
    candidateSeq += 1;
    finalInvoiceNo = `${finalInvoicePrefix}${candidateSeq.toString().padStart(4, '0')}`;
    collision = await invoiceRepository.getInvoiceByInvoiceNo(companyId, workspaceId, finalInvoiceNo, resolvedBranchId);
  }

  // Resolve paymentQrId for UPI attribution:
  // - For single-method UPI: use top-level saleData.paymentQrId
  // - For split payments: pick paymentQrId from first UPI sub-payment
  // - For all other methods: null (backward compatible)
  let resolvedPaymentQrId = null;
  const paymentMethodUpper = String(saleData.paymentMethod || "").toUpperCase();
  if (saleData.paymentQrId) {
    resolvedPaymentQrId = saleData.paymentQrId;
  } else if (Array.isArray(saleData.payments)) {
    const upiPayment = saleData.payments.find(p =>
      String(p.paymentType || "").toUpperCase().includes("UPI") && p.paymentQrId
    );
    if (upiPayment) resolvedPaymentQrId = upiPayment.paymentQrId;
  } else if (paymentMethodUpper.includes("UPI") || paymentMethodUpper.includes("QR")) {
    resolvedPaymentQrId = null;
  }

  // ── BUSINESS DAY & SHIFT GATEKEEPER ENFORCEMENT ───────────────────────────
  // A sale bill CANNOT be created unless there is a resolved branch,
  // an OPEN today-IST Business Day, and an OPEN today-IST Shift for this branch.
  const { businessDay: activeBusinessDay, shift: candidateShift } =
    await assertActiveTodaySession({
      branchId: resolvedBranchId,
      shiftId: saleData.shiftId || null,
      operationLabel: "create sale bill",
    });

  const resolvedBusinessDayId = activeBusinessDay._id;
  const resolvedShiftId = candidateShift._id;

  // Compute credit, advance, and credit note portions
  const grandTotal = Number(saleData.grandTotal || 0);
  const paymentsList = Array.isArray(saleData.payments) ? saleData.payments : [];
  const primaryMethodLower = String(saleData.paymentMethod || "").toLowerCase().replace(/[\s_-]/g, "");

  let creditPortion = 0;
  let advancePortion = 0;
  let creditNotePortion = 0;
  let creditNoteAllocations = [];

  if (paymentsList.length > 0) {
    for (const p of paymentsList) {
      const pType = String(p.paymentType || p.mode || "").toLowerCase().replace(/[\s_-]/g, "");
      if (pType === "credit") creditPortion += Number(p.amount || 0);
      if (pType === "advance") advancePortion += Number(p.amount || 0);
      if (pType === "creditnote") {
        creditNotePortion += Number(p.amount || 0);
        if (Array.isArray(p.creditNoteAllocations) && p.creditNoteAllocations.length > 0) {
          creditNoteAllocations.push(...p.creditNoteAllocations);
        }
      }
    }
  } else {
    if (primaryMethodLower === "credit") creditPortion = grandTotal;
    if (primaryMethodLower === "advance") advancePortion = grandTotal;
    if (primaryMethodLower === "creditnote") creditNotePortion = grandTotal;
  }

  if (Array.isArray(saleData.creditNoteAllocations) && saleData.creditNoteAllocations.length > 0) {
    creditNoteAllocations.push(...saleData.creditNoteAllocations);
  }

  // ── WALK-IN CUSTOMER ENFORCEMENT ───────────────────────────
  if (customer.isWalkIn) {
    if (creditPortion > 0) {
      throw new ApiError(400, "Credit sale is not allowed for Walk-in Customer.");
    }
    if (advancePortion > 0) {
      throw new ApiError(400, "Advance payment is not allowed for Walk-in Customer.");
    }
    if (creditNotePortion > 0) {
      throw new ApiError(400, "Credit Note redemption is not allowed for Walk-in Customer.");
    }
  }

  // 1. Advance validation
  if (advancePortion > 0) {
    const availableAdvance = await customerAdvanceService.getAdvanceBalance(
      customer._id,
      companyId || customer.companyId,
      workspaceId || customer.workspaceId,
      session
    );
    if (availableAdvance < advancePortion - 0.01) {
      throw new ApiError(
        400,
        `Insufficient advance balance for "${customer.name}". Available: ₹${availableAdvance.toFixed(2)}, Required: ₹${advancePortion.toFixed(2)}.`
      );
    }
  }

  // 2. Credit Note balance validation
  if (creditNotePortion > 0) {
    const availableCreditNoteBal = Number(customer.creditNoteBalance || 0);
    if (availableCreditNoteBal < creditNotePortion - 0.01) {
      throw new ApiError(
        400,
        `Insufficient Credit Note balance for "${customer.name}". Available: ₹${availableCreditNoteBal.toFixed(2)}, Required: ₹${creditNotePortion.toFixed(2)}.`
      );
    }
  }

  // 2. Credit limit validation (atomic check inside session)
  let creditDueDate = null;
  if (creditPortion > 0) {
    const customerLimit = Number(customer.creditLimit || 0);
    if (customerLimit <= 0) {
      throw new ApiError(
        400,
        `Credit sale is not allowed for customer "${customer.name}". Please configure a Credit Limit in customer profile.`
      );
    }

    const existingCredits = await CustomerCreditTransaction.aggregate([
      {
        $match: {
          customerId: customer._id,
          companyId: new mongoose.Types.ObjectId(companyId || customer.companyId),
          status: { $in: ["PENDING", "PARTIAL"] },
        },
      },
      {
        $group: {
          _id: null,
          totalDue: { $sum: "$balanceDue" },
        },
      },
    ]).session(session);

    const currentOutstanding = Number(existingCredits[0]?.totalDue || 0);
    if (currentOutstanding + creditPortion > customerLimit + 0.01) {
      throw new ApiError(
        400,
        `Credit limit exceeded for "${customer.name}". Current Outstanding: ₹${currentOutstanding.toFixed(2)}, This Bill Credit: ₹${creditPortion.toFixed(2)}, Allowed Limit: ₹${customerLimit.toFixed(2)}.`
      );
    }

    // Prioritize explicit creditDueDate provided by checkout modal
    let resolvedDueDate = null;
    if (saleData.creditDueDate) {
      const parsed = new Date(saleData.creditDueDate);
      if (!isNaN(parsed.getTime())) resolvedDueDate = parsed;
    }
    if (!resolvedDueDate && Array.isArray(saleData.payments)) {
      const creditP = saleData.payments.find(
        (p) => String(p.paymentType || p.mode || "").toLowerCase() === "credit" && (p.creditDueDate || p.dueDate)
      );
      if (creditP) {
        const parsedP = new Date(creditP.creditDueDate || creditP.dueDate);
        if (!isNaN(parsedP.getTime())) resolvedDueDate = parsedP;
      }
    }
    if (!resolvedDueDate && saleData.dueDate) {
      const parsedD = new Date(saleData.dueDate);
      if (!isNaN(parsedD.getTime())) resolvedDueDate = parsedD;
    }

    if (resolvedDueDate) {
      creditDueDate = resolvedDueDate;
    } else {
      const creditDays = Number(customer.creditDays) > 0 ? Number(customer.creditDays) : 15;
      creditDueDate = new Date(saleData.date || Date.now());
      creditDueDate.setDate(creditDueDate.getDate() + creditDays);
    }
  }

  const isAllCredit = creditPortion >= grandTotal - 0.01 && grandTotal > 0;

  // Enrich items with batch expiry & batchNo before saving to guarantee persistence
  if (Array.isArray(saleData.items) && saleData.items.length > 0) {
    for (const it of saleData.items) {
      const prodId = it.productId || it.product_id || it.id;
      const bNo = it.batch || it.batchNo;
      if ((!it.expiry || it.expiry === "—" || it.expiry === "-") && (!it.expiryDate || it.expiryDate === "—" || it.expiryDate === "-") && prodId && bNo) {
        const bDoc = await Batch.findOne({
          workspaceId: workspaceId || customer.workspaceId,
          product: prodId,
          batchNo: bNo,
          isDeleted: false,
        })
          .select("expiryDate pack rack mrp rate")
          .session(session);
        if (bDoc) {
          it.expiry = formatExpiryDate(bDoc.expiryDate);
          it.expiryDate = formatExpiryDate(bDoc.expiryDate);
          if (!it.pack && bDoc.pack) it.pack = bDoc.pack;
          if (!it.rack && bDoc.rack) it.rack = bDoc.rack;
        }
      } else if (it.expiry || it.expiryDate) {
        const formatted = formatExpiryDate(it.expiry || it.expiryDate);
        it.expiry = formatted;
        it.expiryDate = formatted;
      }
      if (!it.batch && it.batchNo) it.batch = it.batchNo;
      if (!it.batchNo && it.batch) it.batchNo = it.batch;

      // Synchronize scheme fields for seamless inter-company consignment ingestion
      const rawScheme = Number(
        it.schemeDiscountPercent ||
        it.schemePercent ||
        it.saleScheme ||
        it.schPct ||
        it.schemeDisc ||
        it.scheme ||
        0
      );
      if (rawScheme > 0) {
        it.schemeDiscountPercent = rawScheme;
        it.schemePercent = rawScheme;
        it.saleScheme = rawScheme;
        it.schPct = rawScheme;
      }
    }
  }

  // Enforce strict B2B 15-character GSTIN validation while preserving B2B customer defaults
  const resolvedCustomerGstin = (customer?.gstNumber || customer?.gstin || saleData.customerGstin || "").trim().toUpperCase();
  const customerHasValidGst = resolvedCustomerGstin.length >= 15 && /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(resolvedCustomerGstin);
  const isCustomerB2B =
    Boolean(customer?.isB2B) ||
    String(customer?.customerType || "").toUpperCase() === "B2B";

  let effectiveBillingMode = "B2C";
  if (saleData.billingMode) {
    effectiveBillingMode = String(saleData.billingMode).toUpperCase() === "B2B" ? "B2B" : saleData.billingMode;
  } else if (isCustomerB2B) {
    effectiveBillingMode = "B2B";
  }

  if (String(effectiveBillingMode).toUpperCase() === "B2B" && !customerHasValidGst) {
    throw new ApiError(
      400,
      "B2B billing requires a customer with a valid 15-character GST Number."
    );
  }

  // Detect inter-company counterparty (e.g. Pahuch buying from Agam)
  let isInterCompanySale = false;
  let destinationCompanyId = null;
  let inwardStatus = "NONE";

  try {
    const destComp = await resolveInterCompanyBuyerCompany({
      workspaceId,
      currentCompanyId: companyId,
      customer,
    });
    if (destComp) {
      isInterCompanySale = true;
      destinationCompanyId = destComp._id;
      inwardStatus = "PENDING";
    }
  } catch (icErr) {
    console.warn("[Inter-Company Sale] Resolution warning:", icErr?.message);
  }

  const newSale = {
    workspaceId: workspaceId || customer.workspaceId,
    companyId: companyId || customer.companyId,
    branchId: resolvedBranchId,
    customerId: customer._id,
    invoiceNo: finalInvoiceNo,
    date: saleDateObj,
    financialPeriodId,
    shiftId: resolvedShiftId || null,
    businessDayId: resolvedBusinessDayId || null,
    billingMode: effectiveBillingMode,
    isInterCompany: isInterCompanySale,
    isSalesClearing: true,
    destinationCompanyId,
    inwardStatus,
    subtotal: saleData.subtotal || 0,
    discount: saleData.discount || 0,
    schemeDiscount: Number(saleData.schemeDiscount) || 0,
    tax: saleData.tax || 0,
    grandTotal: saleData.grandTotal || 0,
    cashTendered: saleData.cashTendered || 0,
    changeDue: saleData.changeDue || 0,
    paymentMethod: saleData.paymentMethod || (isAllCredit ? "Credit" : "Cash"),
    paymentQrId: resolvedPaymentQrId || null,
    payments: Array.isArray(saleData.payments) ? saleData.payments : [],
    denominations: Array.isArray(saleData.denominations) ? saleData.denominations : [],
    returnedDenominations: Array.isArray(saleData.returnedDenominations) ? saleData.returnedDenominations : [],
    status: creditPortion > 0 ? "Pending" : (saleData.status || "Paid"),
    creditDueDate: creditDueDate || null,
    creditStatus: creditPortion > 0 ? "PENDING" : "NA",
    creditPaidAmount: 0,
    creditTransactionId: null,
    creditNoteTotal: creditNotePortion,
    creditNoteAllocations: [],
    items: Array.isArray(saleData.items) ? saleData.items : [],
    doctor: saleData.doctor || saleData.doctorName || null,
    doctorId: saleData.doctorId || null,
    notes: saleData.notes || null,
    createdBy: user?._id || null,
    createdByName: user?.name || null,
    createdByEmail: user?.email || null,
  };
  // Start database transaction now that all gatekeeper validations and reads have succeeded
  if (!session) {
    session = await mongoose.startSession();
    session.startTransaction();
  }

  await snapshotInvoiceItemsCost(
    newSale.items,
    resolvedBranchId,
    workspaceId || customer.workspaceId,
    session
  );

  const savedInvoice = await invoiceRepository.createInvoice(newSale, { session });
  _logTime('Invoice created in DB');

  // Redeem Credit Notes if invoice has credit note portion
  if (creditNotePortion > 0) {
    const redemptionResult = await creditNoteService.redeemCreditNotesForInvoice(
      customer._id,
      creditNotePortion,
      savedInvoice,
      {
        session,
        user,
        shiftId: resolvedShiftId || null,
        creditNoteAllocations,
      }
    );
    savedInvoice.creditNoteTotal = redemptionResult.totalRedeemed;
    savedInvoice.creditNoteAllocations = redemptionResult.redeemedNotes;
    await savedInvoice.save({ session });
    _logTime('Credit notes redeemed and invoice updated');
  }

  // Create CustomerCreditTransaction if invoice has credit portion
  if (creditPortion > 0) {
    const [creditTx] = await CustomerCreditTransaction.create(
      [
        {
          workspaceId: workspaceId || customer.workspaceId,
          companyId: companyId || customer.companyId,
          branchId: resolvedBranchId,
          customerId: customer._id,
          invoiceId: savedInvoice._id,
          invoiceNo: savedInvoice.invoiceNo,
          invoiceDate: savedInvoice.date || new Date(),
          invoiceAmount: creditPortion,
          paidAmount: 0,
          balanceDue: creditPortion,
          dueDate: creditDueDate,
          status: "PENDING",
          settlements: [],
          createdBy: user?._id || null,
        },
      ],
      { session }
    );

    savedInvoice.creditTransactionId = creditTx._id;
    await savedInvoice.save({ session });

    // Update customer creditOutstanding in DB
    await Customer.findByIdAndUpdate(
      customer._id,
      { $inc: { creditOutstanding: creditPortion } },
      { session }
    );
  }

  // Deduct inventory from Batch and ProductFacility
  await deductInvoiceInventory(newSale.items, resolvedBranchId, session);
  _logTime('Inventory bulk write completed');

  // Post financial accounting, GST ledger, cash drawer, and bank transactions
  await postSaleAccounting({
    invoice: savedInvoice,
    saleData,
    customer,
    company,
    resolvedBranchId,
    resolvedPaymentQrId,
    salesAccountsResult,
    cashAccountsResult,
    bankAccountsResult,
    primaryBankAccount,
    defaultBankAccount,
    companyId,
    workspaceId,
    user,
    session,
  });
  _logTime('All payments processed');

    if (!existingSession) {
      await session.commitTransaction();
      session.endSession();
    }
    
    _logTime('Transaction Committed');
    _timingStats.push(`--- Total Time: ${Date.now() - _startTotal}ms ---`);

    return savedInvoice;
  } catch (error) {
    if (!existingSession && session) {
      try {
        await session.abortTransaction();
      } catch (abortErr) {
        // Ignore abort errors if transaction is already committed or aborted
      }
      session.endSession();
    }
    throw error;
  }
};

const updateCustomerSale = async (invoiceId, customerId, saleData, companyId, workspaceId, user = null) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const existingInvoice = await SalesInvoice.findOne({
      _id: invoiceId,
      companyId,
      workspaceId,
      isDeleted: false,
    }).session(session);

    if (!existingInvoice) {
      throw new ApiError(404, "Invoice not found");
    }

    if (existingInvoice.status === "Cancelled") {
      throw new ApiError(400, "Cannot edit a cancelled invoice");
    }

    // Shift-gate and Business Day-gate check (mandatory, prevents post-day-close edits)
    if (!existingInvoice.branchId) {
      throw new ApiError(
        400,
        "Cannot edit sale bill without an active branch, Business Day, and open Shift."
      );
    }

    const openBusinessDay = await BusinessDay.findOne({
      branchId: existingInvoice.branchId,
      status: "open",
    }).session(session);

    if (!openBusinessDay) {
      throw new ApiError(400, "Cannot edit sale bill. The Business Day is closed for this branch.");
    }

    if (!isBusinessDayForTodayIST(openBusinessDay)) {
      const expiredIst = getSessionISTDate(openBusinessDay, "businessDate");
      const err = new ApiError(
        409,
        `Cannot edit sale bill. Business Day (${expiredIst}) expired at 12:00 AM IST and is on hold until closed.`
      );
      err.code = "BUSINESS_DAY_EXPIRED_MIDNIGHT";
      throw err;
    }

    if (
      existingInvoice.businessDayId &&
      existingInvoice.businessDayId.toString() !== openBusinessDay._id.toString()
    ) {
      throw new ApiError(
        403,
        "Cannot edit an invoice after its Business Day has closed."
      );
    }

    if (existingInvoice.shiftId) {
      const shift = await Shift.findById(existingInvoice.shiftId).session(session);
      if (!shift || shift.status !== "open") {
        throw new ApiError(403, "Cannot edit an invoice after its shift is closed");
      }
      if (!isShiftForTodayIST(shift)) {
        const err = new ApiError(
          409,
          "Cannot edit sale bill. Shift expired at 12:00 AM IST and is on hold until closed."
        );
        err.code = "SHIFT_EXPIRED_MIDNIGHT";
        throw err;
      }
    }

    // Enforce strict payment total exact match with bill grand total
    validatePaymentSplitIntegrity({
      ...saleData,
      grandTotal: saleData.grandTotal !== undefined ? saleData.grandTotal : existingInvoice.grandTotal,
    });

    // Enforce cash denominations validation if payment involves cash
    validateCashDenominations(saleData);

    const targetCustomerId = customerId || saleData.customerId || existingInvoice.customerId;
    const customer = await customerRepository.findCustomerById(targetCustomerId, companyId, workspaceId);
    if (!customer) {
      throw new ApiError(404, "Customer not found");
    }

    if (customer.isWalkIn) {
      const paymentsList = Array.isArray(saleData.payments) ? saleData.payments : [];
      const hasCredit = String(saleData.paymentMethod || "").toLowerCase() === "credit" ||
        paymentsList.some((p) => String(p.paymentType || p.mode || "").toLowerCase().includes("credit"));
      if (hasCredit) {
        throw new ApiError(400, "Credit sale is not allowed for Walk-in Customer.");
      }
      const hasAdvance = String(saleData.paymentMethod || "").toLowerCase() === "advance" ||
        paymentsList.some((p) => String(p.paymentType || p.mode || "").toLowerCase().includes("advance"));
      if (hasAdvance) {
        throw new ApiError(400, "Advance payment is not allowed for Walk-in Customer.");
      }
      const hasCreditNote = String(saleData.paymentMethod || "").toLowerCase().includes("creditnote") ||
        paymentsList.some((p) => String(p.paymentType || p.mode || "").toLowerCase().includes("creditnote"));
      if (hasCreditNote) {
        throw new ApiError(400, "Credit Note redemption is not allowed for Walk-in Customer.");
      }
    }

    // 1. Revert Old Inventory (Add quantities back)
    await revertInvoiceInventory(existingInvoice.items, existingInvoice.branchId, session);

    // 2. Resolve branch and deduct New Inventory
    const resolvedBranchId = saleData.branchId || existingInvoice.branchId;
    await deductInvoiceInventory(saleData.items, resolvedBranchId, session);

    // 3. Clean up old accounting & treasury entries (GSTR-1, Cash Transactions, Bank Transactions, JVs)
    await cleanInvoiceAccountingEntries(
      existingInvoice._id,
      existingInvoice.invoiceNo,
      companyId,
      user?._id || user?.id,
      session
    );

    // Revert old credit notes if any
    await creditNoteService.revertInvoiceCreditNotes(
      existingInvoice._id,
      companyId || existingInvoice.companyId,
      workspaceId || existingInvoice.workspaceId,
      { session }
    );

    // 4. Resolve paymentQrId for UPI attribution
    let resolvedPaymentQrId = null;
    const paymentMethodUpper = String(saleData.paymentMethod || "").toUpperCase();
    if (saleData.paymentQrId) {
      resolvedPaymentQrId = saleData.paymentQrId;
    } else if (Array.isArray(saleData.payments)) {
      const upiPayment = saleData.payments.find(p =>
        String(p.paymentType || "").toUpperCase().includes("UPI") && p.paymentQrId
      );
      if (upiPayment) resolvedPaymentQrId = upiPayment.paymentQrId;
    } else if (paymentMethodUpper.includes("UPI") || paymentMethodUpper.includes("QR")) {
      resolvedPaymentQrId = null;
    }

    // 5. Update existing invoice document in place (DO NOT DELETE, PRESERVE _id AND invoiceNo)
    existingInvoice.customerId = customer._id;
    if (
      existingInvoice.inwardStatus !== "ACCEPTED" &&
      existingInvoice.inwardStatus !== "REJECTED"
    ) {
      try {
        const destComp = await resolveInterCompanyBuyerCompany({
          workspaceId,
          currentCompanyId: companyId,
          customer,
        });
        if (destComp) {
          existingInvoice.isInterCompany = true;
          existingInvoice.destinationCompanyId = destComp._id;
          existingInvoice.inwardStatus = "PENDING";
        } else {
          existingInvoice.isInterCompany = false;
          existingInvoice.destinationCompanyId = null;
          existingInvoice.inwardStatus = "NONE";
        }
      } catch (icErr) {
        console.warn("[Inter-Company Sale Update] Resolution warning:", icErr?.message);
      }
    }
    if (resolvedBranchId) {
      existingInvoice.branchId = resolvedBranchId;
    }
    if (saleData.shiftId) {
      existingInvoice.shiftId = saleData.shiftId;
    }
    if (saleData.billingMode) {
      const updateCustGstin = (customer?.gstNumber || customer?.gstin || saleData.customerGstin || "").trim().toUpperCase();
      const updateCustHasGst = updateCustGstin.length >= 15 && /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(updateCustGstin);
      const effectiveMode = String(saleData.billingMode).toUpperCase() === "B2B" ? "B2B" : saleData.billingMode;
      if (String(effectiveMode).toUpperCase() === "B2B" && !updateCustHasGst) {
        throw new ApiError(
          400,
          "B2B billing requires a customer with a valid 15-character GST Number."
        );
      }
      existingInvoice.billingMode = effectiveMode;
    } else if (customer) {
      const isCustB2B =
        Boolean(customer?.isB2B) ||
        String(customer?.customerType || "").toUpperCase() === "B2B";
      if (isCustB2B && (!existingInvoice.billingMode || existingInvoice.billingMode === "B2C")) {
        const updateCustGstin = (customer?.gstNumber || customer?.gstin || saleData.customerGstin || "").trim().toUpperCase();
        const updateCustHasGst = updateCustGstin.length >= 15 && /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(updateCustGstin);
        if (!updateCustHasGst) {
          throw new ApiError(
            400,
            "B2B billing requires a customer with a valid 15-character GST Number."
          );
        }
        existingInvoice.billingMode = "B2B";
      }
    }
    existingInvoice.subtotal = Number(saleData.subtotal !== undefined ? saleData.subtotal : existingInvoice.subtotal);
    existingInvoice.discount = Number(saleData.discount !== undefined ? saleData.discount : existingInvoice.discount);
    existingInvoice.tax = Number(saleData.tax !== undefined ? saleData.tax : existingInvoice.tax);
    existingInvoice.grandTotal = Number(saleData.grandTotal !== undefined ? saleData.grandTotal : existingInvoice.grandTotal);
    existingInvoice.cashTendered = Number(saleData.cashTendered !== undefined ? saleData.cashTendered : existingInvoice.cashTendered);
    existingInvoice.changeDue = Number(saleData.changeDue !== undefined ? saleData.changeDue : existingInvoice.changeDue);
    existingInvoice.paymentMethod = saleData.paymentMethod || existingInvoice.paymentMethod || "Cash";
    existingInvoice.paymentQrId = resolvedPaymentQrId;
    existingInvoice.payments = Array.isArray(saleData.payments) ? saleData.payments : existingInvoice.payments;
    existingInvoice.denominations = Array.isArray(saleData.denominations) ? saleData.denominations : existingInvoice.denominations;
    existingInvoice.returnedDenominations = Array.isArray(saleData.returnedDenominations) ? saleData.returnedDenominations : existingInvoice.returnedDenominations;
    const isUnsettledCredit =
      existingInvoice.creditStatus === "PENDING" ||
      existingInvoice.creditStatus === "PARTIAL" ||
      String(saleData.paymentMethod || existingInvoice.paymentMethod).toLowerCase() === "credit";

    if (
      saleData.status &&
      String(saleData.status).toLowerCase() === "paid" &&
      isUnsettledCredit &&
      existingInvoice.creditStatus !== "SETTLED"
    ) {
      throw new ApiError(
        400,
        "Cannot directly mark a pending credit bill as Paid. Invoices with credit dues must be settled via Customer Credit Settlement."
      );
    }

    if (isUnsettledCredit && existingInvoice.creditStatus !== "SETTLED") {
      existingInvoice.status = "Pending";
    } else if (existingInvoice.status !== "Cancelled") {
      existingInvoice.status = saleData.status || existingInvoice.status || "Paid";
    }
    existingInvoice.items = Array.isArray(saleData.items) ? saleData.items : existingInvoice.items;
    await snapshotInvoiceItemsCost(
      existingInvoice.items,
      resolvedBranchId || existingInvoice.branchId,
      workspaceId || existingInvoice.workspaceId,
      session
    );
    if (typeof existingInvoice.markModified === "function") {
      existingInvoice.markModified("items");
    }
    if (saleData.doctor !== undefined) existingInvoice.doctor = saleData.doctor;
    if (saleData.doctorName !== undefined && saleData.doctor === undefined) existingInvoice.doctor = saleData.doctorName;
    if (saleData.doctorId !== undefined) existingInvoice.doctorId = saleData.doctorId || null;
    if (saleData.notes !== undefined) existingInvoice.notes = saleData.notes;
    if (saleData.creditDueDate) {
      const parsed = new Date(saleData.creditDueDate);
      if (!isNaN(parsed.getTime())) {
        existingInvoice.creditDueDate = parsed;
        if (existingInvoice.creditTransactionId) {
          await CustomerCreditTransaction.findByIdAndUpdate(
            existingInvoice.creditTransactionId,
            { dueDate: parsed },
            { session }
          );
        }
      }
    }
    existingInvoice.updatedAt = new Date();
    if (user?._id) {
      existingInvoice.updatedBy = user._id;
      existingInvoice.updatedByName = user.name || null;
      existingInvoice.updatedByEmail = user.email || null;
    }

    // Re-redeem credit notes if update contains credit note portion
    const updatedPayments = Array.isArray(saleData.payments) ? saleData.payments : existingInvoice.payments;
    let updateCreditNotePortion = 0;
    let updateCreditNoteAllocations = [];
    if (Array.isArray(updatedPayments) && updatedPayments.length > 0) {
      for (const p of updatedPayments) {
        if (isCreditNotePayment(p.paymentType || p.mode)) {
          updateCreditNotePortion += Number(p.amount || 0);
          if (Array.isArray(p.creditNoteAllocations) && p.creditNoteAllocations.length > 0) {
            updateCreditNoteAllocations.push(...p.creditNoteAllocations);
          }
        }
      }
    } else if (isCreditNotePayment(saleData.paymentMethod || existingInvoice.paymentMethod)) {
      updateCreditNotePortion = Number(saleData.grandTotal !== undefined ? saleData.grandTotal : existingInvoice.grandTotal);
    }

    if (updateCreditNotePortion > 0) {
      const redemptionResult = await creditNoteService.redeemCreditNotesForInvoice(
        customer._id,
        updateCreditNotePortion,
        existingInvoice,
        {
          session,
          user,
          shiftId: existingInvoice.shiftId || null,
          creditNoteAllocations: updateCreditNoteAllocations,
        }
      );
      existingInvoice.creditNoteTotal = redemptionResult.totalRedeemed;
      existingInvoice.creditNoteAllocations = redemptionResult.redeemedNotes;
    } else {
      existingInvoice.creditNoteTotal = 0;
      existingInvoice.creditNoteAllocations = [];
    }

    existingInvoice.isSalesClearing = true;
    await existingInvoice.save({ session });

    // 6. Post new accounting & treasury entries
    await postSaleAccounting({
      invoice: existingInvoice,
      saleData,
      customer,
      resolvedBranchId,
      resolvedPaymentQrId,
      companyId,
      workspaceId,
      user,
      session,
    });

    await session.commitTransaction();
    session.endSession();

    return existingInvoice;
  } catch (error) {
    try {
      await session.abortTransaction();
    } catch (abortErr) {}
    session.endSession();
    throw error;
  }
};

const getCustomerSales = async (
  customerId,
  companyId,
  workspaceId,
  branchId = null,
  options = {}
) => {
  const { page = 1, limit = 10, memberId = null, includeFamily, search = "" } = options;

  const {
    customer,
    effectiveCompanyId,
    effectiveWorkspaceId,
    familyMembers,
    familyMemberMap,
    targetCustomerIds,
  } = await resolveCustomerHistoryScope({
    customerId,
    companyId,
    workspaceId,
    memberId,
    includeFamily,
    defaultIncludeFamily: true,
  });

  const resolvedBranchId = branchId || options.branchId || null;

  const result = await invoiceRepository.getInvoicesByCustomerId(
    targetCustomerIds,
    effectiveCompanyId,
    effectiveWorkspaceId,
    { branchId: resolvedBranchId, search },
    { page, limit }
  );

  // Auto-enrich any items missing expiry dates by querying Batches
  await enrichInvoiceItemsWithBatchExpiry(result.sales, effectiveWorkspaceId);

  const enrichedSales = (result.sales || []).map((inv) => {
    const custIdStr = (inv.customerId?._id || inv.customerId)?.toString();
    const memberInfo = familyMemberMap.get(custIdStr);

    const items = (inv.items || []).map((item) => ({
      id: item.id || item._id || item.productId,
      productId: item.productId || item._id,
      name: item.name || item.productName || item.workspaceProduct?.name || "Product",
      batch: item.batch || item.batchNo || "",
      batchNo: item.batchNo || item.batch || "",
      batchId: item.batchId || null,
      expiry: item.expiry || item.expiryDate || "—",
      expiryDate: item.expiryDate || item.expiry || "—",
      pack: item.pack || "PCS",
      rack: item.rack || "",
      qty: item.qty || 1,
      returnedQty: Number(item.returnedQty || 0),
      isReturned: Boolean(item.isReturned || (Number(item.returnedQty || 0) >= Number(item.qty || 1))),
      returnStatus: item.returnStatus || (Number(item.returnedQty || 0) >= Number(item.qty || 1) ? "FULL" : (Number(item.returnedQty || 0) > 0 ? "PARTIAL" : "NONE")),
      rate: Number(item.rate ?? item.price ?? item.rateC ?? item.mrp ?? 0),
      price: Number(item.price ?? item.rate ?? 0),
      mrp: Number(item.mrp ?? 0),
      disc: Number(item.disc ?? 0),
      gst: Number(item.gst ?? item.tax ?? 5),
      tax: Number(item.tax ?? item.gst ?? 5),
    }));

    return {
      _id: inv._id,
      invoiceNo: inv.invoiceNo,
      date: inv.date,
      createdAt: inv.createdAt || inv.date,
      billingMode: inv.billingMode,
      subtotal: inv.subtotal,
      discount: inv.discount,
      tax: inv.tax,
      grandTotal: inv.grandTotal,
      paymentMethod: inv.paymentMethod,
      payments: Array.isArray(inv.payments) ? inv.payments : [],
      status: inv.status,
      creditStatus: inv.creditStatus || "NA",
      creditPaidAmount: Number(inv.creditPaidAmount || 0),
      creditDueDate: inv.creditDueDate || null,
      returnInvoiceIds: inv.returnInvoiceIds || [],
      returnInvoices: inv.returnInvoices || [],
      returnStatus: inv.returnStatus || "NONE",
      isReturned: Boolean(inv.isReturned),
      isFullyReturned: Boolean(inv.isFullyReturned),
      totalReturnedAmount: Number(inv.totalReturnedAmount || 0),
      customerId: inv.customerId,
      branchId: inv.branchId?._id || inv.branchId || null,
      branchName: inv.branchId?.name || null,
      branchCode: inv.branchId?.branchCode || null,
      memberName: memberInfo?.name || inv.customerId?.name || "",
      memberRelation:
        memberInfo?.relation || (custIdStr === customer._id.toString() ? "Self" : "Customer"),
      memberGender: memberInfo?.gender || inv.customerId?.gender || null,
      isSelf: memberInfo?.isSelf ?? (custIdStr === customer._id.toString()),
      items,
    };
  });

  return {
    data: enrichedSales,
    familyMembers,
    selectedMemberId: memberId || null,
    meta: {
      total: result.total,
      page: result.page,
      limit: result.limit,
      totalSalesAmount: result.totalSalesAmount,
    },
  };
};

const getAllCustomerSales = async (companyId, workspaceId, filters = {}, pagination = {}) => {
  const result = await invoiceRepository.getAllInvoices(
    companyId,
    workspaceId,
    filters,
    pagination
  );

  // Auto-enrich any items missing expiry dates
  await enrichInvoiceItemsWithBatchExpiry(result.sales, workspaceId);

  return {
    data: result.sales,
    meta: {
      total: result.total,
      page: result.page,
      limit: result.limit,
    },
    summary: result.summary,
  };
};


const cancelCustomerSale = async (
  invoiceId,
  companyId,
  workspaceId,
  user,
  cancelReason = null,
  refundDenominations = null,
  customerChangeDenominations = null
) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const invoice = await SalesInvoice.findOne({ _id: invoiceId, companyId, workspaceId }).session(session);

    if (!invoice) {
      throw new ApiError(404, "Invoice not found");
    }

    if (invoice.status === "Cancelled") {
      throw new ApiError(400, "Invoice is already cancelled");
    }

    if (invoice.isInterCompany && invoice.inwardStatus === "ACCEPTED") {
      throw new ApiError(
        400,
        "Cannot cancel this inter-company sale bill. It has already been accepted as a purchase bill by the destination company. Please process a Purchase Return instead."
      );
    }

    // Calculate net cash portion paid on this bill
    let invoiceCashAmount = 0;
    const paymentsList = Array.isArray(invoice.payments) ? invoice.payments : [];
    if (paymentsList.length > 0) {
      for (const p of paymentsList) {
        const pType = String(p.paymentType || p.mode || "").toLowerCase();
        if (pType === "cash") {
          invoiceCashAmount += Number(p.amount || 0);
        }
      }
    } else if (String(invoice.paymentMethod || "").toLowerCase() === "cash") {
      invoiceCashAmount = Number(invoice.grandTotal || 0);
    }

    // Normalize refund denominations (cash dispensed from drawer to customer)
    const normalizedRefundDenoms = (Array.isArray(refundDenominations) ? refundDenominations : [])
      .map((d) => ({
        denomination: Number(d.denomination || d.val || d.note || 0),
        quantity: Number(d.quantity || d.count || d.qty || 0),
      }))
      .filter((d) => d.denomination > 0 && d.quantity > 0);

    // Normalize customer change denominations (change received from customer back into drawer)
    const normalizedCustomerChangeDenoms = (Array.isArray(customerChangeDenominations) ? customerChangeDenominations : [])
      .map((d) => ({
        denomination: Number(d.denomination || d.val || d.note || 0),
        quantity: Number(d.quantity || d.count || d.qty || 0),
      }))
      .filter((d) => d.denomination > 0 && d.quantity > 0);

    // If refund denominations provided for cash bill, validate net refund equality
    if (invoiceCashAmount > 0 && normalizedRefundDenoms.length > 0) {
      const refundTotal = normalizedRefundDenoms.reduce(
        (sum, d) => sum + d.denomination * d.quantity,
        0
      );
      const changeTotal = normalizedCustomerChangeDenoms.reduce(
        (sum, d) => sum + d.denomination * d.quantity,
        0
      );
      const netRefund = refundTotal - changeTotal;

      if (Math.abs(netRefund - invoiceCashAmount) > 0.01) {
        throw new ApiError(
          400,
          `Net refund (₹${netRefund.toFixed(2)}) must equal invoice cash amount (₹${invoiceCashAmount.toFixed(2)}). Dispensed from drawer: ₹${refundTotal.toFixed(2)}, Customer change: ₹${changeTotal.toFixed(2)}`
        );
      }
    }

    // Guardrail: Block cancellation if any sales return exists for this invoice (prevents double refund/stock restore!)
    if (
      invoice.isReturned === true ||
      (Array.isArray(invoice.returnInvoiceIds) && invoice.returnInvoiceIds.length > 0)
    ) {
      throw new ApiError(
        409,
        "Cannot cancel an invoice that already has sales returns processed against it."
      );
    }

    // Guardrail: Block cancellation of settled or partially settled credit invoices
    if (
      invoice.creditStatus === "SETTLED" ||
      invoice.creditStatus === "PARTIAL" ||
      Number(invoice.creditPaidAmount || 0) > 0
    ) {
      throw new ApiError(
        400,
        "Cannot cancel a partially or fully settled credit invoice. Please reverse all settlement receipts first."
      );
    }

    // Cancel linked CustomerCreditTransaction if pending and restore creditOutstanding
    if (invoice.creditTransactionId || invoice.creditStatus === "PENDING") {
      const pendingCredits = await CustomerCreditTransaction.find({
        invoiceId: invoice._id,
        status: "PENDING",
      }).session(session);
      const totalCreditToCancel = pendingCredits.reduce((s, c) => s + (Number(c.balanceDue) || 0), 0);
      await CustomerCreditTransaction.updateMany(
        { invoiceId: invoice._id, status: "PENDING" },
        { status: "CANCELLED" },
        { session }
      );
      if (invoice.customerId && totalCreditToCancel > 0) {
        await Customer.findByIdAndUpdate(
          invoice.customerId,
          { $inc: { creditOutstanding: -totalCreditToCancel } },
          { session }
        );
      }
    }

    // Revert any advance deduction for this invoice (company-scoped!)
    const advanceDeductions = await CustomerAdvanceTransaction.find({
      ...(companyId || invoice.companyId ? { companyId: companyId || invoice.companyId } : {}),
      referenceId: invoice._id,
      type: CUSTOMER_TRANSACTION_TYPE.ADVANCE_SETTLED,
      status: "ACTIVE",
    }).session(session);

    for (const adv of advanceDeductions) {
      adv.status = "REVERSED";
      await adv.save({ session });
      if (invoice.customerId) {
        await Customer.findByIdAndUpdate(
          invoice.customerId,
          { $inc: { advanceBalance: adv.amount } },
          { session }
        );
      }
    }

    // Revert any credit note redemption for this invoice to restore customer's credit note balance
    await creditNoteService.revertInvoiceCreditNotes(
      invoice._id,
      companyId || invoice.companyId,
      workspaceId || invoice.workspaceId,
      { session }
    );

    // Shift-gate check: Only allow cancellation if shift is open (or invoice has no shift assigned)
    const { Shift } = await import("../../../operations/shifts/shift.model.js");
    let shift = null;
    if (invoice.shiftId) {
      shift = await Shift.findById(invoice.shiftId).session(session);
      if (shift && shift.status !== "open") {
        throw new ApiError(403, "Cannot cancel an invoice after its shift is closed");
      }
      if (shift && !isShiftForTodayIST(shift)) {
        const err = new ApiError(
          409,
          "Cannot cancel an invoice after its shift expired at 12:00 AM IST."
        );
        err.code = "SHIFT_EXPIRED_MIDNIGHT";
        throw err;
      }
    }
    if (invoice.businessDayId) {
      const { BusinessDay } = await import("../../../operations/business-days/businessDay.model.js");
      const bd = await BusinessDay.findById(invoice.businessDayId).select("status").session(session);
      if (bd && bd.status !== "open") {
        const err = new ApiError(
          409,
          bd.status === "closing"
            ? "Cannot cancel an invoice while Business Day closing is in progress."
            : "Cannot cancel an invoice after its Business Day is closed."
        );
        err.code = bd.status === "closing" ? "BUSINESS_DAY_CLOSING_IN_PROGRESS" : "BUSINESS_DAY_CLOSED";
        throw err;
      }
    }
    if (!invoice.shiftId && invoice.branchId) {
      // If invoice has no shiftId, check if there is an active open shift at this branch and link it
      const openShift = await Shift.findOne({ branchId: invoice.branchId, status: "open" }).session(session);
      if (openShift && isShiftForTodayIST(openShift)) {
        invoice.shiftId = openShift._id;
        shift = openShift;
      }
    }

    // 1. Revert Inventory Qty for all items
    await revertInvoiceInventory(invoice.items, invoice.branchId, session);

    // 2. Clean up accounting entries (GSTR-1, Cash Transactions, Bank Transactions, JVs)
    await cleanInvoiceAccountingEntries(
      invoice._id,
      invoice.invoiceNo,
      companyId,
      user?._id || user?.id,
      session,
      normalizedRefundDenoms.length > 0 ? normalizedRefundDenoms : null,
      invoice.branchId,
      normalizedCustomerChangeDenoms.length > 0 ? normalizedCustomerChangeDenoms : null
    );

    // 6. Update invoice status & cancellation audit fields
    invoice.status = "Cancelled";
    if (invoice.isInterCompany && invoice.inwardStatus === "PENDING") {
      invoice.inwardStatus = "CANCELLED";
    }
    invoice.cancelledAt = new Date();
    invoice.cancelledBy = user?._id || user?.id || null;
    if (cancelReason) invoice.cancelReason = cancelReason;
    if (normalizedRefundDenoms.length > 0) {
      invoice.refundDenominations = normalizedRefundDenoms;
    }
    if (normalizedCustomerChangeDenoms.length > 0) {
      invoice.customerChangeDenominations = normalizedCustomerChangeDenoms;
    }
    await invoice.save({ session });

    await session.commitTransaction();
    return invoice;
  } catch (error) {
    await session.abortTransaction();
    throw error;
  } finally {
    session.endSession();
  }
};

const getNextInvoiceNumber = async (companyId, workspaceId, branchId, date = new Date()) => {
  const saleDateObj = parseISTTransactionDate(date);
  let earlyFyString = getISTFinancialYearCode(saleDateObj);

  const [activeBranches, periods] = await Promise.all([
    branchRepository.getCompanyBranches(companyId),
    financialPeriodRepository.getPeriods(workspaceId, companyId, { isCurrent: true, all: true }),
  ]);

  let resolvedBranchId = branchId || null;
  let targetBranch = null;

  if (Array.isArray(activeBranches) && activeBranches.length > 0) {
    if (resolvedBranchId) {
      targetBranch = activeBranches.find(
        (b) => b._id && b._id.toString() === resolvedBranchId.toString()
      ) || null;
    }
    if (!targetBranch) {
      targetBranch = activeBranches[0];
      resolvedBranchId = targetBranch._id;
    }
  }

  const branchInitials = getBranchInitials(targetBranch);

  let period = periods.periods && periods.periods[0];
  let fyString = earlyFyString;
  if (period && period.startDate && period.endDate) {
    const startYear = getISTParts(period.startDate).year;
    const endYear = getISTParts(period.endDate).year;
    fyString = `${startYear.toString().slice(-2)}${endYear.toString().slice(-2)}`;
  }

  const finalInvoicePrefix = `${branchInitials}-${fyString}-`;

  const lastInvoice = await invoiceRepository.getLatestInvoiceByPrefix(
    companyId,
    workspaceId,
    finalInvoicePrefix,
    resolvedBranchId
  );

  let sequenceNo = 1;
  if (lastInvoice && lastInvoice.invoiceNo && lastInvoice.invoiceNo.startsWith(finalInvoicePrefix)) {
    const parts = lastInvoice.invoiceNo.split('-');
    if (parts.length >= 3) {
      const lastSeq = parseInt(parts[parts.length - 1], 10);
      if (!isNaN(lastSeq)) {
        sequenceNo = lastSeq + 1;
      }
    }
  }

  let candidateSeq = sequenceNo;
  let nextInvoiceNo = `${finalInvoicePrefix}${candidateSeq.toString().padStart(4, '0')}`;
  let collision = await invoiceRepository.getInvoiceByInvoiceNo(companyId, workspaceId, nextInvoiceNo, resolvedBranchId);
  while (collision) {
    candidateSeq += 1;
    nextInvoiceNo = `${finalInvoicePrefix}${candidateSeq.toString().padStart(4, '0')}`;
    collision = await invoiceRepository.getInvoiceByInvoiceNo(companyId, workspaceId, nextInvoiceNo, resolvedBranchId);
  }

  return {
    nextInvoiceNo,
    nextInvoiceNumber: nextInvoiceNo,
    prefix: finalInvoicePrefix,
    sequenceNo: candidateSeq,
    branchId: resolvedBranchId,
    branchInitials,
    fyString,
  };
};

const getInvoiceById = async (invoiceId, companyId, workspaceId) => {
  const invoice = await invoiceRepository.getInvoiceById(invoiceId, companyId, workspaceId);
  if (!invoice) {
    throw new ApiError(404, "Invoice not found");
  }
  const [enriched] = await enrichInvoiceItemsWithBatchExpiry([invoice], workspaceId);
  return enriched;
};

export { cleanInvoiceAccountingEntries, postSaleAccounting };

export default {
  recordCustomerSale,
  updateCustomerSale,
  cancelCustomerSale,
  getCustomerSales,
  getAllCustomerSales,
  getNextInvoiceNumber,
  getInvoiceById,
  cleanInvoiceAccountingEntries,
  postSaleAccounting,
};


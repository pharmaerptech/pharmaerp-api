import mongoose from "mongoose";
import ApiError from "../../../../utils/ApiError.js";
import purchaseBillRepository from "../repositories/purchaseBill.repository.js";
import gstLedgerRepository from "../../../finance/gst-ledger/repositories/gstLedger.repository.js";
import financialPeriodRepository from "../../../finance/financial-periods/repositories/financialPeriod.repository.js";
import Batch from "../../products/models/batch.model.js";
import ProductFacility from "../../products/models/productFacility.model.js";
import Supplier from "../../../parties/suppliers/models/supplier.model.js";
import Customer from "../../../parties/customers/models/customer.model.js";
import Company from "../../../organization/companies/models/company.model.js";
import WorkspaceProduct from "../../products/models/workspaceProduct.model.js";
import branchRepository from "../../../organization/branches/repositories/branch.repository.js";
import ledgerService from "../../../finance/ledger/services/ledger.service.js";
import journalVoucherService from "../../../finance/journal-vouchers/services/journalVoucher.service.js";
import Account from "../../../finance/chart-of-accounts/models/account.model.js";
import { VOUCHER_TYPE } from "../../../finance/journal-vouchers/constants/voucherType.constant.js";
import { VOUCHER_STATUS } from "../../../finance/journal-vouchers/constants/voucherStatus.constant.js";
import SalesInvoice from "../../../sales/invoices/models/invoice.model.js";
import CreditNote from "../../../sales/credit-notes/models/creditNote.model.js";
import CustomerCreditTransaction from "../../../parties/customers/models/customerCreditTransaction.model.js";
import { CREDIT_NOTE_STATUS } from "../../../sales/credit-notes/constants/creditNote.constant.js";
import BranchCash from "../../../finance/treasury/cash-management/branch-cash/models/branchCash.model.js";
import branchCashRepository from "../../../finance/treasury/cash-management/branch-cash/repositories/branchCash.repository.js";
import cashTransactionRepository from "../../../finance/treasury/cash-management/cash-transactions/repositories/cashTransaction.repository.js";
import BankAccount from "../../../finance/treasury/bank-management/bank-accounts/models/bankAccount.model.js";
import CompanyCash from "../../../finance/treasury/cash-management/company-cash/models/companyCash.model.js";
import companyCashRepository from "../../../finance/treasury/cash-management/company-cash/repositories/companyCash.repository.js";
import companyCashTransactionRepository from "../../../finance/treasury/cash-management/company-cash/repositories/companyCashTransaction.repository.js";
import {
  COMPANY_CASH_LEDGER_ACTION,
  COMPANY_CASH_SOURCE_TYPE,
  COMPANY_CASH_TX_DIRECTION,
  COMPANY_CASH_TX_STATUS,
} from "../../../finance/treasury/cash-management/company-cash/constants/companyCash.constant.js";
import { validateDenominationArray } from "../../../finance/treasury/cash-management/branch-cash/utils/denomination.util.js";
import bankTransactionService from "../../../finance/treasury/bank-management/bank-transactions/services/bankTransaction.service.js";
import interCompanyService from "../../../inter-company/services/interCompany.service.js";
import inventoryAccountingService from "../../../finance/inventory-accounting/inventoryAccounting.service.js";
import { getISTFinancialYearCode, getISTParts } from "../../../../utils/istDate.js";
import SupplierSaleBill from "../../../../apps/supplier/sale-bills/models/supplierSaleBill.model.js";
import SupplierUser from "../../../../apps/supplier/auth/models/supplierUser.model.js";
import PurchaseBill from "../models/purchaseBill.model.js";
import requestPoolService from "./requestPool.service.js";

const resolveSupplierPaymentCashAccount = async (workspaceId, companyId, branchId = null) => {
  if (branchId) {
    const branchCash = await BranchCash.findOne({ workspaceId, companyId, branchId, isActive: true });
    if (branchCash?.ledgerAccountId) {
      const branchCashAccount = await Account.findOne({
        _id: branchCash.ledgerAccountId,
        workspaceId,
        companyId,
      });
      if (branchCashAccount) return branchCashAccount;
    }
  }

  return (
    (await Account.findOne({ workspaceId, companyId, accountCode: "CASH" })) ||
    (await Account.findOne({
      workspaceId,
      companyId,
      accountCategory: "CASH",
      accountCode: {
        $nin: [
          "SYS-COUNTER-CASH",
          "SYS-CASH-IN-TRANSIT",
          "SYS-COMPANY-CASH-TRANSIT",
        ],
      },
    }))
  );
};

const prepareAndDeductCompanyCashForPurchase = async ({
  workspaceId,
  companyId,
  userId,
  amount,
  denominations = [],
  sourceType,
  sourceId = null,
  referenceNumber = null,
  narration = "",
  journalVoucherId = null,
  branchId = null,
  paymentDate = null,
  isBusinessLevel = true,
  session = null,
}) => {
  if (!isBusinessLevel) {
    throw new ApiError(403, "Only Business HQ users can pay suppliers using Company Cash.");
  }

  const companyCash = await CompanyCash.findOne({
    workspaceId,
    companyId,
    isActive: true,
  }).session(session);
  if (!companyCash || !companyCash.ledgerAccountId) {
    throw new ApiError(
      400,
      "Company Cash is not initialized for this company. Initialize Company Cash first."
    );
  }

  const payAmt = roundCurrency(amount);
  const { denominations: cleanDenoms } = validateDenominationArray(denominations, {
    expectedAmount: payAmt,
    requireNonEmpty: true,
    label: "company cash denominations",
  });

  await companyCashRepository.subtractDenominations(companyId, cleanDenoms, userId, { session });

  const cctNo = await companyCashTransactionRepository.getNextTransactionNumber(
    companyId,
    workspaceId,
    { session }
  );
  const txDate = paymentDate ? new Date(paymentDate) : new Date();

  const cct = await companyCashTransactionRepository.createTransaction(
    {
      workspaceId,
      companyId,
      transactionNumber: cctNo,
      transactionDate: txDate,
      direction: COMPANY_CASH_TX_DIRECTION.DEBIT,
      sourceType,
      sourceId,
      branchId: branchId || null,
      amount: payAmt,
      denominations: cleanDenoms,
      referenceNumber: referenceNumber || null,
      narration: narration || "Supplier purchase payment from Company Cash",
      counterpartyAccountId: null,
      cashLedgerAccountId: companyCash.ledgerAccountId,
      journalVoucherId,
      status: COMPANY_CASH_TX_STATUS.POSTED,
      createdBy: userId,
    },
    { session }
  );

  await companyCashRepository.pushCashLedgerEntry(
    companyId,
    {
      action: COMPANY_CASH_LEDGER_ACTION.PURCHASE,
      amount: payAmt,
      note: narration || "Supplier purchase payment from Company Cash",
      referenceNumber: cct.transactionNumber,
      userId,
      date: txDate,
    },
    { session }
  );

  return { companyCash, companyCashTransaction: cct, denominations: cleanDenoms };
};

const roundCurrency = (val) => Math.round((Number(val) || 0) * 100) / 100;

const normalizePaymentMode = (mode) => {
  const upper = String(mode || "").trim().toUpperCase();
  if (upper === "CASH") return "CASH";
  if (upper === "UPI") return "UPI";
  if (["BANK", "CARD", "CHEQUE", "NEFT", "RTGS", "IMPS"].includes(upper)) return "BANK";
  if (upper === "SPLIT") return "SPLIT";
  return "CREDIT";
};

const normalizeCashDenominations = (denoms) => {
  if (!Array.isArray(denoms)) return [];
  const merged = new Map();
  for (const item of denoms) {
    const denomination = Number(item?.denomination ?? item?.val ?? item?.note);
    const quantity = Math.floor(Number(item?.quantity ?? item?.count ?? item?.qty ?? 0));
    if (!Number.isFinite(denomination) || denomination <= 0 || quantity <= 0) continue;
    merged.set(denomination, (merged.get(denomination) || 0) + quantity);
  }
  return Array.from(merged.entries())
    .sort((a, b) => b[0] - a[0])
    .map(([denomination, quantity]) => ({
      denomination,
      quantity,
      subtotal: roundCurrency(denomination * quantity),
    }));
};

const sumCashDenominations = (denoms) =>
  roundCurrency(
    normalizeCashDenominations(denoms).reduce(
      (sum, item) => sum + item.denomination * item.quantity,
      0
    )
  );

const extractInvoiceCashDenominations = (invoice) => {
  const cashPayments = Array.isArray(invoice?.payments)
    ? invoice.payments.filter(
        (p) => String(p?.paymentType || "").trim().toUpperCase() === "CASH"
      )
    : [];

  let cashDenoms = [];
  for (const p of cashPayments) {
    if (Array.isArray(p?.denominations) && p.denominations.length > 0) {
      cashDenoms = cashDenoms.concat(p.denominations);
    }
  }
  if (cashDenoms.length === 0 && Array.isArray(invoice?.denominations)) {
    cashDenoms = invoice.denominations;
  }

  let changeDenoms = [];
  for (const p of cashPayments) {
    if (Array.isArray(p?.returnedDenominations) && p.returnedDenominations.length > 0) {
      changeDenoms = changeDenoms.concat(p.returnedDenominations);
    }
  }
  if (changeDenoms.length === 0 && Array.isArray(invoice?.returnedDenominations)) {
    changeDenoms = invoice.returnedDenominations;
  }

  return {
    cashDenominations: normalizeCashDenominations(cashDenoms),
    changeDenominations: normalizeCashDenominations(changeDenoms),
  };
};

const extractInvoicePaymentBreakdown = (invoice) => {
  const grandTotal = Math.max(0, roundCurrency(invoice?.grandTotal || 0));
  const rawMethod = String(invoice?.paymentMethod || "").trim();
  const upperMethod = rawMethod.toUpperCase();
  const splits = { cash: 0, upi: 0, bank: 0, creditNote: 0 };

  if (Array.isArray(invoice?.payments)) {
    for (const p of invoice.payments) {
      const amt = Math.max(0, Number(p?.amount) || 0);
      if (amt <= 0) continue;
      const pType = String(p?.paymentType || "").trim().toUpperCase();
      if (pType === "CASH") splits.cash = roundCurrency(splits.cash + amt);
      else if (pType === "UPI") splits.upi = roundCurrency(splits.upi + amt);
      else if (["BANK", "CARD", "CHEQUE", "NEFT", "RTGS", "IMPS"].includes(pType)) {
        splits.bank = roundCurrency(splits.bank + amt);
      } else if (["CREDITNOTE", "CREDIT_NOTE", "CREDIT NOTE", "ADVANCE"].includes(pType)) {
        splits.creditNote = roundCurrency(splits.creditNote + amt);
      }
    }
  }

  const creditPaidAmount = Math.max(0, roundCurrency(invoice?.creditPaidAmount || 0));
  const creditNoteTotal = Math.max(0, roundCurrency(invoice?.creditNoteTotal || 0));
  const splitLegsSum = roundCurrency(splits.cash + splits.upi + splits.bank + splits.creditNote);

  let paidAmount = 0;
  let paymentMode = "CREDIT";

  if (upperMethod === "SPLIT" || splitLegsSum > 0) {
    paidAmount = Math.min(grandTotal, roundCurrency(splitLegsSum + creditPaidAmount));
    if (invoice?.creditStatus === "SETTLED" && paidAmount < grandTotal) {
      paidAmount = grandTotal;
    }
    const positiveModes = [
      splits.cash > 0 ? "CASH" : null,
      splits.upi > 0 ? "UPI" : null,
      splits.bank > 0 ? "BANK" : null,
    ].filter(Boolean);
    if (positiveModes.length > 1 || (upperMethod === "SPLIT" && paidAmount > 0)) {
      paymentMode = "SPLIT";
    } else if (positiveModes.length === 1) {
      paymentMode = positiveModes[0];
    } else if (creditPaidAmount > 0) {
      paymentMode = "CASH";
    }
  } else if (["CASH", "UPI", "BANK", "CARD", "CHEQUE", "NEFT", "RTGS", "IMPS"].includes(upperMethod)) {
    paymentMode = normalizePaymentMode(upperMethod);
    paidAmount = grandTotal;
    if (paymentMode === "CASH") splits.cash = grandTotal;
    else if (paymentMode === "UPI") splits.upi = grandTotal;
    else if (paymentMode === "BANK") splits.bank = grandTotal;
  } else {
    const creditSettled = roundCurrency(creditPaidAmount + creditNoteTotal);
    if (invoice?.creditStatus === "SETTLED" || (invoice?.status === "Paid" && upperMethod !== "CREDIT")) {
      paidAmount = grandTotal;
      paymentMode = "CASH";
      if (creditNoteTotal > 0) splits.creditNote = Math.min(grandTotal, creditNoteTotal);
      splits.cash = Math.max(0, roundCurrency(grandTotal - splits.creditNote));
    } else if (creditSettled > 0) {
      paidAmount = Math.min(grandTotal, creditSettled);
      paymentMode = "CASH";
      if (creditNoteTotal > 0) splits.creditNote = Math.min(paidAmount, creditNoteTotal);
      if (creditPaidAmount > 0) splits.cash = Math.min(creditPaidAmount, roundCurrency(paidAmount - splits.creditNote));
    }
  }

  let amountDue = Math.max(0, roundCurrency(grandTotal - paidAmount));
  let paymentStatus = "UNPAID";
  if (grandTotal > 0 && amountDue <= 0.01) {
    paidAmount = grandTotal;
    amountDue = 0;
    paymentStatus = "PAID";
  } else if (paidAmount > 0) {
    paymentStatus = "PARTIAL";
  }

  const { cashDenominations, changeDenominations } =
    extractInvoiceCashDenominations(invoice);

  return {
    paymentMethod: rawMethod || paymentMode,
    paymentMode,
    paymentStatus,
    paidAmount,
    amountDue,
    paymentSplits: splits,
    cashDenominations,
    changeDenominations,
  };
};

const normalizePurchasePaymentFields = ({
  grandTotal = 0,
  amountPaid = 0,
  amountDue,
  paymentMode,
  paymentStatus,
  paymentSplits,
} = {}) => {
  const total = Math.max(0, roundCurrency(grandTotal));
  const paid = Math.max(0, roundCurrency(amountPaid));
  const due =
    amountDue !== undefined
      ? Math.max(0, roundCurrency(amountDue))
      : Math.max(0, roundCurrency(total - paid));

  let resolvedMode = normalizePaymentMode(paymentMode);
  if (paid > 0 && resolvedMode === "CREDIT") {
    resolvedMode = "CASH";
  } else if (paid <= 0 && !paymentMode) {
    resolvedMode = "CREDIT";
  }

  let resolvedStatus = paymentStatus;
  if (!["UNPAID", "PARTIAL", "PAID"].includes(resolvedStatus)) {
    resolvedStatus = "UNPAID";
  }
  if (total > 0 && due <= 0.01 && paid > 0) {
    resolvedStatus = "PAID";
  } else if (paid > 0) {
    resolvedStatus = "PARTIAL";
  } else {
    resolvedStatus = "UNPAID";
  }

  const normalizedSplits = {
    cash: roundCurrency(paymentSplits?.cash || 0),
    upi: roundCurrency(paymentSplits?.upi || 0),
    bank: roundCurrency(paymentSplits?.bank || 0),
    creditNote: roundCurrency(paymentSplits?.creditNote || 0),
  };

  if (
    resolvedMode !== "SPLIT" &&
    paid > 0 &&
    normalizedSplits.cash + normalizedSplits.upi + normalizedSplits.bank + normalizedSplits.creditNote === 0
  ) {
    if (resolvedMode === "CASH") normalizedSplits.cash = paid;
    else if (resolvedMode === "UPI") normalizedSplits.upi = paid;
    else if (resolvedMode === "BANK") normalizedSplits.bank = paid;
  }

  return {
    amountPaid: paid,
    amountDue: due,
    paymentMode: resolvedMode,
    paymentStatus: resolvedStatus,
    paymentSplits: normalizedSplits,
  };
};

const formatExpiry = (val) => {
  if (!val) return "";
  let str = String(val).trim();
  if (/^\d{2}\/\d{2}$/.test(str)) return str;
  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    const mm = String(parsed.getMonth() + 1).padStart(2, "0");
    const yy = String(parsed.getFullYear()).slice(-2);
    return `${mm}/${yy}`;
  }
  const parts = str.split(/[\/\-]/);
  if (parts.length === 3) {
    const mm = parts[1].padStart(2, "0");
    const yy = parts[2].length === 4 ? parts[2].slice(-2) : parts[2];
    return `${mm}/${yy}`;
  } else if (parts.length === 2) {
    const mm = parts[0].padStart(2, "0");
    const yy = parts[1].length === 4 ? parts[1].slice(-2) : parts[1];
    return `${mm}/${yy}`;
  }
  return str;
};

const resolveOrProvisionItems = async (workspaceId, items, userId) => {
  if (!items || !Array.isArray(items)) return [];
  const resolved = [];

  for (const item of items) {
    let resolvedProductId = item.productId || null;
    let wsProd = null;

    if (resolvedProductId) {
      try {
        wsProd = await WorkspaceProduct.findOne({
          _id: resolvedProductId,
          workspaceId,
          isDeleted: false,
        });
      } catch {
        wsProd = null;
      }
      if (!wsProd) {
        resolvedProductId = null;
      }
    }

    if (!resolvedProductId && item.name && String(item.name).trim()) {
      const cleanName = String(item.name).trim();
      wsProd = await WorkspaceProduct.findOne({
        workspaceId,
        isDeleted: false,
        name: { $regex: new RegExp(`^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
      });

      if (!wsProd) {
        try {
          wsProd = await WorkspaceProduct.create({
            workspaceId,
            name: cleanName,
            productType: "medicine",
            pack: item.pack || "10's",
            hsn: item.hsn ? String(item.hsn) : "3004",
            hsnTaxpercent: item.gst !== undefined ? Number(item.gst) : 5,
            mrp: Number(item.mrp) || 0,
            pts: Number(item.rate) || 0,
            ptr: Number(item.rateB || item.rate) || 0,
            rateA: Number(item.rateA || item.rate) || 0,
            rateB: Number(item.rateB || item.rate) || 0,
            rateC: Number(item.rateC || item.rate) || 0,
            rateCPercentage: Number(item.cRatePct) || 0,
            finalRateA: Number(item.rateA || item.rate) || 0,
            finalRateB: Number(item.rateB || item.rate) || 0,
            finalRateC: Number(item.rateC || item.rate) || 0,
            source: "workspace",
            status: "active",
            createdBy: userId,
          });
        } catch (createErr) {
          wsProd = await WorkspaceProduct.findOne({
            workspaceId,
            isDeleted: false,
            name: cleanName,
          });
        }
      }
      if (wsProd) {
        resolvedProductId = wsProd._id;
      }
    }

    const inputCRatePct = Number(item.cRatePct) || 0;
    const resolvedCRatePct =
      inputCRatePct > 0
        ? inputCRatePct
        : Number(wsProd?.rateCPercentage || 0);

    resolved.push({
      ...item,
      hsn: item.hsn ? String(item.hsn).trim() : "3004",
      productId: resolvedProductId,
      cRatePct: resolvedCRatePct,
    });
  }

  return resolved;
};

const createPurchaseBill = async (workspaceId, companyId, userId, payload) => {
  const {
    supplierId,
    branchId,
    purchaseBillNo,
    invoiceDate,
    rateBasis,
    items,
    extraDiscountPct,
    extraDiscountAmt,
    grossTotal,
    schemeDiscount,
    tradeDiscount,
    taxableSubtotal,
    taxableAfterExtraDisc,
    totalGst,
    grandTotal,
    amountPaid = 0,
    amountDue,
    paymentMode,
    paymentStatus,
    paymentSplits,
    cashDenominations,
    changeDenominations,
    gstSlabs,
    supplierInvoiceNo,
  } = payload;

  if (!items || items.length === 0) {
    throw new ApiError(400, "Purchase bill must have at least one item");
  }

  if (!supplierId) {
    throw new ApiError(400, "Supplier is required");
  }

  let resolvedBranchId = branchId || null;
  let branchCode = "BR01";
  if (!resolvedBranchId) {
    try {
      const activeBranches = await branchRepository.getCompanyBranches(companyId);
      if (Array.isArray(activeBranches) && activeBranches.length > 0) {
        resolvedBranchId = activeBranches[0]._id;
        branchCode = activeBranches[0].branchCode || branchCode;
      }
    } catch (bErr) { }
  } else {
    try {
      const branchDoc = await branchRepository.findBranchById(resolvedBranchId);
      if (branchDoc && branchDoc.branchCode) {
        branchCode = branchDoc.branchCode;
      }
    } catch (bErr) { }
  }

  // Determine financial period based on invoice date
  let period = await financialPeriodRepository.findPeriodByDate(companyId, workspaceId, invoiceDate ? new Date(invoiceDate) : new Date());
  if (!period) {
    // Fallback: get the current open financial period
    const periods = await financialPeriodRepository.getPeriods(workspaceId, companyId, { isCurrent: true, all: true });
    period = periods.periods && periods.periods[0];
  }
  const financialPeriodId = period ? period._id : null;

  // Calculate Financial Year string (strictly IST)
  let fyString;
  if (period && period.startDate && period.endDate) {
    const startYear = getISTParts(period.startDate).year;
    const endYear = getISTParts(period.endDate).year;
    fyString = `${startYear.toString().slice(-2)}${endYear.toString().slice(-2)}`;
  } else {
    fyString = getISTFinancialYearCode(invoiceDate ? new Date(invoiceDate) : new Date());
  }

  let sequenceNo = 1;
  const numericBranchCode = branchCode.replace(/^BR/i, '');
  const invoicePrefix = `PB${numericBranchCode}-${fyString}-`;

  try {
    const lastInvoice = await purchaseBillRepository.getLatestBillByPrefix(
      companyId,
      workspaceId,
      invoicePrefix
    );
    if (lastInvoice && lastInvoice.purchaseBillNo) {
      const parts = lastInvoice.purchaseBillNo.split('-');
      if (parts.length >= 3) {
        const lastSeq = parseInt(parts[2], 10);
        if (!isNaN(lastSeq)) {
          sequenceNo = lastSeq + 1;
        }
      }
    }
  } catch (err) {
    console.error("Error generating purchase bill sequence:", err);
  }

  const generatedBillNo = purchaseBillNo || `${invoicePrefix}${sequenceNo.toString().padStart(4, '0')}`;

  const resolvedItems = await resolveOrProvisionItems(workspaceId, items, userId);

  const bill = await purchaseBillRepository.createPurchaseBill({
    workspaceId,
    companyId,
    branchId: resolvedBranchId,
    supplierId,
    purchaseBillNo: generatedBillNo,
    supplierInvoiceNo: supplierInvoiceNo || "",
    invoiceDate: invoiceDate || "",
    financialPeriodId,
    rateBasis: rateBasis || "PTS",
    items: resolvedItems,
    extraDiscountPct: extraDiscountPct || 0,
    extraDiscountAmt: extraDiscountAmt || 0,
    grossTotal: grossTotal || 0,
    schemeDiscount: schemeDiscount || 0,
    tradeDiscount: tradeDiscount || 0,
    taxableSubtotal: taxableSubtotal || 0,
    taxableAfterExtraDisc: taxableAfterExtraDisc || 0,
    totalGst: totalGst || 0,
    grandTotal: grandTotal || 0,
    ...normalizePurchasePaymentFields({
      grandTotal,
      amountPaid,
      amountDue,
      paymentMode,
      paymentStatus,
      paymentSplits,
    }),
    cashDenominations: normalizeCashDenominations(cashDenominations),
    changeDenominations: normalizeCashDenominations(changeDenominations),
    status: payload.status || "CONFIRMED",
    createdBy: userId,
    isInterCompany: Boolean(payload.isInterCompany || payload.originSaleInvoiceId),
    originSaleInvoiceId: payload.originSaleInvoiceId || null,
    originCompanyId: payload.originCompanyId || null,
  });

  try {
    await markOriginConsignmentAccepted({
      companyId,
      userId,
      bill,
      originSaleInvoiceId: payload.originSaleInvoiceId,
    });
  } catch (invErr) {
    console.error("Error updating origin consignment inward status:", invErr);
  }

  return bill;
};

/**
 * Mark a linked SalesInvoice or SupplierSaleBill as ACCEPTED once a PurchaseBill is saved for it.
 */
const markOriginConsignmentAccepted = async ({ companyId, userId, bill, originSaleInvoiceId }) => {
  if (!bill?._id || !companyId) return;
  const companyObjId = new mongoose.Types.ObjectId(companyId);
  const acceptedAt = new Date();
  const acceptedByObjId =
    userId && mongoose.Types.ObjectId.isValid(userId)
      ? new mongoose.Types.ObjectId(userId)
      : null;

  if (originSaleInvoiceId && mongoose.Types.ObjectId.isValid(originSaleInvoiceId)) {
    await SalesInvoice.updateOne(
      {
        _id: originSaleInvoiceId,
        destinationCompanyId: companyObjId,
        inwardStatus: { $in: ["PENDING", "NONE", null] },
      },
      {
        $set: {
          inwardStatus: "ACCEPTED",
          inwardPurchaseBillId: bill._id,
          inwardPurchaseBillNo: bill.purchaseBillNo,
          inwardAcceptedAt: acceptedAt,
          inwardAcceptedBy: userId || null,
        },
      }
    );
  }

  const supUpdateFields = {
    inwardStatus: "ACCEPTED",
    linkedPurchaseBillId: bill._id,
    linkedPurchaseBillNo: bill.purchaseBillNo,
    inwardAcceptedAt: acceptedAt,
    inwardAcceptedBy: acceptedByObjId,
  };

  let supMatched = 0;
  if (originSaleInvoiceId && mongoose.Types.ObjectId.isValid(originSaleInvoiceId)) {
    const supRes = await SupplierSaleBill.updateOne(
      {
        _id: originSaleInvoiceId,
        buyerCompanyId: companyObjId,
        status: "DISPATCHED",
        inwardStatus: { $in: ["PENDING", "NONE", null] },
      },
      { $set: supUpdateFields }
    );
    supMatched = supRes?.matchedCount || 0;
  }

  if (
    supMatched === 0 &&
    bill.supplierId &&
    bill.supplierInvoiceNo &&
    String(bill.supplierInvoiceNo).trim()
  ) {
    await SupplierSaleBill.updateOne(
      {
        buyerCompanyId: companyObjId,
        supplierId: bill.supplierId,
        billNo: String(bill.supplierInvoiceNo).trim(),
        status: "DISPATCHED",
        inwardStatus: { $in: ["PENDING", "NONE", null] },
      },
      { $set: supUpdateFields }
    );
  }
};

const updatePurchaseBill = async (billId, workspaceId, companyId, userId, payload) => {
  const existingBill = await purchaseBillRepository.findPurchaseBillByIdAndWorkspace(
    billId,
    workspaceId,
    companyId
  );

  if (!existingBill) {
    throw new ApiError(404, "Purchase bill not found");
  }

  const {
    supplierId,
    branchId,
    purchaseBillNo,
    invoiceDate,
    rateBasis,
    items,
    extraDiscountPct,
    extraDiscountAmt,
    grossTotal,
    schemeDiscount,
    tradeDiscount,
    taxableSubtotal,
    taxableAfterExtraDisc,
    totalGst,
    grandTotal,
    amountPaid = 0,
    amountDue,
    paymentMode,
    paymentStatus,
    paymentSplits,
    cashDenominations,
    changeDenominations,
    gstSlabs,
    supplierInvoiceNo,
  } = payload;

  if (!items || items.length === 0) {
    throw new ApiError(400, "Purchase bill must have at least one item");
  }

  if (!supplierId) {
    throw new ApiError(400, "Supplier is required");
  }

  // Determine financial period based on (updated) invoice date
  let period = await financialPeriodRepository.findPeriodByDate(companyId, workspaceId, invoiceDate ? new Date(invoiceDate) : new Date());
  if (!period) {
    const periods = await financialPeriodRepository.getPeriods(workspaceId, companyId, { isCurrent: true, all: true });
    period = periods.periods && periods.periods[0];
  }
  const financialPeriodId = period ? period._id : null;
  const resolvedItems = await resolveOrProvisionItems(workspaceId, items, userId);
  const updatedBill = await purchaseBillRepository.updatePurchaseBill(
    billId,
    workspaceId,
    companyId,
    {
      branchId: branchId || null,
      supplierId,
      purchaseBillNo: purchaseBillNo || existingBill.purchaseBillNo,
      supplierInvoiceNo: supplierInvoiceNo !== undefined ? supplierInvoiceNo : existingBill.supplierInvoiceNo,
      invoiceDate: invoiceDate || "",
      financialPeriodId,
      rateBasis: rateBasis || "PTS",
      items: resolvedItems,
      extraDiscountPct: extraDiscountPct || 0,
      extraDiscountAmt: extraDiscountAmt || 0,
      grossTotal: grossTotal || 0,
      schemeDiscount: schemeDiscount || 0,
      tradeDiscount: tradeDiscount || 0,
      taxableSubtotal: taxableSubtotal || 0,
      taxableAfterExtraDisc: taxableAfterExtraDisc || 0,
      totalGst: totalGst || 0,
      grandTotal: grandTotal || 0,
      ...normalizePurchasePaymentFields({
        grandTotal,
        amountPaid,
        amountDue,
        paymentMode,
        paymentStatus,
        paymentSplits,
      }),
      ...(cashDenominations !== undefined
        ? { cashDenominations: normalizeCashDenominations(cashDenominations) }
        : {}),
      ...(changeDenominations !== undefined
        ? { changeDenominations: normalizeCashDenominations(changeDenominations) }
        : {}),
      gstSlabs: gstSlabs || [],
    }
  );

  try {
    await markOriginConsignmentAccepted({
      companyId,
      userId,
      bill: updatedBill || existingBill,
      originSaleInvoiceId: payload.originSaleInvoiceId || existingBill.originSaleInvoiceId,
    });
  } catch (invErr) {
    console.error("Error updating origin consignment inward status on update:", invErr);
  }

  return updatedBill;
};

const getPurchaseBills = async (workspaceId, companyId, query = {}) => {
  const { page, limit, sort, ...filters } = query;
  return purchaseBillRepository.getPurchaseBills(
    workspaceId,
    companyId,
    filters,
    { page, limit, sort }
  );
};

const getPurchaseBillById = async (billId, companyId, workspaceId) => {
  const bill = await purchaseBillRepository.findPurchaseBillByIdAndWorkspace(
    billId,
    workspaceId,
    companyId
  );

  if (!bill) {
    throw new ApiError(404, "Purchase bill not found");
  }

  return bill;
};

const ingestPurchaseBill = async (billId, workspaceId, companyId, branchId, userId) => {
  const bill = await purchaseBillRepository.findPurchaseBillByIdAndWorkspace(
    billId,
    workspaceId,
    companyId
  );

  if (!bill) {
    throw new ApiError(404, "Purchase bill not found");
  }

  if (bill.status === "RECEIVED") {
    throw new ApiError(400, "Purchase bill has already been ingested (RECEIVED).");
  }

  // Determine effective target branch:
  // 1. Priority to bill.branchId if recorded on the purchase bill
  // 2. Caller/header branchId
  // 3. Fallback to first company active branch if neither was specified
  let effectiveBranchId = bill.branchId || branchId || null;
  if (!effectiveBranchId) {
    try {
      const activeBranches = await branchRepository.getCompanyBranches(companyId);
      if (Array.isArray(activeBranches) && activeBranches.length > 0) {
        effectiveBranchId = activeBranches[0]._id;
      }
    } catch (bErr) { }
  }

  // Ensure bill has branchId persisted if missing
  if (effectiveBranchId && !bill.branchId) {
    bill.branchId = effectiveBranchId;
    await bill.save();
  }

  // Iterate over all items in the purchase bill
  for (const item of bill.items) {
    if (!item.productId && item.name && String(item.name).trim()) {
      const cleanName = String(item.name).trim();
      let wsProd = await WorkspaceProduct.findOne({
        workspaceId,
        isDeleted: false,
        name: { $regex: new RegExp(`^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
      });
      if (!wsProd) {
        try {
          wsProd = await WorkspaceProduct.create({
            workspaceId,
            name: cleanName,
            productType: "medicine",
            pack: item.pack || "10's",
            hsn: item.hsn ? String(item.hsn) : "3004",
            hsnTaxpercent: item.gst !== undefined ? Number(item.gst) : 5,
            mrp: Number(item.mrp) || 0,
            pts: Number(item.rate) || 0,
            ptr: Number(item.rateB || item.rate) || 0,
            rateA: Number(item.rateA || item.rate) || 0,
            rateB: Number(item.rateB || item.rate) || 0,
            rateC: Number(item.rateC || item.rate) || 0,
            source: "workspace",
            status: "active",
            createdBy: bill.createdBy,
          });
        } catch (e) {
          wsProd = await WorkspaceProduct.findOne({ workspaceId, isDeleted: false, name: cleanName });
        }
      }
      if (wsProd) {
        item.productId = wsProd._id;
        await bill.save();
      }
    }

    if (!item.productId) continue;

    const totalIngestQty = (Number(item.qty) || 0) + (Number(item.freeQty) || 0);
    if (totalIngestQty <= 0) continue;

    const formattedExpiry = formatExpiry(item.expiry);

    // Calculate effective scheme percentage:
    // 1. item.saleScheme (explicit sale scheme override if > 0)
    // 2. item.schPct (direct scheme percentage entered on purchase bill)
    // 3. item.schemeDiscountPercent / item.scheme
    // 4. calculated from freeQty: (freeQty / (qty + freeQty)) * 100
    const calculatedFreeScheme = (Number(item.qty) > 0 && Number(item.freeQty) > 0)
      ? Number(((Number(item.freeQty) / (Number(item.qty) + Number(item.freeQty))) * 100).toFixed(2))
      : 0;

    const effectiveScheme = Number(
      (Number(item.saleScheme) > 0 ? Number(item.saleScheme) : 0) ||
      Number(item.schPct) ||
      Number(item.schemeDiscountPercent) ||
      Number(item.scheme) ||
      calculatedFreeScheme ||
      0
    );

    // 1. Update or Create Batch strictly scoped to effectiveBranchId
    const batchFilter = {
      workspaceId,
      product: item.productId,
      batchNo: item.batch,
      expiryDate: formattedExpiry,
    };
    if (effectiveBranchId) {
      batchFilter.branch_id = effectiveBranchId;
    }

    let batch = await Batch.findOne(batchFilter);
    const incomingUnitCost = inventoryAccountingService.computePurchaseItemUnitCost(item, bill);

    if (batch) {
      const previousQty = Math.max(0, Number(batch.batchQty || 0));
      const previousUnitCost = Number(batch.unitCost || batch.rate || batch.pts || 0);
      batch.unitCost = inventoryAccountingService.computeWeightedAverageUnitCost(
        previousQty,
        previousUnitCost,
        totalIngestQty,
        incomingUnitCost
      );
      batch.batchQty += totalIngestQty;
      // Update rates from the latest purchase bill
      batch.mrp = item.mrp || batch.mrp;
      batch.rate = item.rate || batch.rate;
      batch.rateA = item.rateA || batch.rateA;
      batch.rateB = item.rateB || batch.rateB;
      batch.rateC = item.rateC || batch.rateC;
      batch.finalRateA = item.finalRateA || batch.finalRateA;
      batch.finalRateB = item.finalRateB || batch.finalRateB;
      batch.finalRateC = item.finalRateC || batch.finalRateC;
      batch.schemeDiscountPercent = effectiveScheme > 0 ? effectiveScheme : batch.schemeDiscountPercent;
      batch.purchaseBillId = bill._id;
      await batch.save();
    } else {
      batch = await Batch.create({
        workspaceId,
        branch_id: effectiveBranchId || null,
        product: item.productId,
        batchNo: item.batch,
        expiryDate: formattedExpiry,
        batchQty: totalIngestQty,
        mrp: item.mrp || 0,
        rate: item.rate || 0,
        unitCost: incomingUnitCost,
        rateA: item.rateA || 0,
        rateB: item.rateB || 0,
        rateC: item.rateC || 0,
        finalRateA: item.finalRateA || 0,
        finalRateB: item.finalRateB || 0,
        finalRateC: item.finalRateC || 0,
        schemeDiscountPercent: effectiveScheme,
        purchaseBillId: bill._id,
      });
    }

    // 2. Update or Create ProductFacility strictly scoped to effectiveBranchId
    if (effectiveBranchId) {
      let facility = await ProductFacility.findOne({
        workspaceId,
        facility_id: effectiveBranchId,
        product_id: item.productId,
      });

      if (facility) {
        facility.total_qty_available += totalIngestQty;
        facility.qoh += totalIngestQty;
        facility.atp += totalIngestQty;
        await facility.save();
      } else {
        facility = await ProductFacility.create({
          workspaceId,
          facility_id: effectiveBranchId,
          product_id: item.productId,
          total_qty_available: totalIngestQty,
          qoh: totalIngestQty,
          atp: totalIngestQty,
        });
      }
    }

    // 3. Update Workspace Product with latest rates
    const productUpdate = {};
    if (item.mrp !== undefined) productUpdate.mrp = item.mrp;
    if (item.finalRateA !== undefined) {
      productUpdate.rateA = item.finalRateA;
      productUpdate.finalRateA = item.finalRateA;
      productUpdate.pts = item.finalRateA;
    }
    if (item.finalRateB !== undefined) {
      productUpdate.rateB = item.finalRateB;
      productUpdate.finalRateB = item.finalRateB;
      productUpdate.ptr = item.finalRateB;
    }
    if (item.rateC !== undefined) {
      productUpdate.rateC = item.rateC;
    }
    if (item.cRatePct !== undefined && Number(item.cRatePct) > 0) {
      productUpdate.rateCPercentage = item.cRatePct;
    }
    if (item.finalRateC !== undefined) productUpdate.finalRateC = item.finalRateC;
    if (item.hsn) productUpdate.hsn = item.hsn;
    if (item.gst !== undefined) productUpdate.hsnTaxpercent = item.gst;

    if (Object.keys(productUpdate).length > 0) {
      await WorkspaceProduct.updateOne(
        { _id: item.productId, workspaceId },
        { $set: productUpdate }
      );
    }
  }

  // 3. Mark the Purchase Bill as RECEIVED
  const updatedBill = await purchaseBillRepository.updatePurchaseBill(
    billId,
    workspaceId,
    companyId,
    { status: "RECEIVED" }
  );

  // 4. Create Journal Voucher for Purchase
  console.log("Creating journal voucher for purchase...");
  try {
    const supplier = await Supplier.findById(bill.supplierId);
    const { inventoryAccount, cogsAccount, taxAccount } =
      await inventoryAccountingService.resolveInventoryAccounts(workspaceId, companyId, userId);
    const stockAccount = inventoryAccount || cogsAccount;

    if (supplier && supplier.ledgerAccountId && stockAccount) {
      const lines = [];
      const stockAmount = bill.taxableAfterExtraDisc > 0 ? bill.taxableAfterExtraDisc : bill.taxableSubtotal;
      
      lines.push({
        accountId: stockAccount._id.toString(),
        debit: stockAmount,
        credit: 0,
        narration: `Medicine Stock Purchase against bill ${bill.purchaseBillNo}`,
      });

      if (taxAccount && bill.totalGst > 0) {
        lines.push({
          accountId: taxAccount._id.toString(),
          debit: bill.totalGst,
          credit: 0,
          narration: `Input GST for bill ${bill.purchaseBillNo}`,
        });
      }

      const supplierDueAmount =
        bill.amountDue !== undefined
          ? Math.max(0, Number(bill.amountDue))
          : Math.max(0, Number(bill.grandTotal || 0) - Number(bill.amountPaid || 0));

      const paymentLegs = [];
      if (bill.amountPaid && bill.amountPaid > 0) {
        const splits = bill.paymentSplits || {};
        if (bill.paymentMode === "SPLIT") {
          if (Number(splits.cash) > 0) paymentLegs.push({ mode: "CASH", amount: Number(splits.cash) });
          if (Number(splits.companyCash) > 0) {
            paymentLegs.push({ mode: "COMPANY_CASH", amount: Number(splits.companyCash) });
          }
          if (Number(splits.upi) > 0) paymentLegs.push({ mode: "UPI", amount: Number(splits.upi) });
          if (Number(splits.bank) > 0) paymentLegs.push({ mode: "BANK", amount: Number(splits.bank) });
          const allocated = paymentLegs.reduce((sum, l) => sum + l.amount, 0) + Number(splits.creditNote || 0);
          const remainder = roundCurrency(Number(bill.amountPaid) - allocated);
          if (remainder > 0.01) {
            paymentLegs.push({ mode: "CASH", amount: remainder });
          }
        } else {
          paymentLegs.push({
            mode: bill.paymentMode || "CASH",
            amount: Number(bill.amountPaid),
          });
        }
      }

      let treasurySettledAmount = 0;
      const fallbackPaymentLegs = [];
      const paymentVoucherDate = bill.invoiceDate
        ? new Date(bill.invoiceDate)
        : (bill.createdAt || new Date());

      for (const leg of paymentLegs) {
        const modeUpper = String(leg.mode || "CASH").toUpperCase();
        let handledByTreasury = false;

        if (modeUpper === "COMPANY_CASH") {
          const ccSession = await mongoose.startSession();
          ccSession.startTransaction();
          try {
            const companyCash = await CompanyCash.findOne({
              workspaceId,
              companyId,
              isActive: true,
            }).session(ccSession);
            if (!companyCash || !companyCash.ledgerAccountId) {
              throw new ApiError(
                400,
                "Company Cash is not initialized for this company. Initialize Company Cash first."
              );
            }
            const ccDenoms = normalizeCashDenominations(bill.cashDenominations);
            const ccDenomsSum = sumCashDenominations(ccDenoms);
            const effectiveDenoms =
              ccDenoms.length > 0 && Math.abs(ccDenomsSum - leg.amount) < 0.01
                ? ccDenoms
                : branchCashRepository.decomposeCashAmount(leg.amount);

            const cashJv = await journalVoucherService.createJournalVoucher(
              workspaceId,
              companyId,
              userId,
              {
                lines: [
                  {
                    accountId: supplier.ledgerAccountId.toString(),
                    debit: leg.amount,
                    credit: 0,
                    narration: `Company Cash payment for bill ${bill.purchaseBillNo}`,
                  },
                  {
                    accountId: companyCash.ledgerAccountId.toString(),
                    debit: 0,
                    credit: leg.amount,
                    narration: `Company Cash paid for bill ${bill.purchaseBillNo}`,
                  },
                ],
                voucherDate: paymentVoucherDate,
                voucherType: VOUCHER_TYPE.PAYMENT,
                referenceNumber: bill.purchaseBillNo,
                narration: `Company Cash payment for Purchase Bill ${bill.purchaseBillNo}`,
                status: VOUCHER_STATUS.POSTED,
              },
              { session: ccSession }
            );

            await prepareAndDeductCompanyCashForPurchase({
              workspaceId,
              companyId,
              userId,
              amount: leg.amount,
              denominations: effectiveDenoms,
              sourceType: COMPANY_CASH_SOURCE_TYPE.PURCHASE_BILL,
              sourceId: bill._id,
              referenceNumber: bill.purchaseBillNo,
              narration: `Company Cash paid for Purchase Bill ${bill.purchaseBillNo}`,
              journalVoucherId: cashJv?._id || null,
              branchId: effectiveBranchId || null,
              paymentDate: paymentVoucherDate,
              isBusinessLevel: true,
              session: ccSession,
            });

            await ccSession.commitTransaction();
            handledByTreasury = true;
            treasurySettledAmount = roundCurrency(treasurySettledAmount + leg.amount);
          } catch (ccErr) {
            if (typeof ccSession.inTransaction === "function" ? ccSession.inTransaction() : true) {
              await ccSession.abortTransaction();
            }
            throw ccErr;
          } finally {
            await ccSession.endSession();
          }
        } else if (modeUpper === "CASH") {
          try {
            // Strictly scope to the bill's branch (never silently deduct cash from an unrelated branch!)
            const branchCash = effectiveBranchId
              ? await BranchCash.findOne({ workspaceId, companyId, branchId: effectiveBranchId, isActive: true })
              : await BranchCash.findOne({ workspaceId, companyId, isActive: true });

            if (branchCash && branchCash.ledgerAccountId) {
              let paidDenomsToCut = normalizeCashDenominations(bill.cashDenominations);
              let changeDenomsToAdd = normalizeCashDenominations(bill.changeDenominations);

              if (paidDenomsToCut.length === 0 && bill.originSaleInvoiceId) {
                try {
                  const originInvoice = await SalesInvoice.findById(bill.originSaleInvoiceId)
                    .select("payments denominations returnedDenominations")
                    .lean();
                  if (originInvoice) {
                    const extracted = extractInvoiceCashDenominations(originInvoice);
                    paidDenomsToCut = extracted.cashDenominations;
                    changeDenomsToAdd = extracted.changeDenominations;
                  }
                } catch (denomLookupErr) {
                  console.warn("[Purchase Ingest] Sale invoice denomination lookup skipped:", denomLookupErr?.message);
                }
              }

              const paidDenomTotal = sumCashDenominations(paidDenomsToCut);
              const changeDenomTotal = sumCashDenominations(changeDenomsToAdd);
              const netDenomTotal = roundCurrency(paidDenomTotal - changeDenomTotal);
              const hasExactSaleDenoms =
                paidDenomsToCut.length > 0 && Math.abs(netDenomTotal - leg.amount) < 0.01;

              if (!hasExactSaleDenoms) {
                paidDenomsToCut = branchCashRepository.decomposeCashAmount(leg.amount);
                changeDenomsToAdd = [];
              }

              await branchCashRepository.deductRunningCash(
                branchCash.branchId,
                companyId,
                leg.amount,
                paidDenomsToCut,
                changeDenomsToAdd,
                userId
              );

              // Post direct BCASH payment JV AND explicitly mark CashTransaction DIRECT
              // (fixes Bug C1 double-sweep in consolidateBusinessDayCash!)
              const cashJv = await journalVoucherService.createJournalVoucher(workspaceId, companyId, userId, {
                lines: [
                  {
                    accountId: supplier.ledgerAccountId.toString(),
                    debit: leg.amount,
                    credit: 0,
                    narration: `Cash payment for bill ${bill.purchaseBillNo}`,
                  },
                  {
                    accountId: branchCash.ledgerAccountId.toString(),
                    debit: 0,
                    credit: leg.amount,
                    narration: `Cash paid for bill ${bill.purchaseBillNo}`,
                  },
                ],
                voucherDate: paymentVoucherDate,
                voucherType: VOUCHER_TYPE.PAYMENT,
                referenceNumber: bill.purchaseBillNo,
                narration: `Cash payment for Purchase Bill ${bill.purchaseBillNo}`,
                status: VOUCHER_STATUS.POSTED,
              });

              try {
                const { default: sequenceCounterService } = await import(
                  "../../../finance/shared/sequenceCounter.service.js"
                );
                const { CASH_SETTLEMENT_STATUS, CASH_SOURCE_TYPE } = await import(
                  "../../../finance/treasury/cash-management/cash-transactions/constants/cashTransaction.constant.js"
                );
                const cashOutAmount = hasExactSaleDenoms ? paidDenomTotal : leg.amount;
                const txNumber = await sequenceCounterService.generateFormattedNumber(companyId, "CT", "CT");
                await cashTransactionRepository.createCashTransaction({
                  workspaceId,
                  companyId,
                  transactionNumber: txNumber,
                  transactionDate: paymentVoucherDate,
                  branchId: branchCash.branchId,
                  cashPartition: "running",
                  sourceType: CASH_SOURCE_TYPE.PURCHASE_BILL,
                  sourceId: bill._id,
                  transactionType: "CASH_OUT",
                  direction: "DEBIT",
                  amount: cashOutAmount,
                  referenceNumber: bill.purchaseBillNo,
                  narration: `Cash paid for Purchase Bill ${bill.purchaseBillNo}`,
                  counterpartyAccountId: supplier.ledgerAccountId,
                  cashLedgerAccountId: branchCash.ledgerAccountId,
                  settlementStatus: CASH_SETTLEMENT_STATUS.DIRECT,
                  journalVoucherId: cashJv?._id || null,
                  denominations: paidDenomsToCut,
                  status: "POSTED",
                  postedAt: new Date(),
                  postedBy: userId,
                  createdBy: userId,
                });

                if (hasExactSaleDenoms && changeDenomTotal > 0 && changeDenomsToAdd.length > 0) {
                  const changeTxNumber = await sequenceCounterService.generateFormattedNumber(companyId, "CT", "CT");
                  await cashTransactionRepository.createCashTransaction({
                    workspaceId,
                    companyId,
                    transactionNumber: changeTxNumber,
                    transactionDate: paymentVoucherDate,
                    branchId: branchCash.branchId,
                    cashPartition: "running",
                    sourceType: CASH_SOURCE_TYPE.PURCHASE_BILL,
                    sourceId: bill._id,
                    transactionType: "CASH_IN",
                    direction: "CREDIT",
                    amount: changeDenomTotal,
                    referenceNumber: bill.purchaseBillNo,
                    narration: `Change received for Purchase Bill ${bill.purchaseBillNo}`,
                    counterpartyAccountId: supplier.ledgerAccountId,
                    cashLedgerAccountId: branchCash.ledgerAccountId,
                    settlementStatus: CASH_SETTLEMENT_STATUS.DIRECT,
                    journalVoucherId: cashJv?._id || null,
                    denominations: changeDenomsToAdd,
                    status: "POSTED",
                    postedAt: new Date(),
                    postedBy: userId,
                    createdBy: userId,
                  });
                }
              } catch (ctRecordErr) {
                console.warn("[Purchase Ingest] CashTransaction record skipped:", ctRecordErr?.message);
              }

              treasurySettledAmount = roundCurrency(treasurySettledAmount + leg.amount);
              handledByTreasury = true;
            }
          } catch (cashErr) {
            console.warn("[Purchase Ingest] BranchCash deduction fallback:", cashErr?.message);
          }
        } else if (modeUpper === "UPI" || modeUpper === "BANK") {
          try {
            const bankAccount =
              (await BankAccount.findOne({
                workspaceId,
                companyId,
                isDeleted: false,
                isActive: true,
                isPrimary: true,
              })) ||
              (await BankAccount.findOne({
                workspaceId,
                companyId,
                isDeleted: false,
                isActive: true,
              }));

            if (bankAccount && bankAccount.ledgerAccountId) {
              await bankTransactionService.createBankTransaction(workspaceId, companyId, userId, {
                transactionDate: paymentVoucherDate,
                bankAccountId: bankAccount._id,
                transactionType: modeUpper === "UPI" ? "UPI" : "WITHDRAWAL",
                paymentMode: modeUpper === "UPI" ? "UPI" : "OTHER",
                direction: "DEBIT",
                amount: leg.amount,
                referenceNumber: bill.purchaseBillNo,
                narration: `Payment (${modeUpper}) for bill ${bill.purchaseBillNo}`,
                counterpartyAccountId: supplier.ledgerAccountId.toString(),
                status: "POSTED",
              });

              treasurySettledAmount = roundCurrency(treasurySettledAmount + leg.amount);
              handledByTreasury = true;
            }
          } catch (bankErr) {
            console.warn(`[Purchase Ingest] Bank/UPI (${modeUpper}) deduction fallback:`, bankErr?.message);
          }
        }

        if (!handledByTreasury) {
          fallbackPaymentLegs.push(leg);
        }
      }

      const supplierCreditTotal = roundCurrency(supplierDueAmount + treasurySettledAmount);
      let supplierCreditLineIndex = -1;
      if (supplierCreditTotal > 0) {
        supplierCreditLineIndex = lines.length;
        lines.push({
          accountId: supplier.ledgerAccountId.toString(),
          debit: 0,
          credit: supplierCreditTotal,
          narration: `Purchase from supplier for bill ${bill.purchaseBillNo}`,
        });
      }

      if (fallbackPaymentLegs.length > 0) {
        let unallocatedPaid = 0;
        for (const leg of fallbackPaymentLegs) {
          const paymentAccount = await resolveCompanyPaymentAccount(workspaceId, companyId, leg.mode);
          if (paymentAccount) {
            lines.push({
              accountId: paymentAccount._id.toString(),
              debit: 0,
              credit: leg.amount,
              narration: `Payment (${leg.mode}) for bill ${bill.purchaseBillNo}`,
            });
          } else {
            unallocatedPaid = roundCurrency(unallocatedPaid + leg.amount);
          }
        }

        if (unallocatedPaid > 0) {
          if (supplierCreditLineIndex >= 0) {
            lines[supplierCreditLineIndex].credit = roundCurrency(
              lines[supplierCreditLineIndex].credit + unallocatedPaid
            );
          } else {
            lines.push({
              accountId: supplier.ledgerAccountId.toString(),
              debit: 0,
              credit: unallocatedPaid,
              narration: `Purchase from supplier for bill ${bill.purchaseBillNo}`,
            });
          }
        }
      }

      // Handle small rounding differences
      let totalDebit = lines.reduce((acc, l) => acc + l.debit, 0);
      let totalCredit = lines.reduce((acc, l) => acc + l.credit, 0);
      if (Math.abs(totalDebit - totalCredit) > 0.0001) {
        // Adjust the COGS line to balance
        lines[0].debit += (totalCredit - totalDebit);
      }

      await journalVoucherService.createJournalVoucher(workspaceId, companyId, userId, {
        lines,
        voucherDate: bill.invoiceDate || bill.createdAt,
        voucherType: VOUCHER_TYPE.PURCHASE,
        referenceNumber: bill.purchaseBillNo,
        narration: `Purchase Bill Ingested: ${bill.purchaseBillNo}`,
        status: VOUCHER_STATUS.POSTED,
      });
      console.log("Purchase journal voucher created and posted successfully.");
    } else {
      console.log("Missing supplier ledger account or COGS account, skipped journal creation.");
    }
  } catch (e) {
    console.error("Error creating purchase journal voucher:", e);
  }

  // 5. Create GSTR-2 Ledger Entry on Ingestion
  try {
    const halfGst = (bill.totalGst || 0) / 2;
    const company = await Company.findOne({ _id: companyId, workspaceId });
    const supplier = await Supplier.findOne({ _id: bill.supplierId, workspaceId });
    const companyGstin = company?.gstin || "";
    const supplierGstin = supplier?.gstNumber || "";
    const isIgst = companyGstin && supplierGstin && companyGstin.substring(0, 2) !== supplierGstin.substring(0, 2);

    let resolvedBranchId = effectiveBranchId;
    if (!resolvedBranchId) {
      resolvedBranchId = (await branchRepository.getDefaultBranch(workspaceId))?._id || null;
    }

    // Clean up any existing GSTR-2 entries for this bill to guarantee idempotency
    await gstLedgerRepository.deleteGstLedgerEntriesByVoucherId(bill._id);

    await gstLedgerRepository.createGstLedgerEntry({
      workspaceId,
      companyId,
      branchId: resolvedBranchId || null,
      partyId: bill.supplierId,
      voucherId: bill._id,
      voucherNumber: bill.purchaseBillNo,
      voucherDate: bill.invoiceDate ? new Date(bill.invoiceDate) : new Date(),
      gstType: "GSTR-2",
      groupDescription: "B2B Supplies",
      taxableAmount: bill.taxableSubtotal || bill.taxableAfterExtraDisc || 0,
      cgst: isIgst ? 0 : halfGst,
      sgst: isIgst ? 0 : halfGst,
      igst: isIgst ? (bill.totalGst || 0) : 0,
      totalAmount: bill.grandTotal || 0,
      narration: `Purchase Bill Ingested #${bill.purchaseBillNo}`,
    });
    console.log(`[Service] Successfully created GSTR-2 entry for ingested bill: ${bill.purchaseBillNo}`);
  } catch (err) {
    console.error("Failed to auto-create GSTR-2 entry for ingested purchase bill:", err);
  }

  let transferCandidates = null;
  if (mongoose.connection?.readyState === 1) {
    try {
      transferCandidates = await requestPoolService.findLinkedTransferRequestsForBill(
        {
          ...(updatedBill?.toObject ? updatedBill.toObject() : updatedBill),
          branchId: effectiveBranchId || updatedBill?.branchId || bill.branchId,
        },
        companyId
      );
    } catch (tcErr) {
      console.warn("[Purchase Ingest] Linked request pool lookup skipped:", tcErr?.message);
    }
  }

  if (transferCandidates) {
    const plain = updatedBill?.toObject ? updatedBill.toObject() : { ...updatedBill };
    return {
      ...plain,
      transferCandidates,
    };
  }

  return updatedBill;
};

const getBillTransferRequests = async (billId, workspaceId, companyId) => {
  const bill = await purchaseBillRepository.findPurchaseBillByIdAndWorkspace(
    billId,
    workspaceId,
    companyId
  );

  if (!bill) {
    throw new ApiError(404, "Purchase bill not found");
  }

  return requestPoolService.findLinkedTransferRequestsForBill(bill, companyId);
};

const getPurchaseHistory = async (productId, workspaceId, companyId, query = {}) => {
  return await purchaseBillRepository.getPurchaseHistory(
    productId,
    workspaceId,
    companyId,
    query
  );
};

const payPurchaseBill = async (billId, workspaceId, companyId, userId, payload, ctx = {}) => {
  const {
    amount,
    accountId,
    bankAccountId,
    paymentDate,
    paymentMode,
    paymentSource,
    denominations = [],
    referenceNumber,
    narration,
  } = payload;
  
  if (!amount || amount <= 0) {
    throw new ApiError(400, "Valid payment amount is required");
  }

  const isCompanyCash =
    String(paymentSource || "").toUpperCase() === "COMPANY_CASH" ||
    String(paymentMode || "").toUpperCase() === "COMPANY_CASH";

  if (isCompanyCash) {
    if (ctx?.isBusinessLevel === false) {
      throw new ApiError(403, "Only Business HQ users can pay suppliers using Company Cash.");
    }
    const session = await mongoose.startSession();
    session.startTransaction();
    try {
      const bill = await purchaseBillRepository.findPurchaseBillByIdAndWorkspace(
        billId,
        workspaceId,
        companyId
      );
      if (!bill) throw new ApiError(404, "Purchase bill not found");
      if (bill.status === "CANCELLED") {
        throw new ApiError(400, "Cannot record payment against a cancelled purchase bill");
      }

      const payAmt = roundCurrency(Number(amount) || 0);
      const currentDue = roundCurrency(
        bill.amountDue !== undefined && bill.amountDue !== null
          ? Number(bill.amountDue)
          : Math.max(0, (Number(bill.grandTotal) || 0) - (Number(bill.amountPaid) || 0))
      );
      if (payAmt > currentDue + 0.01) {
        throw new ApiError(
          400,
          `Payment amount (₹${payAmt.toFixed(2)}) exceeds remaining bill due (₹${currentDue.toFixed(2)})`
        );
      }

      const supplier = await Supplier.findById(bill.supplierId).session(session);
      if (!supplier || !supplier.ledgerAccountId) {
        throw new ApiError(400, "Supplier ledger account is not configured properly");
      }

      const companyCash = await CompanyCash.findOne({
        workspaceId,
        companyId,
        isActive: true,
      }).session(session);
      if (!companyCash || !companyCash.ledgerAccountId) {
        throw new ApiError(
          400,
          "Company Cash is not initialized for this company. Initialize Company Cash first."
        );
      }

      const newAmountPaid = roundCurrency((Number(bill.amountPaid) || 0) + payAmt);
      const newAmountDue = Math.max(0, roundCurrency((Number(bill.grandTotal) || 0) - newAmountPaid));
      const updateData = {
        amountPaid: newAmountPaid,
        amountDue: newAmountDue <= 0.01 ? 0 : newAmountDue,
      };
      if (newAmountDue <= 0.01) {
        updateData.status = "PAID";
      } else if (bill.status === "RECEIVED") {
        updateData.status = "PARTIALLY_PAID";
      }

      const jvNarration = narration || `Payment made against Bill ${bill.purchaseBillNo} via Company Cash`;
      const voucher = await journalVoucherService.createJournalVoucher(
        workspaceId,
        companyId,
        userId,
        {
          lines: [
            {
              accountId: supplier.ledgerAccountId.toString(),
              debit: payAmt,
              credit: 0,
              narration: jvNarration,
            },
            {
              accountId: companyCash.ledgerAccountId.toString(),
              debit: 0,
              credit: payAmt,
              narration: jvNarration,
            },
          ],
          voucherDate: paymentDate ? new Date(paymentDate) : new Date(),
          voucherType: VOUCHER_TYPE.PAYMENT,
          referenceNumber: referenceNumber || bill.purchaseBillNo,
          narration: jvNarration,
          status: VOUCHER_STATUS.POSTED,
        },
        { session }
      );

      await prepareAndDeductCompanyCashForPurchase({
        workspaceId,
        companyId,
        userId,
        amount: payAmt,
        denominations,
        sourceType: COMPANY_CASH_SOURCE_TYPE.PURCHASE_PAYMENT,
        sourceId: bill._id,
        referenceNumber: referenceNumber || bill.purchaseBillNo,
        narration: jvNarration,
        journalVoucherId: voucher._id,
        branchId: bill.branchId || null,
        paymentDate,
        isBusinessLevel: ctx?.isBusinessLevel !== false,
        session,
      });

      const PurchaseBillModel = mongoose.models.PurchaseBill;
      const updatedBill = await PurchaseBillModel.findOneAndUpdate(
        { _id: billId, workspaceId, companyId },
        { $set: updateData },
        { returnDocument: "after", session }
      );

      await session.commitTransaction();

      await syncInterCompanyCustomerLedgerOnPayment({
        workspaceId,
        buyerCompanyId: companyId,
        userId,
        supplier,
        paidBills: [{ bill, amountAllocated: payAmt }],
        paymentLegs: [
          {
            kind: "PAYMENT",
            mode: "CASH",
            amount: payAmt,
            referenceNumber: referenceNumber || bill.purchaseBillNo,
            narration: jvNarration,
          },
        ],
        paymentDate,
      });

      return updatedBill;
    } catch (error) {
      if (typeof session.inTransaction === "function" ? session.inTransaction() : true) {
        await session.abortTransaction();
      }
      throw error;
    } finally {
      await session.endSession();
    }
  }

  const bill = await purchaseBillRepository.findPurchaseBillByIdAndWorkspace(
    billId,
    workspaceId,
    companyId
  );

  if (!bill) {
    throw new ApiError(404, "Purchase bill not found");
  }
  if (bill.status === "CANCELLED") {
    throw new ApiError(400, "Cannot record payment against a cancelled purchase bill");
  }

  const payAmt = roundCurrency(Number(amount) || 0);
  if (!Number.isFinite(payAmt) || payAmt <= 0) {
    throw new ApiError(400, "Payment amount must be greater than zero");
  }
  const currentDue = roundCurrency(
    bill.amountDue !== undefined && bill.amountDue !== null
      ? Number(bill.amountDue)
      : Math.max(0, (Number(bill.grandTotal) || 0) - (Number(bill.amountPaid) || 0))
  );
  if (payAmt > currentDue + 0.01) {
    throw new ApiError(
      400,
      `Payment amount (₹${payAmt.toFixed(2)}) exceeds remaining bill due (₹${currentDue.toFixed(2)})`
    );
  }

  const supplier = await Supplier.findById(bill.supplierId);
  if (!supplier || !supplier.ledgerAccountId) {
    throw new ApiError(400, "Supplier ledger account is not configured properly");
  }

  // Find the payment source account (explicit bankAccountId -> explicit accountId -> fallback Cash)
  let paymentAccount = null;
  if (bankAccountId) {
    const bankAcc = await BankAccount.findOne({
      _id: bankAccountId,
      workspaceId,
      companyId,
      isDeleted: false,
      isActive: true,
    });
    if (!bankAcc?.ledgerAccountId) {
      throw new ApiError(404, "Selected bank account was not found or inactive");
    }
    paymentAccount = await Account.findOne({ _id: bankAcc.ledgerAccountId, workspaceId, companyId });
  } else if (accountId) {
    paymentAccount = await Account.findOne({ _id: accountId, workspaceId, companyId });
  } else {
    paymentAccount = await resolveSupplierPaymentCashAccount(workspaceId, companyId, bill.branchId || null);
  }

  if (!paymentAccount) {
    throw new ApiError(400, "Payment source account (Cash/Bank) could not be determined");
  }

  // 1. Update Bill Paid Amounts (using float-safe rounding)
  const newAmountPaid = roundCurrency((Number(bill.amountPaid) || 0) + payAmt);
  const newAmountDue = Math.max(0, roundCurrency((Number(bill.grandTotal) || 0) - newAmountPaid));

  const updateData = {
    amountPaid: newAmountPaid,
    amountDue: newAmountDue,
  };

  if (newAmountDue <= 0.01) {
    updateData.amountDue = 0;
    updateData.status = "PAID";
  } else if (bill.status === "RECEIVED") {
    updateData.status = "PARTIALLY_PAID";
  }

  const updatedBill = await purchaseBillRepository.updatePurchaseBill(
    billId,
    workspaceId,
    companyId,
    updateData
  );

  // 2. Create Journal Voucher for Payment
  // Supplier Payment: Supplier A/c Dr, Cash/Bank A/c Cr
  const lines = [
    {
      accountId: supplier.ledgerAccountId.toString(),
      debit: Number(amount),
      credit: 0,
      narration: narration || `Payment for Bill ${bill.purchaseBillNo}`,
    },
    {
      accountId: paymentAccount._id.toString(),
      debit: 0,
      credit: Number(amount),
      narration: narration || `Paid to supplier for Bill ${bill.purchaseBillNo}`,
    }
  ];

  await journalVoucherService.createJournalVoucher(workspaceId, companyId, userId, {
    lines,
    voucherDate: paymentDate ? new Date(paymentDate) : new Date(),
    voucherType: VOUCHER_TYPE.PAYMENT,
    referenceNumber: referenceNumber || bill.purchaseBillNo,
    narration: narration || `Payment made against Bill ${bill.purchaseBillNo}`,
    status: VOUCHER_STATUS.POSTED,
  });

  await syncInterCompanyCustomerLedgerOnPayment({
    workspaceId,
    buyerCompanyId: companyId,
    userId,
    supplier,
    paidBills: [{ bill, amountAllocated: Number(amount) }],
    paymentLegs: [
      {
        kind: "PAYMENT",
        mode: payload.paymentMode || paymentAccount.accountCode || "CASH",
        amount: Number(amount),
        referenceNumber: referenceNumber || bill.purchaseBillNo,
        narration: narration || `Payment received against Invoice #${bill.purchaseBillNo}`,
      },
    ],
    paymentDate,
  });

  return updatedBill;
};

/**
 * Shared helper: resolve Financial Account by payment mode (CASH / UPI / BANK) for a company
 */
const resolveCompanyPaymentAccount = async (workspaceId, targetCompanyId, mode, branchId = null) => {
  const normalized = String(mode || "").toUpperCase();
  if (normalized === "BANK" || normalized === "CHEQUE") {
    return (
      (await Account.findOne({ workspaceId, companyId: targetCompanyId, accountCode: "BANK" })) ||
      (await Account.findOne({ workspaceId, companyId: targetCompanyId, accountCategory: "BANK" })) ||
      (await resolveSupplierPaymentCashAccount(workspaceId, targetCompanyId, branchId))
    );
  }
  if (normalized === "UPI") {
    return (
      (await Account.findOne({ workspaceId, companyId: targetCompanyId, accountCode: "UPI" })) ||
      (await Account.findOne({ workspaceId, companyId: targetCompanyId, accountCategory: "BANK" })) ||
      (await Account.findOne({ workspaceId, companyId: targetCompanyId, accountCode: "BANK" })) ||
      (await resolveSupplierPaymentCashAccount(workspaceId, targetCompanyId, branchId))
    );
  }
  return resolveSupplierPaymentCashAccount(workspaceId, targetCompanyId, branchId);
};

/**
 * Resolve Seller Company & Customer strictly using deterministic IDs, GSTIN, or Phone.
 * NEVER resolves companies or customers by businessName / name (to avoid duplicate-name collisions).
 */
const resolveInterCompanyCounterpartyForPayment = async ({
  workspaceId,
  buyerCompanyId,
  supplier,
  paidBills = [],
  redeemedCreditNotes = [],
}) => {
  const originInvoiceIds = paidBills
    .map((entry) => entry?.bill?.originSaleInvoiceId)
    .filter((id) => Boolean(id));

  let originInvoices = [];
  if (originInvoiceIds.length > 0 && typeof SalesInvoice.find === "function") {
    originInvoices = await SalesInvoice.find({
      _id: { $in: originInvoiceIds },
      isDeleted: { $ne: true },
    });
  }

  let sellerCompanyId =
    paidBills.find((entry) => entry?.bill?.originCompanyId)?.bill?.originCompanyId ||
    originInvoices.find((inv) => inv?.companyId)?.companyId ||
    null;
  let sellerWorkspaceId =
    originInvoices.find((inv) => inv?.workspaceId)?.workspaceId || null;

  // Check linked PurchaseReturns from redeemed CreditNotes for deterministic destinationCompanyId
  if (!sellerCompanyId && Array.isArray(redeemedCreditNotes) && redeemedCreditNotes.length > 0) {
    const returnIds = redeemedCreditNotes
      .map((cn) => cn?.sourceReturnId)
      .filter((id) => Boolean(id));
    const PurchaseReturnModel = mongoose.models?.PurchaseReturn;
    if (returnIds.length > 0 && PurchaseReturnModel && typeof PurchaseReturnModel.find === "function") {
      const prs = await PurchaseReturnModel.find({
        _id: { $in: returnIds },
        isDeleted: { $ne: true },
      })
        .select("shippingDetails.destinationCompanyId")
        .lean();
      sellerCompanyId =
        prs.find((pr) => pr?.shippingDetails?.destinationCompanyId)?.shippingDetails
          ?.destinationCompanyId || null;
    }
  }

  // Fallback to Company lookup ONLY via GSTIN or 10-digit Phone (never name)
  if (!sellerCompanyId && supplier && typeof Company.find === "function") {
    const suppGst = String(supplier.gstNumber || "").trim().toUpperCase();
    const suppPhone = normalizePhone10(
      supplier.mobile || supplier.alternateMobile || supplier.phone
    );
    if (suppGst || suppPhone.length >= 7) {
      const candidateCompanies = await Company.find({
        workspaceId,
        _id: { $ne: buyerCompanyId },
        isDeleted: { $ne: true },
      })
        .select("_id workspaceId gstin gstNumber phones phone")
        .lean();

      const gstMatches = suppGst
        ? candidateCompanies.filter(
            (c) =>
              String(c.gstin || c.gstNumber || "")
                .trim()
                .toUpperCase() === suppGst
          )
        : [];
      if (gstMatches.length === 1) {
        sellerCompanyId = gstMatches[0]._id;
        sellerWorkspaceId = sellerWorkspaceId || gstMatches[0].workspaceId || null;
      } else if (!sellerCompanyId && suppGst) {
        // Cross-workspace unique GSTIN fallback
        const crossGstCompanies = await Company.find({
          _id: { $ne: buyerCompanyId },
          isDeleted: { $ne: true },
          $or: [{ gstin: suppGst }, { gstNumber: suppGst }],
        })
          .select("_id workspaceId gstin gstNumber")
          .lean();
        if (Array.isArray(crossGstCompanies) && crossGstCompanies.length === 1) {
          sellerCompanyId = crossGstCompanies[0]._id;
          sellerWorkspaceId = sellerWorkspaceId || crossGstCompanies[0].workspaceId || null;
        }
      } else if (!sellerCompanyId && suppPhone.length >= 7) {
        const phoneMatches = candidateCompanies.filter(
          (c) => normalizePhone10(extractCompanyMobile(c)) === suppPhone
        );
        if (phoneMatches.length === 1) {
          sellerCompanyId = phoneMatches[0]._id;
          sellerWorkspaceId = sellerWorkspaceId || phoneMatches[0].workspaceId || null;
        }
      }
    }
  }

  if (!sellerCompanyId || String(sellerCompanyId) === String(buyerCompanyId)) {
    return null;
  }

  // Resolve Seller Company's own workspaceId (critical for cross-workspace inter-company transactions)
  if (!sellerWorkspaceId && typeof Company.findById === "function") {
    const sellerCompQuery = Company.findById(sellerCompanyId);
    const sellerComp =
      sellerCompQuery && typeof sellerCompQuery.select === "function"
        ? await sellerCompQuery.select("_id workspaceId").lean()
        : await sellerCompQuery;
    if (
      sellerComp?.workspaceId &&
      (!sellerComp._id || String(sellerComp._id) === String(sellerCompanyId))
    ) {
      sellerWorkspaceId = sellerComp.workspaceId;
    }
  }
  const targetWorkspaceId = sellerWorkspaceId || workspaceId;

  // Resolve Customer in Seller Company strictly via linked SalesInvoice.customerId, GSTIN, or Phone (NEVER by name)
  let customer = null;
  const directCustomerId = originInvoices.find((inv) => inv?.customerId)?.customerId || null;
  if (directCustomerId && typeof Customer.findOne === "function") {
    customer = await Customer.findOne({
      _id: directCustomerId,
      companyId: sellerCompanyId,
      isDeleted: false,
    });
  }

  if (!customer && typeof Company.findById === "function" && typeof Customer.find === "function") {
    const buyerCompany = await Company.findById(buyerCompanyId)
      .select("gstin gstNumber phones phone")
      .lean();
    const buyerGst = String(buyerCompany?.gstin || buyerCompany?.gstNumber || "")
      .trim()
      .toUpperCase();
    const buyerPhone = normalizePhone10(extractCompanyMobile(buyerCompany));

    if (buyerGst || buyerPhone.length >= 7) {
      const sellerCustomers = await Customer.find({
        workspaceId: targetWorkspaceId,
        companyId: sellerCompanyId,
        isDeleted: false,
      });

      const gstCustomerMatches = buyerGst
        ? sellerCustomers.filter(
            (c) => String(c.gstNumber || "").trim().toUpperCase() === buyerGst
          )
        : [];
      if (gstCustomerMatches.length === 1) {
        customer = gstCustomerMatches[0];
      } else if (buyerPhone.length >= 7) {
        const phoneCustomerMatches = sellerCustomers.filter((c) => {
          const m1 = normalizePhone10(c.mobile);
          const m2 = normalizePhone10(c.alternateMobile);
          const m3 = normalizePhone10(c.phone);
          return (
            (m1 && m1 === buyerPhone) ||
            (m2 && m2 === buyerPhone) ||
            (m3 && m3 === buyerPhone)
          );
        });
        if (phoneCustomerMatches.length === 1) {
          customer = phoneCustomerMatches[0];
        }
      }
    }
  }

  if (!customer) {
    return null;
  }

  return {
    sellerCompanyId,
    sellerWorkspaceId: targetWorkspaceId,
    customer,
    originInvoices,
  };
};

const toCreditSettlementMethod = (mode) => {
  const normalized = String(mode || "").toUpperCase();
  if (normalized === "CASH") return "Cash";
  if (normalized === "UPI") return "UPI";
  if (normalized === "BANK" || normalized === "CHEQUE") return "Bank";
  return "Other";
};

/**
 * Mirror inter-company supplier payments & credit note adjustments into the Seller company's
 * Customer Ledger (CREDITING customer receivable), CustomerCreditTransaction receivables,
 * and linked SalesInvoice balances.
 */
const syncInterCompanyCustomerLedgerOnPayment = async ({
  workspaceId,
  buyerCompanyId,
  userId,
  supplier,
  paidBills = [],
  paymentLegs = [],
  redeemedCreditNotes = [],
  paymentDate = null,
}) => {
  if (!Array.isArray(paymentLegs) || paymentLegs.length === 0) return null;

  try {
    const counterparty = await resolveInterCompanyCounterpartyForPayment({
      workspaceId,
      buyerCompanyId,
      supplier,
      paidBills,
      redeemedCreditNotes,
    });

    if (!counterparty) return null;

    const { sellerCompanyId, sellerWorkspaceId, customer, originInvoices } = counterparty;
    const isConnected = await interCompanyService.areCompaniesConnected(
      buyerCompanyId,
      sellerCompanyId
    );
    if (!isConnected) return null;

    const targetWorkspaceId = sellerWorkspaceId || workspaceId;

    let customerAccountId = null;
    try {
      const { ensureCustomerLedgerAccount } = await import(
        "../../../parties/customers/services/customerAdvance.service.js"
      );
      const customerAccount = await ensureCustomerLedgerAccount(
        customer,
        targetWorkspaceId,
        sellerCompanyId,
        userId
      );
      customerAccountId = customerAccount?._id || customer?.ledgerAccountId || null;
    } catch (acctErr) {
      console.error(
        "Inter-company ensureCustomerLedgerAccount failed:",
        acctErr?.message || acctErr
      );
    }

    let offsetReturnAccount = null;
    const resolveCreditNoteOffsetAccount = async () => {
      if (offsetReturnAccount) return offsetReturnAccount;
      offsetReturnAccount =
        (await Account.findOne({
          workspaceId: targetWorkspaceId,
          companyId: sellerCompanyId,
          accountCode: "SALES-RETURNS",
        })) ||
        (await Account.findOne({
          workspaceId: targetWorkspaceId,
          companyId: sellerCompanyId,
          accountCode: "COGS",
        })) ||
        (await Account.findOne({
          workspaceId: targetWorkspaceId,
          companyId: sellerCompanyId,
          accountCategory: "EXPENSE",
        }));
      return offsetReturnAccount;
    };

    const parsedDate = paymentDate ? new Date(paymentDate) : new Date();
    let totalMirroredAmount = 0;
    let lastVoucherId = null;

    for (const leg of paymentLegs) {
      const legAmt = Math.round(Number(leg.amount || 0) * 100) / 100;
      if (legAmt <= 0) continue;
      totalMirroredAmount = Math.round((totalMirroredAmount + legAmt) * 100) / 100;

      if (!customerAccountId) continue;

      try {
        if (leg.kind === "CREDIT_NOTE") {
          const cnOffsetAcc = await resolveCreditNoteOffsetAccount();
          if (!cnOffsetAcc) continue;

          const jv = await journalVoucherService.createJournalVoucher(targetWorkspaceId, sellerCompanyId, userId, {
            lines: [
              {
                accountId: cnOffsetAcc._id.toString(),
                debit: legAmt,
                credit: 0,
                narration: leg.narration || `Customer Credit Note settled against sales invoices`,
              },
              {
                accountId: customerAccountId.toString(),
                debit: 0,
                credit: legAmt,
                narration: leg.narration || `Customer Credit Note adjusted (${customer.name || "Inter-Company"})`,
              },
            ],
            voucherDate: parsedDate,
            voucherType: VOUCHER_TYPE.CREDIT_NOTE,
            referenceNumber: leg.referenceNumber || `IC-CN-${Date.now()}`,
            narration: leg.narration || `Inter-company Credit Note adjustment`,
            status: VOUCHER_STATUS.POSTED,
          });
          if (jv?._id) lastVoucherId = jv._id;
        } else {
          const sellerReceiptAcc = await resolveCompanyPaymentAccount(
            targetWorkspaceId,
            sellerCompanyId,
            leg.mode
          );
          if (!sellerReceiptAcc) continue;

          const jv = await journalVoucherService.createJournalVoucher(targetWorkspaceId, sellerCompanyId, userId, {
            lines: [
              {
                accountId: sellerReceiptAcc._id.toString(),
                debit: legAmt,
                credit: 0,
                narration: leg.narration || `Receipt via ${leg.mode || "Cash"} from inter-company customer`,
              },
              {
                accountId: customerAccountId.toString(),
                debit: 0,
                credit: legAmt,
                narration: leg.narration || `Payment received from ${customer.name || "Inter-Company Customer"}`,
              },
            ],
            voucherDate: parsedDate,
            voucherType: VOUCHER_TYPE.RECEIPT,
            referenceNumber: leg.referenceNumber || `IC-RCPT-${Date.now()}`,
            narration: leg.narration || `Inter-company payment receipt via ${leg.mode || "Cash"}`,
            status: VOUCHER_STATUS.POSTED,
          });
          if (jv?._id) lastVoucherId = jv._id;
        }
      } catch (jvLegErr) {
        console.error(
          "Inter-company customer JV creation failed for leg:",
          jvLegErr?.message || jvLegErr
        );
      }
    }

    // Settle CustomerCreditTransaction receivables in Company A (controls Customer creditOutstanding)
    const invoiceMap = new Map((originInvoices || []).map((inv) => [String(inv._id), inv]));
    const settledInvoiceIds = new Set();
    const settlementMethod = toCreditSettlementMethod(paymentLegs[0]?.mode);
    const settlementSummaryNarration =
      paymentLegs.map((l) => l.narration).filter(Boolean)[0] ||
      `Inter-company settlement from ${buyerCompanyId}`;

    let totalCreditTxSettled = 0;
    let remainingToSettle = totalMirroredAmount;

    if (remainingToSettle > 0 && typeof CustomerCreditTransaction?.find === "function") {
      const creditQuery = CustomerCreditTransaction.find({
        workspaceId: targetWorkspaceId,
        companyId: sellerCompanyId,
        customerId: customer._id,
        status: { $in: ["PENDING", "PARTIAL"] },
        balanceDue: { $gt: 0 },
      });
      const openCreditTxs =
        creditQuery && typeof creditQuery.sort === "function"
          ? await creditQuery.sort({ createdAt: 1 })
          : await creditQuery;

      const settleCreditTx = async (creditTx, maxAmt) => {
        const currentDue = Math.round(Number(creditTx?.balanceDue || 0) * 100) / 100;
        const deduct = Math.min(currentDue, Math.round(Number(maxAmt || 0) * 100) / 100);
        if (deduct <= 0.001) return 0;

        const nextPaid = Math.round((Number(creditTx.paidAmount || 0) + deduct) * 100) / 100;
        const nextDue = Math.max(0, Math.round((currentDue - deduct) * 100) / 100);
        const isSettled = nextDue <= 0.01;

        creditTx.paidAmount = nextPaid;
        creditTx.balanceDue = isSettled ? 0 : nextDue;
        creditTx.status = isSettled ? "SETTLED" : "PARTIAL";
        creditTx.settlements = creditTx.settlements || [];
        creditTx.settlements.push({
          settledAmount: deduct,
          settledDate: parsedDate,
          paymentMethod: settlementMethod,
          journalVoucherId: lastVoucherId || null,
          narration: settlementSummaryNarration,
          createdBy: userId || null,
        });
        await creditTx.save();

        // Sync SalesInvoice referenced by this credit transaction
        if (creditTx.invoiceId) {
          const invKey = String(creditTx.invoiceId);
          let invDoc = invoiceMap.get(invKey);
          if (!invDoc && typeof SalesInvoice.findById === "function") {
            invDoc = await SalesInvoice.findById(creditTx.invoiceId);
          }
          if (invDoc && typeof invDoc.save === "function") {
            const nextInvPaid = Math.min(
              Number(invDoc.grandTotal || creditTx.invoiceAmount || nextPaid),
              Math.max(
                nextPaid,
                Math.round((Number(invDoc.creditPaidAmount || 0) + deduct) * 100) / 100
              )
            );
            invDoc.creditPaidAmount = nextInvPaid;
            if (isSettled || nextInvPaid >= Number(invDoc.grandTotal || 0) - 0.01) {
              invDoc.creditStatus = "SETTLED";
              invDoc.status = "Paid";
            } else if (nextInvPaid > 0) {
              invDoc.creditStatus = "PARTIAL";
            }
            await invDoc.save();
            settledInvoiceIds.add(invKey);
          }
        }

        totalCreditTxSettled = Math.round((totalCreditTxSettled + deduct) * 100) / 100;
        return deduct;
      };

      // Pass 1: Match explicitly linked origin SalesInvoices first
      if (Array.isArray(openCreditTxs) && openCreditTxs.length > 0) {
        for (const entry of paidBills) {
          if (remainingToSettle <= 0.001) break;
          const originInvId = entry?.bill?.originSaleInvoiceId;
          if (!originInvId || Number(entry.amountAllocated || 0) <= 0) continue;

          const invDoc = invoiceMap.get(String(originInvId));
          const matchingTx = openCreditTxs.find(
            (tx) =>
              Number(tx.balanceDue || 0) > 0.001 &&
              (String(tx.invoiceId) === String(originInvId) ||
                (invDoc?.creditTransactionId &&
                  String(tx._id) === String(invDoc.creditTransactionId)))
          );
          if (!matchingTx) continue;

          const applied = await settleCreditTx(
            matchingTx,
            Math.min(Number(entry.amountAllocated), remainingToSettle)
          );
          remainingToSettle = Math.max(0, Math.round((remainingToSettle - applied) * 100) / 100);
        }

        // Pass 2: Settle remaining open CustomerCreditTransactions FIFO (covers manual bills without originSaleInvoiceId)
        for (const tx of openCreditTxs) {
          if (remainingToSettle <= 0.001) break;
          if (Number(tx.balanceDue || 0) <= 0.001) continue;
          const applied = await settleCreditTx(tx, remainingToSettle);
          remainingToSettle = Math.max(0, Math.round((remainingToSettle - applied) * 100) / 100);
        }
      }
    }

    // Pass 3: Update any remaining linked origin SalesInvoices that didn't have a CustomerCreditTransaction
    if (Array.isArray(originInvoices) && originInvoices.length > 0) {
      for (const entry of paidBills) {
        const originInvId = entry?.bill?.originSaleInvoiceId;
        if (!originInvId || entry.amountAllocated <= 0) continue;
        if (settledInvoiceIds.has(String(originInvId))) continue;
        const invDoc = invoiceMap.get(String(originInvId));
        if (!invDoc || typeof invDoc.save !== "function") continue;

        const nextPaid = Math.min(
          Number(invDoc.grandTotal || 0),
          Math.round((Number(invDoc.creditPaidAmount || 0) + Number(entry.amountAllocated)) * 100) / 100
        );
        invDoc.creditPaidAmount = nextPaid;
        if (nextPaid >= Number(invDoc.grandTotal || 0) - 0.01) {
          invDoc.creditStatus = "SETTLED";
          invDoc.status = "Paid";
        } else if (nextPaid > 0) {
          invDoc.creditStatus = "PARTIAL";
        }
        await invDoc.save();
      }
    }

    // Keep cached Customer.creditOutstanding in sync if persisted
    if (
      totalCreditTxSettled > 0 &&
      typeof customer.save === "function" &&
      customer.creditOutstanding !== undefined
    ) {
      customer.creditOutstanding = Math.max(
        0,
        Math.round((Number(customer.creditOutstanding || 0) - totalCreditTxSettled) * 100) / 100
      );
      await customer.save();
    }

    return { sellerCompanyId, customerId: customer._id, settledCreditAmount: totalCreditTxSettled };
  } catch (mirrorErr) {
    console.warn(
      "Inter-company customer ledger sync skipped/failed:",
      mirrorErr?.message || mirrorErr
    );
    return null;
  }
};

const bulkPayPurchaseBills = async (workspaceId, companyId, userId, payload, ctx = {}) => {
  const {
    supplierId,
    totalAmount,
    allocations,
    accountId,
    bankAccountId,
    paymentDate,
    paymentMode,
    paymentSource,
    denominations = [],
    referenceNumber,
    narration,
    creditNoteIds,
  } = payload;
  
  if (!totalAmount || totalAmount <= 0) {
    throw new ApiError(400, "Valid total payment amount is required");
  }

  if (!allocations || !Array.isArray(allocations) || allocations.length === 0) {
    throw new ApiError(400, "Bill allocations are required for bulk payment");
  }

  const isCompanyCashBulk =
    String(paymentSource || "").toUpperCase() === "COMPANY_CASH" ||
    String(paymentMode || "").toUpperCase() === "COMPANY_CASH";

  if (isCompanyCashBulk) {
    if (ctx?.isBusinessLevel === false) {
      throw new ApiError(403, "Only Business HQ users can pay suppliers using Company Cash.");
    }
    const session = await mongoose.startSession();
    session.startTransaction();
    try {
      const supplier = await Supplier.findById(supplierId).session(session);
      if (!supplier || !supplier.ledgerAccountId) {
        throw new ApiError(400, "Supplier ledger account is not configured properly");
      }

      const companyCash = await CompanyCash.findOne({
        workspaceId,
        companyId,
        isActive: true,
      }).session(session);
      if (!companyCash || !companyCash.ledgerAccountId) {
        throw new ApiError(
          400,
          "Company Cash is not initialized for this company. Initialize Company Cash first."
        );
      }

      const PurchaseBillModel = mongoose.models.PurchaseBill;
      let actualTotalAllocated = 0;
      const paidBills = [];
      const allocatedBillNos = [];

      for (const alloc of allocations) {
        const amt = roundCurrency(Number(alloc.amountPaid) || 0);
        if (amt <= 0) continue;
        const bill = await PurchaseBillModel.findOne({
          _id: alloc.billId,
          workspaceId,
          companyId,
        }).session(session);
        if (!bill || bill.status === "CANCELLED") continue;

        actualTotalAllocated = roundCurrency(actualTotalAllocated + amt);
        paidBills.push({ bill, amountAllocated: amt });
        if (bill.purchaseBillNo) allocatedBillNos.push(bill.purchaseBillNo);

        const newAmountPaid = roundCurrency((Number(bill.amountPaid) || 0) + amt);
        const newAmountDue = Math.max(0, roundCurrency((Number(bill.grandTotal) || 0) - newAmountPaid));
        const updateData = {
          amountPaid: newAmountPaid,
          amountDue: newAmountDue <= 0.01 ? 0 : newAmountDue,
        };
        if (newAmountDue <= 0.01) {
          updateData.status = "PAID";
        } else if (bill.status === "RECEIVED" || bill.status === "CONFIRMED") {
          updateData.status = "PARTIALLY_PAID";
        }
        await PurchaseBillModel.updateOne(
          { _id: bill._id, workspaceId, companyId },
          { $set: updateData },
          { session }
        );
      }

      if (actualTotalAllocated <= 0) {
        throw new ApiError(400, "No valid amounts allocated to bills");
      }

      const jvNarration =
        narration ||
        `Bulk Payment via Company Cash (${allocatedBillNos.length} bills${
          allocatedBillNos.length ? `: ${allocatedBillNos.join(", ")}` : ""
        })`;

      const voucher = await journalVoucherService.createJournalVoucher(
        workspaceId,
        companyId,
        userId,
        {
          lines: [
            {
              accountId: supplier.ledgerAccountId.toString(),
              debit: actualTotalAllocated,
              credit: 0,
              narration: jvNarration,
            },
            {
              accountId: companyCash.ledgerAccountId.toString(),
              debit: 0,
              credit: actualTotalAllocated,
              narration: jvNarration,
            },
          ],
          voucherDate: paymentDate ? new Date(paymentDate) : new Date(),
          voucherType: VOUCHER_TYPE.PAYMENT,
          referenceNumber: referenceNumber || `BULK-CCASH-${Date.now()}`,
          narration: jvNarration,
          status: VOUCHER_STATUS.POSTED,
        },
        { session }
      );

      await prepareAndDeductCompanyCashForPurchase({
        workspaceId,
        companyId,
        userId,
        amount: actualTotalAllocated,
        denominations,
        sourceType: COMPANY_CASH_SOURCE_TYPE.PURCHASE_PAYMENT,
        sourceId: paidBills[0]?.bill?._id || null,
        referenceNumber: referenceNumber || voucher.voucherNumber,
        narration: jvNarration,
        journalVoucherId: voucher._id,
        branchId: payload.branchId || null,
        paymentDate,
        isBusinessLevel: ctx?.isBusinessLevel !== false,
        session,
      });

      await session.commitTransaction();

      await syncInterCompanyCustomerLedgerOnPayment({
        workspaceId,
        buyerCompanyId: companyId,
        userId,
        supplier,
        paidBills,
        paymentLegs: [
          {
            kind: "PAYMENT",
            mode: "CASH",
            amount: actualTotalAllocated,
            referenceNumber: referenceNumber || voucher.voucherNumber,
            narration: jvNarration,
          },
        ],
        redeemedCreditNotes: [],
        paymentDate,
      });

      return {
        success: true,
        totalAllocated: actualTotalAllocated,
        billsPaid: paidBills.length,
        voucherNumber: voucher.voucherNumber,
      };
    } catch (error) {
      if (typeof session.inTransaction === "function" ? session.inTransaction() : true) {
        await session.abortTransaction();
      }
      throw error;
    } finally {
      await session.endSession();
    }
  }

  const supplier = await Supplier.findById(supplierId);
  if (!supplier || !supplier.ledgerAccountId) {
    throw new ApiError(400, "Supplier ledger account is not configured properly");
  }

  const splitPayments = payload.splitPayments || payload.paymentSplits || null;
  const isSplitMode = Boolean(
    splitPayments &&
    (Number(splitPayments.cash || 0) > 0 ||
     Number(splitPayments.upi || 0) > 0 ||
     Number(splitPayments.bank || splitPayments.cheque || 0) > 0 ||
     Number(splitPayments.creditNote || 0) > 0)
  );

  const hasCreditNotes = Array.isArray(creditNoteIds) && creditNoteIds.length > 0;
  const isCreditNoteMode = paymentMode === "CREDIT_NOTE" || hasCreditNotes;

  const getAccountForMode = async (mode) => {
    if (
      bankAccountId &&
      (String(mode || "").toUpperCase() === "BANK" ||
        String(mode || "").toUpperCase() === "UPI" ||
        String(mode || "").toUpperCase() === "CHEQUE")
    ) {
      const bankAcc = await BankAccount.findOne({
        _id: bankAccountId,
        workspaceId,
        companyId,
        isDeleted: false,
        isActive: true,
      });
      if (bankAcc?.ledgerAccountId) {
        return Account.findOne({ _id: bankAcc.ledgerAccountId, workspaceId, companyId });
      }
    }
    return resolveCompanyPaymentAccount(workspaceId, companyId, mode, payload.branchId || null);
  };

  let paymentAccount = null;
  if (!isCreditNoteMode || hasCreditNotes) {
    if (accountId) {
      paymentAccount = await Account.findOne({ _id: accountId, workspaceId, companyId });
    } else {
      paymentAccount = await getAccountForMode(paymentMode);
    }

    if (!paymentAccount && !hasCreditNotes && !isSplitMode) {
      throw new ApiError(400, "Payment source account (Cash/Bank) could not be determined");
    }
  }

  let actualTotalAllocated = 0;
  const allocatedBillNos = [];
  const paidBills = [];
  
  // 1. Update Each Bill
  for (const alloc of allocations) {
    if (alloc.amountPaid <= 0) continue;
    
    const bill = await purchaseBillRepository.findPurchaseBillByIdAndWorkspace(alloc.billId, workspaceId, companyId);
    if (!bill) continue;

    actualTotalAllocated += alloc.amountPaid;
    paidBills.push({ bill, amountAllocated: Number(alloc.amountPaid) });
    if (bill.purchaseBillNo) {
      allocatedBillNos.push(bill.purchaseBillNo);
    }

    const newAmountPaid = (bill.amountPaid || 0) + Number(alloc.amountPaid);
    const newAmountDue = Math.max(0, (bill.grandTotal || 0) - newAmountPaid);
    
    const updateData = { amountPaid: newAmountPaid, amountDue: newAmountDue };
    
    if (newAmountDue === 0) {
      updateData.status = "PAID";
    } else if (bill.status === "RECEIVED" || bill.status === "CONFIRMED") {
      updateData.status = "PARTIALLY_PAID"; 
    }

    await purchaseBillRepository.updatePurchaseBill(bill._id, workspaceId, companyId, updateData);
  }

  if (actualTotalAllocated <= 0) {
    throw new ApiError(400, "No valid amounts allocated to bills");
  }

  // 2. Process Settlement based on Payment Mode or Multi-Method Split
  const redeemedNoteNumbers = [];
  const redeemedNoteDocs = [];
  const mirrorPaymentLegs = [];

  // Shared helper: redeem supplier Credit Notes and DEBIT supplier payable account
  const redeemCreditNotesAndDebitSupplier = async (maxToRedeem, { requireFound = false } = {}) => {
    let cnDocs = [];
    if (Array.isArray(creditNoteIds) && creditNoteIds.length > 0) {
      cnDocs = await CreditNote.find({
        _id: { $in: creditNoteIds },
        workspaceId,
        companyId,
        partyType: "SUPPLIER",
        $or: [{ isApproved: true }, { status: CREDIT_NOTE_STATUS.APPROVED }],
        isDeleted: false,
      }).sort({ issueDate: 1, createdAt: 1 });
    } else {
      cnDocs = await CreditNote.find({
        supplierId: supplier._id,
        workspaceId,
        companyId,
        partyType: "SUPPLIER",
        $or: [{ isApproved: true }, { status: CREDIT_NOTE_STATUS.APPROVED }],
        status: { $in: [CREDIT_NOTE_STATUS.APPROVED, CREDIT_NOTE_STATUS.PARTIALLY_REDEEMED] },
        balanceAmount: { $gt: 0 },
        isDeleted: false,
      }).sort({ issueDate: 1, createdAt: 1 });
    }

    if (requireFound && (!cnDocs || cnDocs.length === 0)) {
      throw new ApiError(400, "No active approved credit notes found for this supplier");
    }

    let remainingToRedeem = Math.max(0, Math.round(Number(maxToRedeem || 0) * 100) / 100);

    for (const cn of cnDocs) {
      if (remainingToRedeem <= 0.001) break;

      const availBal = Math.round(Number(cn.balanceAmount || 0) * 100) / 100;
      if (availBal <= 0) continue;

      const deduct = Math.min(availBal, remainingToRedeem);
      cn.redeemedAmount = Math.round((Number(cn.redeemedAmount || 0) + deduct) * 100) / 100;
      cn.balanceAmount = Math.max(0, Math.round((availBal - deduct) * 100) / 100);

      if (cn.balanceAmount <= 0.001) {
        cn.status = CREDIT_NOTE_STATUS.FULLY_REDEEMED;
        cn.balanceAmount = 0;
      } else {
        cn.status = CREDIT_NOTE_STATUS.PARTIALLY_REDEEMED;
      }

      cn.redemptions = cn.redemptions || [];
      cn.redemptions.push({
        invoiceId: allocations[0]?.billId || null,
        invoiceNo: allocatedBillNos.join(", "),
        amount: deduct,
        redeemedAt: paymentDate ? new Date(paymentDate) : new Date(),
        notes: narration || `Redeemed on bulk payment against bills: ${allocatedBillNos.join(", ")}`,
      });

      await cn.save();
      redeemedNoteNumbers.push(cn.creditNoteNo);
      redeemedNoteDocs.push(cn);
      mirrorPaymentLegs.push({
        kind: "CREDIT_NOTE",
        mode: "CREDIT_NOTE",
        amount: Number(deduct),
        referenceNumber: cn.creditNoteNo,
        narration: `Credit Note #${cn.creditNoteNo} adjusted against Purchase Bills (${allocatedBillNos.join(", ")})`,
      });
      remainingToRedeem = Math.round((remainingToRedeem - deduct) * 100) / 100;

      // Avoid double-debiting supplier if the linked Purchase Return / Credit Note already posted a PURCHASE_RETURN JV
      try {
        let existingJvId = cn.journalVoucherId || null;
        if (!existingJvId && cn.sourceReturnId) {
          const { default: PurchaseReturnModel } = await import(
            "../../purchase-returns/models/purchaseReturn.model.js"
          );
          const linkedPr = await PurchaseReturnModel.findById(cn.sourceReturnId)
            .select("journalVoucherId")
            .lean();
          existingJvId = linkedPr?.journalVoucherId || null;
        }

        if (existingJvId) {
          if (!cn.journalVoucherId) {
            cn.journalVoucherId = existingJvId;
            await cn.save();
          }
        } else {
          const { ensureSupplierLedgerAccount } = await import(
            "../../../parties/suppliers/services/supplier.service.js"
          );
          const supplierAccountId = await ensureSupplierLedgerAccount(
            supplier,
            companyId,
            workspaceId,
            userId
          );

          const { ensurePurchaseAccounts } = await import(
            "../../purchase-returns/services/purchaseReturn.service.js"
          );
          const { cogsAccount } = await ensurePurchaseAccounts(workspaceId, companyId, userId);

          if (supplierAccountId && cogsAccount) {
            const jv = await journalVoucherService.createJournalVoucher(workspaceId, companyId, userId, {
              lines: [
                {
                  accountId: supplierAccountId.toString(),
                  debit: Number(deduct),
                  credit: 0,
                  narration: `Credit Note #${cn.creditNoteNo} adjusted against Purchase Bills (${allocatedBillNos.join(", ")})`,
                },
                {
                  accountId: cogsAccount._id.toString(),
                  debit: 0,
                  credit: Number(deduct),
                  narration: `Credit Note #${cn.creditNoteNo} settlement adjustment`,
                },
              ],
              voucherDate: paymentDate ? new Date(paymentDate) : new Date(),
              voucherType: VOUCHER_TYPE.CREDIT_NOTE,
              referenceNumber: cn.creditNoteNo,
              narration: `Credit Note #${cn.creditNoteNo} adjusted against Purchase Bills (${allocatedBillNos.join(", ")})`,
              status: VOUCHER_STATUS.POSTED,
            });
            if (jv?._id && !cn.journalVoucherId) {
              cn.journalVoucherId = jv._id;
              await cn.save();
            }
          }
        }
      } catch (jvErr) {
        console.warn("Could not create ledger JV for credit note redemption:", jvErr?.message);
      }
    }

    return remainingToRedeem;
  };

  if (isSplitMode) {
    const cashPortion = Math.round(Number(splitPayments.cash || 0) * 100) / 100;
    const upiPortion = Math.round(Number(splitPayments.upi || 0) * 100) / 100;
    const bankPortion = Math.round(Number(splitPayments.bank || splitPayments.cheque || 0) * 100) / 100;
    const cnPortion = Math.round(Number(splitPayments.creditNote || 0) * 100) / 100;

    let remainingAllocatable = actualTotalAllocated;

    // A. Redeem Credit Notes if CN portion > 0 or credit notes provided
    if (cnPortion > 0 || hasCreditNotes) {
      const targetCn = cnPortion > 0 ? Math.min(cnPortion, remainingAllocatable) : remainingAllocatable;
      const unredeemed = await redeemCreditNotesAndDebitSupplier(targetCn);
      const redeemedCnAmt = Math.max(0, Math.round((targetCn - unredeemed) * 100) / 100);
      remainingAllocatable = Math.max(0, Math.round((remainingAllocatable - redeemedCnAmt) * 100) / 100);
    }

    // B. Post Payment JV for Cash portion
    const effectiveCash = Math.min(cashPortion, remainingAllocatable);
    if (effectiveCash > 0) {
      const cashAcc = await getAccountForMode("CASH");
      if (cashAcc) {
        await journalVoucherService.createJournalVoucher(workspaceId, companyId, userId, {
          lines: [
            {
              accountId: supplier.ledgerAccountId.toString(),
              debit: Number(effectiveCash),
              credit: 0,
              narration: narration || `Bulk Payment via Cash (${allocations.length} bills)`,
            },
            {
              accountId: cashAcc._id.toString(),
              debit: 0,
              credit: Number(effectiveCash),
              narration: `Bulk Paid in Cash to ${supplier.name || supplier.businessName}`,
            },
          ],
          voucherDate: paymentDate ? new Date(paymentDate) : new Date(),
          voucherType: VOUCHER_TYPE.PAYMENT,
          referenceNumber: referenceNumber || `BULK-CASH-${Date.now()}`,
          narration: narration || `Bulk Payment (Cash portion) to supplier (${allocations.length} bills)`,
          status: VOUCHER_STATUS.POSTED,
        });
        mirrorPaymentLegs.push({
          kind: "PAYMENT",
          mode: "CASH",
          amount: Number(effectiveCash),
          referenceNumber: referenceNumber || `BULK-CASH-${Date.now()}`,
          narration: narration || `Inter-company receipt via Cash (${allocatedBillNos.join(", ")})`,
        });
        remainingAllocatable = Math.max(0, Math.round((remainingAllocatable - effectiveCash) * 100) / 100);
      }
    }

    // C. Post Payment JV for UPI portion
    const effectiveUpi = Math.min(upiPortion, remainingAllocatable);
    if (effectiveUpi > 0) {
      const upiAcc = await getAccountForMode("UPI");
      if (upiAcc) {
        await journalVoucherService.createJournalVoucher(workspaceId, companyId, userId, {
          lines: [
            {
              accountId: supplier.ledgerAccountId.toString(),
              debit: Number(effectiveUpi),
              credit: 0,
              narration: narration || `Bulk Payment via UPI (${allocations.length} bills)`,
            },
            {
              accountId: upiAcc._id.toString(),
              debit: 0,
              credit: Number(effectiveUpi),
              narration: `Bulk Paid via UPI to ${supplier.name || supplier.businessName}`,
            },
          ],
          voucherDate: paymentDate ? new Date(paymentDate) : new Date(),
          voucherType: VOUCHER_TYPE.PAYMENT,
          referenceNumber: referenceNumber || `BULK-UPI-${Date.now()}`,
          narration: narration || `Bulk Payment (UPI portion) to supplier (${allocations.length} bills)`,
          status: VOUCHER_STATUS.POSTED,
        });
        mirrorPaymentLegs.push({
          kind: "PAYMENT",
          mode: "UPI",
          amount: Number(effectiveUpi),
          referenceNumber: referenceNumber || `BULK-UPI-${Date.now()}`,
          narration: narration || `Inter-company receipt via UPI (${allocatedBillNos.join(", ")})`,
        });
        remainingAllocatable = Math.max(0, Math.round((remainingAllocatable - effectiveUpi) * 100) / 100);
      }
    }

    // D. Post Payment JV for Bank/Cheque portion
    const effectiveBank = Math.min(bankPortion, remainingAllocatable);
    if (effectiveBank > 0) {
      const bankAcc = await getAccountForMode("BANK");
      if (bankAcc) {
        await journalVoucherService.createJournalVoucher(workspaceId, companyId, userId, {
          lines: [
            {
              accountId: supplier.ledgerAccountId.toString(),
              debit: Number(effectiveBank),
              credit: 0,
              narration: narration || `Bulk Payment via Bank/Cheque (${allocations.length} bills)`,
            },
            {
              accountId: bankAcc._id.toString(),
              debit: 0,
              credit: Number(effectiveBank),
              narration: `Bulk Paid via Bank/Cheque to ${supplier.name || supplier.businessName}`,
            },
          ],
          voucherDate: paymentDate ? new Date(paymentDate) : new Date(),
          voucherType: VOUCHER_TYPE.PAYMENT,
          referenceNumber: referenceNumber || `BULK-BANK-${Date.now()}`,
          narration: narration || `Bulk Payment (Bank/Cheque portion) to supplier (${allocations.length} bills)`,
          status: VOUCHER_STATUS.POSTED,
        });
        mirrorPaymentLegs.push({
          kind: "PAYMENT",
          mode: "BANK",
          amount: Number(effectiveBank),
          referenceNumber: referenceNumber || `BULK-BANK-${Date.now()}`,
          narration: narration || `Inter-company receipt via Bank/Cheque (${allocatedBillNos.join(", ")})`,
        });
      }
    }
  } else if (isCreditNoteMode) {
    const remainingToRedeem = await redeemCreditNotesAndDebitSupplier(actualTotalAllocated, {
      requireFound: true,
    });

    // If credit notes did not cover the full allocated total, post Payment JV for the remaining cash/UPI/bank portion
    if (remainingToRedeem > 0.001) {
      if (!paymentAccount) {
        paymentAccount = await getAccountForMode(paymentMode);
      }

      if (paymentAccount) {
        const cashBankLines = [
          {
            accountId: supplier.ledgerAccountId.toString(),
            debit: Number(remainingToRedeem),
            credit: 0,
            narration: narration || `Bulk Payment via ${paymentMode || "Cash"} balance (${allocations.length} bills)`,
          },
          {
            accountId: paymentAccount._id.toString(),
            debit: 0,
            credit: Number(remainingToRedeem),
            narration: narration || `Bulk Paid balance to supplier`,
          },
        ];

        await journalVoucherService.createJournalVoucher(workspaceId, companyId, userId, {
          lines: cashBankLines,
          voucherDate: paymentDate ? new Date(paymentDate) : new Date(),
          voucherType: VOUCHER_TYPE.PAYMENT,
          referenceNumber: referenceNumber || `BULK-${Date.now()}`,
          narration: narration || `Bulk Payment balance made to supplier (${allocations.length} bills)`,
          status: VOUCHER_STATUS.POSTED,
        });
        mirrorPaymentLegs.push({
          kind: "PAYMENT",
          mode: paymentMode === "CREDIT_NOTE" ? "CASH" : paymentMode || "CASH",
          amount: Number(remainingToRedeem),
          referenceNumber: referenceNumber || `BULK-${Date.now()}`,
          narration: narration || `Inter-company payment balance received (${allocatedBillNos.join(", ")})`,
        });
      }
    }
  } else {
    // Standard Payment Journal Voucher for CASH, UPI, BANK
    const lines = [
      {
        accountId: supplier.ledgerAccountId.toString(),
        debit: Number(actualTotalAllocated),
        credit: 0,
        narration: narration || `Bulk Payment via ${paymentMode || "Cash"}`,
      },
      {
        accountId: paymentAccount._id.toString(),
        debit: 0,
        credit: Number(actualTotalAllocated),
        narration: narration || `Bulk Paid to supplier`,
      }
    ];

    await journalVoucherService.createJournalVoucher(workspaceId, companyId, userId, {
      lines,
      voucherDate: paymentDate ? new Date(paymentDate) : new Date(),
      voucherType: VOUCHER_TYPE.PAYMENT,
      referenceNumber: referenceNumber || `BULK-${Date.now()}`,
      narration: narration || `Bulk Payment made to supplier (${allocations.length} bills)`,
      status: VOUCHER_STATUS.POSTED,
    });
    mirrorPaymentLegs.push({
      kind: "PAYMENT",
      mode: paymentMode || "CASH",
      amount: Number(actualTotalAllocated),
      referenceNumber: referenceNumber || `BULK-${Date.now()}`,
      narration: narration || `Inter-company receipt via ${paymentMode || "Cash"} (${allocatedBillNos.join(", ")})`,
    });
  }

  await syncInterCompanyCustomerLedgerOnPayment({
    workspaceId,
    buyerCompanyId: companyId,
    userId,
    supplier,
    paidBills,
    paymentLegs: mirrorPaymentLegs,
    redeemedCreditNotes: redeemedNoteDocs,
    paymentDate,
  });

  return {
    success: true,
    allocated: actualTotalAllocated,
    paymentMode,
    redeemedCreditNotes: redeemedNoteNumbers,
  };
};

const escapeRegex = (str) => String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const normalizePhone10 = (val) => {
  const digits = String(val || "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits;
};

const extractCompanyMobile = (company) => {
  return (
    company?.phones?.mobile ||
    company?.phones?.whatsapp ||
    company?.phone?.mobile ||
    (typeof company?.phone === "string" ? company.phone : "") ||
    ""
  ).trim();
};

const findMatchingSupplierForOriginCompany = (suppliers = [], originCompany = null) => {
  if (!originCompany || !Array.isArray(suppliers) || suppliers.length === 0) {
    return null;
  }

  const originPhone = normalizePhone10(extractCompanyMobile(originCompany));
  if (originPhone.length >= 7) {
    return (
      suppliers.find((s) => {
        const sMobile = normalizePhone10(s.mobile);
        const sAlt = normalizePhone10(s.alternateMobile);
        return (sMobile && sMobile === originPhone) || (sAlt && sAlt === originPhone);
      }) || null
    );
  }

  const originGst = (originCompany?.gstin || originCompany?.gstNumber || "").trim().toUpperCase();
  if (originGst) {
    const gstMatch = suppliers.find(
      (s) => (s.gstNumber || "").trim().toUpperCase() === originGst,
    );
    if (gstMatch) return gstMatch;
  }

  const originName = (originCompany?.name || originCompany?.legalName || "").trim().toLowerCase();
  if (originName) {
    const nameMatch = suppliers.find(
      (s) => (s.businessName || "").trim().toLowerCase() === originName,
    );
    if (nameMatch) return nameMatch;
  }

  return null;
};

const toSupplierSummary = (supplier, originCompany = null) => {
  if (supplier) {
    return {
      _id: supplier._id,
      id: supplier._id,
      businessName: supplier.businessName,
      name: supplier.businessName,
      gstNumber: supplier.gstNumber || "",
      mobile: supplier.mobile || "",
    };
  }

  const originName = (originCompany?.name || originCompany?.legalName || "Supplier Company").trim();
  const originGst = (originCompany?.gstin || originCompany?.gstNumber || "").trim().toUpperCase();
  const originMobile = extractCompanyMobile(originCompany);

  return {
    _id: null,
    id: null,
    businessName: originName,
    name: originName,
    gstNumber: originGst,
    mobile: originMobile,
  };
};

const mapSaleItemToPurchaseItem = (it) => {
  const qty = Number(it.qty || it.quantity || 0);
  const freeQty = Number(it.freeQty || 0);
  const rate = Number(it.rate || it.unitPrice || it.price || 0);
  const mrp = Number(it.mrp || rate);
  const gst = Number(it.gst || it.gstRate || it.hsnTaxpercent || 0);
  const disc = Number(it.disc || it.discount || it.itemDiscount || 0);
  const amount = Number(it.amount || it.total || qty * rate);
  const hsn = it.hsn ? String(it.hsn).trim() : (it.hsnCode ? String(it.hsnCode).trim() : "3004");
  const pack = it.pack || it.packSize || "";
  const name = it.name || it.productName || it.displayName || "Medicine";
  const batch = it.batch || it.batchNo || "";
  const expiry = it.expiry || it.expDate || it.expiryDate || "";

  const calculatedSch = (qty > 0 && freeQty > 0)
    ? Number(((freeQty / (qty + freeQty)) * 100).toFixed(2))
    : 0;
  const resolvedScheme = Number(
    it.saleScheme ||
    it.schPct ||
    it.schemeDiscountPercent ||
    it.schemePercent ||
    it.schemeDisc ||
    it.scheme ||
    calculatedSch ||
    0
  );

  return {
    productId: it.productId || it.product_id || it.workspaceProductId || null,
    name,
    pack,
    batch,
    expiry,
    qty,
    freeQty,
    schPct: resolvedScheme,
    disc,
    cRatePct: 0,
    mrp,
    hsn,
    gst,
    rate,
    amount,
    rateA: Number(it.rateA || rate),
    rateB: Number(it.rateB || rate),
    rateC: Number(it.rateC || rate),
    finalRateA: Number(it.finalRateA || 0),
    finalRateB: Number(it.finalRateB || 0),
    finalRateC: Number(it.finalRateC || 0),
    saleScheme: resolvedScheme,
    schemeDiscountPercent: resolvedScheme,
  };
};

/**
 * Reconcile pending SalesInvoices / SupplierSaleBills that already have an active PurchaseBill.
 */
const reconcileAcceptedIncomingConsignments = async (destinationObjId) => {
  try {
    const [pendingSupBills, pendingInvoices] = await Promise.all([
      SupplierSaleBill.find({
        buyerCompanyId: destinationObjId,
        status: "DISPATCHED",
        inwardStatus: { $in: ["PENDING", "NONE", null] },
      })
        .select("_id supplierId billNo")
        .lean(),
      SalesInvoice.find({
        destinationCompanyId: destinationObjId,
        companyId: { $ne: destinationObjId },
        isDeleted: { $ne: true },
        status: { $ne: "Cancelled" },
        inwardStatus: { $in: ["PENDING", "NONE", null] },
      })
        .select("_id")
        .lean(),
    ]);

    const pendingIds = [
      ...(pendingSupBills || []).map((d) => d._id),
      ...(pendingInvoices || []).map((d) => d._id),
    ];
    if (pendingIds.length === 0) return;

    const orClauses = [{ originSaleInvoiceId: { $in: pendingIds } }];
    for (const supBill of pendingSupBills || []) {
      const cleanBillNo = String(supBill.billNo || "").trim();
      if (supBill.supplierId && cleanBillNo) {
        orClauses.push({
          supplierId: supBill.supplierId,
          supplierInvoiceNo: cleanBillNo,
        });
      }
    }

    const matchingBills = await PurchaseBill.find({
      companyId: destinationObjId,
      isDeleted: { $ne: true },
      $or: orClauses,
    })
      .select("_id purchaseBillNo originSaleInvoiceId supplierId supplierInvoiceNo createdAt createdBy")
      .lean();

    if (!matchingBills || matchingBills.length === 0) return;

    const pbByOriginId = new Map();
    const pbBySupplierKey = new Map();
    for (const pb of matchingBills) {
      if (pb.originSaleInvoiceId) {
        pbByOriginId.set(String(pb.originSaleInvoiceId), pb);
      }
      const cleanInv = String(pb.supplierInvoiceNo || "").trim().toLowerCase();
      if (pb.supplierId && cleanInv) {
        pbBySupplierKey.set(`${String(pb.supplierId)}:${cleanInv}`, pb);
      }
    }

    const ops = [];
    for (const supBill of pendingSupBills || []) {
      const supKey =
        supBill.supplierId && supBill.billNo
          ? `${String(supBill.supplierId)}:${String(supBill.billNo).trim().toLowerCase()}`
          : "";
      const pb =
        pbByOriginId.get(String(supBill._id)) ||
        (supKey ? pbBySupplierKey.get(supKey) : null);
      if (!pb) continue;

      ops.push(
        SupplierSaleBill.updateOne(
          {
            _id: supBill._id,
            inwardStatus: { $in: ["PENDING", "NONE", null] },
          },
          {
            $set: {
              inwardStatus: "ACCEPTED",
              linkedPurchaseBillId: pb._id,
              linkedPurchaseBillNo: pb.purchaseBillNo,
              inwardAcceptedAt: pb.createdAt || new Date(),
              inwardAcceptedBy: pb.createdBy || null,
            },
          }
        )
      );
    }

    for (const inv of pendingInvoices || []) {
      const pb = pbByOriginId.get(String(inv._id));
      if (!pb) continue;
      ops.push(
        SalesInvoice.updateOne(
          {
            _id: inv._id,
            inwardStatus: { $in: ["PENDING", "NONE", null] },
          },
          {
            $set: {
              inwardStatus: "ACCEPTED",
              inwardPurchaseBillId: pb._id,
              inwardPurchaseBillNo: pb.purchaseBillNo,
              inwardAcceptedAt: pb.createdAt || new Date(),
              inwardAcceptedBy: pb.createdBy || null,
            },
          }
        )
      );
    }

    if (ops.length > 0) {
      await Promise.all(ops);
    }
  } catch (err) {
    console.warn("[Incoming Purchases] Reconciliation warning:", err?.message);
  }
};

/**
 * Get paginated list of Incoming Inter-Company Purchases (Sales Invoices billed by other PharmaERP companies)
 */
const getIncomingConsignments = async (workspaceId, companyId, query = {}) => {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.max(1, parseInt(query.limit, 10) || 20);
  const skip = (page - 1) * limit;

  const destinationObjId = new mongoose.Types.ObjectId(companyId);

  await reconcileAcceptedIncomingConsignments(destinationObjId);

  const baseFilter = {
    destinationCompanyId: destinationObjId,
    companyId: { $ne: destinationObjId },
    isDeleted: { $ne: true },
    status: { $ne: "Cancelled" },
  };

  const filter = { ...baseFilter };

  const statusParam = query.status ? String(query.status).trim() : "PENDING";
  if (statusParam.toLowerCase() !== "all") {
    const requested = statusParam
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    if (requested.includes("PENDING")) {
      filter.inwardStatus = { $in: [...requested, null] };
    } else if (requested.length > 1) {
      filter.inwardStatus = { $in: requested };
    } else if (requested.length === 1) {
      filter.inwardStatus = requested[0];
    }
  }

  if (query.search) {
    const s = String(query.search).trim();
    const regex = new RegExp(escapeRegex(s), "i");
    filter.$or = [
      { invoiceNo: regex },
      { "items.name": regex },
      { "items.batch": regex },
    ];
  }

  const [invoices, total, destinationSuppliers, pendingCount] = await Promise.all([
    SalesInvoice.find(filter)
      .populate("companyId", "name legalName gstin gstNumber code address phones email")
      .populate("branchId", "name branchCode address")
      .populate("inwardPurchaseBillId", "purchaseBillNo status grandTotal createdAt")
      .sort({ createdAt: -1, date: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    SalesInvoice.countDocuments(filter),
    Supplier.find({
      workspaceId: new mongoose.Types.ObjectId(workspaceId),
      companyId: destinationObjId,
      isDeleted: false,
    })
      .select("_id businessName mobile alternateMobile gstNumber")
      .lean(),
    SalesInvoice.countDocuments({
      ...baseFilter,
      inwardStatus: { $in: ["PENDING", null] },
    }),
  ]);

  // Also include dispatched Sale Bills from the Supplier Panel
  const supBillBaseFilter = {
    buyerCompanyId: destinationObjId,
    status: "DISPATCHED",
  };
  const supBillFilter = { ...supBillBaseFilter };
  if (statusParam.toLowerCase() !== "all") {
    const requested = statusParam
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    if (requested.includes("PENDING")) {
      supBillFilter.inwardStatus = { $in: [...requested, null] };
    } else if (requested.length > 0) {
      supBillFilter.inwardStatus = { $in: requested };
    }
  }
  if (query.search) {
    const s = String(query.search).trim();
    const regex = new RegExp(escapeRegex(s), "i");
    supBillFilter.$or = [
      { billNo: regex },
      { poNumber: regex },
      { "items.productName": regex },
      { "items.batchNo": regex },
    ];
  }

  const [supBills, supBillTotal, supBillPendingCount] = await Promise.all([
    SupplierSaleBill.find(supBillFilter)
      .populate("supplierUserId", "businessName gstNumber mobile email address city state")
      .populate("supplierId", "businessName mobile gstNumber supplierCode")
      .populate("branchId", "name branchCode address")
      .sort({ dispatchedAt: -1, createdAt: -1 })
      .lean(),
    SupplierSaleBill.countDocuments(supBillFilter),
    SupplierSaleBill.countDocuments({
      ...supBillBaseFilter,
      inwardStatus: { $in: ["PENDING", null] },
    }),
  ]);

  const wsProdById = new Map();
  const wsProdByName = new Map();

  const itemNames = new Set();
  const sameWorkspaceProductIds = [];
  for (const doc of invoices || []) {
    const sameWs = !doc.workspaceId || String(doc.workspaceId) === String(workspaceId);
    for (const it of doc.items || []) {
      const cleanName = String(it.name || it.productName || it.displayName || "").trim();
      if (cleanName) itemNames.add(cleanName);
      if (sameWs && (it.productId || it.product_id || it.workspaceProductId)) {
        sameWorkspaceProductIds.push(it.productId || it.product_id || it.workspaceProductId);
      }
    }
  }

  if (itemNames.size > 0 || sameWorkspaceProductIds.length > 0) {
    try {
      const nameRegexes = Array.from(itemNames).map(
        (n) => new RegExp(`^${escapeRegex(n)}$`, "i"),
      );
      const orClauses = [];
      if (nameRegexes.length > 0) orClauses.push({ name: { $in: nameRegexes } });
      if (sameWorkspaceProductIds.length > 0) orClauses.push({ _id: { $in: sameWorkspaceProductIds } });

      const wsProducts = await WorkspaceProduct.find({
        workspaceId: new mongoose.Types.ObjectId(workspaceId),
        isDeleted: false,
        $or: orClauses,
      })
        .select("_id name rateCPercentage retailerMarginPercent stockistMarginPercent")
        .lean();

      for (const wp of wsProducts || []) {
        wsProdById.set(String(wp._id), wp);
        const key = String(wp.name || "").trim().toLowerCase();
        if (key && !wsProdByName.has(key)) {
          wsProdByName.set(key, wp);
        }
      }
    } catch (wpErr) {
      console.warn("[Incoming Purchases] Buyer WorkspaceProduct lookup warning:", wpErr?.message);
    }
  }

  const mapped = (invoices || []).map((doc) => {
    const originCompany = doc.companyId && typeof doc.companyId === "object" ? doc.companyId : null;
    const originCompId = originCompany?._id || doc.companyId;
    const matchedSupplier = findMatchingSupplierForOriginCompany(destinationSuppliers, originCompany);
    const resolvedSupplier = toSupplierSummary(matchedSupplier, originCompany);

    const isCrossWorkspace =
      doc.workspaceId &&
      String(doc.workspaceId) !== String(workspaceId);
    const cartItems = (doc.items || []).map((it) => {
      const mappedItem = mapSaleItemToPurchaseItem(it);
      const nameKey = String(mappedItem.name || "").trim().toLowerCase();
      const matchedWsProd =
        (!isCrossWorkspace && mappedItem.productId && wsProdById.get(String(mappedItem.productId))) ||
        (nameKey ? wsProdByName.get(nameKey) : null) ||
        null;

      if (matchedWsProd) {
        mappedItem.productId = matchedWsProd._id;
        const wsCRatePct = Number(matchedWsProd.rateCPercentage) || 0;
        mappedItem.cRatePct = wsCRatePct;
        mappedItem.rateCPercentage = wsCRatePct;
      } else {
        if (isCrossWorkspace) {
          mappedItem.productId = null;
        }
        mappedItem.cRatePct = 0;
        mappedItem.rateCPercentage = 0;
      }

      return {
        id: `${it.productId || it._id || Date.now()}-${Math.random()}`,
        ...mappedItem,
        retailerMarginPercent: Number(matchedWsProd?.retailerMarginPercent) || 20,
        stockistMarginPercent: Number(matchedWsProd?.stockistMarginPercent) || 10,
      };
    });

    const paymentInfo = extractInvoicePaymentBreakdown(doc);

    return {
      _id: doc._id,
      invoiceNo: doc.invoiceNo,
      originCompany: {
        _id: originCompId,
        name: originCompany?.name || "Supplier Company",
        legalName: originCompany?.legalName || "",
        gstNumber: originCompany?.gstin || originCompany?.gstNumber || "",
        mobile: extractCompanyMobile(originCompany),
        address: originCompany?.address || {},
        phones: originCompany?.phones || {},
      },
      originBranch: {
        _id: doc.branchId?._id || doc.branchId,
        name: doc.branchId?.name || "Main Branch",
        branchCode: doc.branchId?.branchCode || "",
      },
      supplier: resolvedSupplier,
      cartItems,
      date: doc.date,
      subtotal: doc.subtotal || 0,
      discount: doc.discount || 0,
      schemeDiscount: doc.schemeDiscount || 0,
      tax: doc.tax || 0,
      grandTotal: doc.grandTotal || 0,
      ...paymentInfo,
      itemCount: (doc.items || []).length,
      items: doc.items || [],
      inwardStatus: doc.inwardStatus || "PENDING",
      inwardPurchaseBillId: doc.inwardPurchaseBillId?._id || doc.inwardPurchaseBillId || null,
      inwardPurchaseBillNo: doc.inwardPurchaseBillNo || doc.inwardPurchaseBillId?.purchaseBillNo || null,
      inwardAcceptedAt: doc.inwardAcceptedAt || null,
      inwardRejectedAt: doc.inwardRejectedAt || null,
      inwardRejectionReason: doc.inwardRejectionReason || null,
      createdAt: doc.createdAt,
    };
  });

  const mappedSupBills = (supBills || []).map((doc) => {
    const supUser = doc.supplierUserId && typeof doc.supplierUserId === "object" ? doc.supplierUserId : null;
    const supRec = doc.supplierId && typeof doc.supplierId === "object" ? doc.supplierId : null;
    const brRec = doc.branchId && typeof doc.branchId === "object" ? doc.branchId : null;
    const totals = doc.totals || {};

    const items = (doc.items || []).map((it) => {
      const qty = Math.max(0, Number(it.qty) || 0);
      const freeQty = Math.max(0, Number(it.freeQty) || 0);
      const rate = Math.max(0, Number(it.rate) || 0);
      const disc = Math.min(100, Math.max(0, Number(it.discountPercent ?? it.disc ?? 0)));
      const gst = Math.max(0, Number(it.gstPercent ?? it.gst ?? 0));
      const taxable = qty * rate * (1 - disc / 100);
      const amount = Math.round((taxable * (1 + gst / 100) + Number.EPSILON) * 100) / 100;
      return {
        id: `${doc._id}-${it.sku || it.productName || Math.random()}`,
        productId: null,
        name: String(it.productName || it.name || "Item").trim(),
        pack: String(it.pack || "").trim(),
        batch: String(it.batchNo || it.batch || "DISPATCH").trim(),
        expiry: String(it.expiry || "").trim(),
        qty,
        freeQty,
        schPct: 0,
        disc,
        cRatePct: 0,
        rateCPercentage: 0,
        mrp: Math.max(0, Number(it.mrp) || 0),
        hsn: String(it.hsn || "3004").trim(),
        gst,
        rate,
        amount,
      };
    });

    return {
      _id: doc._id,
      sourceType: "SUPPLIER_PANEL",
      invoiceNo: doc.billNo,
      poNumber: doc.poNumber || "",
      originCompany: {
        _id: supUser?._id || doc.supplierUserId,
        name: supUser?.businessName || supRec?.businessName || "Supplier Panel",
        legalName: supUser?.businessName || "",
        gstNumber: supUser?.gstNumber || supRec?.gstNumber || "",
        mobile: supUser?.mobile || supRec?.mobile || "",
        address: { addressLine1: supUser?.address || "", city: supUser?.city || "", state: supUser?.state || "" },
      },
      originBranch: {
        _id: brRec?._id || doc.branchId || null,
        name: brRec?.name || doc.destination?.branchName || "Supplier Panel",
        branchCode: brRec?.branchCode || doc.destination?.branchCode || "SUP",
      },
      supplier: supRec
        ? {
            _id: supRec._id,
            businessName: supRec.businessName,
            mobile: supRec.mobile || "",
            gstNumber: supRec.gstNumber || "",
            supplierCode: supRec.supplierCode || "",
          }
        : {
            _id: null,
            businessName: supUser?.businessName || "Supplier Panel",
            mobile: supUser?.mobile || "",
            gstNumber: supUser?.gstNumber || "",
          },
      cartItems: items,
      date: doc.billDate,
      subtotal: Number(totals.subtotal || totals.taxableTotal || totals.grandTotal) || 0,
      discount: Number(totals.totalDiscount) || 0,
      schemeDiscount: 0,
      tax: Number(totals.totalGst) || 0,
      grandTotal: Number(totals.grandTotal) || 0,
      paidAmount: 0,
      amountDue: Number(totals.grandTotal) || 0,
      paymentMode: "CREDIT",
      paymentStatus: "UNPAID",
      itemCount: items.length,
      items,
      inwardStatus: doc.inwardStatus || "PENDING",
      inwardPurchaseBillId: doc.linkedPurchaseBillId || null,
      inwardPurchaseBillNo: doc.linkedPurchaseBillNo || null,
      inwardAcceptedAt: doc.inwardAcceptedAt || null,
      inwardRejectedAt: doc.inwardRejectedAt || null,
      inwardRejectionReason: doc.inwardRejectionReason || null,
      createdAt: doc.dispatchedAt || doc.createdAt,
    };
  });

  const combined = [...mapped, ...mappedSupBills].sort(
    (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0),
  );
  const combinedTotal = total + supBillTotal;
  const combinedPending = pendingCount + supBillPendingCount;

  return {
    data: combined,
    total: combinedTotal,
    page,
    limit,
    totalPages: Math.ceil(combinedTotal / limit) || 1,
    pendingCount: combinedPending,
  };
};

/**
 * Accept an Incoming Purchase and materialize it as a DRAFT Purchase Bill in the receiving company
 */
const acceptIncomingConsignment = async (
  invoiceId,
  workspaceId,
  destinationCompanyId,
  targetBranchId,
  userId,
  options = {}
) => {
  if (!mongoose.Types.ObjectId.isValid(invoiceId)) {
    throw new ApiError(400, "Invalid invoice ID");
  }

  const destinationObjId = new mongoose.Types.ObjectId(destinationCompanyId);
  const invoice = await SalesInvoice.findOne({
    _id: invoiceId,
    destinationCompanyId: destinationObjId,
    isDeleted: { $ne: true },
  });

  if (!invoice) {
    // Check if this is a dispatched Sale Bill from the Supplier Panel
    const supBill = await SupplierSaleBill.findOne({
      _id: invoiceId,
      buyerCompanyId: destinationObjId,
      status: "DISPATCHED",
    });

    if (!supBill) {
      throw new ApiError(404, "Incoming consignment record not found");
    }
    if (supBill.inwardStatus === "ACCEPTED") {
      throw new ApiError(
        400,
        `This consignment has already been accepted as purchase bill #${supBill.linkedPurchaseBillNo || ""}`
      );
    }
    if (supBill.inwardStatus === "REJECTED") {
      throw new ApiError(400, "Cannot accept an incoming purchase that has already been rejected");
    }

    // Reuse an already-created PB if one was linked before this queue integration
    if (supBill.linkedPurchaseBillId) {
      const existingPb = await PurchaseBill.findOne({
        _id: supBill.linkedPurchaseBillId,
        isDeleted: { $ne: true },
      });
      if (existingPb) {
        supBill.inwardStatus = "ACCEPTED";
        supBill.inwardAcceptedAt = new Date();
        supBill.inwardAcceptedBy = new mongoose.Types.ObjectId(userId);
        await supBill.save();
        return {
          success: true,
          purchaseBill: existingPb,
          invoiceNo: supBill.billNo,
        };
      }
    }

    let resolvedSupBranchId = supBill.branchId || targetBranchId || options.branchId || null;
    if (!resolvedSupBranchId) {
      try {
        const activeBranches = await branchRepository.getCompanyBranches(destinationCompanyId);
        if (Array.isArray(activeBranches) && activeBranches.length > 0) {
          resolvedSupBranchId = activeBranches[0]._id;
        }
      } catch {}
    }

    let supRec = supBill.supplierId
      ? await Supplier.findOne({ _id: supBill.supplierId, companyId: destinationObjId, isDeleted: false }).lean()
      : null;
    if (!supRec) {
      const supUser = await SupplierUser.findById(supBill.supplierUserId).lean();
      supRec = await Supplier.create({
        workspaceId,
        companyId: destinationCompanyId,
        branchId: resolvedSupBranchId || null,
        supplierCode: `SUP-${Date.now().toString().slice(-4)}`,
        businessName: supUser?.businessName || "Supplier Panel Vendor",
        mobile: supUser?.mobile || null,
        email: supUser?.email || null,
        gstNumber: supUser?.gstNumber || null,
        creditDays: 30,
        supplierType: "distributor",
      });
    }

    const supTotals = supBill.totals || {};
    const pbItems = (supBill.items || []).map((it) => {
      const qty = Math.max(0, Number(it.qty) || 0);
      const freeQty = Math.max(0, Number(it.freeQty) || 0);
      const rate = Math.max(0, Number(it.rate) || 0);
      const disc = Math.min(100, Math.max(0, Number(it.discountPercent ?? it.disc ?? 0)));
      const gst = Math.max(0, Number(it.gstPercent ?? it.gst ?? 0));
      const taxable = qty * rate * (1 - disc / 100);
      return {
        productId: null,
        name: String(it.productName || it.name || "Item").trim(),
        pack: String(it.pack || "").trim(),
        batch: String(it.batchNo || it.batch || "DISPATCH").trim(),
        expiry: String(it.expiry || "").trim(),
        qty,
        freeQty,
        schPct: 0,
        disc,
        cRatePct: 0,
        mrp: Math.max(0, Number(it.mrp) || 0),
        hsn: String(it.hsn || "3004").trim(),
        gst,
        rate,
        amount: Math.round((taxable * (1 + gst / 100) + Number.EPSILON) * 100) / 100,
      };
    });

    const billPayload = {
      supplierId: supRec._id,
      branchId: resolvedSupBranchId,
      supplierInvoiceNo: supBill.billNo,
      invoiceDate: supBill.billDate || new Date().toISOString().slice(0, 10),
      rateBasis: "PTS",
      items: pbItems,
      grossTotal: Number(supTotals.subtotal || supTotals.grandTotal) || 0,
      schemeDiscount: 0,
      tradeDiscount: Number(supTotals.totalDiscount) || 0,
      taxableSubtotal: Number(supTotals.taxableTotal || supTotals.grandTotal) || 0,
      taxableAfterExtraDisc: Number(supTotals.taxableTotal || supTotals.grandTotal) || 0,
      totalGst: Number(supTotals.totalGst) || 0,
      grandTotal: Number(supTotals.grandTotal) || 0,
      amountPaid: 0,
      amountDue: Number(supTotals.grandTotal) || 0,
      paymentMode: "CREDIT",
      paymentStatus: "UNPAID",
      status: "DRAFT",
      isInterCompany: false,
      originSaleInvoiceId: supBill._id,
    };

    const createdBill = await createPurchaseBill(workspaceId, destinationCompanyId, userId, billPayload);

    supBill.inwardStatus = "ACCEPTED";
    supBill.linkedPurchaseBillId = createdBill._id;
    supBill.linkedPurchaseBillNo = createdBill.purchaseBillNo;
    supBill.inwardAcceptedAt = new Date();
    supBill.inwardAcceptedBy = new mongoose.Types.ObjectId(userId);
    await supBill.save();

    return {
      success: true,
      purchaseBill: createdBill,
      invoiceNo: supBill.billNo,
    };
  }

  if (invoice.status === "Cancelled") {
    throw new ApiError(400, "Cannot accept a cancelled sale bill");
  }

  if (invoice.inwardStatus === "ACCEPTED") {
    throw new ApiError(
      400,
      `This consignment has already been accepted as purchase bill #${invoice.inwardPurchaseBillNo || ""}`
    );
  }

  if (invoice.inwardStatus === "REJECTED") {
    throw new ApiError(400, "Cannot accept an incoming purchase that has already been rejected");
  }

  // 1. Resolve Destination Branch
  let resolvedBranchId = targetBranchId || options.branchId || null;
  if (!resolvedBranchId) {
    try {
      const activeBranches = await branchRepository.getCompanyBranches(destinationCompanyId);
      if (Array.isArray(activeBranches) && activeBranches.length > 0) {
        resolvedBranchId = activeBranches[0]._id;
      }
    } catch {}
  }

  // 2. Resolve or provision Supplier record in destination company (phone-first)
  const originCompany = await Company.findById(invoice.companyId).lean();
  const originGst = (originCompany?.gstin || originCompany?.gstNumber || "").trim().toUpperCase();
  const originName = (originCompany?.name || originCompany?.legalName || "").trim();
  const originMobile = extractCompanyMobile(originCompany);

  const destinationSuppliers = await Supplier.find({
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    companyId: destinationObjId,
    isDeleted: false,
  }).lean();

  let supplier = findMatchingSupplierForOriginCompany(destinationSuppliers, originCompany);

  if (!supplier) {
    const nextCode = `SUP-${Date.now().toString().slice(-4)}`;
    supplier = await Supplier.create({
      workspaceId,
      companyId: destinationCompanyId,
      branchId: resolvedBranchId || null,
      supplierCode: nextCode,
      businessName: originName || "Inter-Company Supplier",
      mobile: originMobile || null,
      email: originCompany?.email || null,
      gstNumber: originGst || null,
      panNumber: originGst && originGst.length >= 10 ? originGst.substring(2, 12) : null,
      contactPerson: originName || "Inter-Company",
      address: originCompany?.address || {},
      creditDays: 30,
      supplierType: "distributor",
    });
  }

  // 3. Map line items (clear seller-workspace productId when buyer is in a different workspace so resolveOrProvisionItems resolves in buyer's catalog)
  const isCrossWorkspace =
    invoice.workspaceId &&
    String(invoice.workspaceId) !== String(workspaceId);
  const mappedItems = (invoice.items || []).map((it) => {
    const mapped = mapSaleItemToPurchaseItem(it);
    if (isCrossWorkspace) {
      mapped.productId = null;
    }
    return mapped;
  });

  // 4. Create Purchase Bill in DRAFT status (un-ingested so user can review/edit first)
  const paymentBreakdown = extractInvoicePaymentBreakdown(invoice);
  const billPayload = {
    supplierId: supplier._id,
    branchId: resolvedBranchId,
    supplierInvoiceNo: invoice.invoiceNo,
    invoiceDate: invoice.date ? new Date(invoice.date).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10),
    rateBasis: "PTS",
    items: mappedItems,
    grossTotal: invoice.subtotal || invoice.grandTotal,
    schemeDiscount: Number(invoice.schemeDiscount) || 0,
    tradeDiscount: invoice.discount || 0,
    taxableSubtotal: invoice.subtotal || 0,
    taxableAfterExtraDisc: invoice.subtotal || 0,
    totalGst: invoice.tax || 0,
    grandTotal: invoice.grandTotal || 0,
    amountPaid: paymentBreakdown.paidAmount,
    amountDue: paymentBreakdown.amountDue,
    paymentMode: paymentBreakdown.paymentMode,
    paymentStatus: paymentBreakdown.paymentStatus,
    paymentSplits: paymentBreakdown.paymentSplits,
    cashDenominations: paymentBreakdown.cashDenominations,
    changeDenominations: paymentBreakdown.changeDenominations,
    status: "DRAFT",
    isInterCompany: true,
    originSaleInvoiceId: invoice._id,
    originCompanyId: originCompany?._id || invoice.companyId,
  };

  const createdBill = await createPurchaseBill(workspaceId, destinationCompanyId, userId, billPayload);

  // 5. Only ingest stock if explicitly requested
  if (options.ingestStock === true) {
    try {
      await ingestPurchaseBill(createdBill._id, workspaceId, destinationCompanyId, resolvedBranchId, userId);
      createdBill.inventoryMaterialized = true;
      await createdBill.save();
    } catch (ingestErr) {
      console.warn("[Inward Acceptance] Auto-ingest warning:", ingestErr?.message);
    }
  }

  // 6. Update SalesInvoice inward tracking fields
  invoice.inwardStatus = "ACCEPTED";
  invoice.inwardPurchaseBillId = createdBill._id;
  invoice.inwardPurchaseBillNo = createdBill.purchaseBillNo;
  invoice.inwardAcceptedAt = new Date();
  invoice.inwardAcceptedBy = new mongoose.Types.ObjectId(userId);
  await invoice.save();

  return {
    success: true,
    purchaseBill: createdBill,
    invoiceNo: invoice.invoiceNo,
  };
};

/**
 * Reject an Incoming Purchase with a mandatory rejection reason
 */
const rejectIncomingConsignment = async (
  invoiceId,
  workspaceId,
  destinationCompanyId,
  userId,
  payload = {}
) => {
  if (!mongoose.Types.ObjectId.isValid(invoiceId)) {
    throw new ApiError(400, "Invalid invoice ID");
  }

  const reason = String(payload?.reason || "").trim();
  if (!reason) {
    throw new ApiError(400, "Rejection reason is required");
  }

  const destinationObjId = new mongoose.Types.ObjectId(destinationCompanyId);

  const updated = await SalesInvoice.findOneAndUpdate(
    {
      _id: invoiceId,
      destinationCompanyId: destinationObjId,
      isDeleted: { $ne: true },
      status: { $ne: "Cancelled" },
      inwardStatus: { $in: ["PENDING", null] },
    },
    {
      $set: {
        inwardStatus: "REJECTED",
        inwardRejectionReason: reason,
        inwardRejectedAt: new Date(),
        inwardRejectedBy: userId ? new mongoose.Types.ObjectId(userId) : null,
      },
    },
    { new: true }
  );

  if (updated) {
    return updated;
  }

  const existing = await SalesInvoice.findOne({
    _id: invoiceId,
    destinationCompanyId: destinationObjId,
    isDeleted: { $ne: true },
  }).lean();

  if (!existing) {
    const supRejected = await SupplierSaleBill.findOneAndUpdate(
      {
        _id: invoiceId,
        buyerCompanyId: destinationObjId,
        status: "DISPATCHED",
        inwardStatus: { $in: ["PENDING", null] },
      },
      {
        $set: {
          inwardStatus: "REJECTED",
          inwardRejectionReason: reason,
          inwardRejectedAt: new Date(),
          inwardRejectedBy: userId ? new mongoose.Types.ObjectId(userId) : null,
        },
      },
      { new: true },
    );
    if (supRejected) {
      return supRejected;
    }
    throw new ApiError(404, "Incoming purchase record not found");
  }
  if (existing.status === "Cancelled") {
    throw new ApiError(400, "Cannot reject a cancelled sale bill");
  }
  if (existing.inwardStatus === "ACCEPTED") {
    throw new ApiError(400, "Cannot reject an incoming purchase that has already been accepted");
  }
  if (existing.inwardStatus === "REJECTED") {
    throw new ApiError(400, "This incoming purchase has already been rejected");
  }

  throw new ApiError(400, "Incoming purchase cannot be rejected in its current state");
};

const purchaseBillService = {
  createPurchaseBill,
  updatePurchaseBill,
  getPurchaseBills,
  getPurchaseBillById,
  getBillTransferRequests,
  ingestPurchaseBill,
  getPurchaseHistory,
  payPurchaseBill,
  bulkPayPurchaseBills,
  getIncomingConsignments,
  acceptIncomingConsignment,
  rejectIncomingConsignment,
  extractInvoicePaymentBreakdown,
  extractInvoiceCashDenominations,
  normalizeCashDenominations,
  normalizePurchasePaymentFields,
};

export default purchaseBillService;

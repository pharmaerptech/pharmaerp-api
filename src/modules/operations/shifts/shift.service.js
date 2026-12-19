import { Shift } from "./shift.model.js";
import { BusinessDay } from "../business-days/businessDay.model.js";
import { getOpenBusinessDay } from "../business-days/businessDay.service.js";
import SalesInvoice from "../../sales/invoices/models/invoice.model.js";
import SalesReturn from "../../sales/returns/models/salesReturn.model.js";
import BankTransaction from "../../finance/treasury/bank-management/bank-transactions/models/bankTransaction.model.js";
import branchCashService from "../../finance/treasury/cash-management/branch-cash/services/branchCash.service.js";
import ApiError from "../../../utils/ApiError.js";
import { getTimePeriod, periodIdToLabel } from "../../../utils/timePeriod.js";
import { getBusinessDateRange } from "../../../utils/businessDate.js";
import { getTodayISTString } from "../../../utils/istDate.js";
import {
  getSessionISTDate,
  isBusinessDayForTodayIST,
} from "../shared/sessionGuard.js";
import {
  fetchShiftOperationalCashBuckets,
  computeExpectedDrawerCash,
} from "../shared/shiftCashSummary.helper.js";

import branchCashRepository from "../../finance/treasury/cash-management/branch-cash/repositories/branchCash.repository.js";
import journalPostingService from "../../finance/journal-vouchers/services/journalPosting.service.js";
import PaymentQr from "../../finance/treasury/payment-qr/models/paymentQr.model.js";
import CustomerAdvanceTransaction from "../../parties/customers/models/customerAdvanceTransaction.model.js";
import bankTransactionService from "../../finance/treasury/bank-management/bank-transactions/services/bankTransaction.service.js";
import BankAccount from "../../finance/treasury/bank-management/bank-accounts/models/bankAccount.model.js";
// Register referenced schemas used by .populate() when invoked from cron or CLI scripts
import "../../parties/customers/models/customer.model.js";
import "../../platform/global-catalog/bank-master/models/bankMaster.model.js";
import "../../core/users/models/user.model.js";
import { getUpiClearingAccount } from "../../finance/treasury/shared/findOrCreateSystemAccount.js";
import {
  BANK_TRANSACTION_TYPE,
  BANK_TRANSACTION_DIRECTION,
  BANK_TRANSACTION_STATUS,
  BANK_TRANSACTION_PAYMENT_MODE,
  BANK_TRANSACTION_CATEGORY,
} from "../../finance/treasury/bank-management/bank-transactions/constants/bankTransaction.constant.js";

export const openShift = async (data) => {
  const { workspaceId, companyId, branchId } = data;

  // Guard 1: An OPEN Business Day for TODAY (IST) must exist for this branch.
  const openDay = await getOpenBusinessDay(branchId);
  if (!openDay) {
    throw new ApiError(400, "No open Business Day found for this branch. Please open today's Business Day first before starting a shift.");
  }
  if (!isBusinessDayForTodayIST(openDay)) {
    const expiredIst = getSessionISTDate(openDay, "businessDate");
    const err = new ApiError(
      409,
      `Business Day (${expiredIst}) expired at 12:00 AM IST and is on hold until closed. Please close it and open today's Business Day (${getTodayISTString()}) first.`
    );
    err.code = "BUSINESS_DAY_EXPIRED_MIDNIGHT";
    throw err;
  }
  if (openDay.status === "closing") {
    throw new ApiError(400, "Business Day closing is currently in progress. Cannot open a new shift.");
  }

  // Guard 2: Ensure no currently active shift (open or closing) for this branch
  const existingActiveShift = await Shift.findOne({
    branchId,
    status: { $in: ["open", "closing"] },
  });
  if (existingActiveShift) {
    if (existingActiveShift.status === "closing") {
      throw new ApiError(400, "The previous shift is currently in the closing process. Please complete or abort shift closing first.");
    }
    throw new ApiError(400, "An open shift already exists for this branch. Please close it first.");
  }

  // Ensure BranchCash is initialized for this branch (idempotent)
  if (branchId) {
    try {
      await branchCashService.initializeBranchCash(
        workspaceId,
        companyId,
        data.openedBy || data.createdBy,
        branchId,
        null // branch name not required for idempotent init
      );
    } catch (err) {
      console.warn("[Shift] Could not ensure BranchCash for branch:", err.message);
    }
  }

  // Resolve opening denominations and ensure openingFloatAmount is exact denomination sum
  let openingDenominations = data.openingDenominations || [];
  let openingFloatAmount = Number(data.openingFloatAmount) || 0;

  if (openingDenominations.length > 0) {
    openingFloatAmount = openingDenominations.reduce(
      (sum, d) => sum + (Number(d.denomination) || 0) * (Number(d.count || d.quantity) || 0),
      0
    );
  } else if (branchId) {
    try {
      const branchBalance = await branchCashRepository.findBalanceByBranchId(branchId, companyId);
      if (branchBalance?.runningDenominations?.length > 0) {
        openingDenominations = branchBalance.runningDenominations.map((d) => ({
          denomination: d.denomination,
          count: d.quantity,
          amount: d.subtotal || (d.denomination * d.quantity),
        }));
        openingFloatAmount = openingDenominations.reduce((sum, d) => sum + (d.amount || 0), 0);
      }
    } catch (e) {
      console.warn("[Shift] Could not fetch runningDenominations for openShift:", e.message);
    }
  }

  const shift = await Shift.create({
    ...data,
    // Derive date & istDate strictly from the active today Business Day
    date: openDay.businessDate,
    istDate: getSessionISTDate(openDay, "businessDate") || getTodayISTString(),
    businessDayId: openDay._id,
    openingFloatAmount,
    openingDenominations,
  });

  // Add this shift to the Business Day's shifts array
  await BusinessDay.findByIdAndUpdate(openDay._id, {
    $addToSet: { shifts: shift._id },
  });

  return shift;
};

/**
 * Close a shift.
 *
 * New behaviour:
 *   1. Calculate totalCash = openingFloat + cashSalesThisShift
 *   2. carryForwardAmount = how much the pharmacist wants in running for next shift
 *   3. frozenAtClose = totalCash - carryForwardAmount → moves to frozen reserve
 *   4. BranchCash is updated atomically via branchCashService.freezeAtShiftClose
 *
 * @param {string} shiftId
 * @param {string} userId
 * @param {number} actualClosingCashAmount   - physical cash counted at close
 * @param {Array}  closingDenominations      - denomination breakdown of physical cash
 * @param {string} note
 * @param {number} carryForwardAmount        - how much to keep as running (rest becomes frozen)
 * @param {Array}  frozenDenominations       - denomination breakdown of frozen portion
 */
const closeShiftInternal = async (
  shiftId,
  userId,
  {
    actualClosingCashAmount = 0,
    closingDenominations = [],
    note = "",
    carryForwardAmount = 0,
    frozenDenominations = [],
    isAutoClose = false,
    autoCloseReason = "",
    closedAtOverride = null,
  } = {}
) => {
  const shift = await Shift.findById(shiftId);
  if (!shift) throw new ApiError(404, "Shift not found");
  if (shift.status !== "open" && shift.status !== "closing") {
    throw new ApiError(400, "Shift is not active or ready for closing");
  }

  let safeCarry = Math.max(0, Number(carryForwardAmount) || 0);
  let totalCash = Math.max(0, Number(actualClosingCashAmount) || 0);

  if (!isAutoClose && safeCarry > totalCash) {
    throw new ApiError(
      400,
      `Carry-forward amount (₹${safeCarry}) cannot exceed actual closing cash (₹${totalCash})`
    );
  }

  let frozenAmount = isAutoClose ? 0 : totalCash - safeCarry;

  const shiftEnd = closedAtOverride || new Date();

  // ── Calculate expected cash and sales totals dynamically ─────────────────
  const query = {
    workspaceId: shift.workspaceId,
    companyId: shift.companyId,
    isDeleted: false,
    $or: [
      { shiftId: shift._id },
      { shiftId: null, createdAt: { $gte: shift.openedAt || shift.createdAt, $lte: shiftEnd } },
    ],
  };

  if (shift.branchId) query.branchId = shift.branchId;

  const salesInvoices = await SalesInvoice.find(query).populate("customerId", "name phone");
  // Do NOT silently swallow SalesReturn errors — aborting prevents closing with overstated cash!
  const salesReturns = await SalesReturn.find(query).populate("customerId", "name phone");
  const invoices = [...salesInvoices, ...salesReturns];

  let totalCashSales = 0;
  let upiSalesTotal = 0;
  let splitSalesTotal = 0;
  let splitInvoiceCount = 0;
  let splitCashAmount = 0;
  let splitUpiAmount = 0;
  let splitCreditAmount = 0;
  let splitAdvanceAmount = 0;
  let splitCreditNoteAmount = 0;
  let pureCashAmount = 0;
  let pureUpiAmount = 0;
  let pureCreditAmount = 0;
  let pureAdvanceAmount = 0;
  let pureCreditNoteAmount = 0;
  let pureCashCount = 0;
  let pureUpiCount = 0;
  let creditSalesTotal = 0;
  let creditInvoiceCount = 0;
  let advanceSalesTotal = 0;
  let advanceInvoiceCount = 0;
  let creditNoteSalesTotal = 0;
  let creditNoteInvoiceCount = 0;
  let returnCreditNoteTotal = 0;
  const splitCombinationsMap = new Map();

  // Return metrics tracking
  let returnInvoiceCount = 0;
  let returnSalesTotal = 0;
  let returnCashTotal = 0;
  let returnUpiTotal = 0;
  let returnAdvanceTotal = 0;
  let returnCreditTotal = 0;
  let returnSplitTotal = 0;
  const returnInvoices = [];
  const returnBreakdown = {
    cash: { count: 0, amount: 0 },
    advance: { count: 0, amount: 0 },
    credit: { count: 0, amount: 0 },
    creditNote: { count: 0, amount: 0 },
    upi: { count: 0, amount: 0 },
    split: { count: 0, amount: 0 },
    other: { count: 0, amount: 0 },
  };

  // Cancelled metrics tracking
  let cancelledInvoiceCount = 0;
  let cancelledSalesTotal = 0;
  let cancelledCashTotal = 0;
  let cancelledUpiTotal = 0;
  let cancelledSplitTotal = 0;
  const cancelledInvoices = [];
  const cancelledBreakdown = {
    cash: { count: 0, amount: 0 },
    upi: { count: 0, amount: 0 },
    split: { count: 0, amount: 0 },
    creditNote: { count: 0, amount: 0 },
    advance: { count: 0, amount: 0 },
    credit: { count: 0, amount: 0 },
    card: { count: 0, amount: 0 },
    wallet: { count: 0, amount: 0 },
    other: { count: 0, amount: 0 },
  };

  // Per-UPI breakdown tracking: { [qrId]: { transactionCount, totalAmount, invoiceIds: Set } }
  const upiBreakdownRaw = {};
  const _trackUpi = (qrId, amount, invoiceId, isSplit = false) => {
    const key = qrId ? String(qrId) : "unattributed";
    if (!upiBreakdownRaw[key]) {
      upiBreakdownRaw[key] = {
        transactionCount: 0,
        totalAmount: 0,
        invoiceIds: new Set(),
        pureBillCount: 0,
        splitBillCount: 0,
      };
    }
    upiBreakdownRaw[key].transactionCount += 1;
    upiBreakdownRaw[key].totalAmount += Number(amount) || 0;
    if (invoiceId) {
      upiBreakdownRaw[key].invoiceIds.add(String(invoiceId));
    }
    if (isSplit) {
      upiBreakdownRaw[key].splitBillCount++;
    } else {
      upiBreakdownRaw[key].pureBillCount++;
    }
  };

  for (const inv of invoices) {
    if (inv.shiftId && shift._id && String(inv.shiftId._id || inv.shiftId) !== String(shift._id)) {
      continue;
    }

    if (inv.status === "Cancelled") {
      cancelledInvoiceCount += 1;
      const billTotal = Number(inv.grandTotal || 0);
      cancelledSalesTotal += billTotal;
      const isSplit = inv.paymentMethod === "Split";
      const pMethod = String(inv.paymentMethod || "CASH").toUpperCase();

      if (isSplit) {
        cancelledSplitTotal += billTotal;
        cancelledBreakdown.split.count += 1;
        cancelledBreakdown.split.amount += billTotal;
        if (Array.isArray(inv.payments)) {
          for (const p of inv.payments) {
            const pt = String(p.paymentType || p.mode || "").toUpperCase();
            const amt = Number(p.amount || 0);
            if (pt.includes("UPI") || pt.includes("QR")) {
              cancelledUpiTotal += amt;
            } else if (pt.includes("CASH")) {
              cancelledCashTotal += amt;
            }
          }
        }
      } else if (pMethod.includes("UPI") || pMethod.includes("QR")) {
        cancelledUpiTotal += billTotal;
        cancelledBreakdown.upi.count += 1;
        cancelledBreakdown.upi.amount += billTotal;
      } else if (pMethod.includes("CASH")) {
        cancelledCashTotal += billTotal;
        cancelledBreakdown.cash.count += 1;
        cancelledBreakdown.cash.amount += billTotal;
      } else if (pMethod.includes("CREDIT_NOTE") || pMethod.includes("CREDITNOTE")) {
        cancelledBreakdown.creditNote.count += 1;
        cancelledBreakdown.creditNote.amount += billTotal;
      } else if (pMethod.includes("ADVANCE")) {
        cancelledBreakdown.advance.count += 1;
        cancelledBreakdown.advance.amount += billTotal;
      } else if (pMethod.includes("CREDIT")) {
        cancelledBreakdown.credit.count += 1;
        cancelledBreakdown.credit.amount += billTotal;
      } else if (pMethod.includes("CARD")) {
        cancelledBreakdown.card.count += 1;
        cancelledBreakdown.card.amount += billTotal;
      } else if (pMethod.includes("WALLET")) {
        cancelledBreakdown.wallet.count += 1;
        cancelledBreakdown.wallet.amount += billTotal;
      } else {
        cancelledBreakdown.other.count += 1;
        cancelledBreakdown.other.amount += billTotal;
      }

      cancelledInvoices.push({
        invoiceId: inv._id,
        invoiceNo: inv.invoiceNo,
        grandTotal: billTotal,
        paymentMethod: inv.paymentMethod || "Cash",
        payments: inv.payments || [],
        cancelledAt: inv.cancelledAt || inv.updatedAt || new Date(),
        cancelledBy: inv.cancelledBy || null,
        customerName: inv.customerId?.name || "Walk-in Customer",
      });
      continue;
    }

    const isReturn = Boolean(
      inv.isReturn ||
      inv.returnNo ||
      inv.status === "Returned" ||
      inv.grandTotal < 0 ||
      (inv.constructor && inv.constructor.modelName === "SalesReturn")
    );

    if (isReturn) {
      returnInvoiceCount += 1;
      const billTotal = Math.abs(Number(inv.grandTotal || 0));
      returnSalesTotal += billTotal;
      const isSplit =
        inv.paymentMethod === "Split" ||
        (Array.isArray(inv.payments) && inv.payments.length > 1);
      const pMethod = String(inv.paymentMethod || "CASH").toUpperCase();
      const retType = String(inv.returnType || "").toLowerCase();

      if (isSplit) {
        returnSplitTotal += billTotal;
        returnBreakdown.split.count += 1;
        returnBreakdown.split.amount += billTotal;
        if (Array.isArray(inv.payments)) {
          for (const p of inv.payments) {
            const pt = String(p.paymentType || p.mode || "").toUpperCase();
            const amt = Math.abs(Number(p.amount || 0));
            if (pt.includes("CASH")) {
              totalCashSales -= amt;
              returnCashTotal += amt;
            } else if (pt.includes("UPI") || pt.includes("QR")) {
              upiSalesTotal -= amt;
              returnUpiTotal += amt;
            } else if (pt.includes("ADVANCE") || pt.includes("WALLET")) {
              returnAdvanceTotal += amt;
            } else if (pt.includes("CREDIT_NOTE") || pt.includes("CREDITNOTE")) {
              returnCreditNoteTotal += amt;
            } else if (pt.includes("CREDIT")) {
              returnCreditTotal += amt;
            }
          }
        }
      } else if (retType === "advance_credit" || pMethod.includes("ADVANCE") || pMethod.includes("WALLET")) {
        returnAdvanceTotal += billTotal;
        returnBreakdown.advance.count += 1;
        returnBreakdown.advance.amount += billTotal;
      } else if (
        retType === "credit_note" ||
        pMethod.includes("CREDIT_NOTE") ||
        pMethod.includes("CREDITNOTE")
      ) {
        // Track credit_note strictly in returnCreditNoteTotal (never double-count into returnCreditTotal!)
        returnCreditNoteTotal += billTotal;
        if (!returnBreakdown.creditNote) returnBreakdown.creditNote = { count: 0, amount: 0 };
        returnBreakdown.creditNote.count += 1;
        returnBreakdown.creditNote.amount += billTotal;
      } else if (pMethod.includes("CREDIT")) {
        returnCreditTotal += billTotal;
        returnBreakdown.credit.count += 1;
        returnBreakdown.credit.amount += billTotal;
      } else if (pMethod.includes("UPI") || pMethod.includes("QR")) {
        upiSalesTotal -= billTotal;
        returnUpiTotal += billTotal;
        returnBreakdown.upi.count += 1;
        returnBreakdown.upi.amount += billTotal;
      } else if (pMethod.includes("CASH") || retType === "cash_refund") {
        totalCashSales -= billTotal;
        returnCashTotal += billTotal;
        returnBreakdown.cash.count += 1;
        returnBreakdown.cash.amount += billTotal;
      } else {
        returnBreakdown.other.count += 1;
        returnBreakdown.other.amount += billTotal;
      }

      returnInvoices.push({
        invoiceId: inv._id,
        returnId: inv._id,
        invoiceNo: inv.returnNo || inv.invoiceNo,
        returnNo: inv.returnNo || inv.invoiceNo,
        originalInvoiceNo: inv.originalInvoiceNo || inv.returnRefInvoiceNo || "—",
        originalInvoiceId: inv.originalInvoiceId || null,
        grandTotal: billTotal,
        returnType: inv.returnType || (retType === "advance_credit" ? "advance_credit" : retType === "credit_note" ? "credit_note" : "cash_refund"),
        paymentMethod: inv.paymentMethod || (retType === "advance_credit" ? "Advance Deposit" : retType === "credit_note" ? "Credit Note" : "Cash"),
        payments: inv.payments || [],
        returnedAt: inv.date || inv.createdAt || new Date(),
        returnedBy: inv.createdBy || null,
        createdByName: inv.createdByName || null,
        customerName: inv.customerId?.name || inv.customerName || "Walk-in Customer",
        customerPhone: inv.customerId?.phone || inv.customerPhone || "",
        itemsCount: Array.isArray(inv.items) ? inv.items.length : 0,
        items: (inv.items || []).map((it) => ({
          itemId: it.productId || it.itemId,
          itemName: it.name || it.itemName,
          quantity: it.qty || it.returnQty || it.quantity,
          price: it.price || it.saleRate,
          total: it.total || it.amount,
          batchNumber: it.batchNo || it.batch || it.batchNumber,
        })),
        notes: inv.notes || "",
      });
      continue;
    }

    const billGrandTotal = Number(inv.grandTotal || 0);
    const isSplit = inv.paymentMethod === "Split" || (Array.isArray(inv.payments) && inv.payments.length > 1);
    if (isSplit) {
      splitInvoiceCount += 1;
      splitSalesTotal += billGrandTotal;

      let billSplitCash = 0;
      let billSplitUpi = 0;
      let billSplitCredit = 0;
      let billSplitAdvance = 0;
      let billSplitCreditNote = 0;
      const modesInBill = new Set();

      if (Array.isArray(inv.payments) && inv.payments.length > 0) {
        for (const p of inv.payments) {
          const pt = String(p.paymentType || p.mode || "").toUpperCase();
          const amt = Number(p.amount) || 0;
          if (amt <= 0) continue;

          if (pt.includes("UPI") || pt.includes("QR")) {
            billSplitUpi += amt;
            upiSalesTotal += amt;
            modesInBill.add("UPI");
            _trackUpi(p.paymentQrId || inv.paymentQrId, amt, inv._id, true);
          } else if (pt.includes("CREDIT_NOTE") || pt.includes("CREDITNOTE")) {
            billSplitCreditNote += amt;
            creditNoteSalesTotal += amt;
            modesInBill.add("Credit Note");
          } else if (pt.includes("CREDIT")) {
            billSplitCredit += amt;
            creditSalesTotal += amt;
            modesInBill.add("Credit");
          } else if (pt.includes("ADVANCE") || pt.includes("WALLET")) {
            billSplitAdvance += amt;
            advanceSalesTotal += amt;
            modesInBill.add("Advance");
          } else if (pt.includes("CASH")) {
            billSplitCash += amt;
            totalCashSales += amt;
            modesInBill.add("Cash");
          } else {
            billSplitCash += amt;
            totalCashSales += amt;
            modesInBill.add("Cash");
          }
        }
      } else {
        const tendered = Number(inv.cashTendered || 0);
        billSplitCash = Math.min(billGrandTotal, tendered);
        billSplitUpi = Math.max(0, billGrandTotal - billSplitCash);
        totalCashSales += billSplitCash;
        upiSalesTotal += billSplitUpi;
        if (billSplitCash > 0) modesInBill.add("Cash");
        if (billSplitUpi > 0) modesInBill.add("UPI");
      }

      // Check change due on cash portion in split
      if (billSplitCash > 0 && inv.changeDue > 0 && inv.cashTendered > 0) {
        const netCashTendered = Math.max(0, Number(inv.cashTendered) - Number(inv.changeDue));
        if (netCashTendered < billSplitCash) {
          const cashDiff = billSplitCash - netCashTendered;
          billSplitCash = netCashTendered;
          // Preserve net-negative cash balance on return-heavy shifts!
          totalCashSales -= cashDiff;
        }
      }

      if (billSplitCredit > 0) creditInvoiceCount += 1;
      if (billSplitAdvance > 0) advanceInvoiceCount += 1;
      if (billSplitCreditNote > 0) creditNoteInvoiceCount += 1;

      splitCashAmount += billSplitCash;
      splitUpiAmount += billSplitUpi;
      splitCreditAmount += billSplitCredit;
      splitAdvanceAmount += billSplitAdvance;
      splitCreditNoteAmount += billSplitCreditNote;

      const sortedModes = Array.from(modesInBill).sort();
      const combKey = sortedModes.join(" + ") || "Split";
      if (!splitCombinationsMap.has(combKey)) {
        splitCombinationsMap.set(combKey, {
          combination: combKey,
          modes: sortedModes,
          count: 0,
          totalAmount: 0,
        });
      }
      const comb = splitCombinationsMap.get(combKey);
      comb.count += 1;
      comb.totalAmount += billGrandTotal;
    } else {
      const pMethod = String(inv.paymentMethod || "CASH").toUpperCase();
      if (pMethod.includes("UPI") || pMethod.includes("QR")) {
        pureUpiCount += 1;
        pureUpiAmount += billGrandTotal;
        upiSalesTotal += billGrandTotal;
        _trackUpi(inv.paymentQrId, billGrandTotal, inv._id, false);
      } else if (pMethod.includes("CASH")) {
        pureCashCount += 1;
        const cashCollected =
          inv.cashTendered - inv.changeDue > 0
            ? inv.cashTendered - inv.changeDue
            : billGrandTotal;
        pureCashAmount += cashCollected;
        totalCashSales += cashCollected;
      } else if (pMethod.includes("CREDIT_NOTE") || pMethod.includes("CREDITNOTE")) {
        creditNoteInvoiceCount += 1;
        pureCreditNoteAmount += billGrandTotal;
        creditNoteSalesTotal += billGrandTotal;
      } else if (pMethod.includes("CREDIT")) {
        creditInvoiceCount += 1;
        pureCreditAmount += billGrandTotal;
        creditSalesTotal += billGrandTotal;
      } else if (pMethod.includes("ADVANCE")) {
        advanceInvoiceCount += 1;
        pureAdvanceAmount += billGrandTotal;
        advanceSalesTotal += billGrandTotal;
      } else {
        pureCashCount += 1;
        pureCashAmount += billGrandTotal;
        totalCashSales += billGrandTotal;
      }
    }
  }

  // ── Customer Advance & Credit Settlement Tracking for this Shift ─────────
  // NOTE: CustomerAdvanceTransaction schema has NO `isDeleted` field — do NOT filter isDeleted:false (Bug C2)!
  const advanceQuery = {
    workspaceId: shift.workspaceId,
    companyId: shift.companyId,
    status: "ACTIVE",
    ...(shift.branchId ? { branchId: shift.branchId } : {}),
    $or: [
      { shiftId: shift._id },
      { shiftId: null, createdAt: { $gte: shift.openedAt || shift.createdAt, $lte: shiftEnd } },
    ],
  };
  const advanceTxs = await CustomerAdvanceTransaction.find(advanceQuery).lean();

  let advanceCashTotal = 0;
  let advanceCashTendered = 0;
  let advanceChangeDue = 0;
  let advanceCashCount = 0;
  let advanceUpiTotal = 0;
  let advanceUpiCount = 0;

  let creditCashTotal = 0;
  let creditCashTendered = 0;
  let creditChangeDue = 0;
  let creditCashCount = 0;
  let creditUpiTotal = 0;
  let creditUpiCount = 0;

  const advCreditUpiRaw = {};

  const _trackAdvCreditUpi = (paymentQrId, amount, sourceType) => {
    const key = paymentQrId ? String(paymentQrId) : "unattributed";
    if (!advCreditUpiRaw[key]) {
      advCreditUpiRaw[key] = {
        paymentQrId: paymentQrId || null,
        transactionCount: 0,
        totalAmount: 0,
        advanceCount: 0,
        advanceAmount: 0,
        creditCount: 0,
        creditAmount: 0,
        sourceType,
      };
    }
    advCreditUpiRaw[key].transactionCount++;
    advCreditUpiRaw[key].totalAmount += Number(amount) || 0;
    if (sourceType === "ADVANCE") {
      advCreditUpiRaw[key].advanceCount++;
      advCreditUpiRaw[key].advanceAmount += Number(amount) || 0;
    } else if (sourceType === "CREDIT") {
      advCreditUpiRaw[key].creditCount++;
      advCreditUpiRaw[key].creditAmount += Number(amount) || 0;
    }
    if (advCreditUpiRaw[key].advanceCount > 0 && advCreditUpiRaw[key].creditCount > 0) {
      advCreditUpiRaw[key].sourceType = "MIXED";
    }
  };

  for (const tx of advanceTxs) {
    if (tx.shiftId && shift._id && String(tx.shiftId._id || tx.shiftId) !== String(shift._id)) {
      continue;
    }
    const isReceipt = tx.type === "RECEIPT" || tx.type === "ADVANCE_RECEIVED";
    const isCreditSettled = tx.type === "CREDIT_SETTLED" || tx.type === "SETTLEMENT";
    const pMethod = String(tx.paymentMethod || "Cash").toUpperCase();
    const amt = Number(tx.amount || 0);
    const tendered = Number(tx.cashTendered || amt);
    const change = Number(tx.changeDue || 0);

    if (isReceipt) {
      if (pMethod.includes("UPI") || pMethod.includes("QR")) {
        advanceUpiTotal += amt;
        advanceUpiCount++;
        _trackAdvCreditUpi(tx.paymentQrId, amt, "ADVANCE");
      } else if (pMethod.includes("CASH")) {
        advanceCashTotal += amt;
        advanceCashTendered += tendered;
        advanceChangeDue += change;
        advanceCashCount++;
      }
    } else if (isCreditSettled) {
      if (pMethod.includes("UPI") || pMethod.includes("QR")) {
        creditUpiTotal += amt;
        creditUpiCount++;
        _trackAdvCreditUpi(tx.paymentQrId, amt, "CREDIT");
      } else if (pMethod.includes("CASH")) {
        creditCashTotal += amt;
        creditCashTendered += tendered;
        creditChangeDue += change;
        creditCashCount++;
      }
    }
  }

  // First-class operational cash buckets directly from running POSTED CashTransactions (zero manualWithdrawals hack!)
  const opBuckets = await fetchShiftOperationalCashBuckets(shift, {
    endTime: shiftEnd,
  });

  const { expectedCash } = computeExpectedDrawerCash({
    openingFloatAmount: shift.openingFloatAmount,
    totalCashSales,
    advanceCashTotal,
    creditCashTotal,
    manualDeposits: shift.manualDeposits,
    manualWithdrawals: shift.manualWithdrawals,
    cashExpenseTotal: opBuckets.cashExpenseTotal,
    cashPurchaseTotal: opBuckets.cashPurchaseTotal,
    otherCashInTotal: opBuckets.otherCashInTotal,
    otherCashOutTotal: opBuckets.otherCashOutTotal,
  });

  shift.cashExpenseTotal = opBuckets.cashExpenseTotal;
  shift.cashExpenseCount = opBuckets.cashExpenseCount;
  shift.cashPurchaseTotal = opBuckets.cashPurchaseTotal;
  shift.cashPurchaseCount = opBuckets.cashPurchaseCount;
  shift.otherCashInTotal = opBuckets.otherCashInTotal;
  shift.otherCashOutTotal = opBuckets.otherCashOutTotal;

  // ── Check for Denomination-wise Adjustment ───────────────────────────────
  let isAdjusted = false;
  let expectedDenominations = [];
  let adjustedDenominations = [];
  if (shift.branchId) {
    const balance = await branchCashRepository.findBalanceByBranchId(shift.branchId, shift.companyId);
    const runningDenoms = balance?.runningDenominations || [];
    const expectedMap = new Map();
    for (const d of runningDenoms) {
      const k = Number(d.denomination);
      expectedMap.set(k, (expectedMap.get(k) || 0) + (Number(d.quantity) || 0));
    }
    const closingMap = new Map();
    for (const d of closingDenominations) {
      const k = Number(d.denomination);
      closingMap.set(k, (closingMap.get(k) || 0) + (Number(d.count !== undefined ? d.count : d.quantity) || 0));
    }

    expectedDenominations = Array.from(expectedMap.entries())
      .map(([denom, count]) => ({ denomination: denom, count, amount: denom * count }))
      .filter((d) => d.count > 0);

    if (!isAutoClose) {
      const allDenomKeys = new Set([500, 200, 100, 50, 20, 10, 5, 2, 1, ...expectedMap.keys(), ...closingMap.keys()]);
      for (const d of [...allDenomKeys].sort((a, b) => b - a)) {
        const expCount = expectedMap.get(d) || 0;
        const actCount = closingMap.get(d) || 0;
        if (expCount !== actCount) {
          isAdjusted = true;
          adjustedDenominations.push({
            denomination: d,
            expectedCount: expCount,
            actualCount: actCount,
          });
        }
      }
    }
  }

  let effectiveClosingDenominations = closingDenominations;
  if (isAutoClose) {
    // Auto-close carries expected cash & current running denominations forward untouched
    totalCash = Math.max(0, expectedCash);
    safeCarry = totalCash;
    frozenAmount = 0;
    effectiveClosingDenominations = expectedDenominations;
    isAdjusted = false;
    adjustedDenominations = [];
  }

  const cashDifferenceAmount = isAutoClose
    ? 0
    : Math.round((totalCash - expectedCash) * 100) / 100;
  const hasFinancialVariance = Math.abs(cashDifferenceAmount) > 0.005;

  // ── Freeze excess cash into frozen reserve OR apply adjustment ──────────
  if (!isAutoClose && (frozenAmount > 0 || isAdjusted) && shift.branchId) {
    const freezeRes = await branchCashService.freezeAtShiftClose(
      shift.branchId.toString(),
      shift.companyId.toString(),
      userId,
      frozenAmount,
      frozenDenominations,
      effectiveClosingDenominations
    );

    if (frozenAmount > 0 && freezeRes) {
      await branchCashService.pushFreezeAuditEntry(
        shift.branchId.toString(),
        shift.companyId.toString(),
        { frozenAmount, shiftId: shift._id, userId }
      );
    }
  }

  // ── Post Shift Adjustment strictly when there is an actual financial variance (Bug H2!) ──
  if (!isAutoClose && hasFinancialVariance && shift.branchId) {
    await branchCashService.postShiftAdjustment(
      shift.workspaceId.toString(),
      shift.companyId.toString(),
      userId,
      shift.branchId.toString(),
      cashDifferenceAmount,
      shift._id.toString()
    );
  }

  // ── Capture Branch Cash Snapshot ─────────────────────────────────────────
  let branchRunningCashAtClose = null;
  let branchFrozenCashAtClose = null;
  if (shift.branchId) {
    try {
      const finalBalance = await branchCashService.getByBranchId(
        shift.branchId.toString(),
        shift.companyId.toString()
      );
      if (finalBalance) {
        branchRunningCashAtClose = finalBalance.runningCash || 0;
        branchFrozenCashAtClose = finalBalance.frozenCash || 0;
      }
    } catch (err) {
      console.warn("[Shift] Error capturing branch cash snapshot:", err.message);
    }
  }

  // ── Update shift record ──────────────────────────────────────────────────
  shift.expectedClosingCashAmount = expectedCash;
  shift.actualClosingCashAmount = totalCash;
  shift.closingDenominations = effectiveClosingDenominations;
  shift.expectedDenominations = expectedDenominations;
  shift.adjustedDenominations = adjustedDenominations;
  shift.cashDifferenceAmount = cashDifferenceAmount;
  shift.isAdjusted = isAdjusted;
  shift.carryForwardAmount = safeCarry;
  shift.frozenAtClose = frozenAmount;
  shift.branchRunningCashAtClose = branchRunningCashAtClose;
  shift.branchFrozenCashAtClose = branchFrozenCashAtClose;
  shift.cashSalesTotal = totalCashSales; // persisted for day-closing aggregation
  shift.upiSalesTotal = upiSalesTotal;
  shift.splitSalesTotal = splitSalesTotal;
  shift.splitInvoiceCount = splitInvoiceCount;
  shift.splitCashAmount = splitCashAmount;
  shift.splitUpiAmount = splitUpiAmount;
  shift.splitCreditAmount = splitCreditAmount;
  shift.splitAdvanceAmount = splitAdvanceAmount;
  shift.splitCreditNoteAmount = splitCreditNoteAmount;
  shift.pureCashAmount = pureCashAmount;
  shift.pureUpiAmount = pureUpiAmount;
  shift.pureCreditAmount = pureCreditAmount;
  shift.pureAdvanceAmount = pureAdvanceAmount;
  shift.pureCreditNoteAmount = pureCreditNoteAmount;
  shift.splitCombinations = Array.from(splitCombinationsMap.values());
  shift.cashInvoiceCount = pureCashCount;
  shift.paymentQrCount = pureUpiCount;
  shift.creditSalesTotal = creditSalesTotal;
  shift.creditInvoiceCount = creditInvoiceCount;
  shift.advanceSalesTotal = advanceSalesTotal;
  shift.advanceInvoiceCount = advanceInvoiceCount;
  shift.creditNoteSalesTotal = creditNoteSalesTotal;
  shift.creditNoteInvoiceCount = creditNoteInvoiceCount;
  shift.cancelledInvoiceCount = cancelledInvoiceCount;
  shift.cancelledSalesTotal = cancelledSalesTotal;
  shift.cancelledCashTotal = cancelledCashTotal;
  shift.cancelledUpiTotal = cancelledUpiTotal;
  shift.cancelledSplitTotal = cancelledSplitTotal;
  shift.cancelledInvoices = cancelledInvoices;
  shift.cancelledBreakdown = cancelledBreakdown;

  // Persist sales return metrics & breakdown
  shift.returnInvoiceCount = returnInvoiceCount;
  shift.returnSalesTotal = returnSalesTotal;
  shift.returnCashTotal = returnCashTotal;
  shift.returnUpiTotal = returnUpiTotal;
  shift.returnAdvanceTotal = returnAdvanceTotal;
  shift.returnCreditTotal = returnCreditTotal;
  shift.returnCreditNoteTotal = returnCreditNoteTotal;
  shift.returnSplitTotal = returnSplitTotal;
  shift.returnInvoices = returnInvoices;
  shift.returnBreakdown = returnBreakdown;

  // Persist customer advance & credit settlement totals
  shift.advanceCashTotal = advanceCashTotal;
  shift.advanceCashTendered = advanceCashTendered;
  shift.advanceChangeDue = advanceChangeDue;
  shift.advanceCashCount = advanceCashCount;
  shift.advanceUpiTotal = advanceUpiTotal;
  shift.advanceUpiCount = advanceUpiCount;
  shift.creditCashTotal = creditCashTotal;
  shift.creditCashTendered = creditCashTendered;
  shift.creditChangeDue = creditChangeDue;
  shift.creditCashCount = creditCashCount;
  shift.creditUpiTotal = creditUpiTotal;
  shift.creditUpiCount = creditUpiCount;

  // ── Build and persist enriched per-QR / per-Bank UPI breakdown ─────────────
  const qrIds = Object.keys(upiBreakdownRaw).filter((k) => k !== "unattributed");
  let upiBreakdown = [];
  if (qrIds.length > 0) {
    const qrDocs = await PaymentQr.find({ _id: { $in: qrIds } })
      .populate({
        path: "bankAccountId",
        select: "accountName accountNumber ifscCode bankMasterId",
        populate: { path: "bankMasterId", select: "name shortName" },
      })
      .lean();
    const qrMap = {};
    for (const qr of qrDocs) qrMap[String(qr._id)] = qr;

    upiBreakdown = Object.entries(upiBreakdownRaw).map(([key, data]) => {
      const pureBillCount = data.pureBillCount || 0;
      const splitBillCount = data.splitBillCount || 0;
      const totalBillsForQr = (pureBillCount + splitBillCount) || (data.invoiceIds ? data.invoiceIds.size : data.transactionCount);
      if (key === "unattributed") {
        return {
          paymentQrId: null,
          upiId: "Unattributed",
          label: "Legacy / Untracked UPI",
          provider: null,
          bankAccountId: null,
          bankName: "Unlinked Bank",
          accountName: "Direct / Legacy UPI",
          accountNumber: "",
          qrImageUrl: null,
          transactionCount: data.transactionCount,
          billCount: totalBillsForQr,
          pureBillCount,
          splitBillCount,
          totalAmount: data.totalAmount,
        };
      }
      const qr = qrMap[key] || {};
      const bankAcct = qr.bankAccountId || {};
      const bankMaster = bankAcct.bankMasterId || {};
      const bankName = bankMaster.name || bankMaster.shortName || bankAcct.accountName || "Bank";
      return {
        paymentQrId: qr._id || key,
        upiId: qr.upiId || key,
        label: qr.label || qr.upiId || "UPI QR",
        provider: qr.provider || null,
        bankAccountId: bankAcct._id || null,
        bankName,
        accountName: bankAcct.accountName || "",
        accountNumber: bankAcct.accountNumber ? `••••${String(bankAcct.accountNumber).slice(-4)}` : "",
        qrImageUrl: qr.qrImageUrl || null,
        transactionCount: data.transactionCount,
        billCount: totalBillsForQr,
        pureBillCount,
        splitBillCount,
        totalAmount: data.totalAmount,
      };
    });
  } else if (upiBreakdownRaw["unattributed"]) {
    const data = upiBreakdownRaw["unattributed"];
    const pureBillCount = data.pureBillCount || 0;
    const splitBillCount = data.splitBillCount || 0;
    const totalBillsForQr = (pureBillCount + splitBillCount) || (data.invoiceIds ? data.invoiceIds.size : data.transactionCount);
    upiBreakdown = [
      {
        paymentQrId: null,
        upiId: "Unattributed",
        label: "Legacy / Untracked UPI",
        provider: null,
        bankAccountId: null,
        bankName: "Unlinked Bank",
        accountName: "Direct / Legacy UPI",
        accountNumber: "",
        qrImageUrl: null,
        transactionCount: data.transactionCount,
        billCount: totalBillsForQr,
        pureBillCount,
        splitBillCount,
        totalAmount: data.totalAmount,
      },
    ];
  }
  shift.upiBreakdown = upiBreakdown;

  // ── Build and persist enriched per-QR advance/credit UPI breakdown ────────
  const advQrIds = Object.keys(advCreditUpiRaw).filter((k) => k !== "unattributed");
  let advanceCreditUpiBreakdown = [];
  if (advQrIds.length > 0) {
    const qrDocs = await PaymentQr.find({ _id: { $in: advQrIds } })
      .populate({
        path: "bankAccountId",
        select: "accountName accountNumber ifscCode bankMasterId",
        populate: { path: "bankMasterId", select: "name shortName" },
      })
      .lean();
    const qrMap = {};
    for (const qr of qrDocs) qrMap[String(qr._id)] = qr;

    advanceCreditUpiBreakdown = Object.entries(advCreditUpiRaw).map(([key, data]) => {
      if (key === "unattributed") {
        return {
          paymentQrId: null,
          upiId: "Unattributed",
          label: "Legacy / Untracked UPI",
          provider: null,
          bankAccountId: null,
          bankName: "Unlinked Bank",
          accountName: "Direct / Legacy UPI",
          accountNumber: "",
          qrImageUrl: null,
          transactionCount: data.transactionCount,
          totalAmount: data.totalAmount,
          advanceCount: data.advanceCount,
          advanceAmount: data.advanceAmount,
          creditCount: data.creditCount,
          creditAmount: data.creditAmount,
          sourceType: data.sourceType,
        };
      }
      const qr = qrMap[key] || {};
      const bankAcct = qr.bankAccountId || {};
      const bankMaster = bankAcct.bankMasterId || {};
      const bankName = bankMaster.name || bankMaster.shortName || bankAcct.accountName || "Bank";
      return {
        paymentQrId: qr._id || key,
        upiId: qr.upiId || key,
        label: qr.label || qr.upiId || "UPI QR",
        provider: qr.provider || null,
        bankAccountId: bankAcct._id || null,
        bankName,
        accountName: bankAcct.accountName || "",
        accountNumber: bankAcct.accountNumber ? `••••${String(bankAcct.accountNumber).slice(-4)}` : "",
        qrImageUrl: qr.qrImageUrl || null,
        transactionCount: data.transactionCount,
        totalAmount: data.totalAmount,
        advanceCount: data.advanceCount,
        advanceAmount: data.advanceAmount,
        creditCount: data.creditCount,
        creditAmount: data.creditAmount,
        sourceType: data.sourceType,
      };
    });
  } else if (advCreditUpiRaw["unattributed"]) {
    const data = advCreditUpiRaw["unattributed"];
    advanceCreditUpiBreakdown = [
      {
        paymentQrId: null,
        upiId: "Unattributed",
        label: "Legacy / Untracked UPI",
        provider: null,
        bankAccountId: null,
        bankName: "Unlinked Bank",
        accountName: "Direct / Legacy UPI",
        accountNumber: "",
        qrImageUrl: null,
        transactionCount: data.transactionCount,
        totalAmount: data.totalAmount,
        advanceCount: data.advanceCount,
        advanceAmount: data.advanceAmount,
        creditCount: data.creditCount,
        creditAmount: data.creditAmount,
        sourceType: data.sourceType,
      },
    ];
  }
  shift.advanceCreditUpiBreakdown = advanceCreditUpiBreakdown;

  shift.status = "closed";

  const now = shiftEnd;
  shift.closedAt = now;
  shift.closedBy = isAutoClose ? null : userId;
  if (isAutoClose) {
    shift.autoClosed = true;
    shift.autoClosedAt = new Date();
    shift.autoCloseReason = autoCloseReason || "Auto-closed at midnight IST";
  }
  if (note) {
    shift.note = note;
  } else if (isAutoClose && !shift.note) {
    shift.note = autoCloseReason || "Auto-closed at midnight IST";
  }

  const closePeriod = getTimePeriod(now);
  const openLabel = periodIdToLabel(shift.openPeriod || "morning");
  const closeLabel = periodIdToLabel(closePeriod.id);

  let baseName;
  if (shift.openPeriod === closePeriod.id) {
    baseName = `${closeLabel} Shift`;
  } else {
    baseName = `${openLabel} - ${closeLabel} Shift`;
  }

  const { dateFilter } = getBusinessDateRange(shift.date);

  const escapedBaseName = baseName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const sameNameCount = await Shift.countDocuments({
    branchId: shift.branchId,
    date: dateFilter,
    status: "closed",
    shiftName: { $regex: `^${escapedBaseName}`, $options: "i" },
    _id: { $ne: shift._id },
  });

  shift.shiftName = sameNameCount > 0 ? `${baseName} ${sameNameCount + 1}` : baseName;
  shift.closePeriod = closePeriod.id;

  // ── Consolidated Per-Bank UPI Settlement ─────────────────────────────────
  // Hold all UPI payments during shift; at shift close, release exactly ONE entry per bank per shift!
  const invoiceNos = invoices
    .filter((inv) => inv.status !== "Cancelled")
    .map((inv) => inv.invoiceNo)
    .filter(Boolean);
  const advanceReceiptNos = advanceTxs
    .map((tx) => tx.referenceNumber)
    .filter(Boolean);

  let hasLegacyPendingFlushed = false;

  try {
    // 1. Backward compatibility: flush any legacy individual PENDING_SHIFT_CLOSE transactions from older shifts
    const pendingBankTxs = await BankTransaction.find({
      companyId: shift.companyId,
      workspaceId: shift.workspaceId,
      status: "PENDING_SHIFT_CLOSE",
      $or: [
        { shiftId: shift._id },
        ...(invoiceNos.length > 0 ? [{ referenceNumber: { $in: invoiceNos } }] : []),
        ...(advanceReceiptNos.length > 0 ? [{ referenceNumber: { $in: advanceReceiptNos } }] : []),
      ],
    });

    if (pendingBankTxs.length > 0) {
      hasLegacyPendingFlushed = true;
      const actingUserId = userId || shift.openedBy || shift.createdBy || null;
      for (const bt of pendingBankTxs) {
        if (bt.journalVoucherId) {
          try {
            await journalPostingService.postJournalVoucher(
              bt.journalVoucherId,
              shift.companyId,
              shift.workspaceId,
              actingUserId
            );
          } catch (postErr) {
            console.error(`[Shift] Error posting legacy JV ${bt.journalVoucherId} for BT ${bt._id}:`, postErr);
          }
        }
        bt.status = "POSTED";
        bt.postedAt = now;
        bt.postedBy = actingUserId;
        await bt.save();
      }
    }
  } catch (btFlushErr) {
    console.error("[Shift] Error flushing legacy pending UPI bank transactions:", btFlushErr);
  }

  // 2. Business Day Consolidated UPI Settlement:
  // Shift close NO LONGER creates individual or shift-level BankTransactions in Treasury.
  // All net UPI collections (sales, advances, credit settlements) are held in SYS-UPI-CLEARING
  // and will be consolidated into exactly ONE BankTransaction per bank account when the Business Day is closed.
  const netShiftUpi =
    Math.round((Number(upiSalesTotal || 0) + Number(advanceUpiTotal || 0) + Number(creditUpiTotal || 0)) * 100) / 100;
  shift.upiSettlementStatus = netShiftUpi > 0 ? "PENDING_BUSINESS_DAY_CLOSE" : "NOT_APPLICABLE";

  // If this shift was opened without a businessDayId (e.g. opened before migration),
  // automatically link it to the currently open BusinessDay for this branch
  if (!shift.businessDayId && shift.branchId) {
    try {
      const openBusinessDay = await BusinessDay.findOne({
        branchId: shift.branchId,
        status: "open",
      });
      if (openBusinessDay) {
        shift.businessDayId = openBusinessDay._id;
        await BusinessDay.findByIdAndUpdate(openBusinessDay._id, {
          $addToSet: { shifts: shift._id },
        });
      }
    } catch (bdLinkErr) {
      console.warn("[Shift] Could not auto-link legacy shift to open BusinessDay:", bdLinkErr.message);
    }
  }

  console.log(`[Shift] Shift ${shift.shiftNo} closed. UPI collections held for Business Day settlement.`);

  await shift.save();
  return shift;
};

export const closeShift = async (
  shiftId,
  userId,
  actualClosingCashAmount,
  closingDenominations = [],
  note,
  carryForwardAmount = 0,
  frozenDenominations = []
) => {
  return closeShiftInternal(shiftId, userId, {
    actualClosingCashAmount,
    closingDenominations,
    note,
    carryForwardAmount,
    frozenDenominations,
    isAutoClose: false,
  });
};

export const autoCloseShift = async (shiftId, options = {}) => {
  const { reason = "Auto-closed at midnight IST", closedAtOverride = null } = options;
  return closeShiftInternal(shiftId, null, {
    isAutoClose: true,
    autoCloseReason: reason,
    closedAtOverride,
  });
};

export const cancelShift = async (shiftId, userId, note) => {
  const shift = await Shift.findById(shiftId);
  if (!shift) throw new ApiError(404, "Shift not found");
  if (shift.status === "closed") throw new ApiError(400, "Closed shift cannot be cancelled");
  if (shift.status === "cancelled") throw new ApiError(400, "Shift is already cancelled");

  const [invCount, retCount] = await Promise.all([
    SalesInvoice.countDocuments({ shiftId: shift._id, isDeleted: false, status: { $ne: "Cancelled" } }),
    SalesReturn.countDocuments({ shiftId: shift._id, isDeleted: false, status: { $ne: "Cancelled" } }),
  ]);
  if (invCount > 0 || retCount > 0) {
    throw new ApiError(
      400,
      `Cannot cancel shift with ${invCount} invoice(s) and ${retCount} return(s) attached. Close the shift instead.`
    );
  }
  if ((shift.manualDeposits || []).length > 0 || (shift.manualWithdrawals || []).length > 0) {
    throw new ApiError(400, "Cannot cancel shift with manual cash movements recorded.");
  }

  shift.status = "cancelled";
  shift.closedAt = new Date();
  shift.closedBy = userId;
  shift.closingInitiatedAt = null;
  shift.closingInitiatedBy = null;
  if (note) shift.note = note;

  await shift.save();
  return shift;
};

export const initiateShiftClose = async (shiftId, userId) => {
  const shift = await Shift.findById(shiftId);
  if (!shift) throw new ApiError(404, "Shift not found");
  if (shift.status === "closed") throw new ApiError(400, "Shift is already closed");
  if (shift.status === "cancelled") throw new ApiError(400, "Cancelled shift cannot be closed");

  // If already in closing state, return populated shift so user/supervisor can proceed
  if (shift.status === "closing") {
    return shift.populate("closingInitiatedBy", "fullName firstName lastName email");
  }

  shift.status = "closing";
  shift.closingInitiatedAt = new Date();
  shift.closingInitiatedBy = userId;
  await shift.save();

  return shift.populate("closingInitiatedBy", "fullName firstName lastName email");
};

export const abortShiftClose = async (shiftId, userId, userRole) => {
  const shift = await Shift.findById(shiftId);
  if (!shift) throw new ApiError(404, "Shift not found");
  if (shift.status !== "closing") {
    throw new ApiError(400, "Shift is not currently in closing state");
  }

  shift.status = "open";
  shift.closingInitiatedAt = null;
  shift.closingInitiatedBy = null;
  await shift.save();

  return shift;
};

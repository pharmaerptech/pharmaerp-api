import mongoose from "mongoose";
import ApiError from "../../../../utils/ApiError.js";
import invoiceRepository from "../../invoices/repositories/invoice.repository.js";
import salesReturnRepository from "../repositories/salesReturn.repository.js";
import SalesReturn from "../models/salesReturn.model.js";
import { getBranchInitials } from "../../../../utils/branchInitials.js";
import customerRepository from "../../../parties/customers/repositories/customer.repository.js";
import branchRepository from "../../../organization/branches/repositories/branch.repository.js";
import financialPeriodRepository from "../../../finance/financial-periods/repositories/financialPeriod.repository.js";
import Batch from "../../../catalog/products/models/batch.model.js";
import ProductFacility from "../../../catalog/products/models/productFacility.model.js";
import WorkspaceProduct from "../../../catalog/products/models/workspaceProduct.model.js";
import gstLedgerRepository from "../../../finance/gst-ledger/repositories/gstLedger.repository.js";
import Company from "../../../organization/companies/models/company.model.js";
import SalesInvoice from "../../invoices/models/invoice.model.js";
import creditNoteService from "../../credit-notes/services/creditNote.service.js";
import CreditNote from "../../credit-notes/models/creditNote.model.js";
import { CREDIT_NOTE_STATUS } from "../../credit-notes/constants/creditNote.constant.js";
import Customer from "../../../parties/customers/models/customer.model.js";
import CustomerAdvanceTransaction from "../../../parties/customers/models/customerAdvanceTransaction.model.js";
import CustomerCreditTransaction from "../../../parties/customers/models/customerCreditTransaction.model.js";
import { CUSTOMER_TRANSACTION_TYPE } from "../../../parties/customers/constants/customer.constant.js";
import { Shift } from "../../../operations/shifts/shift.model.js";
import BusinessDay from "../../../operations/business-days/businessDay.model.js";
import branchCashRepository from "../../../finance/treasury/cash-management/branch-cash/repositories/branchCash.repository.js";
import cashTransactionService from "../../../finance/treasury/cash-management/cash-transactions/services/cashTransaction.service.js";
import Branch from "../../../organization/branches/models/branch.model.js";
import { decomposeCashAmount } from "../../../parties/customers/services/customerAdvance.service.js";
import PurchaseReturn from "../../../catalog/purchase-returns/models/purchaseReturn.model.js";
import PurchaseBill from "../../../catalog/purchase-bills/models/purchaseBill.model.js";
import {
  stripScrapBatchTags,
  upsertIsolatedScrapBatch,
} from "../../../catalog/products/helpers/scrapBatch.helper.js";
import { resolveCustomerHistoryScope } from "../../../parties/customers/helpers/customerHistoryScope.js";
import { parseISTTransactionDate } from "../../../../utils/businessDate.js";
import { getISTFinancialYearCode, getISTParts } from "../../../../utils/istDate.js";
import { assertActiveTodaySession } from "../../../operations/shared/sessionGuard.js";
import Account from "../../../finance/chart-of-accounts/models/account.model.js";
import voucherNumberService from "../../../finance/journal-vouchers/services/voucherNumber.service.js";
import journalVoucherService from "../../../finance/journal-vouchers/services/journalVoucher.service.js";
import cashTransactionRepository from "../../../finance/treasury/cash-management/cash-transactions/repositories/cashTransaction.repository.js";
import customerAdvanceService from "../../../parties/customers/services/customerAdvance.service.js";
import inventoryAccountingService from "../../../finance/inventory-accounting/inventoryAccounting.service.js";
import { getSalesClearingAccount } from "../../../finance/treasury/shared/findOrCreateSystemAccount.js";

const resolveSalesReturnAccount = async (workspaceId, companyId, session = null) => {
  const findAcc = async (query) => {
    const q = Account.findOne(query);
    return session && q && typeof q.session === "function" ? q.session(session) : q;
  };
  return (
    (await findAcc({ workspaceId, companyId, accountCode: "SALES-RETURNS" })) ||
    (await findAcc({ workspaceId, companyId, accountCode: "SALES-REVENUE" })) ||
    (await findAcc({ workspaceId, companyId, accountCategory: "SALES" }))
  );
};

/**
 * Post financial refund/credit Journal Voucher (or CashTransaction) AND
 * perpetual Inventory Restock JV (DR INVENTORY-STOCK / CR COGS) for a Sales Return.
 */
export const postReturnAccounting = async ({
  savedReturn,
  customer,
  resolvedBranchId,
  returnType = "cash_refund",
  dispensedDenoms = [],
  changeDenoms = [],
  resolvedShiftId = null,
  resolvedBusinessDayId = null,
  workspaceId,
  companyId,
  user = null,
  session = null,
}) => {
  const resolvedWs = workspaceId || savedReturn?.workspaceId;
  const resolvedComp = companyId || savedReturn?.companyId;
  const grandTotal = Number(savedReturn?.grandTotal || 0);
  let cashRefundHandled = false;

  // 1. Financial refund / credit leg (routed to SYS-SALES-CLEARING until Business Day close)
  if (grandTotal > 0) {
    const salesClearingAccount = await getSalesClearingAccount(
      resolvedWs,
      resolvedComp,
      user?._id || null,
      session
    );
    const salesReturnAccount =
      salesClearingAccount ||
      (await resolveSalesReturnAccount(resolvedWs, resolvedComp, session));

    if (salesClearingAccount && savedReturn && typeof savedReturn === "object") {
      savedReturn.isSalesClearing = true;
    }

    if (salesReturnAccount) {
      if (returnType === "cash_refund" && resolvedBranchId) {
        const refNo = savedReturn.invoiceNo || savedReturn.returnNo;
        const retDate = savedReturn.date || new Date();
        const dispensedTotal = Array.isArray(dispensedDenoms)
          ? dispensedDenoms.reduce((s, d) => s + Number(d.denomination || 0) * Number(d.quantity || 0), 0)
          : 0;
        const changeTotal = Array.isArray(changeDenoms)
          ? changeDenoms.reduce((s, d) => s + Number(d.denomination || 0) * Number(d.quantity || 0), 0)
          : 0;

        if (dispensedTotal > grandTotal && changeTotal > 0) {
          const outNum = await cashTransactionRepository.getNextTransactionNumber(resolvedComp, resolvedWs, { session });
          const outVoucher = await voucherNumberService.generateVoucherNumber(resolvedComp, resolvedWs, "JOURNAL", { session });
          await cashTransactionService.createCashTransaction(
            resolvedWs,
            resolvedComp,
            user?._id || null,
            {
              transactionNumber: outNum,
              voucherNumber: outVoucher,
              transactionDate: retDate,
              branchId: resolvedBranchId,
              partition: "running",
              transactionType: "CASH_OUT",
              direction: "DEBIT",
              amount: dispensedTotal,
              referenceNumber: refNo,
              narration: `Cash Refund Paid for Sales Return ${refNo}`,
              counterpartyAccountId: salesReturnAccount._id,
              denominations: dispensedDenoms,
              shiftId: resolvedShiftId || null,
              businessDayId: resolvedBusinessDayId || null,
            },
            session ? { session } : {}
          );

          const inNum = await cashTransactionRepository.getNextTransactionNumber(resolvedComp, resolvedWs, { session });
          const inVoucher = await voucherNumberService.generateVoucherNumber(resolvedComp, resolvedWs, "JOURNAL", { session });
          await cashTransactionService.createCashTransaction(
            resolvedWs,
            resolvedComp,
            user?._id || null,
            {
              transactionNumber: inNum,
              voucherNumber: inVoucher,
              transactionDate: retDate,
              branchId: resolvedBranchId,
              partition: "running",
              transactionType: "CASH_IN",
              direction: "CREDIT",
              amount: changeTotal,
              referenceNumber: refNo,
              narration: `Change Received on Cash Refund for Sales Return ${refNo}`,
              counterpartyAccountId: salesReturnAccount._id,
              denominations: changeDenoms,
              shiftId: resolvedShiftId || null,
              businessDayId: resolvedBusinessDayId || null,
            },
            session ? { session } : {}
          );
        } else {
          const outNum = await cashTransactionRepository.getNextTransactionNumber(resolvedComp, resolvedWs, { session });
          const outVoucher = await voucherNumberService.generateVoucherNumber(resolvedComp, resolvedWs, "JOURNAL", { session });
          await cashTransactionService.createCashTransaction(
            resolvedWs,
            resolvedComp,
            user?._id || null,
            {
              transactionNumber: outNum,
              voucherNumber: outVoucher,
              transactionDate: retDate,
              branchId: resolvedBranchId,
              partition: "running",
              transactionType: "CASH_OUT",
              direction: "DEBIT",
              amount: grandTotal,
              referenceNumber: refNo,
              narration: `Cash Refund Paid for Sales Return ${refNo}`,
              counterpartyAccountId: salesReturnAccount._id,
              denominations: dispensedDenoms,
              shiftId: resolvedShiftId || null,
              businessDayId: resolvedBusinessDayId || null,
            },
            session ? { session } : {}
          );
        }
        cashRefundHandled = true;
      } else if (returnType === "advance_credit" || returnType === "credit_note") {
        let customerLedgerAccountId = customer?.ledgerAccountId;
        if (!customerLedgerAccountId && customer) {
          const customerAcc = await customerAdvanceService.ensureCustomerLedgerAccount(
            customer,
            resolvedWs,
            resolvedComp,
            user?._id || null,
            session
          );
          customerLedgerAccountId = customerAcc?._id;
        }
        if (customerLedgerAccountId) {
          const voucherNumber = await voucherNumberService.generateVoucherNumber(
            resolvedComp,
            resolvedWs,
            "JOURNAL",
            { session }
          );
          const refNo = savedReturn.invoiceNo || savedReturn.returnNo;
          const modeLabel = returnType === "credit_note" ? "Credit Note" : "Customer Advance";
          await journalVoucherService.createJournalVoucher(
            resolvedWs,
            resolvedComp,
            user?._id || null,
            {
              voucherNumber,
              voucherDate: savedReturn.date || new Date(),
              voucherType: "JOURNAL",
              referenceNumber: refNo,
              narration: `Sales Return (${modeLabel}) for ${refNo}`,
              status: "POSTED",
              lines: [
                {
                  accountId: salesReturnAccount._id.toString(),
                  debit: grandTotal,
                  credit: 0,
                  narration: `Sales Return revenue reversal for ${refNo}`,
                },
                {
                  accountId: customerLedgerAccountId.toString(),
                  debit: 0,
                  credit: grandTotal,
                  narration: `${modeLabel} issued on Sales Return ${refNo}`,
                },
              ],
            },
            session ? { session } : {}
          );
        }
      }
    }
  }

  // 2. Perpetual Inventory Restock leg: DR INVENTORY-STOCK / CR COGS
  if (Array.isArray(savedReturn?.items) && savedReturn.items.length > 0) {
    const { totalCost, itemCosts } = await inventoryAccountingService.computeSaleItemsCogs(
      savedReturn.items,
      resolvedBranchId || savedReturn.branchId,
      resolvedWs,
      { session, preferItemCostPrice: true }
    );
    savedReturn.items.forEach((it, idx) => {
      if (itemCosts[idx] && it && typeof it === "object") {
        it.costPrice = itemCosts[idx].costPrice;
        it.totalCost = itemCosts[idx].totalCost;
      }
    });
    if (totalCost > 0) {
      if (typeof savedReturn.markModified === "function") {
        savedReturn.markModified("items");
      }
      const cogsVoucherNo = await voucherNumberService.generateVoucherNumber(
        resolvedComp,
        resolvedWs,
        "JOURNAL",
        { session }
      );
      await inventoryAccountingService.postInventoryCostVoucher({
        voucherNumber: cogsVoucherNo,
        voucherDate: savedReturn.date || new Date(),
        referenceNumber: savedReturn.invoiceNo || savedReturn.returnNo,
        narration: `Inventory Restock for Sales Return ${savedReturn.invoiceNo || savedReturn.returnNo}`,
        totalCost,
        workspaceId: resolvedWs,
        companyId: resolvedComp,
        userId: user?._id || null,
        isReversal: true,
        session,
      });
    }
  }

  return { cashRefundHandled };
};

/**
 * Restock inventory for returned items (increment Batch & ProductFacility quantities)
 * For general returns: increments sellable stock (batchQty, total_qty_available, qoh, atp).
 * For scrap/broken/expired returns: increments quarantine scrap bin stock (scrapQty, brokenQty, expiredQty) in the branch.
 */
const restockReturnInventory = async (items, branchId, workspaceId, session, isScrap = false) => {
  if (!Array.isArray(items) || items.length === 0) return;

  const branchObjId =
    branchId && mongoose.Types.ObjectId.isValid(branchId)
      ? new mongoose.Types.ObjectId(branchId)
      : null;

  const workspaceObjId =
    workspaceId && mongoose.Types.ObjectId.isValid(workspaceId)
      ? new mongoose.Types.ObjectId(workspaceId)
      : null;

  for (const item of items) {
    const qtyToRestock = Number(item.qty || item.returnQty || 0) + Number(item.freeQty || 0);
    if (qtyToRestock <= 0) continue;

    const itemMotive = (item.motive || "").toLowerCase();
    const isScrapItem = isScrap || itemMotive === "expired" || itemMotive === "broken";

    // 1. Resolve product ID (handle string, object, composite "<id>-<batch>", or lookup by name)
    let rawProductId =
      item.productId ||
      item.product_id ||
      item.workspaceProductId ||
      (item.workspaceProduct && (item.workspaceProduct._id || item.workspaceProduct.id)) ||
      item.id;

    if (rawProductId && typeof rawProductId === "object") {
      rawProductId = rawProductId._id || rawProductId.id;
    }

    if (typeof rawProductId === "string") {
      rawProductId = rawProductId.trim();
      if (!mongoose.Types.ObjectId.isValid(rawProductId) && rawProductId.includes("-")) {
        const candidateId = rawProductId.split("-")[0];
        if (mongoose.Types.ObjectId.isValid(candidateId)) {
          rawProductId = candidateId;
        }
      }
    }

    let productObjId =
      rawProductId && mongoose.Types.ObjectId.isValid(rawProductId)
        ? new mongoose.Types.ObjectId(rawProductId)
        : null;

    // If productObjId was not valid, try finding by item name in this workspace
    if (!productObjId && workspaceObjId && (item.name || item.productName)) {
      const searchName = (item.name || item.productName || "").trim();
      if (searchName) {
        try {
          const escaped = searchName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const foundProduct = await WorkspaceProduct.findOne({
            workspaceId: workspaceObjId,
            $or: [
              { name: { $regex: new RegExp(`^${escaped}$`, "i") } },
              { displayName: { $regex: new RegExp(`^${escaped}$`, "i") } },
              { workspaceProductCode: searchName.toUpperCase() },
            ],
            isDeleted: false,
          }).session(session);

          if (foundProduct) {
            productObjId = foundProduct._id;
          }
        } catch (err) {
          console.warn("restockReturnInventory: Error finding product by name:", err.message);
        }
      }
    }

    if (!productObjId) {
      console.warn("restockReturnInventory: Could not resolve valid product ID for item:", item.name || item);
      continue;
    }

    // Target branch: the explicitly provided branchId (current store branch) takes strict precedence
    const targetBranchId =
      branchObjId ||
      (item.branchId && mongoose.Types.ObjectId.isValid(item.branchId)
        ? new mongoose.Types.ObjectId(item.branchId)
        : null);

    // 2. Resolve batch information
    let rawBatchId =
      item.batchId ||
      item.batch_id ||
      (item.batch && typeof item.batch === "object" && (item.batch._id || item.batch.id)) ||
      (typeof item.batch === "string" && mongoose.Types.ObjectId.isValid(item.batch)
        ? item.batch
        : null);

    if (rawBatchId && typeof rawBatchId === "object") {
      rawBatchId = rawBatchId._id || rawBatchId.id;
    }

    const rawInputBatchNo = (
      item.batchNo ||
      item.batchNumber ||
      (typeof item.batch === "string" ? item.batch : (item.batch && (item.batch.batchNo || item.batch.batch))) ||
      "STANDARD"
    ).trim();

    // Clean base batch number from any existing tag
    const baseBatchNo = stripScrapBatchTags(rawInputBatchNo) || "STANDARD";

    let targetBatchNo = baseBatchNo;
    let targetScrapType = "NONE";

    if (isScrapItem) {
      if (itemMotive === "broken") {
        targetScrapType = "BROKEN";
        targetBatchNo = `${baseBatchNo} [BROKEN]`;
      } else {
        targetScrapType = "EXPIRED";
        targetBatchNo = `${baseBatchNo} [EXPIRED]`;
      }
    }

    const expiryDate = (item.expiry || item.expiryDate || "").trim();

    // 3. Locate source batch (if any) to obtain master rates/mrp/expiry
    let sourceBatch = null;
    if (rawBatchId && mongoose.Types.ObjectId.isValid(rawBatchId)) {
      sourceBatch = await Batch.findById(rawBatchId).session(session);
    }
    if (!sourceBatch && workspaceObjId) {
      sourceBatch = await Batch.findOne({
        workspaceId: workspaceObjId,
        product: productObjId,
        batchNo: { $in: [baseBatchNo, rawInputBatchNo] },
        isDeleted: false,
      }).session(session);
    }
    if (!sourceBatch && workspaceObjId) {
      sourceBatch = await Batch.findOne({
        workspaceId: workspaceObjId,
        product: productObjId,
        isDeleted: false,
      }).session(session);
    }

    // 4. Find or Create Batch specifically in targetBranchId
    let targetBatch = null;

    if (targetBranchId && workspaceObjId) {
      if (isScrapItem) {
        const resolvedMrp = Number(item.mrp || sourceBatch?.mrp || sourceBatch?.MRP || 0);
        const resolvedRate = Number(item.rate || item.price || sourceBatch?.rate || 0);
        const resolvedRateA = Number(item.rateA || sourceBatch?.rateA || sourceBatch?.finalRateA || resolvedRate);
        const resolvedRateB = Number(item.rateB || item.rateb || sourceBatch?.rateB || sourceBatch?.finalRateB || resolvedRate);
        const resolvedRateC = Number(item.rateC || sourceBatch?.rateC || sourceBatch?.finalRateC || resolvedRate);
        const resolvedExpiry = expiryDate || sourceBatch?.expiryDate || "";

        targetBatch = await upsertIsolatedScrapBatch({
          workspaceId: workspaceObjId,
          branchId: targetBranchId,
          productId: productObjId,
          baseBatchNo,
          scrapType: targetScrapType,
          qty: qtyToRestock,
          isIncoming: false,
          expiryDate: resolvedExpiry,
          session,
          batchDefaults: {
            mrp: resolvedMrp,
            MRP: resolvedMrp,
            rate: resolvedRate,
            ptr: Number(sourceBatch?.ptr || 0),
            pts: Number(sourceBatch?.pts || 0),
            rateA: resolvedRateA,
            rateB: resolvedRateB,
            rateC: resolvedRateC,
            finalRateA: resolvedRateA,
            finalRateB: resolvedRateB,
            finalRateC: resolvedRateC,
            pack: item.pack || sourceBatch?.pack || "PCS",
            rack: item.rack || sourceBatch?.rack || "",
          },
        });
      } else {
        // Resellable / general return: strictly target sellable shelf batch (scrapType: NONE or null)
        if (expiryDate) {
          targetBatch = await Batch.findOne({
            workspaceId: workspaceObjId,
            branch_id: targetBranchId,
            product: productObjId,
            batchNo: baseBatchNo,
            expiryDate,
            scrapType: { $in: ["NONE", null] },
          }).session(session);
        }

        if (!targetBatch) {
          targetBatch = await Batch.findOne({
            workspaceId: workspaceObjId,
            branch_id: targetBranchId,
            product: productObjId,
            batchNo: baseBatchNo,
            scrapType: { $in: ["NONE", null] },
          }).session(session);
        }
      }
    }

    // Case 4c: Global batch (no branch_id) when targetBranchId is not specified
    if (!targetBatch && !targetBranchId && sourceBatch) {
      targetBatch = sourceBatch;
    }

    // 5. Update Existing Batch or Create Brand New Batch in targetBranchId (sellable or global)
    if (isScrapItem && targetBranchId && workspaceObjId) {
      // Handled atomically by upsertIsolatedScrapBatch above
    } else if (targetBatch) {
      if (isScrapItem) {
        targetBatch.scrapQty = (Number(targetBatch.scrapQty) || 0) + qtyToRestock;
        if (targetScrapType === "BROKEN") {
          targetBatch.brokenQty = (Number(targetBatch.brokenQty) || 0) + qtyToRestock;
        } else {
          targetBatch.expiredQty = (Number(targetBatch.expiredQty) || 0) + qtyToRestock;
        }
        targetBatch.scrapType = targetScrapType;
        targetBatch.originalBatchNo = baseBatchNo;
      } else {
        targetBatch.batchQty = (Number(targetBatch.batchQty) || 0) + qtyToRestock;
      }
      targetBatch.isDeleted = false;
      if (!targetBatch.expiryDate && (expiryDate || sourceBatch?.expiryDate)) {
        targetBatch.expiryDate = expiryDate || sourceBatch?.expiryDate || "";
      }
      await targetBatch.save({ session });
    } else if (workspaceObjId && targetBranchId) {
      // Create a brand new batch document in the branch
      const resolvedMrp = Number(item.mrp || sourceBatch?.mrp || sourceBatch?.MRP || 0);
      const resolvedRate = Number(item.rate || item.price || sourceBatch?.rate || 0);
      const resolvedRateA = Number(item.rateA || sourceBatch?.rateA || sourceBatch?.finalRateA || resolvedRate);
      const resolvedRateB = Number(item.rateB || item.rateb || sourceBatch?.rateB || sourceBatch?.finalRateB || resolvedRate);
      const resolvedRateC = Number(item.rateC || sourceBatch?.rateC || sourceBatch?.finalRateC || resolvedRate);
      const resolvedExpiry = expiryDate || sourceBatch?.expiryDate || "";

      try {
        const createdBatches = await Batch.create(
          [
            {
              workspaceId: workspaceObjId,
              branch_id: targetBranchId,
              product: productObjId,
              batchNo: targetBatchNo,
              originalBatchNo: baseBatchNo,
              scrapType: targetScrapType,
              batchQty: isScrapItem ? 0 : qtyToRestock,
              scrapQty: isScrapItem ? qtyToRestock : 0,
              brokenQty: targetScrapType === "BROKEN" ? qtyToRestock : 0,
              expiredQty: targetScrapType === "EXPIRED" ? qtyToRestock : 0,
              mrp: resolvedMrp,
              MRP: resolvedMrp,
              rate: resolvedRate,
              ptr: Number(sourceBatch?.ptr || 0),
              pts: Number(sourceBatch?.pts || 0),
              rateA: resolvedRateA,
              rateB: resolvedRateB,
              rateC: resolvedRateC,
              finalRateA: resolvedRateA,
              finalRateB: resolvedRateB,
              finalRateC: resolvedRateC,
              expiryDate: resolvedExpiry,
              pack: item.pack || sourceBatch?.pack || "PCS",
              rack: item.rack || sourceBatch?.rack || "",
              isDeleted: false,
            },
          ],
          { session }
        );
        targetBatch = createdBatches[0];
      } catch (err) {
        if (err.code === 11000) {
          // If collision occurred, retrieve the existing batch of this exact targetBatchNo and increment it
          targetBatch = await Batch.findOne({
            workspaceId: workspaceObjId,
            branch_id: targetBranchId,
            product: productObjId,
            batchNo: targetBatchNo,
          }).session(session);

          if (targetBatch) {
            if (isScrapItem) {
              targetBatch.scrapQty = (Number(targetBatch.scrapQty) || 0) + qtyToRestock;
              if (targetScrapType === "BROKEN") {
                targetBatch.brokenQty = (Number(targetBatch.brokenQty) || 0) + qtyToRestock;
              } else {
                targetBatch.expiredQty = (Number(targetBatch.expiredQty) || 0) + qtyToRestock;
              }
              targetBatch.scrapType = targetScrapType;
              targetBatch.originalBatchNo = baseBatchNo;
            } else {
              targetBatch.batchQty = (Number(targetBatch.batchQty) || 0) + qtyToRestock;
            }
            targetBatch.isDeleted = false;
            await targetBatch.save({ session });
          }
        } else {
          console.error("restockReturnInventory: Error creating new batch:", err);
        }
      }
    }

    // 6. Atomically Upsert and Increment ProductFacility in targetBranchId
    if (targetBranchId && workspaceObjId) {
      try {
        if (isScrapItem) {
          await ProductFacility.findOneAndUpdate(
            {
              workspaceId: workspaceObjId,
              facility_id: targetBranchId,
              product_id: productObjId,
            },
            {
              $inc: {
                scrapQty: qtyToRestock,
                ...(targetScrapType === "BROKEN"
                  ? { brokenQty: qtyToRestock }
                  : { expiredQty: qtyToRestock }),
              },
              $setOnInsert: {
                itemCode: item.productCode || item.itemCode || "",
                total_qty_available: 0,
                qoh: 0,
                atp: 0,
                consumption: 0,
                poStatus: "NONE",
                isDeleted: false,
              },
            },
            {
              upsert: true,
              new: true,
              session,
            }
          );
        } else {
          await ProductFacility.findOneAndUpdate(
            {
              workspaceId: workspaceObjId,
              facility_id: targetBranchId,
              product_id: productObjId,
            },
            {
              $inc: {
                total_qty_available: qtyToRestock,
                qoh: qtyToRestock,
                atp: qtyToRestock,
              },
              $setOnInsert: {
                itemCode: item.productCode || item.itemCode || "",
                consumption: 0,
                poStatus: "NONE",
                isDeleted: false,
              },
            },
            {
              upsert: true,
              new: true,
              session,
            }
          );
        }
      } catch (facErr) {
        console.error("restockReturnInventory: Error updating ProductFacility:", facErr);
      }
    }
  }
};

/**
 * Record a sales return / refund bill
 */
const recordCustomerReturn = async (
  customerId,
  returnData,
  companyId,
  workspaceId,
  user = null,
  existingSession = null
) => {
  const session = existingSession || (await mongoose.startSession());
  if (!existingSession && !session.inTransaction()) session.startTransaction();

  try {
    // 1. Fetch customer and reference data
    const [customer, activeBranches, periods, company] = await Promise.all([
      (customerId
        ? customerRepository.findCustomerById(customerId, companyId, workspaceId)
        : customerRepository.findWalkInCustomer(companyId, workspaceId)),
      branchRepository.getCompanyBranches(companyId),
      financialPeriodRepository.getPeriods(workspaceId, companyId, { isCurrent: true, all: true }),
      Company.findOne({ _id: companyId, workspaceId }),
    ]);

    if (!customer) {
      throw new ApiError(404, "Customer not found for sales return");
    }

    // 2. Resolve branch and branch initials
    let resolvedBranchId = returnData.branchId || null;
    let targetBranch = null;

    if (Array.isArray(activeBranches) && activeBranches.length > 0) {
      if (resolvedBranchId) {
        targetBranch =
          activeBranches.find(
            (b) => b._id && b._id.toString() === resolvedBranchId.toString()
          ) || null;
      }
      if (!targetBranch) {
        targetBranch = activeBranches[0];
        resolvedBranchId = targetBranch._id;
      }
    }

    const branchInitials = getBranchInitials(targetBranch);

    // 3. Resolve Financial Year & Return Memo prefix (strictly in IST)
    const returnDateObj = parseISTTransactionDate(returnData.date);
    let fyString = getISTFinancialYearCode(returnDateObj);

    let period = periods?.periods?.[0];
    const financialPeriodId = period ? period._id : null;
    if (period && period.startDate && period.endDate) {
      const startYear = getISTParts(period.startDate).year;
      const endYear = getISTParts(period.endDate).year;
      fyString = `${startYear.toString().slice(-2)}${endYear.toString().slice(-2)}`;
    }

    const finalReturnPrefix = `RET-${branchInitials}-${fyString}-`;

    // 4. Generate sequential return memo number
    let finalReturnNo = returnData.invoiceNo || returnData.returnNo || null;
    let sequenceNo = 1;

    if (!finalReturnNo || !finalReturnNo.startsWith(finalReturnPrefix)) {
      const lastReturnDoc = await SalesReturn.findOne({
        companyId: new mongoose.Types.ObjectId(companyId),
        workspaceId: new mongoose.Types.ObjectId(workspaceId),
        ...(resolvedBranchId ? { branchId: new mongoose.Types.ObjectId(resolvedBranchId) } : {}),
        $or: [
          { returnNo: { $regex: `^${finalReturnPrefix}` } },
          { invoiceNo: { $regex: `^${finalReturnPrefix}` } },
        ],
      })
        .sort({ createdAt: -1, date: -1 })
        .session(session);

      const lastRetNum = lastReturnDoc?.returnNo || lastReturnDoc?.invoiceNo;
      if (lastRetNum && lastRetNum.startsWith(finalReturnPrefix)) {
        const parts = lastRetNum.split("-");
        if (parts.length >= 4) {
          const lastSeq = parseInt(parts[parts.length - 1], 10);
          if (!isNaN(lastSeq)) sequenceNo = lastSeq + 1;
        }
      } else {
        const lastReturn = await invoiceRepository.getLatestInvoiceByPrefix(
          companyId,
          workspaceId,
          finalReturnPrefix,
          resolvedBranchId
        );
        if (lastReturn && lastReturn.invoiceNo && lastReturn.invoiceNo.startsWith(finalReturnPrefix)) {
          const parts = lastReturn.invoiceNo.split("-");
          if (parts.length >= 4) {
            const lastSeq = parseInt(parts[parts.length - 1], 10);
            if (!isNaN(lastSeq)) sequenceNo = lastSeq + 1;
          }
        }
      }

      finalReturnNo = `${finalReturnPrefix}${sequenceNo.toString().padStart(4, "0")}`;
    } else {
      const parts = finalReturnNo.split("-");
      if (parts.length >= 4) {
        const parsed = parseInt(parts[parts.length - 1], 10);
        if (!isNaN(parsed)) sequenceNo = parsed;
      }
    }

    let candidateSeq = sequenceNo;
    let collision = await SalesReturn.findOne({
      workspaceId: new mongoose.Types.ObjectId(workspaceId),
      $or: [{ returnNo: finalReturnNo }, { invoiceNo: finalReturnNo }],
    }).session(session);

    while (collision) {
      candidateSeq += 1;
      finalReturnNo = `${finalReturnPrefix}${candidateSeq.toString().padStart(4, "0")}`;
      collision = await SalesReturn.findOne({
        workspaceId: new mongoose.Types.ObjectId(workspaceId),
        $or: [{ returnNo: finalReturnNo }, { invoiceNo: finalReturnNo }],
      }).session(session);
    }

    // 5. Shift and Business Day Gatekeeper Resolution (strictly today IST)
    const { businessDay: activeBusinessDay, shift: candidateShift } =
      await assertActiveTodaySession({
        branchId: resolvedBranchId,
        shiftId: returnData.shiftId || null,
        operationLabel: "process return",
      });

    const resolvedBusinessDayId = activeBusinessDay._id;
    const resolvedShiftId = candidateShift._id;

    const grandTotal = Number(returnData.grandTotal || 0);
    const rawReturnType = String(returnData.returnType || "").toLowerCase();
    const primaryPayMethod = String(returnData.payments?.[0]?.paymentType || returnData.paymentMethod || "").toLowerCase();
    const isAdvance =
      rawReturnType === "advance" ||
      rawReturnType === "advance_credit" ||
      primaryPayMethod === "advance";
    const isCredit =
      rawReturnType === "credit" ||
      rawReturnType === "credit_note" ||
      primaryPayMethod === "credit";
    const returnType = isAdvance
      ? "advance_credit"
      : isCredit
      ? "credit_note"
      : "cash_refund";

    if (customer.isWalkIn) {
      if (isAdvance || isCredit || returnType !== "cash_refund") {
        throw new ApiError(
          400,
          "Credit Note or Advance cannot be issued to anonymous Walk-in Customer. Please register the customer with a name and phone number to issue a Credit Note."
        );
      }
    }

    // Extract cash denominations (notes dispensed to customer, or change received)
    const rawPayments = Array.isArray(returnData.payments) ? returnData.payments : [];
    let dispensedDenoms = Array.isArray(returnData.denominations) && returnData.denominations.length > 0
      ? returnData.denominations
      : (Array.isArray(rawPayments[0]?.denominations) && rawPayments[0].denominations.length > 0
          ? rawPayments[0].denominations
          : []);

    let changeDenoms = Array.isArray(returnData.returnedDenominations) && returnData.returnedDenominations.length > 0
      ? returnData.returnedDenominations
      : (Array.isArray(rawPayments[0]?.returnedDenominations) && rawPayments[0].returnedDenominations.length > 0
          ? rawPayments[0].returnedDenominations
          : []);

    if (returnType === "cash_refund" && dispensedDenoms.length === 0 && grandTotal > 0) {
      dispensedDenoms = decomposeCashAmount(grandTotal);
    }

    // Resolve originalInvoiceNo and originalInvoiceId from items if not provided or self-referential
    let resolvedOriginalInvoiceNo = returnData.originalInvoiceNo || returnData.originalInvoice || null;
    let resolvedOriginalInvoiceId = returnData.originalInvoiceId || null;

    if (
      (!resolvedOriginalInvoiceNo ||
        resolvedOriginalInvoiceNo === finalReturnNo ||
        resolvedOriginalInvoiceNo.startsWith("RET-")) &&
      Array.isArray(returnData.items) &&
      returnData.items.length > 0
    ) {
      const itWithOrig = returnData.items.find(
        (it) => it.originalInvoiceNo && !it.originalInvoiceNo.startsWith("RET-")
      );
      if (itWithOrig) {
        resolvedOriginalInvoiceNo = itWithOrig.originalInvoiceNo;
        if (!resolvedOriginalInvoiceId && itWithOrig.originalInvoiceId) {
          resolvedOriginalInvoiceId = itWithOrig.originalInvoiceId;
        }
      }
    }

    // 5b. Find Original Invoice and Validate Against Double / Over-Return
    // 5b. Find Original Invoices and Validate Against Double / Over-Return
    const involvedInvoiceIds = new Set();
    if (resolvedOriginalInvoiceId && mongoose.Types.ObjectId.isValid(resolvedOriginalInvoiceId)) {
      involvedInvoiceIds.add(resolvedOriginalInvoiceId.toString());
    }
    if (Array.isArray(returnData.items)) {
      for (const it of returnData.items) {
        if (it.originalInvoiceId && mongoose.Types.ObjectId.isValid(it.originalInvoiceId)) {
          involvedInvoiceIds.add(it.originalInvoiceId.toString());
        }
      }
    }

    const originalInvoicesMap = new Map();
    const invFindQuery = {
      workspaceId: workspaceId || customer.workspaceId,
      companyId: companyId || customer.companyId,
      isDeleted: false,
    };

    if (involvedInvoiceIds.size > 0) {
      const invDocs = await SalesInvoice.find({
        ...invFindQuery,
        _id: { $in: Array.from(involvedInvoiceIds).map((id) => new mongoose.Types.ObjectId(id)) },
      }).session(session);

      for (const doc of invDocs) {
        originalInvoicesMap.set(doc._id.toString(), doc);
        if (doc.invoiceNo) {
          originalInvoicesMap.set(doc.invoiceNo, doc);
        }
      }
    }

    if (originalInvoicesMap.size === 0 && resolvedOriginalInvoiceNo) {
      const doc = await SalesInvoice.findOne({
        ...invFindQuery,
        invoiceNo: resolvedOriginalInvoiceNo,
      }).session(session);
      if (doc) {
        originalInvoicesMap.set(doc._id.toString(), doc);
        originalInvoicesMap.set(doc.invoiceNo, doc);
      }
    }

    let originalInvoiceDoc =
      (resolvedOriginalInvoiceId && originalInvoicesMap.get(resolvedOriginalInvoiceId.toString())) ||
      (resolvedOriginalInvoiceNo && originalInvoicesMap.get(resolvedOriginalInvoiceNo)) ||
      (originalInvoicesMap.size > 0 ? Array.from(originalInvoicesMap.values())[0] : null);

    if (originalInvoiceDoc) {
      resolvedOriginalInvoiceId = originalInvoiceDoc._id;
      resolvedOriginalInvoiceNo = originalInvoiceDoc.invoiceNo;
    }

    // Validate items against their corresponding original bills
    if (Array.isArray(returnData.items)) {
      for (const retItem of returnData.items) {
        const reqQty = Number(retItem.qty ?? retItem.quantity ?? retItem.returnQty ?? 0);
        if (reqQty <= 0) continue;

        const targetBill =
          (retItem.originalInvoiceId && originalInvoicesMap.get(retItem.originalInvoiceId.toString())) ||
          (retItem.originalInvoiceNo && originalInvoicesMap.get(retItem.originalInvoiceNo)) ||
          originalInvoiceDoc;

        if (targetBill && Array.isArray(targetBill.items)) {
          const matchedItem =
            targetBill.items.find((origIt) => {
              const matchById =
                origIt.productId &&
                retItem.productId &&
                origIt.productId.toString() === retItem.productId.toString();
              const matchByName =
                origIt.name &&
                retItem.name &&
                origIt.name.trim().toLowerCase() === retItem.name.trim().toLowerCase();
              const matchBatch =
                !origIt.batch || !retItem.batchNo || origIt.batch === retItem.batchNo;
              return (matchById || matchByName) && matchBatch;
            }) ||
            targetBill.items.find((origIt) => {
              return (
                (origIt.productId &&
                  retItem.productId &&
                  origIt.productId.toString() === retItem.productId.toString()) ||
                (origIt.name &&
                  retItem.name &&
                  origIt.name.trim().toLowerCase() === retItem.name.trim().toLowerCase())
              );
            });

          if (matchedItem) {
            if (!retItem.costPrice && Number(matchedItem.costPrice || 0) > 0) {
              retItem.costPrice = Number(matchedItem.costPrice);
            }
            const soldQty = Number(matchedItem.qty || 1);
            const alreadyReturnedQty = Number(matchedItem.returnedQty || 0);
            const availableQty = Math.max(0, soldQty - alreadyReturnedQty);

            if (availableQty <= 0) {
              throw new ApiError(
                400,
                `Cannot return item "${matchedItem.name || retItem.name}". All ${soldQty} units from bill #${targetBill.invoiceNo} have already been returned.`
              );
            }

            if (reqQty > availableQty) {
              throw new ApiError(
                400,
                `Cannot return ${reqQty} units of "${matchedItem.name || retItem.name}". Only ${availableQty} units remain available to return (Sold: ${soldQty}, Already Returned: ${alreadyReturnedQty}).`
              );
            }
          }
        }
      }
    }

    // 6. Build and save Sales Return Document in dedicated collection
    const isCustomerB2B =
      Boolean(customer?.isB2B) ||
      String(customer?.customerType || "").toUpperCase() === "B2B";

    let resolvedReturnBillingMode = "B2C";
    if (returnData.billingMode) {
      resolvedReturnBillingMode = String(returnData.billingMode).toUpperCase() === "B2B" ? "B2B" : returnData.billingMode;
    } else if (isCustomerB2B) {
      resolvedReturnBillingMode = "B2B";
    }

    const newReturnBill = {
      workspaceId: workspaceId || customer.workspaceId,
      companyId: companyId || customer.companyId,
      branchId: resolvedBranchId,
      customerId: customer._id,
      customerName: customer?.name || returnData.customerName || null,
      customerPhone: customer?.mobile || customer?.phone || returnData.customerPhone || null,
      returnNo: finalReturnNo,
      invoiceNo: finalReturnNo,
      date: returnDateObj,
      financialPeriodId,
      shiftId: resolvedShiftId || null,
      businessDayId: resolvedBusinessDayId || null,
      billingMode: resolvedReturnBillingMode,
      subtotal: returnData.subtotal || 0,
      discount: returnData.discount || 0,
      tax: returnData.tax || 0,
      roundOff: returnData.roundOff || 0,
      grandTotal,
      returnAmount: grandTotal,
      cashTendered: dispensedDenoms.reduce((s, d) => s + (Number(d.denomination) * Number(d.quantity)), 0) || grandTotal,
      changeDue: changeDenoms.reduce((s, d) => s + (Number(d.denomination) * Number(d.quantity)), 0) || 0,
      paymentMethod: returnData.paymentMethod || (returnType === "advance_credit" ? "Advance" : (returnType === "credit_note" ? "Credit" : "Cash")),
      refundMethod: returnData.paymentMethod || (returnType === "advance_credit" ? "Advance" : (returnType === "credit_note" ? "Credit" : "Cash")),
      paymentQrId: returnData.paymentQrId || null,
      payments: rawPayments.length > 0 ? rawPayments : [
        {
          paymentType: returnType === "advance_credit" ? "Advance" : (returnType === "credit_note" ? "Credit" : "Cash"),
          amount: grandTotal,
          denominations: dispensedDenoms,
          returnedDenominations: changeDenoms,
        }
      ],
      refundDenominations: dispensedDenoms,
      denominations: dispensedDenoms,
      returnedDenominations: changeDenoms,
      status: "Completed",
      creditDueDate: null,
      creditStatus: "NA",
      creditPaidAmount: 0,
      creditTransactionId: null,
      isSalesClearing: true,
      items: Array.isArray(returnData.items) ? returnData.items : [],
      doctor: returnData.doctor || null,
      doctorId: returnData.doctorId || null,
      notes: returnData.notes && !returnData.notes.includes(finalReturnNo)
        ? returnData.notes
        : `Sales return memo against invoice ${resolvedOriginalInvoiceNo || "original sale"}`,
      isReturn: true,
      returnType,
      returnMotive: returnData.returnMotive || "general",
      originalInvoiceId: resolvedOriginalInvoiceId,
      originalInvoiceNo: resolvedOriginalInvoiceNo,
      createdBy: user?._id || null,
      createdByName: user?.name || null,
      createdByEmail: user?.email || null,
    };

    const savedReturn = await salesReturnRepository.createSalesReturn(newReturnBill, { session });

    // 6b. Update all involved Original Sale Bills with Return IDs & Returned Item Quantities
    const distinctBillsToUpdate = Array.from(new Set(Array.from(originalInvoicesMap.values())));
    for (const billDoc of distinctBillsToUpdate) {
      const billIdStr = billDoc._id.toString();
      const billNoStr = billDoc.invoiceNo;

      // Filter return items that belong to this bill
      const itemsForThisBill = (newReturnBill.items || []).filter((rIt) => {
        if (rIt.originalInvoiceId) {
          return rIt.originalInvoiceId.toString() === billIdStr;
        }
        if (rIt.originalInvoiceNo) {
          return rIt.originalInvoiceNo === billNoStr;
        }
        return distinctBillsToUpdate.length === 1;
      });

      if (itemsForThisBill.length === 0) continue;

      let billRefundAmount = 0;

      if (Array.isArray(billDoc.items)) {
        billDoc.items = billDoc.items.map((origIt) => {
          let updatedReturnedQty = Number(origIt.returnedQty || 0);
          const retItem =
            itemsForThisBill.find((rIt) => {
              const matchById =
                origIt.productId &&
                rIt.productId &&
                origIt.productId.toString() === rIt.productId.toString();
              const matchByName =
                origIt.name &&
                rIt.name &&
                origIt.name.trim().toLowerCase() === rIt.name.trim().toLowerCase();
              const matchBatch =
                !origIt.batch || !rIt.batchNo || origIt.batch === rIt.batchNo;
              return (matchById || matchByName) && matchBatch;
            }) ||
            itemsForThisBill.find((rIt) => {
              return (
                (origIt.productId &&
                  rIt.productId &&
                  origIt.productId.toString() === rIt.productId.toString()) ||
                (origIt.name &&
                  rIt.name &&
                  origIt.name.trim().toLowerCase() === rIt.name.trim().toLowerCase())
              );
            });

          if (retItem) {
            const addedQty = Number(retItem.qty ?? retItem.quantity ?? retItem.returnQty ?? 0);
            updatedReturnedQty += addedQty;
            billRefundAmount += addedQty * Number(retItem.price || retItem.rate || origIt.rate || 0);
          }

          const soldQty = Number(origIt.qty || 1);
          const isReturned = updatedReturnedQty >= soldQty;
          const itemReturnStatus = isReturned
            ? "FULL"
            : updatedReturnedQty > 0
            ? "PARTIAL"
            : "NONE";

          return {
            ...origIt,
            returnedQty: updatedReturnedQty,
            isReturned,
            returnStatus: itemReturnStatus,
          };
        });
      }

      billDoc.returnInvoiceIds = billDoc.returnInvoiceIds || [];
      if (!billDoc.returnInvoiceIds.some((id) => id.toString() === savedReturn._id.toString())) {
        billDoc.returnInvoiceIds.push(savedReturn._id);
      }

      billDoc.returnInvoices = billDoc.returnInvoices || [];
      billDoc.returnInvoices.push({
        returnId: savedReturn._id,
        returnNo: savedReturn.returnNo || savedReturn.invoiceNo,
        date: savedReturn.date || new Date(),
        returnAmount: billRefundAmount || savedReturn.grandTotal || grandTotal,
        returnType: savedReturn.returnType,
        refundMethod: savedReturn.refundMethod || savedReturn.paymentMethod,
        items: itemsForThisBill.map((i) => ({
          productId: i.productId,
          batchNo: i.batch || i.batchNo,
          name: i.name,
          qty: i.qty || i.returnQty,
          price: i.price || i.rate,
          total: i.total || (Number(i.price || i.rate) * Number(i.qty || i.returnQty)),
        })),
      });

      billDoc.totalReturnedAmount =
        (Number(billDoc.totalReturnedAmount) || 0) + (billRefundAmount || grandTotal);
      billDoc.isReturned = true;

      const isAllFullyReturned =
        billDoc.items.length > 0 &&
        billDoc.items.every(
          (it) => (Number(it.returnedQty) || 0) >= Number(it.qty || 1)
        );

      billDoc.returnStatus = isAllFullyReturned ? "FULL" : "PARTIAL";
      billDoc.isFullyReturned = isAllFullyReturned;

      billDoc.markModified("items");
      billDoc.markModified("returnInvoices");
      billDoc.markModified("returnInvoiceIds");

      await billDoc.save({ session });
    }

    // 7. Inventory Restock & Automatic Scrap Transfer Order Handling
    const resolvedWorkspaceId = workspaceId || customer?.workspaceId || savedReturn?.workspaceId;
    const resolvedCompId = companyId || customer?.companyId || savedReturn?.companyId;

    const generalReturnItems = [];
    const scrapReturnItems = [];
    const distinctMotives = new Set();

    for (const item of (newReturnBill.items || [])) {
      const rawMotive = String(item.motive || item.condition || item.scrapType || returnData.returnMotive || "general").toLowerCase().trim();
      let normMotive = "general";
      if (rawMotive === "broken" || rawMotive === "damaged" || rawMotive.includes("broke") || rawMotive.includes("damag")) {
        normMotive = "broken";
      } else if (rawMotive === "expired" || rawMotive.includes("expir")) {
        normMotive = "expired";
      }

      distinctMotives.add(normMotive);
      item.motive = normMotive;
      item.condition = normMotive;

      if (normMotive === "expired" || normMotive === "broken") {
        scrapReturnItems.push({ ...item, motive: normMotive });
      } else {
        generalReturnItems.push({ ...item, motive: "general" });
      }
    }

    const calculatedReturnMotive = distinctMotives.size > 1
      ? "mixed"
      : (distinctMotives.values().next().value || returnData.returnMotive || "general");

    savedReturn.returnMotive = calculatedReturnMotive;
    savedReturn.items = newReturnBill.items;
    savedReturn.transferOrderId = null;
    savedReturn.transferOrderNo = null;

    // 7a. For General / Resellable items: increase current branch sellable stock
    if (generalReturnItems.length > 0) {
      await restockReturnInventory(generalReturnItems, resolvedBranchId, resolvedWorkspaceId, session, false);
    }

    // 7b. For Expired or Broken items: place directly in current branch's internal Scrap Bin (no transfer order, no separate branch)
    if (scrapReturnItems.length > 0) {
      await restockReturnInventory(scrapReturnItems, resolvedBranchId, resolvedWorkspaceId, session, true);
    }

    await savedReturn.save({ session });

    // 8. Decrease GST: Create GSTR-1 Credit Note Ledger Entry
    // (In GSTR-1 summary calculator, credit notes are placed under creditDebitParent and subtracted from gross GST)
    try {
      const totalGst = Number(savedReturn.tax || 0);
      const halfGst = totalGst / 2;
      const taxableAmt = Number(
        returnData.taxableAmount !== undefined
          ? returnData.taxableAmount
          : (savedReturn.subtotal || 0) - (savedReturn.discount || 0)
      );

      const companyGstin = company?.gstin || "";
      const customerGstin = (customer?.gstNumber || customer?.gstin || returnData.customerGstin || "").trim().toUpperCase();
      const hasCustomerGst = customerGstin.length >= 15 && /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(customerGstin);
      const isIgst = Boolean(
        returnData.isIgst ||
          (companyGstin &&
            customerGstin &&
            companyGstin.length >= 2 &&
            customerGstin.length >= 2 &&
            companyGstin.slice(0, 2) !== customerGstin.slice(0, 2))
      );

      const groupDescription = hasCustomerGst
        ? "Credit Note - Registered"
        : "Credit Note - Unregistered";

      await gstLedgerRepository.createGstLedgerEntry(
        {
          workspaceId: savedReturn.workspaceId,
          companyId: savedReturn.companyId,
          branchId: savedReturn.branchId || null,
          partyId: customer._id,
          voucherId: savedReturn._id,
          voucherNumber: savedReturn.invoiceNo,
          voucherDate: savedReturn.date ? new Date(savedReturn.date) : new Date(),
          gstType: "GSTR-1",
          groupDescription,
          taxableAmount: taxableAmt,
          cgst: isIgst ? 0 : halfGst,
          sgst: isIgst ? 0 : halfGst,
          igst: isIgst ? totalGst : 0,
          totalAmount: grandTotal,
          narration: `Credit Note / Sales Return ${savedReturn.invoiceNo} (${savedReturn.billingMode}) - Customer: ${customer.name || "Customer"}`,
        },
        { session }
      );
    } catch (gstErr) {
      console.error("[Sales Return] Failed to create GSTR-1 credit note entry:", gstErr);
    }

    // 9. Settlement & Refund Handling
    // A. Keep as Customer Advance
    if (returnType === "advance_credit") {
      customer.advanceBalance = (Number(customer.advanceBalance) || 0) + grandTotal;
      await customer.save({ session });

      await CustomerAdvanceTransaction.create(
        [
          {
            workspaceId: savedReturn.workspaceId,
            companyId: savedReturn.companyId,
            branchId: resolvedBranchId,
            customerId: customer._id,
            type: CUSTOMER_TRANSACTION_TYPE.ADVANCE_RECEIVED,
            amount: grandTotal,
            paymentMethod: "Advance",
            referenceId: savedReturn._id,
            narration: `Refund kept as advance deposit from return memo ${savedReturn.invoiceNo}`,
            status: "ACTIVE",
            shiftId: resolvedShiftId || null,
            createdBy: user?._id || null,
          },
        ],
        { session }
      );
    }

    // B. Credit Note: Issue official Credit Note voucher
    else if (returnType === "credit_note") {
      const isIgst = Boolean(
        customer?.gstNumber &&
        String(customer.gstNumber).slice(0, 2) !== String(savedReturn.workspaceId?.stateCode || "").slice(0, 2)
      );

      const issuedNote = await creditNoteService.issueCreditNote(
        {
          workspaceId: savedReturn.workspaceId,
          companyId: savedReturn.companyId,
          branchId: resolvedBranchId,
          financialPeriodId: savedReturn.financialPeriodId,
          shiftId: resolvedShiftId || null,
          businessDayId: savedReturn.businessDayId || null,
          customerId: customer._id,
          customerName: customer.name || savedReturn.customerName,
          customerPhone: customer.mobile || customer.phone || savedReturn.customerPhone,
          customerGst: customer.gstNumber || null,
          billingMode: savedReturn.billingMode || "B2C",
          source: "SALES_RETURN",
          sourceReturnId: savedReturn._id,
          sourceReturnNo: savedReturn.invoiceNo || savedReturn.returnNo,
          originalInvoiceId: savedReturn.originalInvoiceId || null,
          originalInvoiceNo: savedReturn.originalInvoiceNo || null,
          subtotal: savedReturn.subtotal || 0,
          discount: savedReturn.discount || 0,
          tax: savedReturn.tax || 0,
          cgst: isIgst ? 0 : Number(savedReturn.tax || 0) / 2,
          sgst: isIgst ? 0 : Number(savedReturn.tax || 0) / 2,
          igst: isIgst ? Number(savedReturn.tax || 0) : 0,
          roundOff: savedReturn.roundOff || 0,
          totalAmount: grandTotal,
          items: savedReturn.items || [],
          notes: savedReturn.notes || `Credit Note issued for Return Memo ${savedReturn.invoiceNo}`,
        },
        { session, user }
      );

      savedReturn.creditNoteId = issuedNote._id;
      savedReturn.creditNoteNo = issuedNote.creditNoteNo;
      await savedReturn.save({ session });
    }

    // C. Cash Refund: deduct from running cash counter & update Branch Cash via CashTransaction.
    // Do NOT silently swallow errors & double-deduct — propagate to abort the transaction cleanly!
    await postReturnAccounting({
      savedReturn,
      customer,
      resolvedBranchId,
      returnType,
      dispensedDenoms,
      changeDenoms,
      resolvedShiftId,
      resolvedBusinessDayId,
      workspaceId: resolvedWorkspaceId,
      companyId: resolvedCompId,
      user,
      session,
    });

    // 10. Real-time Active Shift Sync
    if (resolvedShiftId) {
      try {
        const returnInc = {
          returnInvoiceCount: 1,
          returnSalesTotal: grandTotal,
        };
        const pMethod = String(savedReturn.paymentMethod || "CASH").toUpperCase();
        const retType = String(returnType || "").toLowerCase();

        if (savedReturn.paymentMethod === "Split" && Array.isArray(savedReturn.payments) && savedReturn.payments.length > 0) {
          returnInc.returnSplitTotal = grandTotal;
          for (const p of savedReturn.payments) {
            const pt = String(p.paymentType || p.mode || "").toUpperCase();
            const amt = Math.abs(Number(p.amount || 0));
            if (pt.includes("CASH")) returnInc.returnCashTotal = (returnInc.returnCashTotal || 0) + amt;
            else if (pt.includes("UPI") || pt.includes("QR")) returnInc.returnUpiTotal = (returnInc.returnUpiTotal || 0) + amt;
            else if (pt.includes("ADVANCE") || pt.includes("WALLET")) returnInc.returnAdvanceTotal = (returnInc.returnAdvanceTotal || 0) + amt;
            else if (pt.includes("CREDIT")) returnInc.returnCreditTotal = (returnInc.returnCreditTotal || 0) + amt;
          }
        } else if (retType === "advance_credit" || pMethod.includes("ADVANCE") || pMethod.includes("WALLET")) {
          returnInc.returnAdvanceTotal = grandTotal;
        } else if (retType === "credit_note" || pMethod.includes("CREDIT")) {
          returnInc.returnCreditTotal = grandTotal;
          returnInc.returnCreditNoteTotal = grandTotal;
        } else if (pMethod.includes("UPI") || pMethod.includes("QR")) {
          returnInc.returnUpiTotal = grandTotal;
        } else {
          returnInc.returnCashTotal = grandTotal;
        }

        const returnEntry = {
          invoiceId: savedReturn._id,
          returnId: savedReturn._id,
          invoiceNo: savedReturn.invoiceNo || savedReturn.returnNo,
          returnNo: savedReturn.returnNo || savedReturn.invoiceNo,
          originalInvoiceNo: savedReturn.originalInvoiceNo || resolvedOriginalInvoiceNo || "—",
          originalInvoiceId: savedReturn.originalInvoiceId || resolvedOriginalInvoiceId || null,
          grandTotal,
          returnType: returnType || "cash_refund",
          paymentMethod: savedReturn.paymentMethod || "Cash",
          payments: savedReturn.payments || [],
          returnedAt: savedReturn.date || new Date(),
          returnedBy: user?._id || null,
          createdByName: user?.name || null,
          customerName: customer?.name || returnData.customerName || "Walk-in Customer",
          customerPhone: customer?.mobile || customer?.phone || returnData.customerPhone || "",
          itemsCount: Array.isArray(newReturnBill.items) ? newReturnBill.items.length : 0,
          items: (newReturnBill.items || []).map((it) => ({
            itemId: it.productId || it.itemId,
            itemName: it.name || it.itemName,
            quantity: it.qty || it.returnQty || it.quantity,
            price: it.price || it.saleRate,
            total: it.total || it.amount,
            batchNumber: it.batchNo || it.batch || it.batchNumber,
          })),
          notes: savedReturn.notes || "",
        };

        await Shift.updateOne(
          { _id: resolvedShiftId },
          {
            $inc: returnInc,
            $push: { returnInvoices: returnEntry },
          },
          { session }
        );
      } catch (shiftErr) {
        console.warn("[Sales Return] Shift real-time update error:", shiftErr.message);
      }
    }

    if (!existingSession) {
      if (session.inTransaction()) {
        await session.commitTransaction();
      }
      session.endSession();
    }

    return savedReturn;
  } catch (error) {
    if (!existingSession && session) {
      if (session.inTransaction()) {
        try {
          await session.abortTransaction();
        } catch (abortErr) {}
      }
      try {
        session.endSession();
      } catch (e) {}
    }
    throw error;
  }
};

/**
 * Fetch next sequential return invoice number
 */
const getNextReturnNumber = async (companyId, workspaceId, { branchId, date }) => {
  const branches = await branchRepository.getCompanyBranches(companyId);
  let targetBranch = null;
  if (Array.isArray(branches) && branches.length > 0) {
    if (branchId) {
      targetBranch = branches.find((b) => b._id && b._id.toString() === branchId.toString()) || null;
    }
    if (!targetBranch) targetBranch = branches[0];
  }

  const branchInitials = getBranchInitials(targetBranch);
  const returnDateObj = date ? new Date(date) : new Date();
  let fyString = "";
  const month = returnDateObj.getMonth();
  const year = returnDateObj.getFullYear();
  if (month >= 3) {
    fyString = `${year.toString().slice(-2)}${(year + 1).toString().slice(-2)}`;
  } else {
    fyString = `${(year - 1).toString().slice(-2)}${year.toString().slice(-2)}`;
  }

  const finalReturnPrefix = `RET-${branchInitials}-${fyString}-`;
  const lastReturn = await SalesReturn.findOne({
    companyId: new mongoose.Types.ObjectId(companyId),
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    ...(branchId || targetBranch?._id
      ? { branchId: new mongoose.Types.ObjectId(branchId || targetBranch._id) }
      : {}),
    $or: [
      { returnNo: { $regex: `^${finalReturnPrefix}` } },
      { invoiceNo: { $regex: `^${finalReturnPrefix}` } },
    ],
  }).sort({ date: -1, createdAt: -1 });

  let sequenceNo = 1;
  const lastRetNum = lastReturn?.returnNo || lastReturn?.invoiceNo;
  if (lastRetNum && lastRetNum.startsWith(finalReturnPrefix)) {
    const parts = lastRetNum.split("-");
    if (parts.length >= 4) {
      const lastSeq = parseInt(parts[parts.length - 1], 10);
      if (!isNaN(lastSeq)) sequenceNo = lastSeq + 1;
    }
  } else {
    const legacyReturn = await invoiceRepository.getLatestInvoiceByPrefix(
      companyId,
      workspaceId,
      finalReturnPrefix,
      branchId || targetBranch?._id
    );
    if (legacyReturn && legacyReturn.invoiceNo && legacyReturn.invoiceNo.startsWith(finalReturnPrefix)) {
      const parts = legacyReturn.invoiceNo.split("-");
      if (parts.length >= 4) {
        const lastSeq = parseInt(parts[parts.length - 1], 10);
        if (!isNaN(lastSeq)) sequenceNo = lastSeq + 1;
      }
    }
  }

  const nextReturnNumber = `${finalReturnPrefix}${sequenceNo.toString().padStart(4, "0")}`;
  return { nextReturnNumber, nextReturnNo: nextReturnNumber };
};

const escapeRegex = (str) =>
  String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const stripReturnBatchTags = stripScrapBatchTags;

/**
 * Enrich inter-company PurchaseReturn items that are missing subSupplierName
 * so SalesReturnDetailsDrawer displays supplier-grouped boxes accurately.
 */
const enrichProjectedReturnSubSuppliers = async ({
  pr,
  companyId,
  workspaceId,
  originCompany,
  originCompanyId,
  candidatePbIds = [],
}) => {
  const rawItems = Array.isArray(pr?.items) ? pr.items : [];
  if (rawItems.length === 0) return rawItems;

  const missingIndices = [];
  rawItems.forEach((it, idx) => {
    const existing = (
      it?.subSupplierName ||
      it?.subSupplier?.businessName ||
      it?.subSupplier?.name ||
      ""
    ).trim();
    if (!existing && (it?.productId || it?.productName)) {
      missingIndices.push(idx);
    }
  });
  if (missingIndices.length === 0) return rawItems;

  const clonedItems = rawItems.map((it) => ({ ...it }));
  const pbMap = new Map();
  if (candidatePbIds.length > 0) {
    try {
      const bills = await PurchaseBill.find({ _id: { $in: candidatePbIds } })
        .populate("supplierId", "businessName name gstNumber")
        .select("companyId supplierId purchaseBillNo supplierInvoiceNo originCompanyId originSaleInvoiceId")
        .lean();
      (bills || []).forEach((b) => pbMap.set(String(b._id), b));
    } catch {
      // non-blocking
    }
  }

  let resolveSubSupplierFn = null;
  try {
    const mod = await import("../../../catalog/purchase-returns/services/purchaseReturn.service.js");
    resolveSubSupplierFn = mod?.resolveSubSupplierFromPurchaseBill || mod?.default?.resolveSubSupplierFromPurchaseBill || null;
  } catch {
    resolveSubSupplierFn = null;
  }

  // Build internal company exclusion set for receiving company fallback
  const internalIds = new Set(
    [companyId, originCompanyId].filter(Boolean).map((id) => String(id))
  );
  const internalNames = new Set();
  const internalGsts = new Set();
  if (originCompany?.name) internalNames.add(originCompany.name.trim().toLowerCase());
  if (originCompany?.legalName) internalNames.add(originCompany.legalName.trim().toLowerCase());
  if (originCompany?.gstin || originCompany?.gstNumber) {
    internalGsts.add(String(originCompany.gstin || originCompany.gstNumber).trim().toUpperCase());
  }

  try {
    const wsIds = [
      ...new Set(
        [workspaceId, pr?.workspaceId]
          .filter((id) => id && mongoose.Types.ObjectId.isValid(id))
          .map((id) => String(id))
      ),
    ];
    if (wsIds.length > 0) {
      const wsCompanies = await Company.find({
        workspaceId: { $in: wsIds.map((id) => new mongoose.Types.ObjectId(id)) },
        isDeleted: { $ne: true },
      })
        .select("_id name legalName gstin gstNumber")
        .lean();
      (wsCompanies || []).forEach((c) => {
        if (c._id) internalIds.add(String(c._id));
        if (c.name) internalNames.add(c.name.trim().toLowerCase());
        if (c.legalName) internalNames.add(c.legalName.trim().toLowerCase());
        const g = c.gstin || c.gstNumber;
        if (g) internalGsts.add(String(g).trim().toUpperCase());
      });
    }
  } catch {
    // non-blocking
  }

  const isExternalSupplierDoc = (supp) => {
    if (!supp || typeof supp !== "object") return false;
    const sName = (supp.businessName || supp.name || "").trim();
    if (!sName) return false;
    if (supp._id && internalIds.has(String(supp._id))) return false;
    if (internalNames.has(sName.toLowerCase())) return false;
    if (supp.gstNumber && internalGsts.has(String(supp.gstNumber).trim().toUpperCase())) return false;
    return true;
  };

  let receiverBranchIds = null;
  const getReceiverBranchIds = async () => {
    if (receiverBranchIds !== null) return receiverBranchIds;
    try {
      if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
        receiverBranchIds = [];
        return receiverBranchIds;
      }
      const branches = await Branch.find({
        companyId: new mongoose.Types.ObjectId(companyId),
        isDeleted: false,
      })
        .select("_id")
        .lean();
      receiverBranchIds = (branches || []).map((b) => b._id);
    } catch {
      receiverBranchIds = [];
    }
    return receiverBranchIds;
  };

  let hasEnrichedAny = false;
  await Promise.all(
    missingIndices.map(async (idx) => {
      const item = clonedItems[idx];
      const itemProductId = item.productId?._id || item.productId || null;
      const pbId = item.purchaseBillId?._id || item.purchaseBillId || null;
      const pb =
        (pbId && pbMap.get(String(pbId))) ||
        (item.purchaseBillNo
          ? {
              companyId: originCompanyId,
              supplierId: pr.supplierId,
              purchaseBillNo: item.purchaseBillNo,
              supplierInvoiceNo: item.purchaseBillNo,
            }
          : null);

      let resolved = null;
      if (resolveSubSupplierFn && originCompanyId && itemProductId) {
        try {
          resolved = await resolveSubSupplierFn({
            workspaceId: pr.workspaceId || workspaceId,
            currentCompanyId: originCompanyId,
            productId: itemProductId,
            batchNo: item.batchNo,
            purchaseBill: pb,
            mainSupplier: pr.supplierId,
          });
        } catch {
          resolved = null;
        }
      }

      // Fallback: look directly in receiving company's own Batches / PurchaseBills
      if (!resolved?.subSupplierName && companyId && mongoose.Types.ObjectId.isValid(companyId)) {
        try {
          const receiverCompObjId = new mongoose.Types.ObjectId(companyId);
          const cleanBatch = stripReturnBatchTags(item.batchNo || item.batch);
          const batchRegex = cleanBatch ? new RegExp(`^${escapeRegex(cleanBatch)}$`, "i") : null;

          let targetProductId = itemProductId && mongoose.Types.ObjectId.isValid(itemProductId)
            ? new mongoose.Types.ObjectId(itemProductId)
            : null;

          // Handle cross-workspace product lookup by productName when workspaces differ
          if (
            workspaceId &&
            pr?.workspaceId &&
            String(workspaceId) !== String(pr.workspaceId) &&
            item.productName
          ) {
            const wsProd = await WorkspaceProduct.findOne({
              workspaceId: new mongoose.Types.ObjectId(workspaceId),
              name: new RegExp(`^${escapeRegex(String(item.productName).trim())}$`, "i"),
              isDeleted: { $ne: true },
            })
              .select("_id")
              .lean();
            if (wsProd?._id) targetProductId = wsProd._id;
          }

          let supplierDoc = null;
          if (targetProductId && batchRegex) {
            const branchIds = await getReceiverBranchIds();
            if (branchIds.length > 0) {
              const batchMatch = await Batch.findOne({
                ...(workspaceId && mongoose.Types.ObjectId.isValid(workspaceId)
                  ? { workspaceId: new mongoose.Types.ObjectId(workspaceId) }
                  : {}),
                branch_id: { $in: branchIds },
                product: targetProductId,
                isIncoming: { $ne: true },
                purchaseBillId: { $ne: null },
                $or: [{ batchNo: batchRegex }, { originalBatchNo: batchRegex }],
              })
                .select("purchaseBillId")
                .lean();
              if (batchMatch?.purchaseBillId) {
                const matchedPb = await PurchaseBill.findOne({
                  _id: batchMatch.purchaseBillId,
                  isDeleted: false,
                })
                  .populate("supplierId", "businessName name gstNumber")
                  .select("supplierId")
                  .lean();
                if (isExternalSupplierDoc(matchedPb?.supplierId)) {
                  supplierDoc = matchedPb.supplierId;
                }
              }
            }
          }

          if (!supplierDoc && targetProductId && batchRegex) {
            const directPb = await PurchaseBill.findOne({
              ...(workspaceId && mongoose.Types.ObjectId.isValid(workspaceId)
                ? { workspaceId: new mongoose.Types.ObjectId(workspaceId) }
                : {}),
              companyId: receiverCompObjId,
              isDeleted: false,
              items: { $elemMatch: { productId: targetProductId, batch: batchRegex } },
            })
              .populate("supplierId", "businessName name gstNumber")
              .sort({ invoiceDate: -1, createdAt: -1 })
              .select("supplierId")
              .lean();
            if (isExternalSupplierDoc(directPb?.supplierId)) {
              supplierDoc = directPb.supplierId;
            }
          }

          if (!supplierDoc && targetProductId) {
            const latestPb = await PurchaseBill.findOne({
              ...(workspaceId && mongoose.Types.ObjectId.isValid(workspaceId)
                ? { workspaceId: new mongoose.Types.ObjectId(workspaceId) }
                : {}),
              companyId: receiverCompObjId,
              isDeleted: false,
              "items.productId": targetProductId,
            })
              .populate("supplierId", "businessName name gstNumber")
              .sort({ invoiceDate: -1, createdAt: -1 })
              .select("supplierId")
              .lean();
            if (isExternalSupplierDoc(latestPb?.supplierId)) {
              supplierDoc = latestPb.supplierId;
            }
          }

          if (supplierDoc) {
            resolved = {
              subSupplierId: supplierDoc._id ? String(supplierDoc._id) : null,
              subSupplierName: (supplierDoc.businessName || supplierDoc.name || "").trim(),
              subSupplierGst: supplierDoc.gstNumber || "",
            };
          }
        } catch {
          // non-blocking fallback
        }
      }

      if (resolved?.subSupplierName) {
        item.subSupplierId = resolved.subSupplierId || null;
        item.subSupplierName = resolved.subSupplierName;
        item.subSupplierGst = resolved.subSupplierGst || "";
        hasEnrichedAny = true;
      }
    })
  );

  if (hasEnrichedAny && pr?._id && typeof PurchaseReturn?.updateOne === "function") {
    PurchaseReturn.updateOne(
      { _id: pr._id },
      { $set: { items: clonedItems } }
    ).catch(() => {});
  }

  return clonedItems;
};

/**
 * Project an incoming Inter-Company PurchaseReturn into the standard SalesReturn shape.
 * Represents the return transaction from the recipient company's perspective (Customer Sales Return).
 */
export const projectPurchaseReturnToSalesReturn = async (pr, companyId, workspaceId, options = {}) => {
  if (!pr) return null;
  const isSummary = options.isSummary === true;
  const isDbConnected = mongoose.connection.readyState === 1;

  // 1. Resolve Origin Company (Buyer that initiated the return)
  let originCompany = pr.companyId;
  if (!originCompany?.name && mongoose.Types.ObjectId.isValid(pr.companyId) && isDbConnected) {
    originCompany = await Company.findById(pr.companyId)
      .select("name legalName gstin gstNumber code address phone")
      .lean();
  }

  // 2. Resolve Customer in current company representing Origin Company
  let customer = null;
  const originGst = (originCompany?.gstin || originCompany?.gstNumber || "").trim().toUpperCase();
  const originName = (originCompany?.name || originCompany?.legalName || "").trim();

  if ((originGst || originName) && isDbConnected) {
    try {
      customer = await Customer.findOne({
        workspaceId: new mongoose.Types.ObjectId(workspaceId),
        companyId: new mongoose.Types.ObjectId(companyId),
        isDeleted: false,
        $or: [
          ...(originGst ? [{ gstNumber: originGst }] : []),
          ...(originName ? [{ name: { $regex: new RegExp(`^${escapeRegex(originName)}$`, "i") } }] : []),
        ],
      })
        .select("_id name mobile phone customerCode gstNumber billingAddress advanceBalance creditLimit")
        .lean();
    } catch {
      // non-blocking
    }
  }

  if (!customer) {
    customer = {
      _id: originCompany?._id || pr.companyId?._id || pr.companyId,
      name: originName || "Inter-Company Customer",
      customerCode: originCompany?.code || "INTER-CO",
      gstNumber: originGst || "",
      mobile: originCompany?.phone?.mobile || "—",
      phone: originCompany?.phone?.mobile || "—",
      billingAddress: originCompany?.address || {},
    };
  }

  // 3. Resolve Original Sale Bill in current company (prefer PurchaseBill.originSaleInvoiceId, then invoiceNo)
  let originalInvoiceNo = "—";
  let originalInvoiceId = null;

  const candidatePbIds = [
    ...new Set(
      (pr.items || [])
        .map((it) => it?.purchaseBillId?._id || it?.purchaseBillId)
        .filter((id) => id && mongoose.Types.ObjectId.isValid(id))
        .map((id) => String(id))
    ),
  ];

  if (candidatePbIds.length > 0 && isDbConnected && mongoose.models?.PurchaseBill) {
    try {
      const originBills = await mongoose.models.PurchaseBill.find({
        _id: { $in: candidatePbIds },
      })
        .select("originSaleInvoiceId supplierInvoiceNo")
        .lean();
      const saleInvIds = (originBills || [])
        .map((b) => b?.originSaleInvoiceId)
        .filter((id) => id && mongoose.Types.ObjectId.isValid(id));
      if (saleInvIds.length > 0) {
        const linkedSaleInv = await SalesInvoice.findOne({
          _id: { $in: saleInvIds },
          companyId: new mongoose.Types.ObjectId(companyId),
          isDeleted: { $ne: true },
        })
          .select("_id invoiceNo")
          .lean();
        if (linkedSaleInv) {
          originalInvoiceNo = linkedSaleInv.invoiceNo;
          originalInvoiceId = linkedSaleInv._id;
        }
      }
    } catch {
      // fallback to invoiceNo lookup below
    }
  }

  const candidateInvoiceNos = new Set();
  (pr.items || []).forEach((it) => {
    if (it.purchaseBillNo) candidateInvoiceNos.add(it.purchaseBillNo.trim());
  });

  if (!originalInvoiceId && candidateInvoiceNos.size > 0 && isDbConnected) {
    try {
      const invRegexes = Array.from(candidateInvoiceNos).map(
        (n) => new RegExp(`^${escapeRegex(n)}$`, "i")
      );
      const saleBill = await SalesInvoice.findOne({
        workspaceId: new mongoose.Types.ObjectId(workspaceId),
        companyId: new mongoose.Types.ObjectId(companyId),
        invoiceNo: { $in: invRegexes },
        isDeleted: { $ne: true },
      })
        .select("_id invoiceNo grandTotal date items customerId")
        .lean();

      if (saleBill) {
        originalInvoiceNo = saleBill.invoiceNo;
        originalInvoiceId = saleBill._id;
      } else {
        originalInvoiceNo = Array.from(candidateInvoiceNos)[0];
      }
    } catch {
      originalInvoiceNo = Array.from(candidateInvoiceNos)[0] || "—";
    }
  }

  // Calculate distinct motives and total units across items
  const distinctIcMotives = new Set();
  let totalUnits = 0;
  (pr.items || []).forEach((it) => {
    let itemMotive = "general";
    const srcBin = String(it.sourceBin || "").toUpperCase();
    if (srcBin === "SCRAP_BROKEN" || srcBin.includes("BROKEN")) {
      itemMotive = "broken";
    } else if (srcBin === "SCRAP_EXPIRED" || srcBin.includes("EXPIRED")) {
      itemMotive = "expired";
    } else if (it.motive) {
      itemMotive = String(it.motive).toLowerCase();
    }
    distinctIcMotives.add(itemMotive);
    totalUnits += Number(it.returnQty) || 0;
  });

  const resolvedIcReturnMotive = distinctIcMotives.size > 1
    ? "mixed"
    : (distinctIcMotives.values().next().value || (pr.returnMotive || "sellable").toLowerCase());

  const refNo = pr.creditNoteNo || pr.debitNoteNo || pr.returnNo;

  // Lightweight summary for list view
  if (isSummary) {
    return {
      _id: pr._id,
      returnNo: refNo,
      invoiceNo: refNo,
      debitNoteNo: pr.debitNoteNo || pr.returnNo || refNo,
      isReturn: true,
      isInterCompany: true,
      isOriginalPurchaseReturn: true,
      date: pr.creditNoteDate || pr.shippingDetails?.dispatchedAt || pr.returnDate || pr.createdAt,
      createdAt: pr.createdAt,
      updatedAt: pr.updatedAt,
      billingMode: "B2B",
      subtotal: pr.taxableSubtotal,
      discount: 0,
      tax: pr.totalGst,
      roundOff: pr.roundOff || 0,
      grandTotal: pr.grandTotal,
      returnAmount: pr.grandTotal,
      returnType: "credit_note",
      paymentMethod: "Credit Note",
      refundMethod: "Credit Note",
      creditNoteNo: pr.creditNoteNo || refNo,
      creditNoteDate: pr.creditNoteDate || pr.returnDate,
      status: pr.status === "CONFIRMED" ? "Completed" : pr.status,
      isApproved: Boolean(pr.isApproved),
      approvedAt: pr.approvedAt || null,
      approvedBy: pr.approvedBy || null,
      approvedByName: pr.approvedByName || null,
      approvalNote: pr.approvalNote || null,
      returnMotive: resolvedIcReturnMotive,
      reason: pr.reason || pr.remarks || "Inter-Company Return",
      notes: pr.remarks || "",
      customerId: customer,
      customerName: customer.name || originName,
      customerGst: customer.gstNumber || originGst,
      branch: pr.branchId || null,
      branchId: pr.shippingDetails?.destinationBranchId || pr.branchId,
      originalInvoiceNo,
      originalInvoiceId,
      itemsCount: (pr.items || []).length,
      totalUnits,
    };
  }

  // 4. Map line items to full Sales Return format for Detail view
  const originCompanyId = originCompany?._id || pr.companyId?._id || pr.companyId || null;
  const enrichedPrItems = isDbConnected
    ? await enrichProjectedReturnSubSuppliers({
        pr,
        companyId,
        workspaceId,
        originCompany,
        originCompanyId,
        candidatePbIds,
      })
    : (pr.items || []);

  const mappedItems = (enrichedPrItems || []).map((it, idx) => {
    let itemMotive = "general";
    const srcBin = String(it.sourceBin || "").toUpperCase();
    if (srcBin === "SCRAP_BROKEN" || srcBin.includes("BROKEN")) {
      itemMotive = "broken";
    } else if (srcBin === "SCRAP_EXPIRED" || srcBin.includes("EXPIRED")) {
      itemMotive = "expired";
    } else if (it.motive) {
      itemMotive = String(it.motive).toLowerCase();
    }
    distinctIcMotives.add(itemMotive);

    return {
      _id: it._id || `item-${idx}`,
      productId: it.productId,
      productName: it.productName || "Product",
      pack: it.pack || "",
      batch: it.batchNo,
      batchNo: it.batchNo,
      expiry: it.expiry || "",
      returnQty: it.returnQty,
      quantity: it.returnQty,
      rate: it.rate,
      price: it.rate,
      schemeDiscountPct: Number(it.schemeDiscountPct || 0),
      discount: Number(it.discountPct || 0),
      discountPct: Number(it.discountPct || 0),
      conditionDiscountPct: Number(it.conditionDiscountPct || 0),
      gstRate: it.gstPct || 0,
      gstPct: it.gstPct || 0,
      taxableAmount: it.taxableAmount,
      tax: it.totalGst || 0,
      totalGst: it.totalGst || 0,
      total: it.totalAmount,
      totalAmount: it.totalAmount,
      sourceBin: it.sourceBin || "SELLABLE",
      motive: itemMotive,
      condition: itemMotive,
      originalInvoiceNo: it.purchaseBillNo || originalInvoiceNo,
      purchaseBillNo: it.purchaseBillNo || "",
      subSupplierId: it.subSupplierId || (it.subSupplier?._id ? String(it.subSupplier._id) : null),
      subSupplierName: it.subSupplierName || (it.subSupplier?.businessName || it.subSupplier?.name || ""),
      subSupplierGst: it.subSupplierGst || (it.subSupplier?.gstNumber || ""),
      boxNo: it.boxNo || it.packageNo || null,
      boxLabel: it.boxLabel || null,
    };
  });

  return {
    _id: pr._id,
    returnNo: refNo,
    invoiceNo: refNo,
    debitNoteNo: pr.debitNoteNo || pr.returnNo || refNo,
    isReturn: true,
    isInterCompany: true,
    isOriginalPurchaseReturn: true,
    date: pr.creditNoteDate || pr.shippingDetails?.dispatchedAt || pr.returnDate || pr.createdAt,
    createdAt: pr.createdAt,
    updatedAt: pr.updatedAt,
    billingMode: "B2B",
    subtotal: pr.taxableSubtotal,
    discount: 0,
    tax: pr.totalGst,
    roundOff: pr.roundOff || 0,
    grandTotal: pr.grandTotal,
    returnAmount: pr.grandTotal,
    returnType: "credit_note",
    paymentMethod: "Credit Note",
    refundMethod: "Credit Note",
    creditNoteNo: pr.creditNoteNo || refNo,
    creditNoteDate: pr.creditNoteDate || pr.returnDate,
    status: pr.status === "CONFIRMED" ? "Completed" : pr.status,
    isApproved: Boolean(pr.isApproved),
    approvedAt: pr.approvedAt || null,
    approvedBy: pr.approvedBy || null,
    approvedByName: pr.approvedByName || null,
    approvalNote: pr.approvalNote || null,
    returnMotive: resolvedIcReturnMotive,
    reason: pr.reason || pr.remarks || "Inter-Company Return",
    notes: pr.remarks || "",
    customerId: customer,
    customerName: customer.name || originName,
    customerGst: customer.gstNumber || originGst,
    supplier: pr.supplier || (typeof pr.supplierId === "object" ? pr.supplierId : null) || null,
    supplierId: pr.supplierId?._id || pr.supplierId || null,
    supplierName:
      pr.supplierName ||
      (typeof pr.supplierId === "object" ? pr.supplierId?.businessName || pr.supplierId?.name : null) ||
      (typeof pr.supplier === "object" ? pr.supplier?.businessName || pr.supplier?.name : null) ||
      "",
    supplierGst:
      pr.supplierGst ||
      (typeof pr.supplierId === "object" ? pr.supplierId?.gstNumber : null) ||
      (typeof pr.supplier === "object" ? pr.supplier?.gstNumber : null) ||
      "",
    originCompany: {
      _id: originCompany?._id || pr.companyId?._id || pr.companyId,
      name: originName,
      legalName: originCompany?.legalName || originName,
      gstin: originGst,
      code: originCompany?.code || "",
    },
    companyId: pr.companyId || null,
    branch: pr.branchId || null,
    branchId: pr.shippingDetails?.destinationBranchId || pr.branchId,
    originalInvoiceNo,
    originalInvoiceId,
    items: mappedItems,
    shippingDetails: pr.shippingDetails || {},
    ingestionDetails: pr.ingestionDetails || {},
    scrapDetails: pr.scrapDetails || {
      quarantined: false,
      quarantinedAt: null,
      quarantinedBy: null,
      quarantinedBranchId: null,
    },
  };
};

/**
 * Get all customer returns with filters and pagination
 */
const getAllCustomerReturns = async (companyId, workspaceId, filters = {}, pagination = {}) => {
  const page = Math.max(1, parseInt(pagination.page, 10) || 1);
  const limit = Math.max(1, parseInt(pagination.limit, 10) || 20);

  // Auto-sync legacy returns from SalesInvoice (isReturn: true) into SalesReturn if not already present
  try {
    const legacyReturns = await SalesInvoice.find({
      companyId: new mongoose.Types.ObjectId(companyId),
      workspaceId: new mongoose.Types.ObjectId(workspaceId),
      isReturn: true,
      isDeleted: false,
    }).lean();

    if (legacyReturns && legacyReturns.length > 0) {
      for (const lr of legacyReturns) {
        const retNo = lr.returnNo || lr.invoiceNo;
        if (!retNo) continue;
        const exists = await SalesReturn.findOne({
          workspaceId: lr.workspaceId,
          $or: [{ returnNo: retNo }, { invoiceNo: lr.invoiceNo }],
        })
          .select("_id")
          .lean();

        if (!exists) {
          await SalesReturn.create({
            workspaceId: lr.workspaceId,
            companyId: lr.companyId,
            branchId: lr.branchId || null,
            customerId: lr.customerId,
            financialPeriodId: lr.financialPeriodId || null,
            shiftId: lr.shiftId || null,
            returnNo: retNo,
            invoiceNo: lr.invoiceNo || retNo,
            date: lr.date || lr.createdAt || new Date(),
            billingMode: lr.billingMode || "B2C",
            subtotal: lr.subtotal || 0,
            discount: lr.discount || 0,
            tax: lr.tax || 0,
            roundOff: lr.roundOff || 0,
            grandTotal: lr.grandTotal || 0,
            returnAmount: lr.grandTotal || 0,
            returnType:
              lr.returnType ||
              (lr.paymentMethod === "Advance"
                ? "advance_credit"
                : lr.paymentMethod === "Credit Note"
                ? "credit_note"
                : "cash_refund"),
            paymentMethod: lr.paymentMethod || "Cash",
            refundMethod: lr.refundMethod || lr.paymentMethod || "Cash",
            refundDenominations: lr.refundDenominations || lr.returnedDenominations || [],
            payments: lr.payments || [],
            originalInvoiceId: lr.originalInvoiceId || null,
            originalInvoiceNo: lr.originalInvoiceNo || null,
            items: lr.items || [],
            doctor: lr.doctor || null,
            doctorId: lr.doctorId || null,
            notes: lr.notes || lr.cancelReason || null,
            status: lr.status || "Completed",
            createdBy: lr.createdBy || null,
            createdAt: lr.createdAt || new Date(),
            updatedAt: lr.updatedAt || new Date(),
          });
        }
      }
    }
  } catch (syncErr) {
    console.warn("[Sales Return] Legacy return auto-sync warning:", syncErr.message);
  }

  const andConditions = [
    { companyId: new mongoose.Types.ObjectId(companyId) },
    { workspaceId: new mongoose.Types.ObjectId(workspaceId) },
    { isDeleted: false },
  ];

  if (filters.branchId && mongoose.Types.ObjectId.isValid(filters.branchId)) {
    andConditions.push({ branchId: new mongoose.Types.ObjectId(filters.branchId) });
  }
  if (filters.customerId && mongoose.Types.ObjectId.isValid(filters.customerId)) {
    andConditions.push({ customerId: new mongoose.Types.ObjectId(filters.customerId) });
  }
  if (filters.shiftId && mongoose.Types.ObjectId.isValid(filters.shiftId)) {
    andConditions.push({ shiftId: new mongoose.Types.ObjectId(filters.shiftId) });
  }

  // Billing Mode Filter (Case-insensitive)
  if (filters.billingMode && filters.billingMode !== "all") {
    andConditions.push({
      billingMode: { $regex: new RegExp(`^${filters.billingMode.trim()}$`, "i") },
    });
  }

  // Refund / Return Type Filter
  if (filters.returnType && filters.returnType !== "all") {
    const rt = String(filters.returnType).trim().toLowerCase();
    if (rt.includes("cash")) {
      andConditions.push({
        $or: [
          { returnType: { $in: ["cash_refund", "CASH", "Cash", "cash"] } },
          { refundMethod: { $regex: /^cash/i } },
          { paymentMethod: { $regex: /^cash/i } },
        ],
      });
    } else if (rt.includes("adv")) {
      andConditions.push({
        $or: [
          { returnType: { $in: ["advance_credit", "ADVANCE", "Advance", "advance"] } },
          { refundMethod: { $regex: /^adv/i } },
          { paymentMethod: { $regex: /^adv/i } },
        ],
      });
    } else if (rt.includes("cred")) {
      andConditions.push({
        $or: [
          { returnType: { $in: ["credit_note", "CREDIT_NOTE", "Credit Note", "credit"] } },
          { refundMethod: { $regex: /^cred/i } },
          { paymentMethod: { $regex: /^cred/i } },
        ],
      });
    } else {
      andConditions.push({
        returnType: { $regex: new RegExp(`^${filters.returnType.trim()}$`, "i") },
      });
    }
  }

  // Search Filter: matches Return No, Bill No, Original Invoice No, or Customer Name / Phone / Mobile
  if (filters.search && typeof filters.search === "string" && filters.search.trim()) {
    const rawTerm = filters.search.trim();
    const escapedTerm = rawTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    let matchingCustomerIds = [];
    try {
      const customers = await Customer.find({
        workspaceId: new mongoose.Types.ObjectId(workspaceId),
        $or: [
          { name: { $regex: escapedTerm, $options: "i" } },
          { mobile: { $regex: escapedTerm, $options: "i" } },
          { phone: { $regex: escapedTerm, $options: "i" } },
          { customerCode: { $regex: escapedTerm, $options: "i" } },
        ],
      })
        .select("_id")
        .lean();

      matchingCustomerIds = customers.map((c) => c._id);
    } catch (custErr) {
      console.warn("[Sales Return] Customer search lookup warning:", custErr.message);
    }

    const searchOrConditions = [
      { returnNo: { $regex: escapedTerm, $options: "i" } },
      { invoiceNo: { $regex: escapedTerm, $options: "i" } },
      { originalInvoiceNo: { $regex: escapedTerm, $options: "i" } },
      { customerName: { $regex: escapedTerm, $options: "i" } },
      { customerPhone: { $regex: escapedTerm, $options: "i" } },
    ];

    if (matchingCustomerIds.length > 0) {
      searchOrConditions.push({ customerId: { $in: matchingCustomerIds } });
    }

    andConditions.push({ $or: searchOrConditions });
  }

  // Date Range Filter
  if (filters.dateFrom || filters.dateTo) {
    const dateCond = {};
    if (filters.dateFrom) {
      const fromDate = new Date(filters.dateFrom);
      if (!Number.isNaN(fromDate.getTime())) {
        dateCond.$gte = fromDate;
      }
    }
    if (filters.dateTo) {
      let toDate = new Date(filters.dateTo);
      if (!Number.isNaN(toDate.getTime())) {
        // If string date has no time portion (YYYY-MM-DD), set to end of that day
        if (typeof filters.dateTo === "string" && !filters.dateTo.includes("T")) {
          toDate.setHours(23, 59, 59, 999);
        }
        dateCond.$lte = toDate;
      }
    }

    if (dateCond.$gte || dateCond.$lte) {
      andConditions.push({
        $or: [{ date: dateCond }, { createdAt: dateCond }],
      });
    }
  }

  const query = { $and: andConditions };

  const sort = {};
  if (pagination.sortBy) {
    sort[pagination.sortBy] = pagination.sortOrder === "asc" ? 1 : -1;
  } else {
    sort.createdAt = -1;
    sort.date = -1;
  }

  const result = await salesReturnRepository.findSalesReturns(query, {
    page,
    limit,
    sort,
    isSummary: true,
  });

  // If no records found in dedicated sales_returns and first page, fallback to legacy SalesInvoice returns with matching query
  if (result.returns.length === 0 && page === 1) {
    const legacyAndConditions = [
      { companyId: new mongoose.Types.ObjectId(companyId) },
      { workspaceId: new mongoose.Types.ObjectId(workspaceId) },
      { isReturn: true },
      { isDeleted: false },
    ];

    if (filters.branchId && mongoose.Types.ObjectId.isValid(filters.branchId)) {
      legacyAndConditions.push({ branchId: new mongoose.Types.ObjectId(filters.branchId) });
    }
    if (filters.customerId && mongoose.Types.ObjectId.isValid(filters.customerId)) {
      legacyAndConditions.push({ customerId: new mongoose.Types.ObjectId(filters.customerId) });
    }
    if (filters.shiftId && mongoose.Types.ObjectId.isValid(filters.shiftId)) {
      legacyAndConditions.push({ shiftId: new mongoose.Types.ObjectId(filters.shiftId) });
    }
    if (filters.billingMode && filters.billingMode !== "all") {
      legacyAndConditions.push({
        billingMode: { $regex: new RegExp(`^${filters.billingMode.trim()}$`, "i") },
      });
    }
    if (filters.returnType && filters.returnType !== "all") {
      const rt = String(filters.returnType).trim().toLowerCase();
      if (rt.includes("cash")) {
        legacyAndConditions.push({
          $or: [
            { returnType: { $in: ["cash_refund", "CASH", "Cash", "cash"] } },
            { refundMethod: { $regex: /^cash/i } },
            { paymentMethod: { $regex: /^cash/i } },
          ],
        });
      } else if (rt.includes("adv")) {
        legacyAndConditions.push({
          $or: [
            { returnType: { $in: ["advance_credit", "ADVANCE", "Advance", "advance"] } },
            { refundMethod: { $regex: /^adv/i } },
            { paymentMethod: { $regex: /^adv/i } },
          ],
        });
      } else if (rt.includes("cred")) {
        legacyAndConditions.push({
          $or: [
            { returnType: { $in: ["credit_note", "CREDIT_NOTE", "Credit Note", "credit"] } },
            { refundMethod: { $regex: /^cred/i } },
            { paymentMethod: { $regex: /^cred/i } },
          ],
        });
      }
    }
    if (filters.search && typeof filters.search === "string" && filters.search.trim()) {
      const rawTerm = filters.search.trim();
      const escapedTerm = rawTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      let matchingCustomerIds = [];
      try {
        const customers = await Customer.find({
          workspaceId: new mongoose.Types.ObjectId(workspaceId),
          $or: [
            { name: { $regex: escapedTerm, $options: "i" } },
            { mobile: { $regex: escapedTerm, $options: "i" } },
            { phone: { $regex: escapedTerm, $options: "i" } },
            { customerCode: { $regex: escapedTerm, $options: "i" } },
          ],
        })
          .select("_id")
          .lean();
        matchingCustomerIds = customers.map((c) => c._id);
      } catch (custErr) {
        // silent
      }
      const searchOr = [
        { returnNo: { $regex: escapedTerm, $options: "i" } },
        { invoiceNo: { $regex: escapedTerm, $options: "i" } },
        { originalInvoiceNo: { $regex: escapedTerm, $options: "i" } },
      ];
      if (matchingCustomerIds.length > 0) {
        searchOr.push({ customerId: { $in: matchingCustomerIds } });
      }
      legacyAndConditions.push({ $or: searchOr });
    }
    if (filters.dateFrom || filters.dateTo) {
      const dateCond = {};
      if (filters.dateFrom) {
        const fromDate = new Date(filters.dateFrom);
        if (!Number.isNaN(fromDate.getTime())) dateCond.$gte = fromDate;
      }
      if (filters.dateTo) {
        let toDate = new Date(filters.dateTo);
        if (!Number.isNaN(toDate.getTime())) {
          if (typeof filters.dateTo === "string" && !filters.dateTo.includes("T")) {
            toDate.setHours(23, 59, 59, 999);
          }
          dateCond.$lte = toDate;
        }
      }
      if (dateCond.$gte || dateCond.$lte) {
        legacyAndConditions.push({
          $or: [{ date: dateCond }, { createdAt: dateCond }],
        });
      }
    }

    const legacyQuery = { $and: legacyAndConditions };

    const [legacyReturns, legacyTotal] = await Promise.all([
      SalesInvoice.find(legacyQuery)
        .select(
          "_id returnNo invoiceNo debitNoteNo originalInvoiceNo customerId branchId date createdAt grandTotal returnAmount returnType paymentMethod refundMethod status isApproved approvedAt approvedBy approvedByName approvalNote creditNoteNo creditNoteId billingMode isInterCompany"
        )
        .populate("customerId", "name mobile phone customerCode gstNumber")
        .populate("doctorId", "name doctorCode specialty")
        .sort({ createdAt: -1, date: -1 })
        .limit(limit)
        .lean(),
      SalesInvoice.countDocuments(legacyQuery),
    ]);

    if (legacyReturns.length > 0) {
      return {
        returns: legacyReturns.map((r) => {
          let origNo = r.originalInvoiceNo;
          if (!origNo || origNo === r.returnNo || origNo === r.invoiceNo || origNo.startsWith("RET-")) {
            const itOrig = Array.isArray(r.items)
              ? r.items.find((it) => it.originalInvoiceNo && !it.originalInvoiceNo.startsWith("RET-"))
              : null;
            if (itOrig) origNo = itOrig.originalInvoiceNo;
          }
          const resolvedCreatedAt =
            r.createdAt ||
            (r._id && String(r._id).length === 24
              ? new Date(parseInt(String(r._id).substring(0, 8), 16) * 1000)
              : r.date);
          return {
            ...r,
            createdAt: resolvedCreatedAt,
            returnNo: r.returnNo || r.invoiceNo,
            originalInvoiceNo: origNo || r.originalInvoiceNo || "—",
          };
        }),
        meta: {
          total: legacyTotal,
          page: 1,
          limit,
          totalPages: Math.ceil(legacyTotal / limit) || 1,
        },
      };
    }
  }

  const mappedReturns = (result.returns || []).map((r) => {
    let origNo = r.originalInvoiceNo;
    if (!origNo || origNo === r.returnNo || origNo === r.invoiceNo || origNo.startsWith("RET-")) {
      const itOrig = Array.isArray(r.items)
        ? r.items.find((it) => it.originalInvoiceNo && !it.originalInvoiceNo.startsWith("RET-"))
        : null;
      if (itOrig) origNo = itOrig.originalInvoiceNo;
    }
    const resolvedCreatedAt =
      r.createdAt ||
      (r._id && String(r._id).length === 24
        ? new Date(parseInt(String(r._id).substring(0, 8), 16) * 1000)
        : r.date);
    return {
      ...r,
      createdAt: resolvedCreatedAt,
      originalInvoiceNo: origNo || r.originalInvoiceNo || "—",
    };
  });

  // Query incoming Inter-Company Purchase Returns where this company is the receiving supplier (destinationCompanyId)
  let interCompanySalesReturns = [];
  try {
    const isB2COnly = filters.billingMode && String(filters.billingMode).toLowerCase() === "b2c";
    const isCashOrAdvOnly =
      filters.returnType &&
      filters.returnType !== "all" &&
      !String(filters.returnType).toLowerCase().includes("cred");

    if (!isB2COnly && !isCashOrAdvOnly) {
      const icFilter = {
        "shippingDetails.destinationCompanyId": new mongoose.Types.ObjectId(companyId),
        companyId: { $ne: new mongoose.Types.ObjectId(companyId) },
        isDeleted: false,
      };

      if (filters.branchId && mongoose.Types.ObjectId.isValid(filters.branchId)) {
        icFilter["shippingDetails.destinationBranchId"] = new mongoose.Types.ObjectId(filters.branchId);
      }

      if (filters.dateFrom || filters.dateTo) {
        const dateCond = {};
        if (filters.dateFrom) {
          const fDate = new Date(filters.dateFrom);
          if (!Number.isNaN(fDate.getTime())) dateCond.$gte = fDate;
        }
        if (filters.dateTo) {
          let tDate = new Date(filters.dateTo);
          if (!Number.isNaN(tDate.getTime())) {
            if (typeof filters.dateTo === "string" && !filters.dateTo.includes("T")) {
              tDate.setHours(23, 59, 59, 999);
            }
            dateCond.$lte = tDate;
          }
        }
        if (dateCond.$gte || dateCond.$lte) {
          icFilter.$or = [{ returnDate: dateCond }, { createdAt: dateCond }];
        }
      }

      if (filters.search && typeof filters.search === "string" && filters.search.trim()) {
        const rawTerm = filters.search.trim();
        const escapedTerm = rawTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const regex = { $regex: escapedTerm, $options: "i" };
        icFilter.$or = [
          { returnNo: regex },
          { debitNoteNo: regex },
          { creditNoteNo: regex },
          { reason: regex },
          { remarks: regex },
          { "items.productName": regex },
          { "items.batchNo": regex },
        ];
      }

      const icDocs = await PurchaseReturn.find(icFilter)
        .populate("companyId", "name legalName gstin gstNumber code address phone")
        .populate("branchId", "name branchCode address")
        .populate("supplierId", "businessName name gstNumber")
        .populate("shippingDetails.destinationCompanyId", "name legalName gstin")
        .populate("shippingDetails.destinationBranchId", "name branchCode address phone")
        .lean();

      if (Array.isArray(icDocs) && icDocs.length > 0) {
        interCompanySalesReturns = await Promise.all(
          icDocs.map((doc) => projectPurchaseReturnToSalesReturn(doc, companyId, workspaceId, { isSummary: true }))
        );
      }
    }
  } catch (icErr) {
    console.warn("[Sales Return] Inter-company sales return aggregation warning:", icErr?.message);
  }

  const getDocCreationTime = (doc) => {
    if (doc?.createdAt) {
      const t = new Date(doc.createdAt).getTime();
      if (!Number.isNaN(t) && t > 0) return t;
    }
    if (doc?._id) {
      const idStr = String(doc._id);
      if (idStr.length === 24) {
        const t = parseInt(idStr.substring(0, 8), 16) * 1000;
        if (!Number.isNaN(t) && t > 0) return t;
      }
    }
    if (doc?.date) {
      const t = new Date(doc.date).getTime();
      if (!Number.isNaN(t) && t > 0) return t;
    }
    return 0;
  };

  const combinedReturns = [...mappedReturns, ...interCompanySalesReturns];
  combinedReturns.sort((a, b) => {
    const timeB = getDocCreationTime(b);
    const timeA = getDocCreationTime(a);
    return timeB - timeA;
  });

  const total = (result.meta?.total || mappedReturns.length) + interCompanySalesReturns.length;
  const paginatedReturns = interCompanySalesReturns.length > 0
    ? combinedReturns.slice(0, limit)
    : combinedReturns;

  return {
    ...result,
    returns: paginatedReturns,
    meta: {
      ...(result.meta || {}),
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  };
};

/**
 * Get single sales return by ID or memo number
 */
const getReturnById = async (returnId, companyId, workspaceId) => {
  let returnDoc = await salesReturnRepository.findSalesReturnById(
    returnId,
    companyId,
    workspaceId
  );

  if (!returnDoc) {
    const isObjectId = mongoose.Types.ObjectId.isValid(returnId);
    const hasCompany = Boolean(companyId && mongoose.Types.ObjectId.isValid(companyId));
    const legacyQuery = {
      workspaceId: new mongoose.Types.ObjectId(workspaceId),
      isReturn: true,
      isDeleted: false,
      ...(hasCompany ? { companyId: new mongoose.Types.ObjectId(companyId) } : {}),
      ...(isObjectId
        ? { $or: [{ _id: new mongoose.Types.ObjectId(returnId) }, { invoiceNo: returnId }] }
        : { invoiceNo: returnId }),
    };

    returnDoc = await SalesInvoice.findOne(legacyQuery)
      .populate(
        "customerId",
        "name mobile phone customerCode gstNumber billingAddress advanceBalance creditLimit"
      )
      .populate("branchId", "name branchCode")
      .populate("doctorId", "name doctorCode specialty")
      .populate("shiftId", "shiftNo shiftNumber openedAt status")
      .lean();
  }

  // If still not found, check if it's an incoming Inter-Company PurchaseReturn
  if (!returnDoc && companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    try {
      const isObjectId = mongoose.Types.ObjectId.isValid(returnId);
      const prQuery = {
        "shippingDetails.destinationCompanyId": new mongoose.Types.ObjectId(companyId),
        companyId: { $ne: new mongoose.Types.ObjectId(companyId) },
        isDeleted: false,
        ...(isObjectId
          ? {
              $or: [
                { _id: new mongoose.Types.ObjectId(returnId) },
                { returnNo: returnId },
                { debitNoteNo: returnId },
                { creditNoteNo: returnId },
              ],
            }
          : {
              $or: [
                { returnNo: returnId },
                { debitNoteNo: returnId },
                { creditNoteNo: returnId },
              ],
            }),
      };

      const prDoc = await PurchaseReturn.findOne(prQuery)
        .populate("companyId", "name legalName gstin gstNumber code address phone")
        .populate("branchId", "name branchCode address")
        .populate("supplierId", "businessName name gstNumber")
        .populate("shippingDetails.destinationCompanyId", "name legalName gstin")
        .populate("shippingDetails.destinationBranchId", "name branchCode address phone")
        .lean();

      if (prDoc) {
        returnDoc = await projectPurchaseReturnToSalesReturn(prDoc, companyId, workspaceId);
      }
    } catch (icErr) {
      console.warn("[Sales Return] Inter-company return lookup warning:", icErr?.message);
    }
  }

  if (!returnDoc) {
    throw new ApiError(404, "Sales return record not found");
  }

  if (returnDoc) {
    let origNo = returnDoc.originalInvoiceNo;
    if (!origNo || origNo === returnDoc.returnNo || origNo === returnDoc.invoiceNo || origNo.startsWith("RET-")) {
      const itOrig = Array.isArray(returnDoc.items)
        ? returnDoc.items.find((it) => it.originalInvoiceNo && !it.originalInvoiceNo.startsWith("RET-"))
        : null;
      if (itOrig) {
        returnDoc.originalInvoiceNo = itOrig.originalInvoiceNo;
        if (!returnDoc.originalInvoiceId && itOrig.originalInvoiceId) {
          returnDoc.originalInvoiceId = itOrig.originalInvoiceId;
        }
      }
    }
  }

  return returnDoc;
};

const buildIncomingPurchaseReturnQuery = ({ workspaceId, companyId, returnId }) => {
  const isObjectId = mongoose.Types.ObjectId.isValid(returnId);
  const idConditions = isObjectId
    ? [
        { _id: new mongoose.Types.ObjectId(returnId) },
        { returnNo: returnId },
        { debitNoteNo: returnId },
        { creditNoteNo: returnId },
      ]
    : [
        { returnNo: returnId },
        { debitNoteNo: returnId },
        { creditNoteNo: returnId },
      ];

  const companyObjId = new mongoose.Types.ObjectId(companyId);
  const tenantScopes = [
    { "shippingDetails.destinationCompanyId": companyObjId },
  ];
  if (workspaceId && mongoose.Types.ObjectId.isValid(workspaceId)) {
    tenantScopes.unshift({
      workspaceId: new mongoose.Types.ObjectId(workspaceId),
      companyId: companyObjId,
    });
  }

  return {
    isDeleted: false,
    $and: [{ $or: tenantScopes }, { $or: idConditions }],
  };
};

/**
 * Ingest fresh / general return items directly into active shelf inventory (Stock Matrix)
 * Works for both Inter-Company purchase returns (including cross-workspace) and direct sales returns.
 */
const resolveFreshSalesItemKey = (item, idx = 0) =>
  String(
    item?._id ||
      item?.id ||
      `item-${idx}:${item?.productId || item?.product || ""}:${String(
        item?.batch || item?.batchNo || item?.batchNumber || ""
      )
        .replace(/\s*\[.*?\]\s*/g, "")
        .trim()}`
  );

const ingestFreshStockToStore = async (
  returnId,
  companyId,
  targetBranchId,
  workspaceId,
  userId,
  destination = "STOCK_MATRIX",
  selectedItemIds = undefined
) => {
  const normalizedDestination =
    String(destination || "STOCK_MATRIX").toUpperCase() === "SCRAP_BIN"
      ? "SCRAP_BIN"
      : "STOCK_MATRIX";
  const isScrapDestination = normalizedDestination === "SCRAP_BIN";
  const isObjectId = mongoose.Types.ObjectId.isValid(returnId);
  const prQuery = buildIncomingPurchaseReturnQuery({ workspaceId, companyId, returnId });

  const prDoc = await PurchaseReturn.findOne(prQuery);

  if (prDoc) {
    const { default: purchaseReturnService } = await import(
      "../../../catalog/purchase-returns/services/purchaseReturn.service.js"
    );
    const updatedPr = await purchaseReturnService.ingestFreshStockToStore(
      prDoc._id,
      companyId,
      targetBranchId,
      workspaceId,
      userId,
      normalizedDestination,
      selectedItemIds
    );
    return await projectPurchaseReturnToSalesReturn(updatedPr, companyId, workspaceId);
  }

  // Otherwise check SalesReturn collection
  const srQuery = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    companyId: new mongoose.Types.ObjectId(companyId),
    isDeleted: false,
    ...(isObjectId
      ? {
          $or: [
            { _id: new mongoose.Types.ObjectId(returnId) },
            { returnNo: returnId },
            { invoiceNo: returnId },
          ],
        }
      : {
          $or: [
            { returnNo: returnId },
            { invoiceNo: returnId },
          ],
        }),
  };

  const salesReturn = await SalesReturn.findOne(srQuery);

  if (!salesReturn) {
    throw new ApiError(404, "Return record not found for stock ingestion");
  }

  if (salesReturn.ingestionDetails?.ingestedToStore) {
    throw new ApiError(400, "This return has already been ingested into store inventory");
  }

  // Ingestion of fresh/damaged/expired stock is only allowed after the return is approved
  if (!salesReturn.isApproved && salesReturn.status !== "Approved") {
    throw new ApiError(400, "Sales return must be approved before stock can be ingested into store inventory");
  }

  const resolvedBranchId = targetBranchId || salesReturn.branchId;

  if (!resolvedBranchId) {
    throw new ApiError(400, "Target store facility is required for ingestion");
  }

  const branchObjId = new mongoose.Types.ObjectId(resolvedBranchId);
  const workspaceObjId = new mongoose.Types.ObjectId(workspaceId);

  // Filter fresh general items
  const taggedFreshItems = (salesReturn.items || [])
    .map((item, idx) => ({ item, idx, key: resolveFreshSalesItemKey(item, idx) }))
    .filter(({ item }) => {
      const motive = String(
        item.motive || item.condition || salesReturn.returnMotive || "general"
      ).toLowerCase();
      const isBroken = motive === "broken" || motive.includes("damag");
      const isExpired = motive === "expired" || motive.includes("expir");
      return !isBroken && !isExpired;
    });

  if (taggedFreshItems.length === 0) {
    throw new ApiError(
      400,
      "No fresh general items found in this sales return eligible for shelf inventory ingestion"
    );
  }

  const existingKeys = new Set(
    (salesReturn.ingestionDetails?.ingestedItemKeys || []).map((k) => String(k))
  );
  const remainingFresh = taggedFreshItems.filter(({ key }) => !existingKeys.has(key));

  if (remainingFresh.length === 0) {
    throw new ApiError(400, "All fresh items in this sales return have already been processed");
  }

  let itemsToProcess = remainingFresh;
  if (Array.isArray(selectedItemIds)) {
    if (selectedItemIds.length === 0) {
      throw new ApiError(400, "Please select at least one item to import");
    }
    const selectedSet = new Set(selectedItemIds.map((id) => String(id)));
    itemsToProcess = remainingFresh.filter(
      ({ item, key }) =>
        selectedSet.has(key) ||
        (item._id && selectedSet.has(String(item._id))) ||
        (item.id && selectedSet.has(String(item.id)))
    );
    if (itemsToProcess.length === 0) {
      throw new ApiError(400, "No eligible unprocessed items matched your selection");
    }
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    for (const { item } of itemsToProcess) {
      const cleanBatchNo = String(
        item.batch || item.batchNo || item.batchNumber || ""
      ).replace(/\s*\[.*?\]\s*/g, "").trim();

      const productObjId = new mongoose.Types.ObjectId(
        item.productId || item.product || item.id
      );
      const qtyToIngest = Math.max(0, Number(item.qty || item.quantity || item.returnQty || 0));

      if (qtyToIngest <= 0) continue;

      if (isScrapDestination) {
        await upsertIsolatedScrapBatch({
          workspaceId: workspaceObjId,
          branchId: branchObjId,
          productId: productObjId,
          baseBatchNo: cleanBatchNo,
          scrapType: "FRESH_RETURN",
          qty: qtyToIngest,
          isIncoming: true,
          expiryDate: item.expiry || item.expDate || "",
          session,
          batchDefaults: {
            mrp: Number(item.mrp || item.price || item.rate || 0),
            MRP: Number(item.mrp || item.price || item.rate || 0),
            rate: Number(item.rate || item.price || 0),
          },
          incomingMetadata: {
            sourceBranchId: salesReturn.branchId,
            sourceCompanyId: salesReturn.companyId,
            sourceTransferOrderNo: salesReturn.returnNo || salesReturn.invoiceNo,
          },
        });

        let facility = await ProductFacility.findOne({
          workspaceId: workspaceObjId,
          facility_id: branchObjId,
          product_id: productObjId,
        }).session(session);

        if (facility) {
          facility.scrapQty = (Number(facility.scrapQty) || 0) + qtyToIngest;
          await facility.save({ session });
        } else {
          facility = new ProductFacility({
            workspaceId: workspaceObjId,
            facility_id: branchObjId,
            product_id: productObjId,
            total_qty_available: 0,
            qoh: 0,
            atp: 0,
            scrapQty: qtyToIngest,
          });
          await facility.save({ session });
        }
        continue;
      }

      // 1. Find or create sellable shelf batch in target branch
      let shelfBatch = await Batch.findOne({
        workspaceId: workspaceObjId,
        branch_id: branchObjId,
        product: productObjId,
        batchNo: cleanBatchNo,
        scrapType: { $in: ["NONE", null] },
        isDeleted: false,
      }).session(session);

      if (shelfBatch) {
        shelfBatch.batchQty = (Number(shelfBatch.batchQty) || 0) + qtyToIngest;
        shelfBatch.isDeleted = false;
        await shelfBatch.save({ session });
      } else {
        shelfBatch = new Batch({
          workspaceId: workspaceObjId,
          branch_id: branchObjId,
          product: productObjId,
          batchNo: cleanBatchNo,
          originalBatchNo: cleanBatchNo,
          scrapType: "NONE",
          batchQty: qtyToIngest,
          scrapQty: 0,
          brokenQty: 0,
          expiredQty: 0,
          isIncoming: false,
          mrp: Number(item.mrp || item.price || item.rate || 0),
          MRP: Number(item.mrp || item.price || item.rate || 0),
          rate: Number(item.rate || item.price || 0),
          expiryDate: item.expiry || item.expDate || "",
        });
        await shelfBatch.save({ session });
      }

      // 2. Increment ProductFacility active inventory
      let facility = await ProductFacility.findOne({
        workspaceId: workspaceObjId,
        facility_id: branchObjId,
        product_id: productObjId,
      }).session(session);

      if (facility) {
        facility.total_qty_available = (Number(facility.total_qty_available) || 0) + qtyToIngest;
        facility.qoh = (Number(facility.qoh) || 0) + qtyToIngest;
        facility.atp = (Number(facility.atp) || 0) + qtyToIngest;
        await facility.save({ session });
      } else {
        facility = new ProductFacility({
          workspaceId: workspaceObjId,
          facility_id: branchObjId,
          product_id: productObjId,
          total_qty_available: qtyToIngest,
          qoh: qtyToIngest,
          atp: qtyToIngest,
          scrapQty: 0,
        });
        await facility.save({ session });
      }
    }

    const updatedKeys = new Set(existingKeys);
    const prevDestEntries = Array.isArray(salesReturn.ingestionDetails?.itemDestinations)
      ? [...salesReturn.ingestionDetails.itemDestinations]
      : [];
    const destMap = new Map(prevDestEntries.map((d) => [String(d.itemKey), d.destination]));

    for (const { key } of itemsToProcess) {
      updatedKeys.add(key);
      destMap.set(key, normalizedDestination);
    }

    const allFreshProcessed = taggedFreshItems.every(({ key }) => updatedKeys.has(key));
    const distinctDestinations = new Set(Array.from(destMap.values()));
    const summaryDestination =
      distinctDestinations.size > 1
        ? "MIXED"
        : Array.from(distinctDestinations)[0] || normalizedDestination;

    salesReturn.ingestionDetails = {
      ingestedToStore: allFreshProcessed,
      ingestedAt: new Date(),
      ingestedBy: userId || null,
      ingestedBranchId: branchObjId,
      ingestedDestination: summaryDestination,
      ingestedItemKeys: Array.from(updatedKeys),
      itemDestinations: Array.from(destMap.entries()).map(([itemKey, dest]) => ({
        itemKey,
        destination: dest,
      })),
    };
    await salesReturn.save({ session });

    await session.commitTransaction();
    session.endSession();

    return await getReturnById(salesReturn._id, companyId, workspaceId);
  } catch (err) {
    await session.abortTransaction();
    session.endSession();
    throw err;
  }
};

/**
 * Quarantine damaged and expired return items into the target facility's scrap bin
 * Sets isIncoming: true with box reference so it displays with the 📦 badge in the scrap bin.
 */
const quarantineScrapToStore = async (
  returnId,
  companyId,
  targetBranchId,
  workspaceId,
  userId
) => {
  const isObjectId = mongoose.Types.ObjectId.isValid(returnId);
  const prQuery = buildIncomingPurchaseReturnQuery({ workspaceId, companyId, returnId });

  const prDoc = await PurchaseReturn.findOne(prQuery);

  if (prDoc) {
    const { default: purchaseReturnService } = await import(
      "../../../catalog/purchase-returns/services/purchaseReturn.service.js"
    );
    const updatedPr = await purchaseReturnService.quarantineScrapToStore(
      prDoc._id,
      companyId,
      targetBranchId,
      workspaceId,
      userId
    );
    return await projectPurchaseReturnToSalesReturn(updatedPr, companyId, workspaceId);
  }

  // Otherwise check SalesReturn collection
  const srQuery = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    companyId: new mongoose.Types.ObjectId(companyId),
    isDeleted: false,
    ...(isObjectId
      ? {
          $or: [
            { _id: new mongoose.Types.ObjectId(returnId) },
            { returnNo: returnId },
            { invoiceNo: returnId },
          ],
        }
      : {
          $or: [
            { returnNo: returnId },
            { invoiceNo: returnId },
          ],
        }),
  };

  const salesReturn = await SalesReturn.findOne(srQuery);

  if (!salesReturn) {
    throw new ApiError(404, "Return record not found for scrap quarantine");
  }

  if (salesReturn.scrapDetails?.quarantined) {
    throw new ApiError(
      400,
      "Damaged and expired items have already been quarantined to scrap bin"
    );
  }

  // Quarantine of broken/expired stock is only allowed after the return is approved
  if (!salesReturn.isApproved && salesReturn.status !== "Approved") {
    throw new ApiError(400, "Sales return must be approved before damaged/expired stock can be quarantined to scrap bin");
  }

  const resolvedBranchId = targetBranchId || salesReturn.branchId;

  if (!resolvedBranchId) {
    throw new ApiError(400, "Target store facility is required for scrap quarantine");
  }

  const branchObjId = new mongoose.Types.ObjectId(resolvedBranchId);
  const workspaceObjId = new mongoose.Types.ObjectId(workspaceId);

  // Filter broken and expired items
  const scrapItems = (salesReturn.items || []).filter((item) => {
    const motive = String(
      item.motive || item.condition || salesReturn.returnMotive || "general"
    ).toLowerCase();
    return (
      motive === "broken" ||
      motive.includes("damag") ||
      motive === "expired" ||
      motive.includes("expir")
    );
  });

  if (scrapItems.length === 0) {
    throw new ApiError(
      400,
      "No damaged or expired items found in this return eligible for scrap bin quarantine"
    );
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    for (const item of scrapItems) {
      const cleanBatchNo = String(
        item.batch || item.batchNo || item.batchNumber || ""
      ).replace(/\s*\[.*?\]\s*/g, "").trim();

      const productObjId = new mongoose.Types.ObjectId(
        item.productId || item.product || item.id
      );
      const qtyToQuarantine = Math.max(
        0,
        Number(item.qty || item.quantity || item.returnQty || 0)
      );

      if (qtyToQuarantine <= 0) continue;

      const motive = String(
        item.motive || item.condition || salesReturn.returnMotive || "broken"
      ).toLowerCase();
      const isBroken = motive === "broken" || motive.includes("damag");
      const resolvedScrapType = isBroken ? "BROKEN" : "EXPIRED";

      // 1. Find or create isolated incoming quarantine scrap batch in target branch
      await upsertIsolatedScrapBatch({
        workspaceId: workspaceObjId,
        branchId: branchObjId,
        productId: productObjId,
        baseBatchNo: cleanBatchNo,
        scrapType: resolvedScrapType,
        qty: qtyToQuarantine,
        isIncoming: true,
        expiryDate: item.expiry || item.expDate || "",
        session,
        batchDefaults: {
          mrp: Number(item.mrp || item.price || item.rate || 0),
          MRP: Number(item.mrp || item.price || item.rate || 0),
          rate: Number(item.rate || item.price || 0),
        },
        incomingMetadata: {
          sourceBranchId: salesReturn.branchId,
          sourceCompanyId: salesReturn.companyId,
          sourceTransferOrderNo: salesReturn.returnNo || salesReturn.invoiceNo,
        },
      });

      // 2. Increment ProductFacility scrap inventory
      let facility = await ProductFacility.findOne({
        workspaceId: workspaceObjId,
        facility_id: branchObjId,
        product_id: productObjId,
      }).session(session);

      if (facility) {
        facility.scrapQty = (Number(facility.scrapQty) || 0) + qtyToQuarantine;
        if (resolvedScrapType === "BROKEN") {
          facility.brokenQty = (Number(facility.brokenQty) || 0) + qtyToQuarantine;
        } else {
          facility.expiredQty = (Number(facility.expiredQty) || 0) + qtyToQuarantine;
        }
        await facility.save({ session });
      } else {
        facility = new ProductFacility({
          workspaceId: workspaceObjId,
          facility_id: branchObjId,
          product_id: productObjId,
          total_qty_available: 0,
          qoh: 0,
          atp: 0,
          scrapQty: qtyToQuarantine,
          brokenQty: resolvedScrapType === "BROKEN" ? qtyToQuarantine : 0,
          expiredQty: resolvedScrapType === "EXPIRED" ? qtyToQuarantine : 0,
        });
        await facility.save({ session });
      }
    }

    salesReturn.scrapDetails = {
      quarantined: true,
      quarantinedAt: new Date(),
      quarantinedBy: userId || null,
      quarantinedBranchId: branchObjId,
    };
    await salesReturn.save({ session });

    await session.commitTransaction();
    session.endSession();

    return await getReturnById(salesReturn._id, companyId, workspaceId);
  } catch (err) {
    await session.abortTransaction();
    session.endSession();
    throw err;
  }
};

/**
 * Approve a sales return (or inter-company return) and synchronize approval note and status to the associated credit note
 */
const approveSalesReturn = async (returnId, { note = "" } = {}, user, companyId, workspaceId) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const isObjectId = mongoose.Types.ObjectId.isValid(returnId);
    const trimmedNote = typeof note === "string" ? note.trim() : "";
    const approvedAt = new Date();
    const approvedBy = user?._id || user?.id || null;
    const approvedByName = user?.fullName || user?.name || "Store Manager";

    // 1. Try finding in dedicated SalesReturn
    let salesReturn = await SalesReturn.findOne({
      workspaceId: new mongoose.Types.ObjectId(workspaceId),
      companyId: new mongoose.Types.ObjectId(companyId),
      isDeleted: false,
      ...(isObjectId
        ? { $or: [{ _id: new mongoose.Types.ObjectId(returnId) }, { returnNo: returnId }, { invoiceNo: returnId }] }
        : { $or: [{ returnNo: returnId }, { invoiceNo: returnId }] }),
    }).session(session);

    let purchaseReturnDoc = null;

    if (!salesReturn) {
      // Check legacy SalesInvoice return
      const legacyReturn = await SalesInvoice.findOne({
        workspaceId: new mongoose.Types.ObjectId(workspaceId),
        companyId: new mongoose.Types.ObjectId(companyId),
        isReturn: true,
        isDeleted: false,
        ...(isObjectId
          ? { $or: [{ _id: new mongoose.Types.ObjectId(returnId) }, { invoiceNo: returnId }] }
          : { invoiceNo: returnId }),
      }).session(session);

      if (legacyReturn) {
        legacyReturn.status = "Approved";
        if (trimmedNote) {
          legacyReturn.notes = legacyReturn.notes
            ? `${legacyReturn.notes}\n[Approved]: ${trimmedNote}`
            : `[Approved]: ${trimmedNote}`;
        }
        await legacyReturn.save({ session });
      } else {
        // Check incoming Inter-Company PurchaseReturn (supports cross-workspace B2B returns)
        purchaseReturnDoc = await PurchaseReturn.findOne({
          "shippingDetails.destinationCompanyId": new mongoose.Types.ObjectId(companyId),
          companyId: { $ne: new mongoose.Types.ObjectId(companyId) },
          isDeleted: false,
          ...(isObjectId
            ? {
                $or: [
                  { _id: new mongoose.Types.ObjectId(returnId) },
                  { returnNo: returnId },
                  { debitNoteNo: returnId },
                  { creditNoteNo: returnId },
                ],
              }
            : {
                $or: [
                  { returnNo: returnId },
                  { debitNoteNo: returnId },
                  { creditNoteNo: returnId },
                ],
              }),
        }).session(session);

        if (purchaseReturnDoc) {
          purchaseReturnDoc.isApproved = true;
          purchaseReturnDoc.approvedAt = approvedAt;
          purchaseReturnDoc.approvedBy = approvedBy;
          purchaseReturnDoc.approvedByName = approvedByName;
          purchaseReturnDoc.approvalNote = trimmedNote;
          if (trimmedNote) {
            purchaseReturnDoc.remarks = purchaseReturnDoc.remarks
              ? `${purchaseReturnDoc.remarks}\n[Approved]: ${trimmedNote}`
              : `[Approved]: ${trimmedNote}`;
          }
          await purchaseReturnDoc.save({ session });
        }
      }
    }

    if (!salesReturn && !purchaseReturnDoc) {
      throw new ApiError(404, "Sales return record not found");
    }

    if (salesReturn) {
      salesReturn.isApproved = true;
      salesReturn.approvedAt = approvedAt;
      salesReturn.approvedBy = approvedBy;
      salesReturn.approvedByName = approvedByName;
      salesReturn.approvalNote = trimmedNote;
      salesReturn.status = "Approved";
      await salesReturn.save({ session });
    }

    // 2. Reflect Note and Approved in the Credit Note
    const candidateCreditNoteIds = [];
    const candidateCreditNoteNos = [];
    const candidateSourceReturnNos = [];

    if (salesReturn?.creditNoteId) candidateCreditNoteIds.push(salesReturn.creditNoteId);
    if (salesReturn?.creditNoteNo) candidateCreditNoteNos.push(salesReturn.creditNoteNo);
    if (purchaseReturnDoc?.creditNoteNo) candidateCreditNoteNos.push(purchaseReturnDoc.creditNoteNo);

    if (salesReturn?.returnNo) candidateSourceReturnNos.push(salesReturn.returnNo);
    if (salesReturn?.invoiceNo) candidateSourceReturnNos.push(salesReturn.invoiceNo);
    if (purchaseReturnDoc?.returnNo) candidateSourceReturnNos.push(purchaseReturnDoc.returnNo);
    if (purchaseReturnDoc?.debitNoteNo) candidateSourceReturnNos.push(purchaseReturnDoc.debitNoteNo);

    const cnOrConditions = [];
    if (candidateCreditNoteIds.length > 0) {
      cnOrConditions.push({ _id: { $in: candidateCreditNoteIds } });
    }
    if (candidateCreditNoteNos.length > 0) {
      cnOrConditions.push({ creditNoteNo: { $in: candidateCreditNoteNos } });
    }
    if (salesReturn?._id) {
      cnOrConditions.push({ sourceReturnId: salesReturn._id });
    }
    if (purchaseReturnDoc?._id) {
      cnOrConditions.push({ sourceReturnId: purchaseReturnDoc._id });
    }
    if (candidateSourceReturnNos.length > 0) {
      cnOrConditions.push({ sourceReturnNo: { $in: candidateSourceReturnNos } });
    }

    if (cnOrConditions.length > 0) {
      const targetCnWorkspaceIds = [
        ...new Set(
          [workspaceId, purchaseReturnDoc?.workspaceId]
            .filter((id) => id && mongoose.Types.ObjectId.isValid(id))
            .map((id) => String(id))
        ),
      ].map((id) => new mongoose.Types.ObjectId(id));

      let linkedCreditNotes = await CreditNote.find({
        ...(targetCnWorkspaceIds.length > 0
          ? { workspaceId: { $in: targetCnWorkspaceIds } }
          : {}),
        isDeleted: false,
        $or: cnOrConditions,
      }).session(session);

      // Self-heal: if an approved inter-company PurchaseReturn has a creditNoteNo without a materialized CreditNote row yet, sync it now
      if (
        linkedCreditNotes.length === 0 &&
        purchaseReturnDoc &&
        purchaseReturnDoc.creditNoteNo
      ) {
        try {
          const { syncCreditNoteDocument } = await import(
            "../../../catalog/purchase-returns/services/purchaseReturn.service.js"
          );
          await syncCreditNoteDocument(purchaseReturnDoc, purchaseReturnDoc.creditNoteNo);
          linkedCreditNotes = await CreditNote.find({
            ...(targetCnWorkspaceIds.length > 0
              ? { workspaceId: { $in: targetCnWorkspaceIds } }
              : {}),
            isDeleted: false,
            $or: cnOrConditions,
          }).session(session);
        } catch {
          // non-blocking
        }
      }

      for (const cn of linkedCreditNotes) {
        cn.isApproved = true;
        cn.approvedAt = approvedAt;
        cn.approvedBy = approvedBy;
        cn.approvedByName = approvedByName;
        cn.approvalNote = trimmedNote;
        if (trimmedNote) {
          cn.notes = cn.notes
            ? `${cn.notes}\n[Approved]: ${trimmedNote}`
            : `[Approved]: ${trimmedNote}`;
        }
        if (
          cn.status !== CREDIT_NOTE_STATUS.CANCELLED &&
          cn.status !== CREDIT_NOTE_STATUS.EXPIRED &&
          cn.status !== CREDIT_NOTE_STATUS.FULLY_REDEEMED
        ) {
          cn.status = CREDIT_NOTE_STATUS.APPROVED;
        }
        await cn.save({ session });
      }
    }

    await session.commitTransaction();
    session.endSession();

    return await getReturnById(returnId, companyId, workspaceId);
  } catch (err) {
    await session.abortTransaction();
    session.endSession();
    throw err;
  }
};

/**
 * Get paginated return history for a specific customer (and optionally linked family members).
 */
const getCustomerReturns = async (
  customerId,
  companyId,
  workspaceId,
  options = {}
) => {
  const { page = 1, limit = 15, memberId = null, includeFamily, search = "", branchId = null } = options;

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
    defaultIncludeFamily: false,
  });

  const result = await salesReturnRepository.getReturnsByCustomerId(
    targetCustomerIds,
    effectiveCompanyId,
    effectiveWorkspaceId,
    { branchId, search },
    { page, limit }
  );

  const enrichedReturns = (result.returns || []).map((ret) => {
    const custIdStr = (ret.customerId?._id || ret.customerId)?.toString();
    const memberInfo = familyMemberMap.get(custIdStr);
    const returnNo = ret.returnNo || ret.invoiceNo || "RET-MEMO";

    let origNo = ret.originalInvoiceNo || ret.originalInvoiceId?.invoiceNo || null;
    if (!origNo || origNo === returnNo || origNo.startsWith("RET-")) {
      const itOrig = Array.isArray(ret.items)
        ? ret.items.find((it) => it.originalInvoiceNo && !it.originalInvoiceNo.startsWith("RET-"))
        : null;
      if (itOrig) origNo = itOrig.originalInvoiceNo;
    }

    const items = (ret.items || []).map((item) => ({
      id: item.id || item._id || item.productId,
      productId: item.productId || item._id,
      name: item.name || item.productName || "Product",
      batch: item.batch || item.batchNo || "",
      batchNo: item.batchNo || item.batch || "",
      expiry: item.expiry || item.expiryDate || "—",
      qty: Number(item.qty || item.returnQty || 1),
      rate: Number(item.rate ?? item.price ?? 0),
      amount: Number(item.amount ?? item.total ?? (Number(item.qty || item.returnQty || 1) * Number(item.rate ?? item.price ?? 0))),
    }));

    return {
      _id: ret._id,
      returnNo,
      invoiceNo: ret.invoiceNo || returnNo,
      debitNoteNo: ret.debitNoteNo || null,
      originalInvoiceId: ret.originalInvoiceId?._id || ret.originalInvoiceId || null,
      originalInvoiceNo: origNo || "—",
      date: ret.date || ret.createdAt,
      createdAt: ret.createdAt || ret.date,
      billingMode: ret.billingMode || "B2C",
      subtotal: Number(ret.subtotal || 0),
      discount: Number(ret.discount || 0),
      tax: Number(ret.tax || 0),
      grandTotal: Math.abs(Number(ret.grandTotal || ret.returnAmount || 0)),
      returnAmount: Math.abs(Number(ret.returnAmount || ret.grandTotal || 0)),
      returnType: ret.returnType || "cash_refund",
      paymentMethod: ret.paymentMethod || ret.refundMethod || "Cash",
      refundMethod: ret.refundMethod || ret.paymentMethod || "Cash",
      payments: Array.isArray(ret.payments) ? ret.payments : [],
      status: ret.status || "Completed",
      isApproved: Boolean(ret.isApproved),
      creditNoteNo: ret.creditNoteNo || null,
      creditNoteId: ret.creditNoteId || null,
      customerId: ret.customerId,
      branchId: ret.branchId?._id || ret.branchId || null,
      branchName: ret.branchId?.name || null,
      branchCode: ret.branchId?.branchCode || null,
      memberName: memberInfo?.name || ret.customerId?.name || "",
      memberRelation:
        memberInfo?.relation || (custIdStr === customer._id.toString() ? "Self" : "Customer"),
      isSelf: memberInfo?.isSelf ?? (custIdStr === customer._id.toString()),
      items,
    };
  });

  return {
    data: enrichedReturns,
    familyMembers,
    selectedMemberId: memberId || null,
    meta: {
      total: result.total,
      page: result.page,
      limit: result.limit,
      totalReturnAmount: result.totalReturnAmount,
    },
  };
};

export default {
  recordCustomerReturn,
  postReturnAccounting,
  getNextReturnNumber,
  getAllCustomerReturns,
  getCustomerReturns,
  getReturnById,
  projectPurchaseReturnToSalesReturn,
  ingestFreshStockToStore,
  quarantineScrapToStore,
  approveSalesReturn,
};

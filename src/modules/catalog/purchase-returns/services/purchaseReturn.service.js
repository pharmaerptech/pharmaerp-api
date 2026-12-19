import mongoose from "mongoose";
import ApiError from "../../../../utils/ApiError.js";
import purchaseReturnRepository from "../repositories/purchaseReturn.repository.js";
import PurchaseReturn from "../models/purchaseReturn.model.js";
import purchaseBillRepository from "../../purchase-bills/repositories/purchaseBill.repository.js";
import PurchaseBill from "../../purchase-bills/models/purchaseBill.model.js";
import Batch from "../../products/models/batch.model.js";
import ProductFacility from "../../products/models/productFacility.model.js";
import WorkspaceProduct from "../../products/models/workspaceProduct.model.js";
import Supplier from "../../../parties/suppliers/models/supplier.model.js";
import Customer from "../../../parties/customers/models/customer.model.js";
import Company from "../../../organization/companies/models/company.model.js";
import Branch from "../../../organization/branches/models/branch.model.js";
import SalesInvoice from "../../../sales/invoices/models/invoice.model.js";
import branchRepository from "../../../organization/branches/repositories/branch.repository.js";
import gstLedgerRepository from "../../../finance/gst-ledger/repositories/gstLedger.repository.js";
import financialPeriodRepository from "../../../finance/financial-periods/repositories/financialPeriod.repository.js";
import journalVoucherService from "../../../finance/journal-vouchers/services/journalVoucher.service.js";
import journalPostingService from "../../../finance/journal-vouchers/services/journalPosting.service.js";
import journalCancellationService from "../../../finance/journal-vouchers/services/journalCancellation.service.js";
import JournalVoucher from "../../../finance/journal-vouchers/models/journalVoucher.model.js";
import Ledger from "../../../finance/ledger/models/ledger.model.js";
import { ensureSupplierLedgerAccount } from "../../../parties/suppliers/services/supplier.service.js";
import Account from "../../../finance/chart-of-accounts/models/account.model.js";
import accountBalanceRepository from "../../../finance/account-balances/repositories/accountBalance.repository.js";
import CreditNote from "../../../sales/credit-notes/models/creditNote.model.js";
import { CREDIT_NOTE_SOURCE, CREDIT_NOTE_STATUS } from "../../../sales/credit-notes/constants/creditNote.constant.js";
import { VOUCHER_TYPE } from "../../../finance/journal-vouchers/constants/voucherType.constant.js";
import { VOUCHER_STATUS } from "../../../finance/journal-vouchers/constants/voucherStatus.constant.js";
import interCompanyService from "../../../inter-company/services/interCompany.service.js";
import inventoryAccountingService from "../../../finance/inventory-accounting/inventoryAccounting.service.js";
import { getISTRange } from "../../../../utils/istDate.js";
import {
  stripScrapBatchTags,
  upsertIsolatedScrapBatch,
} from "../../products/helpers/scrapBatch.helper.js";
import {
  PURCHASE_RETURN_STATUS,
  RETURN_MOTIVE,
  SETTLEMENT_TYPE,
  SETTLEMENT_STATUS,
} from "../constants/purchaseReturn.constant.js";

/**
 * Format expiry MM/YY
 */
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
  return str;
};

const escapeRegex = (str) =>
  String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const stripBatchTags = stripScrapBatchTags;

const normalizePhone10 = (val) => {
  const digits = String(val || "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits;
};

const extractCompanyMobile = (company) =>
  (
    company?.phones?.mobile ||
    company?.phones?.whatsapp ||
    company?.phone?.mobile ||
    (typeof company?.phone === "string" ? company.phone : "") ||
    ""
  ).trim();

const resolveOriginInvoicesAndBills = async ({ returnDoc, items = [], preloadedPbMap = null }) => {
  const pbMap = new Map(preloadedPbMap ? Array.from(preloadedPbMap.entries()) : []);
  const candidateItems = returnDoc?.items?.length ? returnDoc.items : items;
  const missingPbIds = [
    ...new Set(
      (candidateItems || [])
        .map((i) => i?.purchaseBillId?._id || i?.purchaseBillId)
        .filter((id) => id && mongoose.Types.ObjectId.isValid(id) && !pbMap.has(String(id)))
        .map((id) => String(id))
    ),
  ];

  if (missingPbIds.length > 0 && typeof PurchaseBill?.find === "function") {
    const bills = await PurchaseBill.find({ _id: { $in: missingPbIds } })
      .select("companyId supplierId purchaseBillNo supplierInvoiceNo originCompanyId originSaleInvoiceId")
      .lean();
    (bills || []).forEach((b) => pbMap.set(String(b._id), b));
  }

  const saleInvIds = [
    ...new Set(
      Array.from(pbMap.values())
        .map((b) => b?.originSaleInvoiceId?._id || b?.originSaleInvoiceId)
        .filter((id) => id && mongoose.Types.ObjectId.isValid(id))
        .map((id) => String(id))
    ),
  ];

  let saleInvoices = [];
  if (saleInvIds.length > 0 && typeof SalesInvoice?.find === "function") {
    saleInvoices = await SalesInvoice.find({
      _id: { $in: saleInvIds },
      isDeleted: { $ne: true },
    })
      .populate("branchId", "name branchCode address phone")
      .select("_id invoiceNo companyId branchId date grandTotal")
      .lean();
  }

  return { pbMap, saleInvoices };
};

const matchWorkspaceCompanyStrictly = ({
  workspaceCompanies = [],
  originCompanyIds = [],
  supplier = null,
}) => {
  if (!Array.isArray(workspaceCompanies) || workspaceCompanies.length === 0) {
    return null;
  }

  // 1. Deterministic originCompanyId (from linked PurchaseBill / SalesInvoice / shippingDetails)
  for (const rawId of originCompanyIds) {
    if (!rawId) continue;
    const hit = workspaceCompanies.find((c) => String(c._id) === String(rawId));
    if (hit) return hit;
  }

  if (!supplier) return null;

  // 2. Deterministic unique GSTIN match
  const suppGst = String(supplier.gstNumber || "").trim().toUpperCase();
  if (suppGst) {
    const gstMatches = workspaceCompanies.filter(
      (c) => String(c.gstin || c.gstNumber || "").trim().toUpperCase() === suppGst
    );
    if (gstMatches.length === 1) return gstMatches[0];
  }

  // 3. Deterministic unique 10-digit normalized phone match
  const suppPhone = normalizePhone10(
    supplier.mobile || supplier.alternateMobile || supplier.phone
  );
  if (suppPhone.length >= 7) {
    const phoneMatches = workspaceCompanies.filter(
      (c) => normalizePhone10(extractCompanyMobile(c)) === suppPhone
    );
    if (phoneMatches.length === 1) return phoneMatches[0];
  }

  return null;
};

const loadCandidateCompanies = async ({
  workspaceObjId,
  currentCompanyObjId,
  originCompanyIds = [],
  supplier = null,
}) => {
  const sameWorkspaceCompanies = await Company.find({
    workspaceId: workspaceObjId,
    _id: { $ne: currentCompanyObjId },
    isDeleted: false,
  })
    .select("_id name legalName gstin gstNumber code address phones phone")
    .lean();

  const companyMap = new Map(
    (sameWorkspaceCompanies || []).map((c) => [String(c._id), c])
  );

  // Include cross-workspace companies explicitly referenced by originCompanyId / SalesInvoice.companyId
  const extraIds = [
    ...new Set(
      (originCompanyIds || [])
        .filter(
          (id) =>
            id &&
            mongoose.Types.ObjectId.isValid(id) &&
            String(id) !== String(currentCompanyObjId) &&
            !companyMap.has(String(id))
        )
        .map((id) => new mongoose.Types.ObjectId(id))
    ),
  ];

  if (extraIds.length > 0) {
    const extraCompanies = await Company.find({
      _id: { $in: extraIds },
      isDeleted: false,
    })
      .select("_id name legalName gstin gstNumber code address phones phone")
      .lean();
    (extraCompanies || []).forEach((c) => companyMap.set(String(c._id), c));
  }

  // Fallback for old manual cross-workspace bills: unique GSTIN match across non-deleted companies
  const suppGst = String(supplier?.gstNumber || "").trim().toUpperCase();
  if (companyMap.size === (sameWorkspaceCompanies || []).length && suppGst) {
    const hasSameWsGst = (sameWorkspaceCompanies || []).some(
      (c) => String(c.gstin || c.gstNumber || "").trim().toUpperCase() === suppGst
    );
    if (!hasSameWsGst) {
      const crossGstCompanies = await Company.find({
        _id: { $ne: currentCompanyObjId },
        isDeleted: false,
        $or: [{ gstin: suppGst }, { gstNumber: suppGst }],
      })
        .select("_id name legalName gstin gstNumber code address phones phone")
        .lean();
      if ((crossGstCompanies || []).length === 1) {
        companyMap.set(String(crossGstCompanies[0]._id), crossGstCompanies[0]);
      }
    }
  }

  return Array.from(companyMap.values());
};

const resolveOriginSaleContext = async ({
  workspaceId,
  originCompanyId,
  returnDoc,
  preloadedPbMap = null,
}) => {
  if (!workspaceId || !originCompanyId || !returnDoc) return null;

  const workspaceObjId = new mongoose.Types.ObjectId(workspaceId);
  const currentCompanyObjId = new mongoose.Types.ObjectId(originCompanyId);

  const { pbMap, saleInvoices } = await resolveOriginInvoicesAndBills({
    returnDoc,
    preloadedPbMap,
  });

  const explicitDestCompId =
    returnDoc?.shippingDetails?.destinationCompanyId?._id ||
    returnDoc?.shippingDetails?.destinationCompanyId ||
    null;

  const candidateOriginCompIds = [
    explicitDestCompId,
    ...saleInvoices.map((inv) => inv?.companyId?._id || inv?.companyId),
    ...Array.from(pbMap.values()).map((pb) => pb?.originCompanyId?._id || pb?.originCompanyId),
  ].filter(Boolean);

  let supplierDoc =
    returnDoc.supplierId && typeof returnDoc.supplierId === "object" && returnDoc.supplierId._id
      ? returnDoc.supplierId
      : null;
  if (!supplierDoc && returnDoc.supplierId && mongoose.Types.ObjectId.isValid(returnDoc.supplierId)) {
    supplierDoc = await Supplier.findOne({
      _id: returnDoc.supplierId,
      workspaceId: workspaceObjId,
      isDeleted: false,
    })
      .select("_id gstNumber mobile alternateMobile phone businessName name")
      .lean();
  }

  const candidateCompanies = await loadCandidateCompanies({
    workspaceObjId,
    currentCompanyObjId,
    originCompanyIds: candidateOriginCompIds,
    supplier: supplierDoc,
  });

  let matchedCompany = matchWorkspaceCompanyStrictly({
    workspaceCompanies: candidateCompanies,
    originCompanyIds: candidateOriginCompIds,
    supplier: supplierDoc,
  });

  if (matchedCompany?._id) {
    const isConnected = await interCompanyService.areCompaniesConnected(
      originCompanyId,
      matchedCompany._id
    );
    if (!isConnected) {
      matchedCompany = null;
    }
  }

  let resolvedSaleInvoices = saleInvoices;
  if (
    resolvedSaleInvoices.length === 0 &&
    matchedCompany?._id &&
    typeof SalesInvoice?.find === "function"
  ) {
    const candidateInvNos = [
      ...new Set(
        [
          ...Array.from(pbMap.values()).flatMap((b) => [
            b?.supplierInvoiceNo,
            b?.purchaseBillNo,
          ]),
          ...(returnDoc.items || []).map((it) => it?.purchaseBillNo),
        ]
          .map((n) => String(n || "").trim())
          .filter(Boolean)
      ),
    ];

    if (candidateInvNos.length > 0) {
      const invRegexes = candidateInvNos.map(
        (n) => new RegExp(`^${escapeRegex(n)}$`, "i")
      );
      resolvedSaleInvoices =
        (await SalesInvoice.find({
          companyId: matchedCompany._id,
          invoiceNo: { $in: invRegexes },
          isDeleted: { $ne: true },
        })
          .populate("branchId", "name branchCode address phone")
          .select("_id invoiceNo companyId branchId date grandTotal")
          .lean()) || [];
    }
  }

  const invoiceEntries = [];
  const branchMap = new Map();
  for (const inv of resolvedSaleInvoices) {
    const invBranch = inv?.branchId && typeof inv.branchId === "object" ? inv.branchId : null;
    const invBranchId = invBranch?._id || inv?.branchId || null;
    const entry = {
      invoiceId: String(inv._id),
      invoiceNo: inv.invoiceNo || "",
      companyId: inv.companyId ? String(inv.companyId) : null,
      branchId: invBranchId ? String(invBranchId) : null,
      branchName: invBranch?.name || null,
      branchCode: invBranch?.branchCode || null,
      date: inv.date || null,
    };
    invoiceEntries.push(entry);

    if (
      invBranchId &&
      (!matchedCompany || String(inv.companyId) === String(matchedCompany._id)) &&
      !branchMap.has(String(invBranchId))
    ) {
      branchMap.set(String(invBranchId), {
        branchId: String(invBranchId),
        branchName: invBranch?.name || "Origin Branch",
        branchCode: invBranch?.branchCode || null,
      });
    }
  }

  const originBranches = Array.from(branchMap.values());
  const originBranchIdSet = new Set(originBranches.map((b) => String(b.branchId)));
  const primaryBranch = originBranches[0] || null;

  // Load ONLY the Sale Bill origin branch(es) when known; fallback to all company branches only if no Sale Bill branch exists
  let destinationBranches = [];
  if (matchedCompany?._id && typeof Branch?.find === "function") {
    try {
      const originBranchObjIds = originBranches
        .map((b) => b.branchId)
        .filter((id) => id && mongoose.Types.ObjectId.isValid(id))
        .map((id) => new mongoose.Types.ObjectId(id));

      const rawBranches = await Branch.find({
        companyId: matchedCompany._id,
        ...(originBranchObjIds.length > 0 ? { _id: { $in: originBranchObjIds } } : {}),
        isDeleted: false,
      })
        .select("_id name branchCode address phone gstNumber isDefault companyId")
        .lean();

      const filteredBranches =
        originBranchIdSet.size > 0
          ? (rawBranches || []).filter((b) => originBranchIdSet.has(String(b._id)))
          : rawBranches || [];

      destinationBranches = filteredBranches.map((b) => ({
        ...b,
        companyId: b.companyId || matchedCompany._id,
      }));
    } catch {
      destinationBranches = [];
    }
  }

  return {
    isInterCompanyPartner: Boolean(matchedCompany),
    destinationCompanyId: matchedCompany ? String(matchedCompany._id) : null,
    destinationCompanyName: matchedCompany?.name || matchedCompany?.legalName || null,
    destinationCompany: matchedCompany
      ? {
          _id: matchedCompany._id,
          name: matchedCompany.name,
          legalName: matchedCompany.legalName,
          code: matchedCompany.code,
          gstin: matchedCompany.gstin || matchedCompany.gstNumber || null,
        }
      : null,
    destinationBranches,
    primaryBranchId: primaryBranch?.branchId || null,
    primaryBranchName: primaryBranch?.branchName || null,
    primaryBranchCode: primaryBranch?.branchCode || null,
    invoices: invoiceEntries,
    branches: originBranches,
  };
};

/**
 * Dynamically resolves whether a chosen Supplier corresponds to an active Company
 * within the same workspace or linked cross-workspace via PurchaseBill.
 *
 * Checks (strictly deterministic — never matches by duplicate businessName alone):
 * 1. Origin Company / Origin Sale Invoice from linked PurchaseBills
 * 2. Normalized GSTIN matching (supplier.gstNumber === company.gstin/gstNumber)
 * 3. Normalized 10-digit Phone matching (same workspace)
 * 4. Returns { company, branch } if matched (preferring Sale Invoice origin branch), or null
 */
export const resolveInterCompanyDestination = async ({
  workspaceId,
  currentCompanyId,
  supplier,
  supplierId = null,
  items = [],
}) => {
  if (!workspaceId || !currentCompanyId) return null;
  const currentCompanyObjId = new mongoose.Types.ObjectId(currentCompanyId);
  const workspaceObjId = new mongoose.Types.ObjectId(workspaceId);

  let targetSupplier = supplier;
  if (!targetSupplier && supplierId && mongoose.Types.ObjectId.isValid(supplierId)) {
    targetSupplier = await Supplier.findOne({
      _id: supplierId,
      workspaceId: workspaceObjId,
      isDeleted: false,
    }).lean();
  }

  const { pbMap, saleInvoices } = await resolveOriginInvoicesAndBills({ items });
  const originCompanyIds = [
    ...saleInvoices.map((inv) => inv?.companyId?._id || inv?.companyId),
    ...Array.from(pbMap.values()).map((pb) => pb?.originCompanyId?._id || pb?.originCompanyId),
  ].filter(Boolean);

  if (!targetSupplier && originCompanyIds.length === 0) return null;

  const candidateCompanies = await loadCandidateCompanies({
    workspaceObjId,
    currentCompanyObjId,
    originCompanyIds,
    supplier: targetSupplier,
  });

  if (!candidateCompanies || candidateCompanies.length === 0) return null;

  const matchedCompany = matchWorkspaceCompanyStrictly({
    workspaceCompanies: candidateCompanies,
    originCompanyIds,
    supplier: targetSupplier,
  });

  if (!matchedCompany) return null;

  let matchedBranch = null;
  try {
    const saleOriginBranchId =
      saleInvoices.find((inv) => String(inv.companyId) === String(matchedCompany._id))?.branchId
        ?._id ||
      saleInvoices.find((inv) => String(inv.companyId) === String(matchedCompany._id))?.branchId ||
      null;

    const branches = await Branch.find({
      companyId: matchedCompany._id,
      isDeleted: false,
    })
      .select("_id name branchCode isDefault address phone")
      .lean();

    matchedBranch =
      (saleOriginBranchId &&
        branches.find((b) => String(b._id) === String(saleOriginBranchId))) ||
      branches.find((b) => b.isDefault) ||
      branches[0] ||
      null;
  } catch {
    // non-blocking
  }

  return {
    company: matchedCompany,
    branch: matchedBranch,
  };
};

/**
 * Resolve the original PurchaseBill belonging to `destCompanyId` (e.g. Agam's purchase from Aristo)
 * when an inter-company returned consignment arrives from another company (e.g. Pahuch).
 *
 * Resolution chain:
 * 1. Trace Pahuch's PurchaseBill number (supplierInvoiceNo / purchaseBillNo) against
 *    destCompanyId's SalesInvoice (invoiceNo) to find the exact sold batch in destCompanyId,
 *    then follow that batch's purchaseBillId (verified companyId === destCompanyId).
 * 2. Look up destCompanyId's own non-incoming Batch for (productId, cleanBatchNo) with a
 *    valid destCompanyId PurchaseBill.
 * 3. Look up destCompanyId's PurchaseBill strictly scoped to companyId === destCompanyId
 *    matching (productId + cleanBatchNo), then fallback to productId only.
 */
export const resolveOriginalPurchaseBillForDestination = async ({
  workspaceId,
  destCompanyId,
  destBranchId = null,
  productId,
  batchNo = "",
  sourcePurchaseBillId = null,
  candidateInvoiceNos = [],
  sourceConsignmentId = null,
  session = null,
}) => {
  if (!workspaceId || !destCompanyId || !productId) return null;

  const cleanBatch = stripBatchTags(batchNo);
  const destCompanyObjId = new mongoose.Types.ObjectId(destCompanyId);
  const workspaceObjId = new mongoose.Types.ObjectId(workspaceId);
  const productObjId = new mongoose.Types.ObjectId(productId);
  const sessionOpt = session || null;

  const invoiceNoSet = new Set();
  for (const num of candidateInvoiceNos || []) {
    const trimmed = String(num || "").trim();
    if (trimmed) invoiceNoSet.add(trimmed);
  }

  // Gather candidate invoice numbers from sourcePurchaseBillId if provided
  if (sourcePurchaseBillId && mongoose.Types.ObjectId.isValid(sourcePurchaseBillId)) {
    try {
      const srcBill = await PurchaseBill.findById(sourcePurchaseBillId)
        .select("companyId supplierId purchaseBillNo supplierInvoiceNo invoiceDate items")
        .populate("supplierId", "businessName name gstNumber mobile phone email address")
        .session(sessionOpt)
        .lean();

      if (srcBill) {
        // Intra-company transfer: if the source purchase bill already belongs to destCompanyId, use it directly
        if (String(srcBill.companyId) === String(destCompanyObjId)) {
          return srcBill;
        }
        if (srcBill.supplierInvoiceNo) {
          invoiceNoSet.add(String(srcBill.supplierInvoiceNo).trim());
        }
        if (srcBill.purchaseBillNo) {
          invoiceNoSet.add(String(srcBill.purchaseBillNo).trim());
        }
      }
    } catch {
      // non-blocking
    }
  }

  // Gather candidate invoice numbers from sourceConsignmentId if still empty
  if (invoiceNoSet.size === 0 && sourceConsignmentId && mongoose.Types.ObjectId.isValid(sourceConsignmentId)) {
    try {
      const consignment = await PurchaseReturn.findById(sourceConsignmentId)
        .select("items")
        .session(sessionOpt)
        .lean();

      if (consignment?.items?.length) {
        const matchedItem =
          consignment.items.find(
            (i) =>
              String(i.productId) === String(productObjId) &&
              cleanBatch &&
              stripBatchTags(i.batchNo).toLowerCase() === cleanBatch.toLowerCase()
          ) ||
          consignment.items.find((i) => String(i.productId) === String(productObjId));

        if (matchedItem?.purchaseBillNo) {
          invoiceNoSet.add(String(matchedItem.purchaseBillNo).trim());
        }
        if (matchedItem?.purchaseBillId && mongoose.Types.ObjectId.isValid(matchedItem.purchaseBillId)) {
          const itemSrcBill = await PurchaseBill.findById(matchedItem.purchaseBillId)
            .select("companyId purchaseBillNo supplierInvoiceNo")
            .session(sessionOpt)
            .lean();
          if (itemSrcBill) {
            if (itemSrcBill.supplierInvoiceNo) {
              invoiceNoSet.add(String(itemSrcBill.supplierInvoiceNo).trim());
            }
            if (itemSrcBill.purchaseBillNo) {
              invoiceNoSet.add(String(itemSrcBill.purchaseBillNo).trim());
            }
          }
        }
      }
    } catch {
      // non-blocking
    }
  }

  let resolvedBatchNoForCompany = cleanBatch;

  // ── TIER 1: Trace Sale Bill in destCompanyId (Agam) using Pahuch's Purchase Bill number ──
  if (invoiceNoSet.size > 0) {
    try {
      const invoiceRegexes = Array.from(invoiceNoSet).map(
        (n) => new RegExp(`^${escapeRegex(n)}$`, "i")
      );
      const saleBill = await SalesInvoice.findOne({
        workspaceId: workspaceObjId,
        companyId: destCompanyObjId,
        invoiceNo: { $in: invoiceRegexes },
        isDeleted: { $ne: true },
      })
        .select("invoiceNo branchId items")
        .session(sessionOpt)
        .lean();

      if (saleBill && Array.isArray(saleBill.items)) {
        const soldItem =
          saleBill.items.find((si) => {
            const siProd = String(si.productId || si.product || si._id || si.id || "");
            const siBatch = stripBatchTags(si.batch || si.batchNo || "").toLowerCase();
            return (
              siProd === String(productObjId) &&
              cleanBatch &&
              siBatch === cleanBatch.toLowerCase()
            );
          }) ||
          saleBill.items.find((si) => {
            const siProd = String(si.productId || si.product || si._id || si.id || "");
            return siProd === String(productObjId);
          });

        if (soldItem) {
          const soldCleanBatch = stripBatchTags(soldItem.batch || soldItem.batchNo || "");
          if (soldCleanBatch) {
            resolvedBatchNoForCompany = soldCleanBatch;
          }

          if (soldItem.batchId && mongoose.Types.ObjectId.isValid(soldItem.batchId)) {
            const soldOriginBatch = await Batch.findById(soldItem.batchId)
              .select("purchaseBillId batchNo originalBatchNo")
              .session(sessionOpt)
              .lean();

            if (soldOriginBatch?.purchaseBillId) {
              const originBill = await PurchaseBill.findOne({
                _id: soldOriginBatch.purchaseBillId,
                companyId: destCompanyObjId,
                isDeleted: false,
              })
                .populate("supplierId", "businessName name gstNumber mobile phone email address")
                .select("companyId supplierId purchaseBillNo supplierInvoiceNo invoiceDate items")
                .session(sessionOpt)
                .lean();

              if (originBill?.supplierId) {
                return originBill;
              }
            }
          }
        }
      }
    } catch {
      // non-blocking
    }
  }

  // ── TIER 2: Check destCompanyId's own non-incoming Batch for this product + clean batchNo ──
  if (resolvedBatchNoForCompany) {
    try {
      const destBranches = destBranchId && mongoose.Types.ObjectId.isValid(destBranchId)
        ? [new mongoose.Types.ObjectId(destBranchId)]
        : (
            await Branch.find({ companyId: destCompanyObjId, isDeleted: false })
              .select("_id")
              .session(sessionOpt)
              .lean()
          ).map((b) => b._id);

      if (destBranches.length > 0) {
        const batchRegex = new RegExp(`^${escapeRegex(resolvedBatchNoForCompany)}$`, "i");
        const localBatch = await Batch.findOne({
          workspaceId: workspaceObjId,
          branch_id: { $in: destBranches },
          product: productObjId,
          isIncoming: { $ne: true },
          purchaseBillId: { $ne: null },
          $or: [{ batchNo: batchRegex }, { originalBatchNo: batchRegex }],
        })
          .select("purchaseBillId")
          .session(sessionOpt)
          .lean();

        if (localBatch?.purchaseBillId) {
          const localBill = await PurchaseBill.findOne({
            _id: localBatch.purchaseBillId,
            companyId: destCompanyObjId,
            isDeleted: false,
          })
            .populate("supplierId", "businessName name gstNumber mobile phone email address")
            .select("companyId supplierId purchaseBillNo supplierInvoiceNo invoiceDate items")
            .session(sessionOpt)
            .lean();

          if (localBill?.supplierId) {
            return localBill;
          }
        }
      }
    } catch {
      // non-blocking
    }
  }

  // ── TIER 3: Strictly company-scoped PurchaseBill lookup in destCompanyId (batch match -> product match) ──
  if (resolvedBatchNoForCompany) {
    const batchRegex = new RegExp(`^${escapeRegex(resolvedBatchNoForCompany)}$`, "i");
    const exactBill = await PurchaseBill.findOne({
      workspaceId: workspaceObjId,
      companyId: destCompanyObjId,
      isDeleted: false,
      items: {
        $elemMatch: {
          productId: productObjId,
          batch: batchRegex,
        },
      },
    })
      .populate("supplierId", "businessName name gstNumber mobile phone email address")
      .sort({ invoiceDate: -1, createdAt: -1 })
      .select("companyId supplierId purchaseBillNo supplierInvoiceNo invoiceDate items")
      .session(sessionOpt)
      .lean();

    if (exactBill?.supplierId) {
      return exactBill;
    }
  }

  // Final fallback: latest PurchaseBill for this product strictly within destCompanyId
  const productBill = await PurchaseBill.findOne({
    workspaceId: workspaceObjId,
    companyId: destCompanyObjId,
    isDeleted: false,
    "items.productId": productObjId,
  })
    .populate("supplierId", "businessName name gstNumber mobile phone email address")
    .sort({ invoiceDate: -1, createdAt: -1 })
    .select("companyId supplierId purchaseBillNo supplierInvoiceNo invoiceDate items")
    .session(sessionOpt)
    .lean();

  return productBill || null;
};

/**
 * Resolve the upstream / original "Sub Supplier" (e.g. Aristo) when the current company (e.g. Pahuch)
 * purchased the item from an inter-company supplier (e.g. Agam) or when the batch originated
 * through an inter-company transfer or central warehouse.
 */
export const resolveSubSupplierFromPurchaseBill = async ({
  workspaceId,
  currentCompanyId,
  productId,
  batchNo = "",
  purchaseBill = null,
  batchDoc = null,
  mainSupplier = null,
}) => {
  if (!workspaceId || !currentCompanyId || !productId) return null;

  try {
    const workspaceObjId = new mongoose.Types.ObjectId(workspaceId);
    const currentCompanyObjId = new mongoose.Types.ObjectId(currentCompanyId);
    const productObjId = new mongoose.Types.ObjectId(productId);
    const cleanBatch = stripBatchTags(
      batchNo || batchDoc?.originalBatchNo || batchDoc?.batchNo || ""
    );
    const batchRegex = cleanBatch
      ? new RegExp(`^${escapeRegex(cleanBatch)}$`, "i")
      : null;

    const resolvedMainSupplier =
      mainSupplier || purchaseBill?.supplierId || null;

    // Fetch workspace companies to identify internal company names/IDs/GSTINs
    let workspaceCompanies = [];
    try {
      if (
        mongoose.connection.readyState !== 0 ||
        typeof Company.find?.mockReturnValue === "function"
      ) {
        workspaceCompanies =
          (await Company.find({
            workspaceId: workspaceObjId,
            isDeleted: { $ne: true },
          })
            .select("_id name legalName gstNumber")
            .lean()) || [];
      }
    } catch {
      workspaceCompanies = [];
    }

    const internalCompanyNames = new Set();
    const internalCompanyIds = new Set([String(currentCompanyObjId)]);
    const internalCompanyGsts = new Set();

    (workspaceCompanies || []).forEach((c) => {
      if (c._id) internalCompanyIds.add(String(c._id));
      if (c.name) internalCompanyNames.add(c.name.trim().toLowerCase());
      if (c.legalName) internalCompanyNames.add(c.legalName.trim().toLowerCase());
      if (c.gstNumber) internalCompanyGsts.add(c.gstNumber.trim().toUpperCase());
    });

    const isInternalCompany = (cand) => {
      if (!cand) return false;
      const cId = cand._id
        ? String(cand._id)
        : typeof cand === "string" && mongoose.Types.ObjectId.isValid(cand)
        ? String(cand)
        : null;
      if (cId && internalCompanyIds.has(cId)) return true;

      const cName = (
        cand.businessName ||
        cand.name ||
        (typeof cand === "string" ? cand : "")
      )
        .trim()
        .toLowerCase();
      if (cName && internalCompanyNames.has(cName)) return true;

      const cGst = (cand.gstNumber || "").trim().toUpperCase();
      if (cGst && internalCompanyGsts.has(cGst)) return true;

      return false;
    };

    // If the batch has a direct purchase bill belonging to currentCompanyId, and its supplier is an external vendor:
    // That vendor IS the primary/respective supplier (e.g. Galaxy or Basant in Agam). There is NO sub-supplier!
    const pbCompanyId =
      purchaseBill?.companyId?._id || purchaseBill?.companyId || null;
    const isDirectBillOfCurrentCompany =
      pbCompanyId && String(pbCompanyId) === String(currentCompanyObjId);

    const directSupplier = purchaseBill?.supplierId || null;
    if (
      isDirectBillOfCurrentCompany &&
      directSupplier &&
      typeof directSupplier === "object" &&
      !isInternalCompany(directSupplier)
    ) {
      return null;
    }

    const isDifferentSupplier = (candidateDoc) => {
      if (!candidateDoc || typeof candidateDoc !== "object") return false;
      // An internal workspace company (like Agam or Pahuch) can NEVER be a sub-supplier
      if (isInternalCompany(candidateDoc)) return false;

      const candName = (
        candidateDoc.businessName ||
        candidateDoc.name ||
        ""
      )
        .trim()
        .toLowerCase();
      if (!candName) return false;

      const mainName = (
        resolvedMainSupplier?.businessName ||
        resolvedMainSupplier?.name ||
        (typeof resolvedMainSupplier === "string" ? resolvedMainSupplier : "")
      )
        .trim()
        .toLowerCase();

      const mainId = resolvedMainSupplier?._id
        ? String(resolvedMainSupplier._id)
        : typeof resolvedMainSupplier === "string" &&
          mongoose.Types.ObjectId.isValid(resolvedMainSupplier)
        ? String(resolvedMainSupplier)
        : null;
      const candId = candidateDoc._id ? String(candidateDoc._id) : null;

      if (mainId && candId && mainId === candId) return false;
      if (mainName && candName === mainName) return false;

      return true;
    };

    // ── TIER 1: Match upstream SalesInvoice via purchaseBill supplierInvoiceNo / purchaseBillNo ──
    if (purchaseBill) {
      const invoiceNoSet = new Set();
      if (purchaseBill.supplierInvoiceNo) {
        invoiceNoSet.add(String(purchaseBill.supplierInvoiceNo).trim());
      }
      if (purchaseBill.purchaseBillNo) {
        invoiceNoSet.add(String(purchaseBill.purchaseBillNo).trim());
      }

      if (invoiceNoSet.size > 0) {
        const invoiceRegexes = Array.from(invoiceNoSet).map(
          (n) => new RegExp(`^${escapeRegex(n)}$`, "i")
        );

        const upstreamSaleBill = await SalesInvoice.findOne({
          workspaceId: workspaceObjId,
          companyId: { $ne: currentCompanyObjId },
          invoiceNo: { $in: invoiceRegexes },
          isDeleted: { $ne: true },
        })
          .select("companyId branchId invoiceNo items")
          .lean();

        if (upstreamSaleBill?.companyId) {
          const upstreamBill = await resolveOriginalPurchaseBillForDestination({
            workspaceId,
            destCompanyId: upstreamSaleBill.companyId,
            destBranchId: upstreamSaleBill.branchId || null,
            productId,
            batchNo: cleanBatch,
            candidateInvoiceNos: [upstreamSaleBill.invoiceNo],
          });

          const subDoc = upstreamBill?.supplierId || null;
          if (subDoc && isDifferentSupplier(subDoc)) {
            return {
              subSupplier: subDoc,
              subSupplierId: subDoc._id ? String(subDoc._id) : null,
              subSupplierName: (subDoc.businessName || subDoc.name || "").trim(),
              subSupplierGst: subDoc.gstNumber || "",
            };
          }
        }
      }
    }

    // ── TIER 2: Match Batch provenance in another company in workspace (e.g. Agam) ──
    if (cleanBatch) {
      const otherBranches = await Branch.find({
        workspaceId: workspaceObjId,
        companyId: { $ne: currentCompanyObjId },
        isDeleted: false,
      })
        .select("_id companyId")
        .lean();

      if (otherBranches.length > 0) {
        const otherBranchIds = otherBranches.map((b) => b._id);
        const upstreamBatch = await Batch.findOne({
          workspaceId: workspaceObjId,
          branch_id: { $in: otherBranchIds },
          product: productObjId,
          isIncoming: { $ne: true },
          purchaseBillId: { $ne: null },
          $or: [{ batchNo: batchRegex }, { originalBatchNo: batchRegex }],
        })
          .select("purchaseBillId branch_id")
          .lean();

        if (upstreamBatch?.purchaseBillId) {
          const upstreamBill = await PurchaseBill.findOne({
            _id: upstreamBatch.purchaseBillId,
            isDeleted: false,
          })
            .populate(
              "supplierId",
              "businessName name gstNumber mobile phone email address"
            )
            .select("companyId supplierId purchaseBillNo supplierInvoiceNo invoiceDate items")
            .lean();

          const subDoc = upstreamBill?.supplierId || null;
          if (subDoc && isDifferentSupplier(subDoc)) {
            return {
              subSupplier: subDoc,
              subSupplierId: subDoc._id ? String(subDoc._id) : null,
              subSupplierName: (subDoc.businessName || subDoc.name || "").trim(),
              subSupplierGst: subDoc.gstNumber || "",
            };
          }
        }
      }
    }

    // ── TIER 3: Match PurchaseBill directly in another company in workspace by productId + batch ──
    if (cleanBatch) {
      const directBillWithBatch = await PurchaseBill.findOne({
        workspaceId: workspaceObjId,
        companyId: { $ne: currentCompanyObjId },
        isDeleted: false,
        items: {
          $elemMatch: {
            productId: productObjId,
            batch: batchRegex,
          },
        },
      })
        .populate(
          "supplierId",
          "businessName name gstNumber mobile phone email address"
        )
        .sort({ invoiceDate: -1, createdAt: -1 })
        .select("companyId supplierId purchaseBillNo supplierInvoiceNo invoiceDate items")
        .lean();

      const subDoc = directBillWithBatch?.supplierId || null;
      if (subDoc && isDifferentSupplier(subDoc)) {
        return {
          subSupplier: subDoc,
          subSupplierId: subDoc._id ? String(subDoc._id) : null,
          subSupplierName: (subDoc.businessName || subDoc.name || "").trim(),
          subSupplierGst: subDoc.gstNumber || "",
        };
      }
    }

    // ── TIER 4: Match latest PurchaseBill for this product in another company in workspace ──
    const latestOtherBill = await PurchaseBill.findOne({
      workspaceId: workspaceObjId,
      companyId: { $ne: currentCompanyObjId },
      isDeleted: false,
      "items.productId": productObjId,
    })
      .populate(
        "supplierId",
        "businessName name gstNumber mobile phone email address"
      )
      .sort({ invoiceDate: -1, createdAt: -1 })
      .select("companyId supplierId purchaseBillNo supplierInvoiceNo invoiceDate items")
      .lean();

    const subDoc = latestOtherBill?.supplierId || null;
    if (subDoc && isDifferentSupplier(subDoc)) {
      return {
        subSupplier: subDoc,
        subSupplierId: subDoc._id ? String(subDoc._id) : null,
        subSupplierName: (subDoc.businessName || subDoc.name || "").trim(),
        subSupplierGst: subDoc.gstNumber || "",
      };
    }

    return null;
  } catch {
    return null;
  }
};

/**
 * Search and resolve batches in branch with FIFO purchase rate lookup
 */
const getEligibleBatchesForReturn = async (
  workspaceId,
  companyId,
  branchId,
  options = {}
) => {
  const { supplierId, search, sourceBin = "ALL", limit = 50 } = options;

  let resolvedBranchId = branchId;
  if (!resolvedBranchId) {
    const defaultBranch = await branchRepository.getDefaultBranch(workspaceId);
    resolvedBranchId = defaultBranch?._id || null;
  }

  // 1. Build Batch query
  const batchQuery = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    isDeleted: false,
  };

  if (resolvedBranchId) {
    batchQuery.branch_id = new mongoose.Types.ObjectId(resolvedBranchId);
  }

  if (sourceBin === "SCRAP" || sourceBin === "EXPIRED" || sourceBin === "BROKEN" || sourceBin === "FRESH") {
    batchQuery.scrapQty = { $gt: 0 };
    if (sourceBin === "EXPIRED") batchQuery.expiredQty = { $gt: 0 };
    if (sourceBin === "BROKEN") batchQuery.brokenQty = { $gt: 0 };
  } else if (sourceBin === "SELLABLE") {
    batchQuery.batchQty = { $gt: 0 };
  } else {
    // ALL: either sellable or scrap stock > 0
    batchQuery.$or = [{ batchQty: { $gt: 0 } }, { scrapQty: { $gt: 0 } }];
  }

  if (search) {
    const escapedSearch = escapeRegex(search.trim());
    const cleanSearch = escapeRegex(stripBatchTags(search.trim()));
    batchQuery.$and = batchQuery.$and || [];
    batchQuery.$and.push({
      $or: [
        { batchNo: { $regex: escapedSearch, $options: "i" } },
        { originalBatchNo: { $regex: cleanSearch || escapedSearch, $options: "i" } },
      ],
    });
  }

  const batches = await Batch.find(batchQuery)
    .populate({
      path: "product",
      select: "name itemCode pack hsn hsnTaxpercent mrp pts ptr rack marketer manufacturer otcDetails.marketingCompany",
      populate: { path: "manufacturer", select: "name" },
    })
    .limit(Number(limit))
    .lean();

  // 2. Enrich with Purchase Bill Inflow history (strictly scoped to current companyId)
  const enrichedBatches = await Promise.all(
    batches.map(async (batch) => {
      const product = batch.product || {};
      const productId = product._id || batch.product;
      const cleanBatchNo = stripBatchTags(batch.originalBatchNo || batch.batchNo);
      const batchRegex = cleanBatchNo ? new RegExp(`^${escapeRegex(cleanBatchNo)}$`, "i") : null;

      let inflowBill = null;
      let inflowItem = null;

      // For incoming batches or batches whose purchaseBillId belongs to another company,
      // resolve through the inter-company Sale Bill -> original Purchase Bill chain first.
      if (!supplierId && companyId) {
        const resolvedBill = await resolveOriginalPurchaseBillForDestination({
          workspaceId,
          destCompanyId: companyId,
          destBranchId: resolvedBranchId,
          productId,
          batchNo: cleanBatchNo,
          sourcePurchaseBillId: batch.purchaseBillId || null,
          sourceConsignmentId: batch.sourceConsignmentId || null,
        });
        if (resolvedBill) {
          inflowBill = resolvedBill;
        }
      }

      if (!inflowBill) {
        // Find matching purchase bills strictly scoped to current companyId
        const billFilter = {
          workspaceId: new mongoose.Types.ObjectId(workspaceId),
          isDeleted: false,
        };

        if (companyId) {
          billFilter.companyId = new mongoose.Types.ObjectId(companyId);
        }

        if (supplierId) {
          billFilter.supplierId = new mongoose.Types.ObjectId(supplierId);
        }

        if (batch.purchaseBillId) {
          billFilter.$or = [
            { _id: new mongoose.Types.ObjectId(batch.purchaseBillId) },
            ...(batchRegex
              ? [{ items: { $elemMatch: { productId, batch: batchRegex } } }]
              : []),
          ];
        } else if (batchRegex) {
          billFilter.items = { $elemMatch: { productId, batch: batchRegex } };
        } else {
          billFilter["items.productId"] = productId;
        }

        let matchingBills = await PurchaseBill.find(billFilter)
          .populate("supplierId", "businessName name gstNumber mobile phone email address")
          .sort({ invoiceDate: -1, createdAt: -1 })
          .limit(5)
          .lean();

        // Fallback: If no bill matched by batch number, find any purchase bill for this product in current company
        if (matchingBills.length === 0 && !supplierId) {
          const fallbackFilter = {
            workspaceId: new mongoose.Types.ObjectId(workspaceId),
            isDeleted: false,
            "items.productId": productId,
          };
          if (companyId) {
            fallbackFilter.companyId = new mongoose.Types.ObjectId(companyId);
          }
          const productBills = await PurchaseBill.find(fallbackFilter)
            .populate("supplierId", "businessName name gstNumber mobile phone email address")
            .sort({ invoiceDate: -1, createdAt: -1 })
            .limit(1)
            .lean();
          if (productBills.length > 0) {
            matchingBills = productBills;
          }
        }

        if (matchingBills.length > 0) {
          if (batch.purchaseBillId) {
            inflowBill = matchingBills.find(
              (b) => String(b._id) === String(batch.purchaseBillId)
            );
          }
          if (!inflowBill) {
            inflowBill = matchingBills[0];
          }
        }
      }

      if (inflowBill && Array.isArray(inflowBill.items)) {
        inflowItem =
          inflowBill.items.find(
            (i) =>
              String(i.productId) === String(productId) &&
              cleanBatchNo &&
              stripBatchTags(i.batch).toLowerCase() === cleanBatchNo.toLowerCase()
          ) ||
          inflowBill.items.find(
            (i) => String(i.productId) === String(productId)
          ) ||
          inflowBill.items[0];
      }

      const billedQty = Number(inflowItem?.qty || 0);
      const freeQty = Number(inflowItem?.freeQty || 0);
      const totalInflowQty = billedQty + freeQty;
      const taxableAmount = Number(inflowItem?.amount || 0);
      const effectiveRate =
        totalInflowQty > 0
          ? Number((taxableAmount / totalInflowQty).toFixed(2))
          : Number(batch.rate || product.pts || 0);

      const billRate =
        inflowItem && Number(inflowItem.rate || 0) > 0
          ? Number(inflowItem.rate)
          : effectiveRate;

      const schemeDiscountPct =
        inflowItem?.schPct !== undefined && inflowItem?.schPct !== null
          ? Number(inflowItem.schPct)
          : Number(batch.schemeDiscountPercent || 0);

      const discountPct = Number(inflowItem?.disc || 0);

      const gstPct =
        inflowItem?.gst !== undefined && inflowItem?.gst !== null
          ? Number(inflowItem.gst)
          : Number(product.hsnTaxpercent || 0);

      // Compute already returned qty for this bill & batch
      let alreadyReturnedQty = 0;
      if (inflowBill) {
        const previousReturns = await purchaseReturnRepository.getReturnsForBill(
          inflowBill._id,
          workspaceId
        );
        for (const pr of previousReturns) {
          for (const item of pr.items || []) {
            if (
              String(item.batchId) === String(batch._id) ||
              (String(item.productId) === String(productId) &&
                item.batchNo === batch.batchNo)
            ) {
              alreadyReturnedQty += Number(item.returnQty || 0);
            }
          }
        }
      }

      const unreturnedBillQuota =
        totalInflowQty > 0 ? Math.max(0, totalInflowQty - alreadyReturnedQty) : 999999;

      const availableShelfStock = Math.max(
        0,
        (batch.batchQty || 0) - (batch.totalReservedBatchQty || 0)
      );
      const availableScrapStock = batch.scrapQty || 0;
      const expiredStock = batch.expiredQty || 0;
      const brokenStock = batch.brokenQty || 0;

      let subSupplierMeta = null;
      if (inflowBill && companyId) {
        subSupplierMeta = await resolveSubSupplierFromPurchaseBill({
          workspaceId,
          currentCompanyId: companyId,
          productId,
          batchNo: cleanBatchNo,
          purchaseBill: inflowBill,
        });
      }

      return {
        batchId: batch._id,
        productId,
        productName: product.name || "Unknown Product",
        itemCode: product.itemCode || "",
        pack: product.pack || "",
        rack: product.rack || "",
        companyName:
          product.manufacturer?.name ||
          product.marketer ||
          product.otcDetails?.marketingCompany ||
          "",
        batchNo: batch.originalBatchNo || stripBatchTags(batch.batchNo),
        rawBatchNo: batch.batchNo,
        originalBatchNo: batch.originalBatchNo || stripBatchTags(batch.batchNo),
        expiry: batch.expiryDate || "",
        mrp: batch.mrp || product.mrp || 0,
        rate: billRate,
        effectiveRate,
        schemeDiscountPct,
        discountPct,
        gstPct,
        availableShelfStock,
        availableScrapStock,
        expiredStock,
        brokenStock,
        unreturnedBillQuota,
        supplier: inflowBill?.supplierId || null,
        supplierId: inflowBill?.supplierId?._id || null,
        supplierName: inflowBill?.supplierId?.businessName || inflowBill?.supplierId?.name || "",
        subSupplier: subSupplierMeta?.subSupplier || null,
        subSupplierId: subSupplierMeta?.subSupplierId || null,
        subSupplierName: subSupplierMeta?.subSupplierName || "",
        subSupplierGst: subSupplierMeta?.subSupplierGst || "",
        purchaseBillId: inflowBill?._id || null,
        purchaseBillNo: inflowBill?.purchaseBillNo || "",
        purchaseBillDate: inflowBill?.invoiceDate || "",
      };
    })
  );

  return enrichedBatches;
};

/**
 * Materialize or sync with CreditNote collection so it appears on /sales/credit-notes
 */
export const syncCreditNoteDocument = async (returnDoc, creditNoteNoToSet) => {
  if (!returnDoc || !creditNoteNoToSet) return null;
  const supp = returnDoc.supplierId || {};
  const workspaceId = returnDoc.workspaceId?._id || returnDoc.workspaceId;
  const companyId = returnDoc.companyId?._id || returnDoc.companyId;
  const branchId = returnDoc.branchId?._id || returnDoc.branchId || null;
  const supplierId = supp._id || returnDoc.supplierId?._id || returnDoc.supplierId || returnDoc.shippingDetails?.destinationSupplierId?._id || returnDoc.shippingDetails?.destinationSupplierId || null;

  const workspaceObjectId = new mongoose.Types.ObjectId(workspaceId);

  // Check if creditNoteNoToSet is already used by a DIFFERENT credit note
  let safeCreditNoteNo = creditNoteNoToSet;
  const conflict = await CreditNote.findOne({
    workspaceId: workspaceObjectId,
    creditNoteNo: safeCreditNoteNo,
    sourceReturnId: { $ne: returnDoc._id },
  }).select("_id").lean();

  if (conflict) {
    let branchCode = "BR01";
    const originBranchId = returnDoc.branchId?._id || returnDoc.branchId;
    if (originBranchId) {
      const bDoc = await Branch.findById(originBranchId).select("branchCode").lean();
      if (bDoc?.branchCode) branchCode = bDoc.branchCode;
    }
    safeCreditNoteNo = await purchaseReturnRepository.generateNextCreditNoteNo(
      companyId,
      workspaceId,
      branchCode
    );
    // Update PurchaseReturn with the new non-conflicting creditNoteNo
    await PurchaseReturn.updateOne(
      { _id: returnDoc._id, workspaceId: workspaceObjectId },
      { $set: { creditNoteNo: safeCreditNoteNo } }
    );
  }

  return CreditNote.findOneAndUpdate(
    {
      workspaceId: workspaceObjectId,
      sourceReturnId: returnDoc._id,
      source: CREDIT_NOTE_SOURCE.PURCHASE_RETURN,
    },
    {
      $set: {
        workspaceId: workspaceObjectId,
        companyId: companyId ? new mongoose.Types.ObjectId(companyId) : undefined,
        branchId: branchId ? new mongoose.Types.ObjectId(branchId) : null,
        creditNoteNo: safeCreditNoteNo,
        partyType: "SUPPLIER",
        customerId: null,
        supplierId: supplierId ? new mongoose.Types.ObjectId(supplierId) : null,
        supplierName: supp.businessName || supp.name || "Supplier",
        supplierPhone: supp.mobile || supp.phone || null,
        supplierGst: supp.gstNumber || null,
        billingMode: "B2B",
        source: CREDIT_NOTE_SOURCE.PURCHASE_RETURN,
        sourceReturnModel: "PurchaseReturn",
        sourceReturnId: returnDoc._id,
        sourceReturnNo: returnDoc.debitNoteNo || returnDoc.returnNo,
        subtotal: returnDoc.taxableSubtotal || 0,
        discount: 0,
        tax: returnDoc.totalGst || 0,
        cgst: 0,
        sgst: 0,
        igst: 0,
        roundOff: returnDoc.roundOff || 0,
        ...(returnDoc.journalVoucherId ? { journalVoucherId: returnDoc.journalVoucherId } : {}),
        totalAmount: returnDoc.grandTotal || 0,
        redeemedAmount: 0,
        balanceAmount: returnDoc.grandTotal || 0,
        status: CREDIT_NOTE_STATUS.ACTIVE,
        issueDate: returnDoc.creditNoteDate || returnDoc.returnDate || new Date(),
        items: (returnDoc.items || []).map((it) => ({
          productId: it.productId,
          productName: it.productName,
          pack: it.pack,
          batchNo: it.batchNo,
          batchNumber: it.batchNo,
          batch: it.batchNo,
          expiry: it.expiry || "",
          expiryDate: it.expiry || "",
          purchaseBillNo: it.purchaseBillNo || "",
          sourceBin: it.sourceBin || "",
          qty: it.returnQty,
          quantity: it.returnQty,
          rate: it.rate,
          unitPrice: it.rate,
          schemeDiscountPct: Number(it.schemeDiscountPct || 0),
          discountPct: Number(it.discountPct || 0),
          conditionDiscountPct: Number(it.conditionDiscountPct || 0),
          taxableAmount: it.taxableAmount,
          gstPct: it.gstPct,
          gstRate: it.gstPct,
          totalAmount: it.totalAmount,
          total: it.totalAmount,
        })),
        notes: `Purchase Return Credit Note for #${returnDoc.debitNoteNo || returnDoc.returnNo}`,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
};

/**
 * Compute normalized line items, tax breakdown, GST slabs, and totals for a Purchase Return
 */
const computePurchaseReturnTotalsAndItems = (items = [], { isIgst = false } = {}) => {
  let taxableSubtotal = 0;
  let totalGst = 0;
  const slabMap = new Map();
  const processedItems = [];

  for (const item of items) {
    const {
      productId,
      productName,
      pack,
      batchId,
      batchNo,
      expiry,
      purchaseBillId,
      purchaseBillNo,
      purchaseBillDate,
      sourceBin = "SELLABLE",
      returnQty,
      rate,
      schemeDiscountPct = 0,
      discountPct = 0,
      conditionDiscountPct = 0,
      gstPct = 0,
    } = item;

    const qty = Number(returnQty);
    if (isNaN(qty) || qty <= 0) {
      throw new ApiError(400, `Invalid return quantity for batch ${batchNo}`);
    }

    const itemRate = Number(rate || 0);
    const schPct = Number(schemeDiscountPct || 0);
    const disc = Number(discountPct || 0);
    const condDisc = Number(conditionDiscountPct || 0);
    const lineGross = qty * itemRate;
    const afterScheme = lineGross - lineGross * (schPct / 100);
    const afterTradeDisc = afterScheme - afterScheme * (disc / 100);
    const lineTaxable = Number(
      Math.max(0, afterTradeDisc - afterTradeDisc * (condDisc / 100)).toFixed(2)
    );

    const taxRate = Number(gstPct || 0);
    const lineTax = Number(((lineTaxable * taxRate) / 100).toFixed(2));
    const halfTax = Number((lineTax / 2).toFixed(2));

    const cgstAmt = isIgst ? 0 : halfTax;
    const sgstAmt = isIgst ? 0 : Number((lineTax - halfTax).toFixed(2));
    const igstAmt = isIgst ? lineTax : 0;
    const lineTotal = Number((lineTaxable + lineTax).toFixed(2));

    taxableSubtotal += lineTaxable;
    totalGst += lineTax;

    if (!slabMap.has(taxRate)) {
      slabMap.set(taxRate, {
        gstPct: taxRate,
        taxable: 0,
        cgstAmt: 0,
        sgstAmt: 0,
        igstAmt: 0,
        totalTax: 0,
      });
    }
    const slab = slabMap.get(taxRate);
    slab.taxable += lineTaxable;
    slab.cgstAmt += cgstAmt;
    slab.sgstAmt += sgstAmt;
    slab.igstAmt += igstAmt;
    slab.totalTax += lineTax;

    processedItems.push({
      productId,
      productName: productName || "",
      pack: pack || "",
      batchId,
      batchNo: stripBatchTags(batchNo || ""),
      expiry: formatExpiry(expiry),
      purchaseBillId: purchaseBillId || null,
      purchaseBillNo: purchaseBillNo || "",
      purchaseBillDate: purchaseBillDate || "",
      sourceBin,
      isIncoming: Boolean(item.isIncoming),
      sourceBranchId: item.sourceBranchId || null,
      sourceTransferOrderNo: item.sourceTransferOrderNo || "",
      sourceTransferOrderId: item.sourceTransferOrderId || null,
      subSupplierId: item.subSupplierId || null,
      subSupplierName: item.subSupplierName || "",
      subSupplierGst: item.subSupplierGst || "",
      returnQty: qty,
      rate: itemRate,
      schemeDiscountPct: schPct,
      discountPct: disc,
      conditionDiscountPct: condDisc,
      taxableAmount: lineTaxable,
      gstPct: taxRate,
      cgstAmt,
      sgstAmt,
      igstAmt,
      totalGst: lineTax,
      totalAmount: lineTotal,
    });
  }

  taxableSubtotal = Number(taxableSubtotal.toFixed(2));
  totalGst = Number(totalGst.toFixed(2));
  const rawGrandTotal = taxableSubtotal + totalGst;
  const grandTotal = Math.round(rawGrandTotal);
  const roundOff = Number((grandTotal - rawGrandTotal).toFixed(2));

  const gstSlabs = Array.from(slabMap.values()).map((s) => ({
    gstPct: s.gstPct,
    taxable: Number(s.taxable.toFixed(2)),
    cgstAmt: Number(s.cgstAmt.toFixed(2)),
    sgstAmt: Number(s.sgstAmt.toFixed(2)),
    igstAmt: Number(s.igstAmt.toFixed(2)),
    totalTax: Number(s.totalTax.toFixed(2)),
  }));

  return {
    processedItems,
    gstSlabs,
    taxableSubtotal,
    totalGst,
    roundOff,
    grandTotal,
  };
};

const derivePurchaseReturnMotive = (items = [], fallback = RETURN_MOTIVE.SELLABLE) => {
  if (!Array.isArray(items) || items.length === 0) return fallback;
  const motives = new Set(
    items.map((it) => {
      if (it.sourceBin === "SCRAP_EXPIRED") return RETURN_MOTIVE.EXPIRED;
      if (it.sourceBin === "SCRAP_BROKEN") return RETURN_MOTIVE.BROKEN;
      return RETURN_MOTIVE.SELLABLE;
    })
  );
  if (motives.size > 1) return RETURN_MOTIVE.MIXED;
  return Array.from(motives)[0] || fallback;
};

/**
 * Adjust Batch & ProductFacility inventory by signed return qty delta:
 * - qtyDelta > 0 deducts additional units from sourceBin
 * - qtyDelta < 0 restores |qtyDelta| units back to sourceBin
 */
const applyBatchAndFacilityStockDelta = async ({
  workspaceId,
  branchId,
  item,
  qtyDelta,
  session,
}) => {
  const delta = Number(qtyDelta || 0);
  if (!delta) return;

  const sourceBin = item.sourceBin || "SELLABLE";
  const productObjId = item.productId?._id || item.productId;
  const batchObjId = item.batchId?._id || item.batchId;

  if (delta < 0) {
    const restoreQty = Math.abs(delta);
    if (sourceBin === "SELLABLE") {
      await Batch.updateOne({ _id: batchObjId }, { $inc: { batchQty: restoreQty } }, { session });
      await ProductFacility.updateOne(
        { workspaceId, facility_id: branchId, product_id: productObjId },
        { $inc: { total_qty_available: restoreQty, qoh: restoreQty, atp: restoreQty } },
        { session }
      );
    } else if (sourceBin === "SCRAP_EXPIRED") {
      await Batch.updateOne(
        { _id: batchObjId },
        { $inc: { expiredQty: restoreQty, scrapQty: restoreQty } },
        { session }
      );
      await ProductFacility.updateOne(
        { workspaceId, facility_id: branchId, product_id: productObjId },
        { $inc: { expiredQty: restoreQty, scrapQty: restoreQty } },
        { session }
      );
    } else if (sourceBin === "SCRAP_FRESH") {
      await Batch.updateOne({ _id: batchObjId }, { $inc: { scrapQty: restoreQty } }, { session });
      await ProductFacility.updateOne(
        { workspaceId, facility_id: branchId, product_id: productObjId },
        { $inc: { scrapQty: restoreQty } },
        { session }
      );
    } else if (sourceBin === "SCRAP_BROKEN") {
      await Batch.updateOne(
        { _id: batchObjId },
        { $inc: { brokenQty: restoreQty, scrapQty: restoreQty } },
        { session }
      );
      await ProductFacility.updateOne(
        { workspaceId, facility_id: branchId, product_id: productObjId },
        { $inc: { brokenQty: restoreQty, scrapQty: restoreQty } },
        { session }
      );
    }
    return;
  }

  // delta > 0: Deduct additional units from batch & facility
  const batchDoc = await Batch.findById(batchObjId).session(session);
  if (!batchDoc) {
    throw new ApiError(404, `Batch ${item.batchNo || batchObjId} not found`);
  }

  if (sourceBin === "SELLABLE") {
    if ((batchDoc.batchQty || 0) < delta) {
      if ((batchDoc.scrapQty || 0) >= delta) {
        await Batch.updateOne({ _id: batchObjId }, { $inc: { scrapQty: -delta } }, { session });
        await ProductFacility.updateOne(
          { workspaceId, facility_id: branchId, product_id: productObjId },
          { $inc: { scrapQty: -delta } },
          { session }
        );
      } else {
        throw new ApiError(
          400,
          `Insufficient shelf stock for batch ${item.batchNo}. Available: ${batchDoc.batchQty}, Requested: ${delta}`
        );
      }
    } else {
      await Batch.updateOne({ _id: batchObjId }, { $inc: { batchQty: -delta } }, { session });
      await ProductFacility.updateOne(
        { workspaceId, facility_id: branchId, product_id: productObjId },
        { $inc: { total_qty_available: -delta, qoh: -delta, atp: -delta } },
        { session }
      );
    }
  } else if (sourceBin === "SCRAP_FRESH") {
    const availableScrap = batchDoc.scrapQty || 0;
    if (availableScrap < delta) {
      if ((batchDoc.batchQty || 0) >= delta) {
        await Batch.updateOne({ _id: batchObjId }, { $inc: { batchQty: -delta } }, { session });
        await ProductFacility.updateOne(
          { workspaceId, facility_id: branchId, product_id: productObjId },
          { $inc: { total_qty_available: -delta, qoh: -delta, atp: -delta } },
          { session }
        );
      } else {
        throw new ApiError(
          400,
          `Insufficient scrap stock for batch ${item.batchNo}. Available: ${availableScrap}, Requested: ${delta}`
        );
      }
    } else {
      await Batch.updateOne({ _id: batchObjId }, { $inc: { scrapQty: -delta } }, { session });
      await ProductFacility.updateOne(
        { workspaceId, facility_id: branchId, product_id: productObjId },
        { $inc: { scrapQty: -delta } },
        { session }
      );
    }
  } else if (sourceBin === "SCRAP_EXPIRED") {
    const availableScrap = Math.max(batchDoc.expiredQty || 0, batchDoc.scrapQty || 0);
    if (availableScrap < delta) {
      if ((batchDoc.batchQty || 0) >= delta) {
        await Batch.updateOne({ _id: batchObjId }, { $inc: { batchQty: -delta } }, { session });
        await ProductFacility.updateOne(
          { workspaceId, facility_id: branchId, product_id: productObjId },
          { $inc: { total_qty_available: -delta, qoh: -delta, atp: -delta } },
          { session }
        );
      } else {
        throw new ApiError(
          400,
          `Insufficient expired scrap stock for batch ${item.batchNo}. Available: ${availableScrap}, Requested: ${delta}`
        );
      }
    } else {
      const expDec = Math.min(batchDoc.expiredQty || 0, delta);
      await Batch.updateOne(
        { _id: batchObjId },
        { $inc: { expiredQty: -expDec, scrapQty: -delta } },
        { session }
      );
      await ProductFacility.updateOne(
        { workspaceId, facility_id: branchId, product_id: productObjId },
        { $inc: { expiredQty: -expDec, scrapQty: -delta } },
        { session }
      );
    }
  } else if (sourceBin === "SCRAP_BROKEN") {
    const availableBroken = Math.max(batchDoc.brokenQty || 0, batchDoc.scrapQty || 0);
    if (availableBroken < delta) {
      if ((batchDoc.batchQty || 0) >= delta) {
        await Batch.updateOne({ _id: batchObjId }, { $inc: { batchQty: -delta } }, { session });
        await ProductFacility.updateOne(
          { workspaceId, facility_id: branchId, product_id: productObjId },
          { $inc: { total_qty_available: -delta, qoh: -delta, atp: -delta } },
          { session }
        );
      } else {
        throw new ApiError(
          400,
          `Insufficient broken scrap stock for batch ${item.batchNo}. Available: ${availableBroken}, Requested: ${delta}`
        );
      }
    } else {
      const brkDec = Math.min(batchDoc.brokenQty || 0, delta);
      await Batch.updateOne(
        { _id: batchObjId },
        { $inc: { brokenQty: -brkDec, scrapQty: -delta } },
        { session }
      );
      await ProductFacility.updateOne(
        { workspaceId, facility_id: branchId, product_id: productObjId },
        { $inc: { brokenQty: -brkDec, scrapQty: -delta } },
        { session }
      );
    }
  }
};

const syncPurchaseReturnGstLedgerEntry = async ({
  workspaceId,
  companyId,
  branchId,
  supplierId,
  supplier,
  returnDoc,
  isIgst = false,
  replaceExisting = false,
}) => {
  if (!returnDoc?._id) return;
  if (replaceExisting) {
    await gstLedgerRepository.deleteGstLedgerEntriesByVoucherId(returnDoc._id);
  }
  const taxableSubtotal = Number(returnDoc.taxableSubtotal || 0);
  const totalGst = Number(returnDoc.totalGst || 0);
  const grandTotal = Number(returnDoc.grandTotal || 0);
  const halfGst = totalGst / 2;
  const refDocNo = returnDoc.creditNoteNo || returnDoc.debitNoteNo || returnDoc.returnNo;
  const isCN = Boolean(returnDoc.creditNoteNo || returnDoc.settlementType === SETTLEMENT_TYPE.CREDIT_NOTE);

  await gstLedgerRepository.createGstLedgerEntry({
    workspaceId,
    companyId,
    branchId,
    partyId: supplierId,
    voucherId: returnDoc._id,
    voucherNumber: refDocNo,
    voucherDate: returnDoc.returnDate,
    gstType: "GSTR-2",
    groupDescription: isCN ? "CDNR - Credit Note" : "CDNR - Debit Note",
    taxableAmount: -taxableSubtotal,
    cgst: isIgst ? 0 : -halfGst,
    sgst: isIgst ? 0 : -halfGst,
    igst: isIgst ? -totalGst : 0,
    totalAmount: -grandTotal,
    narration: `Purchase Return ${isCN ? "Credit Note #" : "Debit Note #"}${refDocNo} to ${supplier?.businessName || supplier?.name || "Supplier"}`,
  });
};

/**
 * Create a new Purchase Return & issue Debit Note (Atomic Transaction)
 */
const createPurchaseReturn = async (
  workspaceId,
  companyId,
  branchId,
  userId,
  payload
) => {
  const {
    supplierId,
    returnDate,
    returnMotive = RETURN_MOTIVE.SELLABLE,
    settlementType = SETTLEMENT_TYPE.DEBIT_NOTE,
    items,
    adjustedPurchaseBillId = null,
    reason = "",
    remarks = "",
  } = payload;

  if (!items || !Array.isArray(items) || items.length === 0) {
    throw new ApiError(400, "Purchase return must contain at least one item");
  }

  const isInterBranch =
    Boolean(payload.isInterBranch) ||
    Boolean(payload.sourceBranchId && !supplierId);

  if (!supplierId && !isInterBranch) {
    throw new ApiError(400, "Supplier is required");
  }

  if (isInterBranch && !supplierId && !payload.sourceBranchId) {
    throw new ApiError(400, "Source branch is required for inter-branch credit note");
  }

  // 1. Resolve Branch
  let resolvedBranchId = branchId;
  let branchCode = "BR01";
  if (!resolvedBranchId) {
    try {
      const activeBranches = await branchRepository.getCompanyBranches(companyId);
      if (Array.isArray(activeBranches) && activeBranches.length > 0) {
        resolvedBranchId = activeBranches[0]._id;
        branchCode = activeBranches[0].branchCode || branchCode;
      }
    } catch (bErr) {}
  } else {
    try {
      const branchDoc = await branchRepository.findBranchById(resolvedBranchId);
      if (branchDoc && branchDoc.branchCode) {
        branchCode = branchDoc.branchCode;
      }
    } catch (bErr) {}
  }

  if (!resolvedBranchId) {
    throw new ApiError(400, "Active branch facility is required");
  }

  // 2. Fetch Supplier & Company for GST & Financial Ledger details
  let supplier = null;
  let company = null;

  if (supplierId) {
    [supplier, company] = await Promise.all([
      Supplier.findOne({ _id: supplierId, workspaceId }),
      Company.findOne({ _id: companyId, workspaceId }),
    ]);
    if (!supplier && !isInterBranch) {
      throw new ApiError(404, "Supplier not found");
    }
  } else {
    company = await Company.findOne({ _id: companyId, workspaceId });
  }

  const companyGstin = (company?.gstin || "").trim().toUpperCase();
  const supplierGstin = (supplier?.gstNumber || "").trim().toUpperCase();
  const isIgst =
    !isInterBranch &&
    companyGstin &&
    supplierGstin &&
    companyGstin.substring(0, 2) !== supplierGstin.substring(0, 2);

  // 2b. Auto-detect Inter-Company Supplier Relationship
  let interCompanyDest = null;
  if (supplierId && supplier) {
    interCompanyDest = await resolveInterCompanyDestination({
      workspaceId,
      currentCompanyId: companyId,
      supplier,
      supplierId,
      items,
    });
  }

  const isInterCompany = Boolean(payload.isInterCompany) || Boolean(interCompanyDest);

  // 2c. Enrich any items missing subSupplierName before persisting
  const itemsToProcess = Array.isArray(items) ? items.map((it) => ({ ...it })) : [];
  try {
    const itemsNeedingSub = itemsToProcess.filter((it) => !it.subSupplierName && it.productId);
    if (itemsNeedingSub.length > 0 && companyId) {
      const pbIds = [
        ...new Set(
          itemsNeedingSub
            .map((it) => it.purchaseBillId)
            .filter((id) => id && mongoose.Types.ObjectId.isValid(id))
            .map((id) => String(id))
        ),
      ];
      const pbMap = new Map();
      if (pbIds.length > 0 && typeof PurchaseBill?.find === "function") {
        const bills = await PurchaseBill.find({ _id: { $in: pbIds } })
          .populate("supplierId", "businessName name gstNumber")
          .select("companyId supplierId purchaseBillNo supplierInvoiceNo originCompanyId originSaleInvoiceId")
          .lean();
        (bills || []).forEach((b) => pbMap.set(String(b._id), b));
      }
      await Promise.all(
        itemsNeedingSub.map(async (item) => {
          const pb =
            (item.purchaseBillId && pbMap.get(String(item.purchaseBillId))) ||
            (item.purchaseBillNo
              ? {
                  companyId,
                  supplierId: supplier || supplierId,
                  purchaseBillNo: item.purchaseBillNo,
                  supplierInvoiceNo: item.purchaseBillNo,
                }
              : null);
          const subMeta = await resolveSubSupplierFromPurchaseBill({
            workspaceId,
            currentCompanyId: companyId,
            productId: item.productId,
            batchNo: item.batchNo,
            purchaseBill: pb,
            mainSupplier: supplier,
          });
          if (subMeta?.subSupplierName) {
            item.subSupplierId = subMeta.subSupplierId || null;
            item.subSupplierName = subMeta.subSupplierName;
            item.subSupplierGst = subMeta.subSupplierGst || "";
          }
        })
      );
    }
  } catch {
    // Non-blocking sub-supplier enrichment
  }

  // 3. Process line items & calculate taxes
  const {
    processedItems,
    gstSlabs,
    taxableSubtotal,
    totalGst,
    roundOff,
    grandTotal,
  } = computePurchaseReturnTotalsAndItems(itemsToProcess, { isIgst });

  // 4. Generate Numbers
  const isCreditNote = settlementType === SETTLEMENT_TYPE.CREDIT_NOTE;
  let returnNo = "";
  let debitNoteNo = "";
  let creditNoteNo = "";

  // if (payload.creditNoteNo || payload.customCreditNoteNo) {
  //   creditNoteNo = String(payload.creditNoteNo || payload.customCreditNoteNo).trim();
  // }

  if (isCreditNote) {
    const [retNum, cnNum] = await Promise.all([
      purchaseReturnRepository.generateNextReturnNo(
        companyId,
        workspaceId,
        branchCode
      ),
      creditNoteNo
        ? Promise.resolve(creditNoteNo)
        : purchaseReturnRepository.generateNextCreditNoteNo(
            companyId,
            workspaceId,
            branchCode
          ),
    ]);
    returnNo = retNum;
    creditNoteNo = cnNum;
  } else {
    const [retNum, dnNum] = await Promise.all([
      purchaseReturnRepository.generateNextReturnNo(
        companyId,
        workspaceId,
        branchCode
      ),
      purchaseReturnRepository.generateNextDebitNoteNo(
        companyId,
        workspaceId,
        branchCode
      ),
    ]);
    returnNo = retNum;
    debitNoteNo = dnNum;

    // For inter-company purchase return, pre-generate Credit Note number for destination company
    if (isInterCompany && !creditNoteNo && interCompanyDest?.company?._id) {
      try {
        const destBranchCode = interCompanyDest.branch?.branchCode || "BR01";
        creditNoteNo = await purchaseReturnRepository.generateNextCreditNoteNo(
          interCompanyDest.company._id,
          workspaceId,
          destBranchCode
        );
      } catch (cnErr) {
        creditNoteNo = `CN-${returnNo}`;
      }
    }
  }

  // 5. Determine Financial Period
  let period = await financialPeriodRepository.findPeriodByDate(
    companyId,
    workspaceId,
    returnDate ? new Date(returnDate) : new Date()
  );
  if (!period) {
    const periods = await financialPeriodRepository.getPeriods(
      workspaceId,
      companyId,
      { isCurrent: true, all: true }
    );
    period = periods.periods && periods.periods[0];
  }
  const financialPeriodId = period ? period._id : null;

  // 6. Begin ACID Transaction Session
  const session = await mongoose.startSession();
  session.startTransaction();

  let createdReturn = null;

  try {
    // A. Decrement Stock for each item
    for (const item of processedItems) {
      await applyBatchAndFacilityStockDelta({
        workspaceId,
        branchId: resolvedBranchId,
        item,
        qtyDelta: item.returnQty,
        session,
      });
    }

    // B. Save PurchaseReturn Document
    const returnData = {
      workspaceId,
      companyId,
      branchId: resolvedBranchId,
      supplierId: supplier?._id || null,
      sourceBranchId: payload.sourceBranchId || null,
      sourceTransferOrderId: payload.sourceTransferOrderId || null,
      isInterBranch,
      isInterCompany,
      returnNo,
      debitNoteNo,
      creditNoteNo,
      creditNoteDate: creditNoteNo ? (returnDate ? new Date(returnDate) : new Date()) : null,
      returnDate: returnDate ? new Date(returnDate) : new Date(),
      returnMotive,
      settlementType,
      settlementStatus: adjustedPurchaseBillId
        ? SETTLEMENT_STATUS.ADJUSTED_IN_BILL
        : SETTLEMENT_STATUS.PENDING,
      settledAmount: adjustedPurchaseBillId ? grandTotal : 0,
      adjustedPurchaseBillId: adjustedPurchaseBillId || null,
      items: processedItems,
      gstSlabs,
      taxableSubtotal,
      totalGst,
      roundOff,
      grandTotal,
      status: PURCHASE_RETURN_STATUS.CONFIRMED,
      financialPeriodId,
      reason,
      remarks,
      createdBy: userId,
      shippingDetails: {
        destinationType: isInterCompany ? "COMPANY_BRANCH" : (payload.shippingDetails?.destinationType || "COMPANY_BRANCH"),
        destinationCompanyId: isInterCompany
          ? (interCompanyDest?.company?._id || payload.shippingDetails?.destinationCompanyId || null)
          : (payload.shippingDetails?.destinationCompanyId || null),
        destinationBranchId: isInterCompany
          ? (payload.shippingDetails?.destinationBranchId || interCompanyDest?.branch?._id || null)
          : (payload.shippingDetails?.destinationBranchId || null),
        destinationSupplierId: isInterCompany ? null : (payload.shippingDetails?.destinationSupplierId || null),
        courierName: payload.shippingDetails?.courierName || "",
        trackingNo: payload.shippingDetails?.trackingNo || "",
        boxCount: payload.shippingDetails?.boxCount || 1,
        packageNotes: payload.shippingDetails?.packageNotes || "",
        transitStatus: isInterCompany ? "IN_TRANSIT" : (payload.shippingDetails?.transitStatus || "NOT_DISPATCHED"),
        dispatchedAt: isInterCompany ? new Date() : (payload.shippingDetails?.dispatchedAt || null),
        dispatchedBy: isInterCompany ? userId : (payload.shippingDetails?.dispatchedBy || null),
        ...(payload.shippingDetails || {}),
      },
    };

    createdReturn = await purchaseReturnRepository.createPurchaseReturn(
      returnData,
      { session }
    );

    // C. Adjust against Purchase Bill if specified
    if (adjustedPurchaseBillId) {
      const billToAdjust = await PurchaseBill.findById(
        adjustedPurchaseBillId
      ).session(session);
      if (billToAdjust) {
        const newDue = Math.max(0, (billToAdjust.amountDue || 0) - grandTotal);
        await PurchaseBill.updateOne(
          { _id: adjustedPurchaseBillId },
          { $set: { amountDue: newDue } },
          { session }
        );
      }
    }

    await session.commitTransaction();
  } catch (txError) {
    await session.abortTransaction();
    throw txError;
  } finally {
    session.endSession();
  }

  // 7. Post Journal Voucher (Outside transaction to preserve ledger independent isolation)
  try {
    const { inventoryAccount, cogsAccount, taxAccount } = await ensurePurchaseAccounts(workspaceId, companyId, userId);
    const stockAccount = inventoryAccount || cogsAccount;

    let supplierAccountId = null;
    if (!isInterBranch && supplier) {
      try {
        supplierAccountId = await ensureSupplierLedgerAccount(
          supplier,
          companyId,
          workspaceId,
          userId
        );
      } catch (e) {
        console.warn("Failed to auto-resolve supplier ledger account on return creation:", e?.message);
      }
    }

    const refDocNo = creditNoteNo || debitNoteNo || returnNo;
    const isCN = Boolean(creditNoteNo || isCreditNote);
    let postedJournalVoucherId = null;

    if (!isInterBranch && supplierAccountId && stockAccount) {
      const { totalCost: bookCost } = await inventoryAccountingService.computeSaleItemsCogs(
        (processedItems || []).map((i) => ({
          productId: i.productId,
          batchId: i.batchId,
          batchNo: i.batchNo,
          qty: Number(i.returnQty || i.qty || 0),
          freeQty: 0,
          rate: Number(i.rate || 0),
        })),
        resolvedBranchId,
        workspaceId
      );

      const lines = buildPurchaseReturnJournalLines({
        supplierAccountId,
        stockAccount,
        cogsAccount,
        taxAccount,
        grandTotal,
        taxableSubtotal,
        totalGst,
        bookCost,
        supplierNarration: isCN
          ? `Credit Note #${refDocNo} to ${supplier.businessName || supplier.name || "Supplier"}`
          : `Debit Note #${refDocNo} to ${supplier.businessName || supplier.name || "Supplier"}`,
        returnNarration: `Purchase Return Medicine Stock reversal for #${refDocNo}`,
        gstNarration: `ITC Reversal for #${refDocNo}`,
        varianceNarration: `Purchase Return cost variance for #${refDocNo}`,
      });

      const jv = await journalVoucherService.createJournalVoucher(
        workspaceId,
        companyId,
        resolvedUserId,
        {
          lines,
          voucherDate: createdReturn.returnDate,
          voucherType: VOUCHER_TYPE.PURCHASE_RETURN,
          referenceNumber: refDocNo,
          narration: isCN
            ? `Purchase Return Credit Note: ${refDocNo} (${returnNo})`
            : `Purchase Return / Debit Note: ${refDocNo} (${returnNo})`,
          status: VOUCHER_STATUS.POSTED,
        }
      );

      if (jv && jv._id) {
        postedJournalVoucherId = jv._id;
        if (jv.status !== VOUCHER_STATUS.POSTED) {
          try {
            await journalPostingService.postJournalVoucher(
              jv._id,
              companyId,
              workspaceId,
              resolvedUserId
            );
          } catch (postErr) {
            console.warn("Failed to post JV immediately upon purchase return creation:", postErr?.message);
          }
        }

        await purchaseReturnRepository.updatePurchaseReturn(
          createdReturn._id,
          companyId,
          workspaceId,
          { journalVoucherId: jv._id }
        );
      }
    }

    // Materialize Credit Note collection document if creditNoteNo is present
    if (creditNoteNo) {
      try {
        const returnForCn = postedJournalVoucherId
          ? { ...(createdReturn.toObject ? createdReturn.toObject() : createdReturn), journalVoucherId: postedJournalVoucherId }
          : createdReturn;
        await syncCreditNoteDocument(returnForCn, creditNoteNo);
      } catch (cnErr) {
        console.warn("Failed to sync CreditNote collection on return creation:", cnErr?.message);
      }
    }
  } catch (jvErr) {
    console.error(
      "Failed to auto-create journal voucher for purchase return:",
      jvErr
    );
  }

  // 8. Post GSTR-2 Debit Note Entry in GstLedger
  try {
    await syncPurchaseReturnGstLedgerEntry({
      workspaceId,
      companyId,
      branchId: resolvedBranchId,
      supplierId,
      supplier,
      returnDoc: createdReturn,
      isIgst,
      replaceExisting: false,
    });
  } catch (gstErr) {
    console.error("Failed to log GSTR-2 entry for purchase return:", gstErr);
  }

  return createdReturn;
};

/**
 * Get paginated list of purchase returns with filters
 */
const getPurchaseReturns = async (
  workspaceId,
  companyId,
  branchId,
  filters = {},
  pagination = {}
) => {
  let query;

  if (filters.direction === "incoming") {
    // Queries intra-company purchase return boxes routed between branches of the active company.
    // Inter-company returns (from other companies) are excluded here because from the recipient supplier's perspective,
    // they are classified under Sales Returns.
    query = {
      workspaceId: new mongoose.Types.ObjectId(workspaceId),
      companyId: new mongoose.Types.ObjectId(companyId),
      isInterCompany: { $ne: true },
      isDeleted: false,
      "shippingDetails.transitStatus": { $in: ["IN_TRANSIT", "RECEIVED"] },
    };

    if (branchId && branchId !== "all") {
      query["shippingDetails.destinationBranchId"] = new mongoose.Types.ObjectId(branchId);
    } else if (companyId) {
      query["shippingDetails.destinationCompanyId"] = new mongoose.Types.ObjectId(companyId);
    }
  } else {
    query = {
      workspaceId: new mongoose.Types.ObjectId(workspaceId),
      companyId: new mongoose.Types.ObjectId(companyId),
      isDeleted: false,
    };

    if (branchId && branchId !== "all") {
      query.branchId = new mongoose.Types.ObjectId(branchId);
    }
  }

  if (filters.supplierId) {
    query.supplierId = new mongoose.Types.ObjectId(filters.supplierId);
  }

  if (filters.returnMotive && filters.returnMotive !== "all") {
    query.returnMotive = filters.returnMotive;
  }

  if (filters.status && filters.status !== "all") {
    query.status = filters.status;
  }

  if (filters.startDate || filters.endDate) {
    const { start, end } = getISTRange(filters.startDate, filters.endDate);
    query.returnDate = {};
    if (filters.startDate) {
      query.returnDate.$gte = start;
    }
    if (filters.endDate) {
      query.returnDate.$lte = end;
    }
  }

  if (filters.search && filters.search.trim()) {
    const safeSearch = escapeRegex(filters.search.trim());
    const searchRegex = { $regex: safeSearch, $options: "i" };
    const matchedSuppliers = await Supplier.find({
      workspaceId: new mongoose.Types.ObjectId(workspaceId),
      businessName: searchRegex,
    })
      .select("_id")
      .lean();
    const matchedSupplierIds = matchedSuppliers.map((s) => s._id);

    query.$or = [
      { returnNo: searchRegex },
      { debitNoteNo: searchRegex },
      { creditNoteNo: searchRegex },
      { reason: searchRegex },
      { "items.productName": searchRegex },
    ];
    if (matchedSupplierIds.length > 0) {
      query.$or.push({ supplierId: { $in: matchedSupplierIds } });
    }
  }

  return purchaseReturnRepository.findPurchaseReturns(query, pagination);
};

/**
 * Get purchase return details by ID
 */
const getPurchaseReturnById = async (returnId, companyId, workspaceId) => {
  const returnDoc = await purchaseReturnRepository.findPurchaseReturnById(
    returnId,
    companyId,
    workspaceId
  );

  if (!returnDoc) {
    throw new ApiError(404, "Purchase return record not found");
  }

  // Enrich any items missing subSupplierName & resolve origin Sale Bill/Branch context
  const pbMap = new Map();
  try {
    const items = returnDoc.items || [];
    const originCompanyId =
      returnDoc.companyId?._id || returnDoc.companyId || companyId;
    const itemsMissingSub = items.filter(
      (i) => !i.subSupplierName && i.productId
    );
    const allPbIds = [
      ...new Set(
        items
          .map((i) => i.purchaseBillId?._id || i.purchaseBillId)
          .filter((id) => id && mongoose.Types.ObjectId.isValid(id))
          .map((id) => String(id))
      ),
    ];
    if (allPbIds.length > 0) {
      const bills = await PurchaseBill.find({ _id: { $in: allPbIds } })
        .populate("supplierId", "businessName name gstNumber")
        .select("companyId supplierId purchaseBillNo supplierInvoiceNo originCompanyId originSaleInvoiceId")
        .lean();
      bills.forEach((b) => pbMap.set(String(b._id), b));
    }

    if (itemsMissingSub.length > 0) {
      let hasEnrichedAny = false;
      await Promise.all(
        itemsMissingSub.map(async (item) => {
          const pb =
            (item.purchaseBillId && pbMap.get(String(item.purchaseBillId))) ||
            (item.purchaseBillNo
              ? {
                  companyId: originCompanyId,
                  supplierId: returnDoc.supplierId,
                  purchaseBillNo: item.purchaseBillNo,
                  supplierInvoiceNo: item.purchaseBillNo,
                }
              : null);
          const subMeta = await resolveSubSupplierFromPurchaseBill({
            workspaceId,
            currentCompanyId: originCompanyId,
            productId: item.productId?._id || item.productId,
            batchNo: item.batchNo,
            purchaseBill: pb,
            mainSupplier: returnDoc.supplierId,
          });
          if (subMeta?.subSupplierName) {
            item.subSupplierId = subMeta.subSupplierId || null;
            item.subSupplierName = subMeta.subSupplierName;
            item.subSupplierGst = subMeta.subSupplierGst || "";
            hasEnrichedAny = true;
          }
        })
      );

      if (hasEnrichedAny && returnDoc._id) {
        await purchaseReturnRepository.updatePurchaseReturn(returnDoc._id, {
          items: returnDoc.items,
        });
      }
    }
  } catch {
    // Non-blocking enrichment
  }

  try {
    const batchIds = [
      ...new Set(
        (returnDoc.items || [])
          .map((i) => i.batchId?._id || i.batchId)
          .filter((id) => id && mongoose.Types.ObjectId.isValid(id))
          .map((id) => String(id))
      ),
    ];
    if (batchIds.length > 0 && typeof Batch?.find === "function") {
      const batchDocs = await Batch.find({ _id: { $in: batchIds } })
        .select("_id batchQty scrapQty expiredQty brokenQty")
        .lean();
      const batchMap = new Map((batchDocs || []).map((b) => [String(b._id), b]));
      for (const item of returnDoc.items || []) {
        const b = batchMap.get(String(item.batchId?._id || item.batchId));
        if (!b) continue;
        const bin = item.sourceBin || "SELLABLE";
        const shelf = Math.max(0, Number(b.batchQty || 0));
        if (bin === "SCRAP_BROKEN") {
          item.currentAvailableStock = Math.max(Number(b.brokenQty || 0), Number(b.scrapQty || 0)) || shelf;
        } else if (bin === "SCRAP_EXPIRED") {
          item.currentAvailableStock = Math.max(Number(b.expiredQty || 0), Number(b.scrapQty || 0)) || shelf;
        } else if (bin === "SCRAP_FRESH") {
          item.currentAvailableStock = Number(b.scrapQty || 0) || shelf;
        } else {
          item.currentAvailableStock = shelf || Number(b.scrapQty || 0);
        }
      }
    }
  } catch {
    // Non-blocking stock enrichment
  }

  try {
    const originCompanyId =
      returnDoc.companyId?._id || returnDoc.companyId || companyId;
    returnDoc.originSaleContext = await resolveOriginSaleContext({
      workspaceId,
      originCompanyId,
      returnDoc,
      preloadedPbMap: pbMap,
    });
  } catch {
    returnDoc.originSaleContext = null;
  }

  return returnDoc;
};

/**
 * Update an existing Purchase Return (blocked after approval, cancellation, ingestion/quarantine, or settlement)
 */
const updatePurchaseReturn = async (
  returnId,
  companyId,
  workspaceId,
  userId,
  payload = {}
) => {
  const isObjectId = mongoose.Types.ObjectId.isValid(returnId);
  const existing = await PurchaseReturn.findOne({
    isDeleted: false,
    ...(isObjectId
      ? { _id: new mongoose.Types.ObjectId(returnId) }
      : { $or: [{ returnNo: returnId }, { debitNoteNo: returnId }, { creditNoteNo: returnId }] }),
  });

  if (!existing) {
    throw new ApiError(404, "Purchase return record not found");
  }

  if (
    String(existing.workspaceId) !== String(workspaceId) ||
    String(existing.companyId) !== String(companyId)
  ) {
    throw new ApiError(403, "Only the issuing company can edit this purchase return");
  }

  if (existing.isApproved || existing.approvedAt) {
    throw new ApiError(
      400,
      "Cannot edit this purchase return because it has already been approved"
    );
  }

  if (existing.status === PURCHASE_RETURN_STATUS.CANCELLED) {
    throw new ApiError(400, "Cannot edit a cancelled purchase return");
  }

  if (existing.ingestionDetails?.ingestedToStore || existing.scrapDetails?.quarantined) {
    throw new ApiError(
      400,
      "Cannot edit a purchase return after stock has been ingested or quarantined"
    );
  }

  if (
    existing.adjustedPurchaseBillId ||
    existing.settlementStatus === SETTLEMENT_STATUS.ADJUSTED_IN_BILL
  ) {
    throw new ApiError(
      400,
      "Cannot edit a purchase return already adjusted against a purchase bill"
    );
  }

  const cnLookupConditions = [{ sourceReturnId: existing._id }];
  if (existing.creditNoteNo) {
    cnLookupConditions.push({ creditNoteNo: existing.creditNoteNo });
  }
  const linkedCreditNote = await CreditNote.findOne({
    workspaceId: existing.workspaceId,
    $or: cnLookupConditions,
  })
    .select("isApproved status redeemedAmount")
    .lean();

  if (
    linkedCreditNote &&
    (linkedCreditNote.isApproved ||
      linkedCreditNote.status === CREDIT_NOTE_STATUS.APPROVED ||
      Number(linkedCreditNote.redeemedAmount || 0) > 0)
  ) {
    throw new ApiError(
      400,
      "Cannot edit this purchase return because its Credit Note has already been approved or redeemed"
    );
  }

  const { items, returnDate, returnMotive, reason, remarks } = payload;
  if (!items || !Array.isArray(items) || items.length === 0) {
    throw new ApiError(400, "Purchase return must contain at least one item");
  }

  const [supplier, company] = await Promise.all([
    existing.supplierId
      ? Supplier.findOne({ _id: existing.supplierId, workspaceId: existing.workspaceId }).lean()
      : Promise.resolve(null),
    Company.findOne({ _id: existing.companyId, workspaceId: existing.workspaceId }).lean(),
  ]);

  const companyGstin = (company?.gstin || "").trim().toUpperCase();
  const supplierGstin = (supplier?.gstNumber || "").trim().toUpperCase();
  const isIgst =
    !existing.isInterBranch &&
    Boolean(companyGstin && supplierGstin && companyGstin.substring(0, 2) !== supplierGstin.substring(0, 2));

  const {
    processedItems,
    gstSlabs,
    taxableSubtotal,
    totalGst,
    roundOff,
    grandTotal,
  } = computePurchaseReturnTotalsAndItems(items, { isIgst });

  const resolvedReturnMotive = returnMotive || derivePurchaseReturnMotive(processedItems, existing.returnMotive);
  const nextReturnDate = returnDate ? new Date(returnDate) : existing.returnDate;

  let period = await financialPeriodRepository.findPeriodByDate(
    existing.companyId,
    existing.workspaceId,
    nextReturnDate
  );
  if (!period) {
    const periods = await financialPeriodRepository.getPeriods(
      existing.workspaceId,
      existing.companyId,
      { isCurrent: true, all: true }
    );
    period = periods.periods && periods.periods[0];
  }

  const buildBinMap = (list) => {
    const map = new Map();
    for (const it of list || []) {
      const pid = String(it.productId?._id || it.productId || "");
      const bid = String(it.batchId?._id || it.batchId || "");
      const bin = String(it.sourceBin || "SELLABLE");
      const key = `${pid}::${bid}::${bin}`;
      const prev = map.get(key);
      if (prev) {
        prev.qty += Number(it.returnQty || 0);
      } else {
        map.set(key, {
          productId: it.productId?._id || it.productId,
          batchId: it.batchId?._id || it.batchId,
          batchNo: it.batchNo || "",
          sourceBin: bin,
          qty: Number(it.returnQty || 0),
        });
      }
    }
    return map;
  };

  const oldMap = buildBinMap(existing.items);
  const newMap = buildBinMap(processedItems);
  const allKeys = new Set([...oldMap.keys(), ...newMap.keys()]);

  const session = await mongoose.startSession();
  session.startTransaction();
  let updatedReturn = null;

  try {
    for (const key of allKeys) {
      const oldEntry = oldMap.get(key);
      const newEntry = newMap.get(key);
      const delta = (newEntry?.qty || 0) - (oldEntry?.qty || 0);
      if (delta !== 0) {
        await applyBatchAndFacilityStockDelta({
          workspaceId: existing.workspaceId,
          branchId: existing.branchId,
          item: newEntry || oldEntry,
          qtyDelta: delta,
          session,
        });
      }
    }

    updatedReturn = await purchaseReturnRepository.updatePurchaseReturn(
      existing._id,
      existing.companyId,
      existing.workspaceId,
      {
        returnDate: nextReturnDate,
        returnMotive: resolvedReturnMotive,
        items: processedItems,
        gstSlabs,
        taxableSubtotal,
        totalGst,
        roundOff,
        grandTotal,
        reason: reason !== undefined ? reason : existing.reason,
        remarks: remarks !== undefined ? remarks : existing.remarks,
        financialPeriodId: period ? period._id : existing.financialPeriodId,
      },
      session
    );

    await session.commitTransaction();
  } catch (txErr) {
    await session.abortTransaction();
    throw txErr;
  } finally {
    session.endSession();
  }

  // Sync unapproved Credit Note if present
  if (updatedReturn?.creditNoteNo) {
    try {
      const updatedPlain = updatedReturn.toObject ? updatedReturn.toObject() : updatedReturn;
      await syncCreditNoteDocument(
        {
          ...updatedPlain,
          supplierId: supplier || updatedPlain.supplierId,
        },
        updatedReturn.creditNoteNo
      );
    } catch (cnErr) {
      console.warn("Failed to sync CreditNote collection on return update:", cnErr?.message);
    }
  }

  // Sync GSTR-2 ledger entry
  try {
    await syncPurchaseReturnGstLedgerEntry({
      workspaceId: existing.workspaceId,
      companyId: existing.companyId,
      branchId: existing.branchId,
      supplierId: existing.supplierId,
      supplier,
      returnDoc: updatedReturn,
      isIgst,
      replaceExisting: true,
    });
  } catch (gstErr) {
    console.error("Failed to update GSTR-2 entry on purchase return update:", gstErr);
  }

  return getPurchaseReturnById(updatedReturn._id, companyId, workspaceId);
};

/**
 * Cancel a Purchase Return and restock items
 */
const cancelPurchaseReturn = async (
  returnId,
  companyId,
  workspaceId,
  userId,
  reason = ""
) => {
  const returnDoc = await purchaseReturnRepository.findPurchaseReturnById(
    returnId,
    companyId,
    workspaceId
  );

  if (!returnDoc) {
    throw new ApiError(404, "Purchase return record not found");
  }

  if (returnDoc.status === PURCHASE_RETURN_STATUS.CANCELLED) {
    throw new ApiError(400, "Purchase return is already cancelled");
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    // Restock items back to original bin
    for (const item of returnDoc.items || []) {
      await applyBatchAndFacilityStockDelta({
        workspaceId,
        branchId: returnDoc.branchId,
        item,
        qtyDelta: -Number(item.returnQty || 0),
        session,
      });
    }

    // Reverse linked Journal Voucher if present
    if (returnDoc.journalVoucherId) {
      try {
        await journalCancellationService.cancelJournalVoucher(
          returnDoc.journalVoucherId,
          companyId,
          workspaceId,
          userId,
          { session }
        );
      } catch (jvCancelErr) {
        if (!String(jvCancelErr?.message || "").includes("already cancelled")) {
          throw jvCancelErr;
        }
      }
    }

    // Mark return cancelled
    await purchaseReturnRepository.updatePurchaseReturn(
      returnId,
      companyId,
      workspaceId,
      {
        status: PURCHASE_RETURN_STATUS.CANCELLED,
        remarks: reason
          ? `${returnDoc.remarks || ""} | Cancelled: ${reason}`
          : returnDoc.remarks,
      },
      session
    );

    await session.commitTransaction();
  } catch (err) {
    await session.abortTransaction();
    throw err;
  } finally {
    session.endSession();
  }

  // Delete GSTR-2 entry
  try {
    await gstLedgerRepository.deleteGstLedgerEntriesByVoucherId(returnId);
  } catch (gstErr) {
    console.error("Failed to delete GSTR-2 entry on return cancellation:", gstErr);
  }

  return { message: "Purchase return cancelled and stock restored successfully" };
};

/**
 * Dispatch / Ship Purchase Return Box to Destination Hub, Other Company Branch, or Direct to Supplier
 */
const dispatchReturnBox = async (
  returnId,
  companyId,
  workspaceId,
  userId,
  dispatchData = {}
) => {
  const {
    destinationType = "COMPANY_BRANCH",
    destinationCompanyId,
    destinationBranchId,
    destinationSupplierId,
    courierName = "",
    trackingNo = "",
    boxCount = 1,
    packageNotes = "",
    creditNoteNo: customCreditNoteNo,
  } = dispatchData;

  const isSupplierDispatch = destinationType === "SUPPLIER";

  if (!isSupplierDispatch && !destinationBranchId) {
    throw new ApiError(400, "Destination branch is required for consignment shipping");
  }

  const returnDoc = await purchaseReturnRepository.findPurchaseReturnById(
    returnId,
    companyId,
    workspaceId
  );

  if (!returnDoc) {
    throw new ApiError(404, "Purchase return record not found");
  }

  let resolvedSupplierId = null;
  if (isSupplierDispatch) {
    resolvedSupplierId =
      destinationSupplierId ||
      returnDoc.supplierId?._id ||
      returnDoc.supplierId ||
      null;
    if (!resolvedSupplierId) {
      throw new ApiError(400, "Target supplier is required for direct supplier dispatch");
    }
  }

  // Generate or assign Credit Note for the supplier upon consignment dispatch
  let creditNoteNoToSet = returnDoc.creditNoteNo;
  let creditNoteDateToSet = returnDoc.creditNoteDate;

  // Check if existing creditNoteNoToSet is missing OR taken by another credit note document
  let needsNewNumber = !creditNoteNoToSet;
  if (creditNoteNoToSet && (!customCreditNoteNo || !String(customCreditNoteNo).trim())) {
    const existingConflict = await CreditNote.findOne({
      workspaceId: returnDoc.workspaceId?._id || returnDoc.workspaceId,
      creditNoteNo: creditNoteNoToSet,
      sourceReturnId: { $ne: returnDoc._id },
    }).select("_id").lean();
    if (existingConflict) {
      needsNewNumber = true;
    }
  }

  if (customCreditNoteNo && String(customCreditNoteNo).trim()) {
    creditNoteNoToSet = String(customCreditNoteNo).trim();
    if (!creditNoteDateToSet) creditNoteDateToSet = new Date();
  } else if (needsNewNumber) {
    let branchCode = "BR01";
    const originBranchId = returnDoc.branchId?._id || returnDoc.branchId;
    if (originBranchId) {
      const bDoc = await Branch.findById(originBranchId).select("branchCode").lean();
      if (bDoc?.branchCode) branchCode = bDoc.branchCode;
    }
    creditNoteNoToSet = await purchaseReturnRepository.generateNextCreditNoteNo(
      companyId,
      workspaceId,
      branchCode
    );
    creditNoteDateToSet = new Date();
  }

  const originCompId = returnDoc.companyId?._id || returnDoc.companyId;
  const existingDestCompId =
    returnDoc.shippingDetails?.destinationCompanyId?._id ||
    returnDoc.shippingDetails?.destinationCompanyId ||
    null;

  let resolvedDestCompanyId =
    destinationCompanyId && mongoose.Types.ObjectId.isValid(destinationCompanyId)
      ? destinationCompanyId
      : existingDestCompId &&
        (!isSupplierDispatch ||
          (returnDoc.isInterCompany && String(existingDestCompId) !== String(originCompId)))
      ? existingDestCompId
      : null;
  let resolvedDestBranchId =
    destinationBranchId && mongoose.Types.ObjectId.isValid(destinationBranchId)
      ? destinationBranchId
      : isSupplierDispatch
      ? (resolvedDestCompanyId
          ? returnDoc.shippingDetails?.destinationBranchId?._id ||
            returnDoc.shippingDetails?.destinationBranchId ||
            null
          : null)
      : destinationBranchId;

  // Always resolve originSaleContext for inter-company returns so branch selection stays restricted
  // to the Sale Bill's origin branch(es) and preserves counterparty routing even in SUPPLIER mode
  if (!resolvedDestCompanyId || String(resolvedDestCompanyId) !== String(originCompId)) {
    let originCtx = null;
    try {
      originCtx = await resolveOriginSaleContext({
        workspaceId,
        originCompanyId: originCompId,
        returnDoc,
      });
    } catch {
      // non-blocking
    }
    if (originCtx?.isInterCompanyPartner && originCtx.destinationCompanyId) {
      if (!resolvedDestCompanyId) {
        resolvedDestCompanyId = originCtx.destinationCompanyId;
      }
      const allowedSaleBranchIds = (originCtx.branches || []).map((b) => String(b.branchId));
      if (
        allowedSaleBranchIds.length > 0 &&
        String(resolvedDestCompanyId) === String(originCtx.destinationCompanyId)
      ) {
        if (!resolvedDestBranchId) {
          resolvedDestBranchId = originCtx.primaryBranchId || null;
        } else if (!allowedSaleBranchIds.includes(String(resolvedDestBranchId))) {
          throw new ApiError(
            400,
            "Destination branch must match the Sale Bill origin branch"
          );
        }
      } else if (!resolvedDestBranchId) {
        resolvedDestBranchId = originCtx.primaryBranchId || null;
      }
    }
  }

  // Fallback to default branch ONLY if resolvedDestCompanyId belongs to another company and branch still missing
  if (
    resolvedDestCompanyId &&
    String(resolvedDestCompanyId) !== String(originCompId) &&
    !resolvedDestBranchId
  ) {
    try {
      const destBranches = await Branch.find({
        companyId: new mongoose.Types.ObjectId(resolvedDestCompanyId),
        isDeleted: false,
      })
        .select("_id isDefault")
        .lean();
      const chosen = destBranches.find((b) => b.isDefault) || destBranches[0] || null;
      if (chosen?._id) resolvedDestBranchId = chosen._id;
    } catch {
      // non-blocking
    }
  }

  const isDestDifferentCompany =
    resolvedDestCompanyId &&
    String(resolvedDestCompanyId) !== String(originCompId);

  const shippingUpdate = {
    creditNoteNo: creditNoteNoToSet,
    creditNoteDate: creditNoteDateToSet,
    ...(isDestDifferentCompany || returnDoc.isInterCompany ? { isInterCompany: true } : {}),
    "shippingDetails.destinationType": isSupplierDispatch ? "SUPPLIER" : "COMPANY_BRANCH",
    "shippingDetails.destinationCompanyId":
      resolvedDestCompanyId && mongoose.Types.ObjectId.isValid(resolvedDestCompanyId)
        ? new mongoose.Types.ObjectId(resolvedDestCompanyId)
        : null,
    "shippingDetails.destinationBranchId":
      resolvedDestBranchId && mongoose.Types.ObjectId.isValid(resolvedDestBranchId)
        ? new mongoose.Types.ObjectId(resolvedDestBranchId)
        : null,
    "shippingDetails.destinationSupplierId": isSupplierDispatch
      ? new mongoose.Types.ObjectId(resolvedSupplierId)
      : null,
    "shippingDetails.courierName": String(courierName || "").trim(),
    "shippingDetails.trackingNo": String(trackingNo || "").trim(),
    "shippingDetails.boxCount": Number(boxCount) || 1,
    "shippingDetails.packageNotes": packageNotes || "",
    "shippingDetails.transitStatus": "IN_TRANSIT",
    "shippingDetails.dispatchedAt": new Date(),
    "shippingDetails.dispatchedBy": new mongoose.Types.ObjectId(userId),
  };

  const updated = await PurchaseReturn.findOneAndUpdate(
    {
      _id: returnDoc._id,
      workspaceId: new mongoose.Types.ObjectId(workspaceId),
    },
    { $set: shippingUpdate },
    { new: true }
  )
    .populate("companyId", "name legalName")
    .populate("shippingDetails.destinationCompanyId", "name legalName")
    .populate("shippingDetails.destinationBranchId", "name branchCode address phone")
    .populate("shippingDetails.destinationSupplierId", "businessName name gstNumber mobile phone address")
    .populate("supplierId", "businessName name gstNumber mobile phone address")
    .lean();

  // Materialize or sync with CreditNote collection so it appears on /sales/credit-notes
  try {
    await syncCreditNoteDocument(updated, creditNoteNoToSet);
  } catch (cnSyncErr) {
    console.error("Failed to sync CreditNote document on dispatch:", cnSyncErr);
  }

  return updated;
};

export const buildPurchaseReturnJournalLines = ({
  supplierAccountId,
  stockAccount,
  cogsAccount = null,
  taxAccount = null,
  grandTotal,
  taxableSubtotal,
  totalGst = 0,
  bookCost = 0,
  supplierNarration,
  returnNarration,
  gstNarration,
  varianceNarration,
}) => {
  const round2 = inventoryAccountingService.round2;
  const debitTotal = round2(grandTotal);
  const supplierTaxable = round2(taxableSubtotal);
  const resolvedBookCost = Number(bookCost || 0) > 0 ? round2(bookCost) : supplierTaxable;
  const hasSeparateVarianceAcc =
    cogsAccount &&
    String(cogsAccount._id) !== String(stockAccount._id) &&
    Number(bookCost || 0) > 0;
  const variance = hasSeparateVarianceAcc
    ? round2(resolvedBookCost - supplierTaxable)
    : 0;
  const inventoryCredit =
    Math.abs(variance) > 0.01 ? resolvedBookCost : supplierTaxable;

  const lines = [
    {
      accountId: supplierAccountId.toString(),
      debit: debitTotal,
      credit: 0,
      narration: supplierNarration,
    },
    {
      accountId: stockAccount._id.toString(),
      debit: 0,
      credit: inventoryCredit,
      narration: returnNarration,
    },
  ];

  if (Math.abs(variance) > 0.01) {
    lines.push({
      accountId: cogsAccount._id.toString(),
      debit: variance > 0 ? variance : 0,
      credit: variance < 0 ? Math.abs(variance) : 0,
      narration: varianceNarration || returnNarration,
    });
  }

  if (taxAccount && Number(totalGst) > 0) {
    lines.push({
      accountId: taxAccount._id.toString(),
      debit: 0,
      credit: round2(totalGst),
      narration: gstNarration,
    });
  }

  const totDebit = round2(lines.reduce((acc, l) => acc + Number(l.debit || 0), 0));
  const totCredit = round2(lines.reduce((acc, l) => acc + Number(l.credit || 0), 0));
  if (Math.abs(totDebit - totCredit) > 0.0001) {
    lines[1].credit = round2(lines[1].credit + (totDebit - totCredit));
  }

  return lines;
};

/**
 * Ensure Medicine Stock (Asset), COGS (Expense), and Tax/GST accounts exist
 */
export const ensurePurchaseAccounts = async (
  workspaceId,
  companyId,
  userId = null,
  options = {}
) => {
  return inventoryAccountingService.resolveInventoryAccounts(
    workspaceId,
    companyId,
    userId,
    options
  );
};

/**
 * Synchronize or create Journal Voucher and General Ledger entries for a Purchase Return on Dispatch/Confirmation
 */
export const syncPurchaseReturnLedger = async (
  returnDoc,
  creditNoteNo = null,
  userId = null
) => {
  if (!returnDoc) return null;
  const workspaceId = returnDoc.workspaceId?._id || returnDoc.workspaceId;
  const companyId = returnDoc.companyId?._id || returnDoc.companyId;
  const resolvedUserId = userId?._id || userId || returnDoc.createdBy?._id || returnDoc.createdBy || null;
  const rawSupplierId = returnDoc.supplierId?._id || returnDoc.supplierId || returnDoc.shippingDetails?.destinationSupplierId?._id || returnDoc.shippingDetails?.destinationSupplierId;
  const hasSupplier = Boolean(rawSupplierId);
  const isInterBranch = Boolean(returnDoc.isInterBranch && !hasSupplier);
  if (isInterBranch) return null;

  const grandTotal = returnDoc.grandTotal || 0;
  const taxableSubtotal = returnDoc.taxableSubtotal || 0;
  const totalGst = returnDoc.totalGst || 0;
  const debitNoteNo = returnDoc.debitNoteNo || returnDoc.returnNo;
  const activeCreditNoteNo = creditNoteNo || returnDoc.creditNoteNo || debitNoteNo;

  // 1. If a Journal Voucher already exists, verify its ledger entries
  if (returnDoc.journalVoucherId) {
    try {
      const existingLedgerCount = await Ledger.countDocuments({ voucherId: returnDoc.journalVoucherId });
      const updatedNarration = `Purchase Return Credit Note: ${activeCreditNoteNo} (DN: ${debitNoteNo})`;
      await JournalVoucher.findByIdAndUpdate(returnDoc.journalVoucherId, {
        $set: {
          referenceNumber: activeCreditNoteNo,
          narration: updatedNarration,
          status: VOUCHER_STATUS.POSTED,
        },
      });

      if (existingLedgerCount > 0) {
        await Ledger.updateMany(
          { voucherId: returnDoc.journalVoucherId },
          {
            $set: {
              narration: updatedNarration,
            },
          }
        );
        return returnDoc.journalVoucherId;
      } else {
        // Journal Voucher was in draft or had no ledger entries; post it now!
        await journalPostingService.postJournalVoucher(
          returnDoc.journalVoucherId,
          companyId,
          workspaceId,
          resolvedUserId
        );
        return returnDoc.journalVoucherId;
      }
    } catch (err) {
      console.warn("Failed to update/post existing JV for purchase return, proceeding to recreate:", err?.message);
    }
  }

  // 2. If no Journal Voucher exists yet, create and post one now
  try {
    let supplier = null;
    if (rawSupplierId) {
      supplier = await Supplier.findById(rawSupplierId);
    }

    if (!supplier) return null;

    const supplierAccountId = await ensureSupplierLedgerAccount(
      supplier,
      companyId,
      workspaceId,
      resolvedUserId
    );

    const { inventoryAccount, cogsAccount, taxAccount } = await ensurePurchaseAccounts(
      workspaceId,
      companyId,
      resolvedUserId
    );
    const stockAccount = inventoryAccount || cogsAccount;

    if (supplierAccountId && stockAccount) {
      const narrationText = `Debit Note #${debitNoteNo} / Credit Note #${activeCreditNoteNo} to ${supplier.businessName || supplier.name || "Supplier"}`;
      const branchIdForCost = returnDoc.branchId?._id || returnDoc.branchId || null;
      const { totalCost: bookCost } = await inventoryAccountingService.computeSaleItemsCogs(
        (returnDoc.items || []).map((i) => ({
          productId: i.productId,
          batchId: i.batchId,
          batchNo: i.batchNo,
          qty: Number(i.returnQty || i.qty || 0),
          freeQty: 0,
          rate: Number(i.rate || 0),
        })),
        branchIdForCost,
        workspaceId
      );

      const lines = buildPurchaseReturnJournalLines({
        supplierAccountId,
        stockAccount,
        cogsAccount,
        taxAccount,
        grandTotal,
        taxableSubtotal,
        totalGst,
        bookCost,
        supplierNarration: narrationText,
        returnNarration: `Purchase Return Medicine Stock reversal for CN #${activeCreditNoteNo} (DN #${debitNoteNo})`,
        gstNarration: `ITC Reversal for CN #${activeCreditNoteNo} (DN #${debitNoteNo})`,
        varianceNarration: `Purchase Return cost variance for CN #${activeCreditNoteNo} (DN #${debitNoteNo})`,
      });

      const jv = await journalVoucherService.createJournalVoucher(
        workspaceId,
        companyId,
        resolvedUserId,
        {
          lines,
          voucherDate: returnDoc.creditNoteDate || returnDoc.returnDate || new Date(),
          voucherType: VOUCHER_TYPE.PURCHASE_RETURN,
          referenceNumber: activeCreditNoteNo,
          narration: `Purchase Return Credit Note: ${activeCreditNoteNo} (DN: ${debitNoteNo})`,
          status: VOUCHER_STATUS.POSTED,
        }
      );

      if (jv && jv._id) {
        if (jv.status !== VOUCHER_STATUS.POSTED) {
          try {
            await journalPostingService.postJournalVoucher(
              jv._id,
              companyId,
              workspaceId,
              resolvedUserId
            );
          } catch (postErr) {
            console.warn("Failed to post JV immediately upon purchase return dispatch:", postErr?.message);
          }
        }

        await PurchaseReturn.findByIdAndUpdate(returnDoc._id, {
          $set: {
            journalVoucherId: jv._id,
            creditNoteNo: activeCreditNoteNo,
          },
        });
        return jv._id;
      }
    }
  } catch (jvErr) {
    console.error("Failed to post journal voucher on dispatch for purchase return:", jvErr);
  }

  return null;
};

/**
 * Synchronize or create Journal Voucher and General Ledger entries for an incoming Inter-Company Return
 * from the destination (seller) company's perspective (Customer Sales Return Credit Note).
 */
export const syncInterCompanyDestinationLedger = async (returnDoc, userId = null) => {
  if (!returnDoc) return null;
  const fallbackWorkspaceId = returnDoc.workspaceId?._id || returnDoc.workspaceId;
  const destCompanyId =
    returnDoc.shippingDetails?.destinationCompanyId?._id ||
    returnDoc.shippingDetails?.destinationCompanyId;
  const originCompanyId = returnDoc.companyId?._id || returnDoc.companyId;

  if (!destCompanyId || !originCompanyId || String(destCompanyId) === String(originCompanyId)) {
    return null;
  }

  let workspaceId = fallbackWorkspaceId;
  try {
    const destCompany = await Company.findById(destCompanyId).select("workspaceId").lean();
    if (destCompany?.workspaceId) {
      workspaceId = destCompany.workspaceId;
    }
  } catch {
    // non-blocking
  }

  const grandTotal = returnDoc.grandTotal || 0;
  const taxableSubtotal = returnDoc.taxableSubtotal || 0;
  const totalGst = returnDoc.totalGst || 0;
  const refDocNo = returnDoc.creditNoteNo || returnDoc.debitNoteNo || returnDoc.returnNo;
  const destVoucherType = VOUCHER_TYPE.SALES_RETURN || "CREDIT_NOTE";

  // Idempotency guard: if a destination JV already exists, ensure it is posted and return early
  const existingDestJvId = returnDoc.destinationJournalVoucherId?._id || returnDoc.destinationJournalVoucherId;
  if (existingDestJvId) {
    try {
      const existingLedgerCount = await Ledger.countDocuments({ voucherId: existingDestJvId });
      if (existingLedgerCount > 0) {
        return existingDestJvId;
      }
      await journalPostingService.postJournalVoucher(
        existingDestJvId,
        destCompanyId,
        workspaceId,
        userId || returnDoc.createdBy
      );
      return existingDestJvId;
    } catch (err) {
      console.warn("Failed to verify existing destination JV for inter-company return:", err?.message);
    }
  }

  try {
    const existingDestJv = await JournalVoucher.findOne({
      workspaceId,
      companyId: destCompanyId,
      voucherType: destVoucherType,
      referenceNumber: refDocNo,
      status: { $ne: VOUCHER_STATUS.CANCELLED },
    })
      .select("_id")
      .lean();

    if (existingDestJv?._id) {
      const ledgerCount = await Ledger.countDocuments({ voucherId: existingDestJv._id });
      if (ledgerCount === 0) {
        await journalPostingService.postJournalVoucher(
          existingDestJv._id,
          destCompanyId,
          workspaceId,
          userId || returnDoc.createdBy
        );
      }
      await PurchaseReturn.findByIdAndUpdate(returnDoc._id, {
        $set: { destinationJournalVoucherId: existingDestJv._id },
      });
      return existingDestJv._id;
    }
  } catch (lookupErr) {
    console.warn("Failed to check existing destination JV:", lookupErr?.message);
  }

  try {
    const AccountGroup = mongoose.model("AccountGroup");

    // 1. Resolve Origin Company (Buyer that returned the goods)
    const originCompany = await Company.findById(originCompanyId)
      .select("name legalName gstin gstNumber code address")
      .lean();

    // 2. Resolve or create Customer in Destination Company
    const originGst = (originCompany?.gstin || originCompany?.gstNumber || "").trim().toUpperCase();
    const originName = (originCompany?.name || originCompany?.legalName || "").trim();

    let customer = null;
    if (originGst || originName) {
      customer = await Customer.findOne({
        workspaceId,
        companyId: destCompanyId,
        isDeleted: false,
        $or: [
          ...(originGst ? [{ gstNumber: originGst }] : []),
          ...(originName ? [{ name: { $regex: new RegExp(`^${escapeRegex(originName)}$`, "i") } }] : []),
        ],
      });
    }

    if (!customer && originName) {
      const hasValidOriginGst =
        originGst.length >= 15 &&
        /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(originGst);
      customer = await Customer.create({
        workspaceId,
        companyId: destCompanyId,
        name: originName,
        customerType: hasValidOriginGst ? "B2B" : "B2C",
        customerCategory: "wholesale",
        gstNumber: hasValidOriginGst ? originGst : null,
        status: "active",
      });
    }

    // 3. Resolve Customer Ledger Account in Destination Company
    let customerAccountId = customer?.ledgerAccountId || null;
    if (!customerAccountId && customer) {
      const { ensureCustomerDebtorsGroup } = await import(
        "../../../parties/customers/services/customerAdvance.service.js"
      );
      const targetDebtorsGroup = await ensureCustomerDebtorsGroup(
        workspaceId,
        destCompanyId,
        customer.customerType || "B2B",
        null,
        null
      );

      const acc = await Account.create({
        workspaceId,
        companyId: destCompanyId,
        accountName: customer.name || originName,
        accountCode: `CUST-${(customer.customerCode || originCompany?.code || "IC").slice(0, 10)}`,
        accountGroupId: targetDebtorsGroup._id,
        accountNature: "ASSET",
        accountCategory: "CUSTOMER",
        status: "active",
      });
      await accountBalanceRepository.ensureInitialAccountBalances([acc]);
      customerAccountId = acc._id;
      customer.ledgerAccountId = acc._id;
      await customer.save();
    }

    // 4. Resolve Sales Return Revenue Account & Tax Account in Destination Company
    let revenueAccount =
      (await Account.findOne({
        workspaceId,
        companyId: destCompanyId,
        accountCode: "SALES-RETURNS",
      })) ||
      (await Account.findOne({
        workspaceId,
        companyId: destCompanyId,
        accountCode: "SALES-ACCOUNT",
      })) ||
      (await Account.findOne({
        workspaceId,
        companyId: destCompanyId,
        accountCategory: "SALES",
      }));

    if (!revenueAccount) {
      let salesGroup =
        (await AccountGroup.findOne({
          workspaceId,
          companyId: destCompanyId,
          groupCode: "SALES_ACCOUNTS",
        })) ||
        (await AccountGroup.findOne({
          workspaceId,
          companyId: destCompanyId,
          groupName: /Sales/i,
        }));

      if (!salesGroup) {
        salesGroup = await AccountGroup.create({
          workspaceId,
          companyId: destCompanyId,
          groupName: "Sales Accounts",
          groupCode: "SALES_ACCOUNTS",
          nature: "INCOME",
          isSystemGroup: true,
        });
      }

      revenueAccount = await Account.create({
        workspaceId,
        companyId: destCompanyId,
        accountName: "Sales Return Account",
        accountCode: "SALES-RETURNS",
        accountGroupId: salesGroup._id,
        accountNature: "INCOME",
        accountCategory: "SALES",
        status: "active",
      });
      await accountBalanceRepository.ensureInitialAccountBalances([revenueAccount]);
    }

    let taxAccount =
      (await Account.findOne({
        workspaceId,
        companyId: destCompanyId,
        accountCode: "TAX-PAYABLE",
      })) ||
      (await Account.findOne({
        workspaceId,
        companyId: destCompanyId,
        accountCategory: "GST",
      }));

    if (customerAccountId && revenueAccount) {
      const lines = [
        {
          accountId: customerAccountId.toString(),
          debit: 0,
          credit: grandTotal,
          narration: `Sales Return Credit Note #${refDocNo} from ${originName}`,
        },
        {
          accountId: revenueAccount._id.toString(),
          debit: taxableSubtotal,
          credit: 0,
          narration: `Revenue deduction on return #${refDocNo}`,
        },
      ];

      if (taxAccount && totalGst > 0) {
        lines.push({
          accountId: taxAccount._id.toString(),
          debit: totalGst,
          credit: 0,
          narration: `Output GST Reversal for #${refDocNo}`,
        });
      }

      const totDebit = lines.reduce((acc, l) => acc + l.debit, 0);
      const totCredit = lines.reduce((acc, l) => acc + l.credit, 0);
      if (Math.abs(totDebit - totCredit) > 0.0001) {
        lines[1].debit += totCredit - totDebit;
      }

      const jv = await journalVoucherService.createJournalVoucher(
        workspaceId,
        destCompanyId,
        userId || returnDoc.createdBy,
        {
          lines,
          voucherDate: returnDoc.creditNoteDate || returnDoc.returnDate || new Date(),
          voucherType: destVoucherType,
          referenceNumber: refDocNo,
          narration: `Inter-Company Sales Return Credit Note #${refDocNo} from ${originName}`,
          status: VOUCHER_STATUS.POSTED,
        }
      );

      if (jv && jv._id && jv.status !== VOUCHER_STATUS.POSTED) {
        try {
          await journalPostingService.postJournalVoucher(
            jv._id,
            destCompanyId,
            workspaceId,
            userId || returnDoc.createdBy
          );
        } catch {
          // non-blocking
        }

        await PurchaseReturn.findByIdAndUpdate(returnDoc._id, {
          $set: { destinationJournalVoucherId: jv._id },
        });
      }

      // Post destination company Medicine Stock restock (DR INVENTORY-STOCK / CR COGS)
      if (Array.isArray(returnDoc.items) && returnDoc.items.length > 0) {
        const destBranchId = returnDoc.shippingDetails?.destinationBranchId || returnDoc.branchId || null;
        const { totalCost: destRestockCost } = await inventoryAccountingService.computeSaleItemsCogs(
          returnDoc.items.map((i) => ({
            productId: i.productId,
            batchId: i.batchId,
            batchNo: i.batchNo,
            qty: Number(i.returnQty || i.qty || 0),
            freeQty: 0,
            costPrice: Number(i.costPrice || i.unitCost || 0),
            rate: Number(i.rate || 0),
          })),
          destBranchId,
          workspaceId
        );
        if (destRestockCost > 0) {
          await inventoryAccountingService.postInventoryCostVoucher({
            voucherDate: returnDoc.creditNoteDate || returnDoc.returnDate || new Date(),
            referenceNumber: refDocNo,
            narration: `Inter-Company Stock Restock for Return #${refDocNo} from ${originName}`,
            totalCost: destRestockCost,
            workspaceId,
            companyId: destCompanyId,
            userId: userId || returnDoc.createdBy,
            isReversal: true,
          });
        }
      }

      if (jv?._id) {
        return jv._id;
      }
    }
  } catch (jvErr) {
    console.warn("Failed to post destination company JV for inter-company sales return:", jvErr?.message);
  }
};

/**
 * Materialize scrap inventory batches in destination branch upon receiving a return consignment box.
 * Idempotent: checks and marks shippingDetails.inventoryMaterialized to prevent duplicate stock creation.
 */
export const materializeConsignmentBatches = async (returnDoc, session = null) => {
  if (!returnDoc) return;
  const destBranchId = returnDoc.shippingDetails?.destinationBranchId;
  if (!destBranchId) return;
  if (!returnDoc.items || returnDoc.items.length === 0) return;

  // Atomically claim materialization if session is not already managing it
  if (!session) {
    const claimed = await PurchaseReturn.findOneAndUpdate(
      {
        _id: returnDoc._id,
        "shippingDetails.inventoryMaterialized": { $ne: true },
      },
      {
        $set: { "shippingDetails.inventoryMaterialized": true },
      }
    );
    if (!claimed) {
      return; // Already materialized by another process
    }
  }

  let workspaceId = returnDoc.workspaceId;
  const branchId = returnDoc.branchId;

  let destCompanyId = returnDoc.shippingDetails?.destinationCompanyId || null;
  if (destBranchId) {
    try {
      const destBranchDoc = await Branch.findById(destBranchId)
        .select("companyId workspaceId")
        .session(session || null)
        .lean();
      if (!destCompanyId && destBranchDoc?.companyId) {
        destCompanyId = destBranchDoc.companyId;
      }
      if (destBranchDoc?.workspaceId) {
        workspaceId = destBranchDoc.workspaceId;
      }
    } catch {
      // ignore
    }
  }

  const isAlreadyIngestedToStore = Boolean(returnDoc.ingestionDetails?.ingestedToStore);

  for (const item of returnDoc.items) {
    const targetProductId = await resolveTargetWorkspaceProductId({
      item,
      returnDoc,
      targetWorkspaceId: workspaceId,
      session: session || null,
    });
    const isBroken =
      item.sourceBin === "SCRAP_BROKEN" ||
      returnDoc.returnMotive === "BROKEN" ||
      (item.batchNo && item.batchNo.includes("[BROKEN]"));
    const isExpired =
      item.sourceBin === "SCRAP_EXPIRED" ||
      returnDoc.returnMotive === "EXPIRED" ||
      (item.batchNo && item.batchNo.includes("[EXPIRED]"));
    const isFresh = !isBroken && !isExpired;

    const cleanBatchNo = (item.batchNo || "")
      .replace(/\s*\[(EXPIRED|BROKEN|SCRAP|IN|INCOMING|FRESH_RETURN)\]/gi, "")
      .trim();

    // ────────────────────────────────────────────────────────────────────────
    // CASE A: Fresh item that has ALREADY been ingested into store inventory
    // ────────────────────────────────────────────────────────────────────────
    if (isFresh && isAlreadyIngestedToStore) {
      // Clean up any errant scrap batches created for this consignment in destBranchId
      const errantScrapBatches = await Batch.find({
        workspaceId,
        branch_id: destBranchId,
        product: targetProductId,
        $or: [
          { sourceConsignmentId: returnDoc._id },
          { batchNo: `${cleanBatchNo} [FRESH_RETURN]` },
          { batchNo: `${cleanBatchNo} [SCRAP]` },
        ],
        scrapQty: { $gt: 0 },
      }).session(session || null);

      for (const eb of errantScrapBatches) {
        const deduct = Math.min(Number(eb.scrapQty) || 0, Number(item.returnQty));
        if (deduct > 0) {
          eb.scrapQty = Math.max(0, (Number(eb.scrapQty) || 0) - deduct);
          if (eb.scrapQty === 0 && (Number(eb.batchQty) || 0) === 0) {
            eb.isDeleted = true;
          }
          await eb.save({ session: session || undefined });

          await ProductFacility.updateOne(
            {
              workspaceId,
              facility_id: destBranchId,
              product_id: targetProductId,
            },
            { $inc: { scrapQty: -deduct } },
            { session: session || undefined }
          );
        }
      }

      // DO NOT add to scrap bin or duplicate shelf inventory
      continue;
    }

    let sourceBatch = null;
    try {
      if (item.batchId) {
        sourceBatch = await Batch.findById(item.batchId).session(session || null);
      }
      if (!sourceBatch) {
        sourceBatch = await Batch.findOne({
          workspaceId,
          branch_id: branchId,
          product: item.productId,
          batchNo: item.batchNo,
        }).session(session || null);
      }
    } catch {
      // Non-blocking fallback
    }

    const originalBatchNo = sourceBatch?.originalBatchNo || cleanBatchNo;
    const resolvedExpiry = item.expiry || sourceBatch?.expiryDate || "";

    // Resolve the destination company's OWN original PurchaseBill (e.g. Agam's bill from Aristo)
    // Never copy a foreign company's purchaseBillId (e.g. Pahuch's bill from Agam) onto destBatch!
    let resolvedDestPurchaseBillId = null;
    const isSameCompany =
      destCompanyId &&
      returnDoc.companyId &&
      String(destCompanyId) === String(returnDoc.companyId);

    if (isSameCompany) {
      resolvedDestPurchaseBillId = sourceBatch?.purchaseBillId || item.purchaseBillId || null;
    } else if (destCompanyId) {
      const resolvedBill = await resolveOriginalPurchaseBillForDestination({
        workspaceId,
        destCompanyId,
        destBranchId,
        productId: targetProductId,
        batchNo: originalBatchNo,
        sourcePurchaseBillId: sourceBatch?.purchaseBillId || item.purchaseBillId || null,
        candidateInvoiceNos: item.purchaseBillNo ? [item.purchaseBillNo] : [],
        sourceConsignmentId: returnDoc._id,
        session,
      });
      resolvedDestPurchaseBillId = resolvedBill?._id || null;
    }

    // ────────────────────────────────────────────────────────────────────────
    // CASE B: Fresh return item (SELLABLE) arriving in consignment box
    // Ingest directly into destination branch's ACTIVE SHELF INVENTORY (Stock Matrix)
    // ────────────────────────────────────────────────────────────────────────
    if (isFresh) {
      let destBatch = await Batch.findOne({
        workspaceId,
        branch_id: destBranchId,
        product: targetProductId,
        batchNo: cleanBatchNo,
        scrapType: { $in: ["NONE", null] },
      }).session(session || null);

      if (destBatch) {
        destBatch.batchQty = Number(destBatch.batchQty || 0) + Number(item.returnQty);
        destBatch.isDeleted = false;
        destBatch.originalBatchNo = originalBatchNo;
        destBatch.isIncoming = true;
        destBatch.sourceBranchId = branchId;
        destBatch.sourceCompanyId = returnDoc.companyId;
        destBatch.sourceConsignmentId = returnDoc._id;
        destBatch.sourceTransferOrderNo = returnDoc.debitNoteNo || returnDoc.returnNo;
        if (!destBatch.expiryDate && resolvedExpiry) {
          destBatch.expiryDate = resolvedExpiry;
        }
        if (resolvedDestPurchaseBillId) {
          destBatch.purchaseBillId = resolvedDestPurchaseBillId;
        }
        await destBatch.save({ session: session || undefined });
      } else {
        destBatch = new Batch({
          workspaceId,
          branch_id: destBranchId,
          product: targetProductId,
          batchNo: cleanBatchNo,
          originalBatchNo,
          scrapType: "NONE",
          batchQty: Number(item.returnQty),
          scrapQty: 0,
          brokenQty: 0,
          expiredQty: 0,
          isIncoming: true,
          sourceBranchId: branchId,
          sourceCompanyId: returnDoc.companyId,
          sourceConsignmentId: returnDoc._id,
          sourceTransferOrderNo: returnDoc.debitNoteNo || returnDoc.returnNo,
          purchaseBillId: resolvedDestPurchaseBillId,
          mrp: sourceBatch?.mrp || sourceBatch?.MRP || item.mrp || 0,
          MRP: sourceBatch?.MRP || sourceBatch?.mrp || item.mrp || 0,
          ptr: sourceBatch?.ptr || item.rate || 0,
          pts: sourceBatch?.pts || 0,
          rate: sourceBatch?.rate || item.rate || 0,
          finalRateA: sourceBatch?.finalRateA || item.rate || 0,
          finalRateB: sourceBatch?.finalRateB || 0,
          finalRateC: sourceBatch?.finalRateC || 0,
          rateA: sourceBatch?.rateA || item.rate || 0,
          rateB: sourceBatch?.rateB || 0,
          rateC: sourceBatch?.rateC || 0,
          rateD: sourceBatch?.rateD || 0,
          rateE: sourceBatch?.rateE || 0,
          rateAPercentage: sourceBatch?.rateAPercentage || 0,
          expiryDate: resolvedExpiry,
        });
        await destBatch.save({ session: session || undefined });
      }

      let destFacility = await ProductFacility.findOne({
        workspaceId,
        facility_id: destBranchId,
        product_id: targetProductId,
      }).session(session || null);

      if (destFacility) {
        destFacility.total_qty_available =
          Number(destFacility.total_qty_available || 0) + Number(item.returnQty);
        destFacility.qoh = Number(destFacility.qoh || 0) + Number(item.returnQty);
        destFacility.atp = Number(destFacility.atp || 0) + Number(item.returnQty);
        await destFacility.save({ session: session || undefined });
      } else {
        destFacility = new ProductFacility({
          workspaceId,
          facility_id: destBranchId,
          product_id: targetProductId,
          total_qty_available: Number(item.returnQty),
          qoh: Number(item.returnQty),
          atp: Number(item.returnQty),
          scrapQty: 0,
          brokenQty: 0,
          expiredQty: 0,
        });
        await destFacility.save({ session: session || undefined });
      }

      // Done with fresh item: sellable stock incremented in Stock Matrix, scrap bin NOT touched!
      continue;
    }

    // ────────────────────────────────────────────────────────────────────────
    // CASE C: Broken or Expired item arriving in consignment box
    // Quarantined into destination branch's SCRAP BIN (isolated from local scrap)
    // ────────────────────────────────────────────────────────────────────────
    const resolvedScrapType = isBroken ? "BROKEN" : "EXPIRED";

    await upsertIsolatedScrapBatch({
      workspaceId,
      branchId: destBranchId,
      productId: targetProductId,
      baseBatchNo: originalBatchNo,
      scrapType: resolvedScrapType,
      qty: Number(item.returnQty),
      isIncoming: true,
      expiryDate: resolvedExpiry,
      session: session || null,
      batchDefaults: {
        mrp: sourceBatch?.mrp || sourceBatch?.MRP || item.mrp || 0,
        MRP: sourceBatch?.MRP || sourceBatch?.mrp || item.mrp || 0,
        ptr: sourceBatch?.ptr || item.rate || 0,
        pts: sourceBatch?.pts || 0,
        rate: sourceBatch?.rate || item.rate || 0,
        finalRateA: sourceBatch?.finalRateA || item.rate || 0,
        finalRateB: sourceBatch?.finalRateB || 0,
        finalRateC: sourceBatch?.finalRateC || 0,
        rateA: sourceBatch?.rateA || item.rate || 0,
        rateB: sourceBatch?.rateB || 0,
        rateC: sourceBatch?.rateC || 0,
        rateD: sourceBatch?.rateD || 0,
        rateE: sourceBatch?.rateE || 0,
        rateAPercentage: sourceBatch?.rateAPercentage || 0,
      },
      incomingMetadata: {
        sourceBranchId: branchId,
        sourceCompanyId: returnDoc.companyId,
        sourceConsignmentId: returnDoc._id,
        sourceTransferOrderNo: returnDoc.debitNoteNo || returnDoc.returnNo,
        purchaseBillId: resolvedDestPurchaseBillId,
      },
    });

    let destFacility = await ProductFacility.findOne({
      workspaceId,
      facility_id: destBranchId,
      product_id: targetProductId,
    }).session(session || null);

    if (destFacility) {
      destFacility.scrapQty = Number(destFacility.scrapQty || 0) + Number(item.returnQty);
      if (resolvedScrapType === "BROKEN") {
        destFacility.brokenQty = Number(destFacility.brokenQty || 0) + Number(item.returnQty);
      } else {
        destFacility.expiredQty = Number(destFacility.expiredQty || 0) + Number(item.returnQty);
      }
      await destFacility.save({ session: session || undefined });
    } else {
      destFacility = new ProductFacility({
        workspaceId,
        facility_id: destBranchId,
        product_id: targetProductId,
        total_qty_available: 0,
        qoh: 0,
        scrapQty: Number(item.returnQty),
        brokenQty: resolvedScrapType === "BROKEN" ? Number(item.returnQty) : 0,
        expiredQty: resolvedScrapType === "EXPIRED" ? Number(item.returnQty) : 0,
      });
      await destFacility.save({ session: session || undefined });
    }
  }

  if (session) {
    await PurchaseReturn.updateOne(
      { _id: returnDoc._id },
      { $set: { "shippingDetails.inventoryMaterialized": true } },
      { session }
    );
  }
};

/**
 * Mark Incoming Purchase Return Box as Received at Destination Branch
 */
const receiveReturnBox = async (
  returnId,
  companyId,
  branchId,
  workspaceId,
  userId
) => {
  const returnDoc = await findReturnForCompanyOrDestination(
    returnId,
    companyId,
    workspaceId
  );

  if (!returnDoc) {
    throw new ApiError(404, "Purchase return record not found");
  }

  if (returnDoc.shippingDetails?.transitStatus === "RECEIVED") {
    throw new ApiError(400, "This consignment box has already been marked as received");
  }

  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    // 1. Materialize incoming scrap batches in destination branch
    await materializeConsignmentBatches(returnDoc, session);

    // 2. Mark transit status as RECEIVED and inventoryMaterialized as true
    const updated = await PurchaseReturn.findOneAndUpdate(
      {
        _id: returnDoc._id,
      },
      {
        $set: {
          "shippingDetails.transitStatus": "RECEIVED",
          "shippingDetails.receivedAt": new Date(),
          "shippingDetails.receivedBy": new mongoose.Types.ObjectId(userId),
          "shippingDetails.inventoryMaterialized": true,
        },
      },
      { new: true, session }
    )
      .populate("companyId", "name legalName")
      .populate("branchId", "name branchCode address")
      .populate("shippingDetails.destinationCompanyId", "name legalName")
      .populate("shippingDetails.destinationBranchId", "name branchCode address phone")
      .populate("shippingDetails.receivedBy", "name")
      .populate("supplierId", "businessName gstNumber")
      .lean();

    await session.commitTransaction();
    session.endSession();

    return updated;
  } catch (err) {
    await session.abortTransaction();
    session.endSession();
    throw err;
  }
};

const findReturnForCompanyOrDestination = async (returnId, companyId, workspaceId) => {
  const tenantOr = [{ "shippingDetails.destinationCompanyId": new mongoose.Types.ObjectId(companyId) }];
  if (workspaceId && mongoose.Types.ObjectId.isValid(workspaceId)) {
    tenantOr.unshift({
      workspaceId: new mongoose.Types.ObjectId(workspaceId),
      companyId: new mongoose.Types.ObjectId(companyId),
    });
  }
  return PurchaseReturn.findOne({
    _id: returnId,
    isDeleted: false,
    $or: tenantOr,
  });
};

const resolveTargetWorkspaceProductId = async ({
  item,
  returnDoc,
  targetWorkspaceId,
  session = null,
}) => {
  if (!item?.productId || String(returnDoc.workspaceId) === String(targetWorkspaceId)) {
    return new mongoose.Types.ObjectId(item.productId);
  }

  // 1. Check origin Sale Invoice referenced on the linked PurchaseBill for exact seller productId
  if (item.purchaseBillId && mongoose.Types.ObjectId.isValid(item.purchaseBillId)) {
    try {
      const pb = await PurchaseBill.findById(item.purchaseBillId)
        .select("originSaleInvoiceId")
        .session(session)
        .lean();
      if (pb?.originSaleInvoiceId) {
        const inv = await SalesInvoice.findOne({
          _id: pb.originSaleInvoiceId,
          workspaceId: targetWorkspaceId,
          isDeleted: { $ne: true },
        })
          .select("items")
          .session(session)
          .lean();
        const cleanItemBatch = stripBatchTags(item.batchNo).toLowerCase();
        const itemNameLower = String(item.productName || "").trim().toLowerCase();
        const matchedInvItem = (inv?.items || []).find((si) => {
          const siBatch = stripBatchTags(si.batchNo || si.batch).toLowerCase();
          const siName = String(si.name || si.productName || "").trim().toLowerCase();
          return (
            (cleanItemBatch && siBatch && siBatch === cleanItemBatch) ||
            (itemNameLower && siName && siName === itemNameLower)
          );
        });
        if (matchedInvItem?.productId) {
          return new mongoose.Types.ObjectId(matchedInvItem.productId);
        }
      }
    } catch {
      // fallback below
    }
  }

  // 2. Fallback to WorkspaceProduct in targetWorkspaceId matched by exact name
  if (item.productName) {
    try {
      const wp = await WorkspaceProduct.findOne({
        workspaceId: targetWorkspaceId,
        name: { $regex: new RegExp(`^${escapeRegex(item.productName.trim())}$`, "i") },
        isDeleted: { $ne: true },
      })
        .select("_id")
        .session(session)
        .lean();
      if (wp?._id) {
        return new mongoose.Types.ObjectId(wp._id);
      }
    } catch {
      // fallback below
    }
  }

  return new mongoose.Types.ObjectId(item.productId);
};

/**
 * Ingest Fresh General Return stock from a Debit Note directly into the active store's shelf inventory
 */
const resolveFreshIngestItemKey = (item, originalIdx = 0) =>
  String(
    item?._id ||
      item?.id ||
      `item-${originalIdx}:${item?.productId?._id || item?.productId || item?.product || ""}:${stripBatchTags(
        item?.batchNo || item?.batch || item?.batchNumber || ""
      )}`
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
  const returnDoc = await findReturnForCompanyOrDestination(
    returnId,
    companyId,
    workspaceId
  );

  if (!returnDoc) {
    throw new ApiError(404, "Debit Note / Purchase Return record not found");
  }

  if (returnDoc.ingestionDetails?.ingestedToStore) {
    throw new ApiError(400, "This Debit Note has already been ingested into store inventory");
  }

  const resolvedBranchId =
    targetBranchId ||
    returnDoc.shippingDetails?.destinationBranchId ||
    returnDoc.branchId;

  if (!resolvedBranchId) {
    throw new ApiError(400, "Target store facility is required for ingestion");
  }

  // Prevent ingesting back into the creation / origin branch if a destination facility exists
  if (
    returnDoc.shippingDetails?.destinationBranchId &&
    String(resolvedBranchId) === String(returnDoc.branchId)
  ) {
    throw new ApiError(
      400,
      "Fresh stock cannot be ingested back into the origin (creation) branch. Ingestion is only permitted at the destination receiving branch."
    );
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const branchObjId = new mongoose.Types.ObjectId(resolvedBranchId);
    const workspaceObjId = new mongoose.Types.ObjectId(workspaceId);

    // Filter items eligible for fresh shelf ingestion:
    // Either return is SELLABLE motive, or item sourceBin is SCRAP_FRESH or SELLABLE, or not broken/expired
    const taggedFreshItems = (returnDoc.items || [])
      .map((item, idx) => ({ item, idx, key: resolveFreshIngestItemKey(item, idx) }))
      .filter(({ item }) => {
        const isBroken =
          item.sourceBin === "SCRAP_BROKEN" ||
          returnDoc.returnMotive === "BROKEN" ||
          (item.batchNo && item.batchNo.includes("[BROKEN]"));
        const isExpired =
          item.sourceBin === "SCRAP_EXPIRED" ||
          returnDoc.returnMotive === "EXPIRED" ||
          (item.batchNo && item.batchNo.includes("[EXPIRED]"));
        return !isBroken && !isExpired;
      });

    if (taggedFreshItems.length === 0) {
      throw new ApiError(
        400,
        "No fresh general items found in this Debit Note eligible for shelf inventory ingestion"
      );
    }

    const existingKeys = new Set(
      (returnDoc.ingestionDetails?.ingestedItemKeys || []).map((k) => String(k))
    );
    const remainingFresh = taggedFreshItems.filter(({ key }) => !existingKeys.has(key));

    if (remainingFresh.length === 0) {
      throw new ApiError(400, "All fresh items in this Debit Note have already been processed");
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

    for (const { item } of itemsToProcess) {
      const cleanBatchNo = stripBatchTags(item.batchNo);
      const productObjId = await resolveTargetWorkspaceProductId({
        item,
        returnDoc,
        targetWorkspaceId: workspaceObjId,
        session,
      });
      const qtyToIngest = Number(item.returnQty) || 0;

      if (qtyToIngest <= 0) continue;

      let sourceBatch = null;
      if (item.batchId) {
        sourceBatch = await Batch.findById(item.batchId).session(session);
      }

      if (isScrapDestination) {
        await upsertIsolatedScrapBatch({
          workspaceId: workspaceObjId,
          branchId: branchObjId,
          productId: productObjId,
          baseBatchNo: cleanBatchNo,
          scrapType: "FRESH_RETURN",
          qty: qtyToIngest,
          isIncoming: true,
          expiryDate: item.expiry || sourceBatch?.expiryDate || "",
          session,
          batchDefaults: {
            mrp: sourceBatch?.mrp || sourceBatch?.MRP || item.mrp || 0,
            MRP: sourceBatch?.MRP || sourceBatch?.mrp || item.mrp || 0,
            ptr: sourceBatch?.ptr || item.rate || 0,
            pts: sourceBatch?.pts || 0,
            rate: sourceBatch?.rate || item.rate || 0,
            finalRateA: sourceBatch?.finalRateA || item.rate || 0,
          },
          incomingMetadata: {
            sourceBranchId: returnDoc.branchId,
            sourceCompanyId: returnDoc.companyId,
            sourceTransferOrderNo: returnDoc.debitNoteNo || returnDoc.returnNo,
            purchaseBillId: sourceBatch?.purchaseBillId || item.purchaseBillId || null,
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

      // 1. Find or create sellable shelf batch in resolvedBranchId
      let shelfBatch = await Batch.findOne({
        workspaceId: workspaceObjId,
        branch_id: branchObjId,
        product: productObjId,
        batchNo: cleanBatchNo,
        scrapType: { $in: ["NONE", null] },
        isDeleted: false,
      }).session(session);

      if (!shelfBatch) {
        shelfBatch = await Batch.findOne({
          workspaceId: workspaceObjId,
          branch_id: branchObjId,
          product: productObjId,
          originalBatchNo: cleanBatchNo,
          scrapType: { $in: ["NONE", null] },
          isDeleted: false,
        }).session(session);
      }

      if (shelfBatch) {
        shelfBatch.batchQty = (Number(shelfBatch.batchQty) || 0) + qtyToIngest;
        shelfBatch.isDeleted = false;
        if (!shelfBatch.expiryDate && item.expiry) {
          shelfBatch.expiryDate = item.expiry;
        }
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
          purchaseBillId: sourceBatch?.purchaseBillId || item.purchaseBillId || null,
          mrp: sourceBatch?.mrp || sourceBatch?.MRP || item.mrp || 0,
          MRP: sourceBatch?.MRP || sourceBatch?.mrp || item.mrp || 0,
          ptr: sourceBatch?.ptr || item.rate || 0,
          pts: sourceBatch?.pts || 0,
          rate: sourceBatch?.rate || item.rate || 0,
          finalRateA: sourceBatch?.finalRateA || item.rate || 0,
          expiryDate: item.expiry || sourceBatch?.expiryDate || "",
        });
        await shelfBatch.save({ session });
      }

      // 2. Increment ProductFacility active shelf inventory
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

      // 3. Deduct scrap stock from same-workspace quarantine scrap bin batches (never mutate foreign buyer workspace batches)
      if (
        String(returnDoc.workspaceId) === String(workspaceObjId) &&
        sourceBatch &&
        (sourceBatch.scrapQty || 0) >= qtyToIngest
      ) {
        await Batch.updateOne(
          { _id: sourceBatch._id },
          { $inc: { scrapQty: -qtyToIngest } },
          { session }
        );
        await ProductFacility.updateOne(
          {
            workspaceId: workspaceObjId,
            facility_id: sourceBatch.branch_id || branchObjId,
            product_id: productObjId,
          },
          { $inc: { scrapQty: -qtyToIngest } },
          { session }
        );
      }

      // Also clean up any consignment scrap batches created in destination branch or current branch
      const consignmentScrapBatches = await Batch.find({
        workspaceId: workspaceObjId,
        product: productObjId,
        $or: [
          { sourceConsignmentId: returnDoc._id },
          { batchNo: `${cleanBatchNo} [FRESH_RETURN]` },
          { batchNo: `${cleanBatchNo} [SCRAP]` },
        ],
        scrapQty: { $gt: 0 },
      }).session(session);

      for (const sb of consignmentScrapBatches) {
        const deduct = Math.min(Number(sb.scrapQty) || 0, qtyToIngest);
        if (deduct > 0) {
          sb.scrapQty = Math.max(0, (Number(sb.scrapQty) || 0) - deduct);
          if (sb.scrapQty === 0 && (Number(sb.batchQty) || 0) === 0) {
            sb.isDeleted = true;
          }
          await sb.save({ session });

          await ProductFacility.updateOne(
            {
              workspaceId: workspaceObjId,
              facility_id: sb.branch_id,
              product_id: productObjId,
            },
            { $inc: { scrapQty: -deduct } },
            { session }
          );
        }
      }
    }

    // 4. Update PurchaseReturn ingestionDetails (supports partial & split-destination ingestion)
    const updatedKeys = new Set(existingKeys);
    const prevDestEntries = Array.isArray(returnDoc.ingestionDetails?.itemDestinations)
      ? [...returnDoc.ingestionDetails.itemDestinations]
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

    returnDoc.ingestionDetails = {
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
    await returnDoc.save({ session });

    await session.commitTransaction();
    session.endSession();

    const updated = await PurchaseReturn.findById(returnDoc._id)
      .populate("companyId", "name legalName")
      .populate("branchId", "name branchCode address")
      .populate("supplierId", "businessName gstNumber")
      .populate("ingestionDetails.ingestedBranchId", "name branchCode")
      .populate("ingestionDetails.ingestedBy", "name")
      .lean();

    return updated;
  } catch (err) {
    await session.abortTransaction();
    session.endSession();
    throw err;
  }
};

/**
 * Quarantine Broken & Expired items from an Inter-Company Debit Note into the target facility's Scrap Bin
 */
const quarantineScrapToStore = async (
  returnId,
  companyId,
  targetBranchId,
  workspaceId,
  userId
) => {
  const returnDoc = await findReturnForCompanyOrDestination(
    returnId,
    companyId,
    workspaceId
  );

  if (!returnDoc) {
    throw new ApiError(404, "Debit Note / Purchase Return record not found");
  }

  if (returnDoc.scrapDetails?.quarantined) {
    throw new ApiError(400, "Damaged and expired items have already been quarantined to scrap bin");
  }

  const resolvedBranchId =
    targetBranchId ||
    returnDoc.shippingDetails?.destinationBranchId ||
    returnDoc.branchId;

  if (!resolvedBranchId) {
    throw new ApiError(400, "Target store facility is required for scrap quarantine");
  }

  const branchObjId = new mongoose.Types.ObjectId(resolvedBranchId);
  const workspaceObjId = new mongoose.Types.ObjectId(workspaceId);

  // Filter broken and expired items
  const scrapItems = (returnDoc.items || []).filter((item) => {
    const isBroken =
      item.sourceBin === "SCRAP_BROKEN" ||
      returnDoc.returnMotive === "BROKEN" ||
      (item.batchNo && item.batchNo.includes("[BROKEN]")) ||
      item.motive === "broken" ||
      item.condition === "broken" ||
      String(item.condition || "").includes("damag");
    const isExpired =
      item.sourceBin === "SCRAP_EXPIRED" ||
      returnDoc.returnMotive === "EXPIRED" ||
      (item.batchNo && item.batchNo.includes("[EXPIRED]")) ||
      item.motive === "expired" ||
      item.condition === "expired" ||
      String(item.condition || "").includes("expir");
    return isBroken || isExpired;
  });

  if (scrapItems.length === 0) {
    throw new ApiError(
      400,
      "No damaged or expired items found in this Debit Note eligible for scrap bin quarantine"
    );
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    for (const item of scrapItems) {
      const cleanBatchNo = stripBatchTags(item.batchNo);
      const productObjId = await resolveTargetWorkspaceProductId({
        item,
        returnDoc,
        targetWorkspaceId: workspaceObjId,
        session,
      });
      const qtyToQuarantine = Math.max(0, Number(item.returnQty || item.qty || 0));

      if (qtyToQuarantine <= 0) continue;

      const isBroken =
        item.sourceBin === "SCRAP_BROKEN" ||
        returnDoc.returnMotive === "BROKEN" ||
        (item.batchNo && item.batchNo.includes("[BROKEN]")) ||
        item.motive === "broken" ||
        item.condition === "broken" ||
        String(item.condition || "").includes("damag");
      const resolvedScrapType = isBroken ? "BROKEN" : "EXPIRED";

      // Find source batch if any to copy rates/expiry/mrp
      let sourceBatch = null;
      try {
        if (item.batchId) {
          sourceBatch = await Batch.findById(item.batchId).session(session);
        }
        if (!sourceBatch) {
          sourceBatch = await Batch.findOne({
            workspaceId: workspaceObjId,
            product: productObjId,
            batchNo: item.batchNo,
          }).session(session);
        }
      } catch {
        // Non-blocking
      }

      const originalBatchNo = sourceBatch?.originalBatchNo || cleanBatchNo;
      const resolvedExpiry = item.expiry || sourceBatch?.expiryDate || "";

      // 1. Find or create isolated incoming quarantine scrap batch in target branch
      await upsertIsolatedScrapBatch({
        workspaceId: workspaceObjId,
        branchId: branchObjId,
        productId: productObjId,
        baseBatchNo: originalBatchNo,
        scrapType: resolvedScrapType,
        qty: qtyToQuarantine,
        isIncoming: true,
        expiryDate: resolvedExpiry,
        session,
        batchDefaults: {
          mrp: sourceBatch?.mrp || sourceBatch?.MRP || item.mrp || 0,
          MRP: sourceBatch?.MRP || sourceBatch?.mrp || item.mrp || 0,
          ptr: sourceBatch?.ptr || item.rate || 0,
          pts: sourceBatch?.pts || 0,
          rate: sourceBatch?.rate || item.rate || 0,
          finalRateA: sourceBatch?.finalRateA || item.rate || 0,
          finalRateB: sourceBatch?.finalRateB || 0,
          finalRateC: sourceBatch?.finalRateC || 0,
          rateA: sourceBatch?.rateA || item.rate || 0,
          rateB: sourceBatch?.rateB || 0,
          rateC: sourceBatch?.rateC || 0,
          rateD: sourceBatch?.rateD || 0,
          rateE: sourceBatch?.rateE || 0,
          rateAPercentage: sourceBatch?.rateAPercentage || 0,
        },
        incomingMetadata: {
          sourceBranchId: returnDoc.branchId,
          sourceCompanyId: returnDoc.companyId,
          sourceConsignmentId: returnDoc._id,
          sourceTransferOrderNo: returnDoc.debitNoteNo || returnDoc.returnNo,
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

    // 3. Mark PurchaseReturn scrapDetails and shippingDetails
    returnDoc.scrapDetails = {
      quarantined: true,
      quarantinedAt: new Date(),
      quarantinedBy: userId || null,
      quarantinedBranchId: branchObjId,
    };
    if (returnDoc.shippingDetails) {
      if (!returnDoc.shippingDetails.destinationBranchId) {
        returnDoc.shippingDetails.destinationBranchId = branchObjId;
      }
      returnDoc.shippingDetails.inventoryMaterialized = true;
    }
    await returnDoc.save({ session });

    await session.commitTransaction();
    session.endSession();

    const updated = await PurchaseReturn.findById(returnDoc._id)
      .populate("companyId", "name legalName")
      .populate("branchId", "name branchCode address")
      .populate("supplierId", "businessName gstNumber")
      .populate("scrapDetails.quarantinedBranchId", "name branchCode")
      .populate("scrapDetails.quarantinedBy", "name")
      .lean();

    return updated;
  } catch (err) {
    await session.abortTransaction();
    session.endSession();
    throw err;
  }
};

const purchaseReturnService = {
  ensurePurchaseAccounts,
  getEligibleBatchesForReturn,
  createPurchaseReturn,
  getPurchaseReturns,
  getPurchaseReturnById,
  updatePurchaseReturn,
  cancelPurchaseReturn,
  dispatchReturnBox,
  syncPurchaseReturnLedger,
  receiveReturnBox,
  ingestFreshStockToStore,
  quarantineScrapToStore,
  materializeConsignmentBatches,
  resolveOriginalPurchaseBillForDestination,
  resolveSubSupplierFromPurchaseBill,
  resolveInterCompanyDestination,
  syncInterCompanyDestinationLedger,
};

export default purchaseReturnService;


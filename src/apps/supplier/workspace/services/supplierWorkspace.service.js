import mongoose from "mongoose";
import ApiError from "../../../../utils/ApiError.js";
import Supplier from "../../../../modules/parties/suppliers/models/supplier.model.js";
import Company from "../../../../modules/organization/companies/models/company.model.js";
import Branch from "../../../../modules/organization/branches/models/branch.model.js";
import Ledger from "../../../../modules/finance/ledger/models/ledger.model.js";
import CreditNote from "../../../../modules/sales/credit-notes/models/creditNote.model.js";
import SupplierUser from "../../auth/models/supplierUser.model.js";
import SupplierInventoryBatch from "../../inventory/models/supplierInventoryBatch.model.js";
import SupplierInventoryImportLog from "../../inventory/models/supplierInventoryImport.model.js";
import SupplierSalesOrder from "../../orders/models/supplierOrder.model.js";
import SupplierSaleBill from "../../sale-bills/models/supplierSaleBill.model.js";
import SupplierDebitNote from "../../debit-notes/models/supplierDebitNote.model.js";
import SupplierLedgerEntry from "../../ledgers/models/supplierLedgerEntry.model.js";

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const computeTotals = (items = [], isInterState = false) => {
  let subtotal = 0;
  let totalDiscount = 0;
  let taxableTotal = 0;
  let totalGst = 0;
  const hsnMap = new Map();

  for (const item of items) {
    const qty = Math.max(0, Number(item.qty) || 0);
    const rate = Math.max(0, Number(item.rate) || 0);
    const discPct = Math.min(100, Math.max(0, Number(item.discountPercent) || 0));
    const gstPct = Math.max(0, Number(item.gstPercent) || 0);

    const gross = qty * rate;
    const discAmt = (gross * discPct) / 100;
    const taxable = gross - discAmt;
    const tax = (taxable * gstPct) / 100;

    subtotal += gross;
    totalDiscount += discAmt;
    taxableTotal += taxable;
    totalGst += tax;

    const hsn = item.hsn || "3004";
    const key = `${hsn}_${gstPct}`;
    const prev = hsnMap.get(key) || { hsn, gstPercent: gstPct, taxable: 0, tax: 0 };
    prev.taxable = round2(prev.taxable + taxable);
    prev.tax = round2(prev.tax + tax);
    hsnMap.set(key, prev);
  }

  const rawGrand = taxableTotal + totalGst;
  const grandTotal = Math.round(rawGrand);

  return {
    subtotal: round2(subtotal),
    totalDiscount: round2(totalDiscount),
    taxableTotal: round2(taxableTotal),
    totalGst: round2(totalGst),
    cgst: isInterState ? 0 : round2(totalGst / 2),
    sgst: isInterState ? 0 : round2(totalGst / 2),
    igst: isInterState ? round2(totalGst) : 0,
    roundOff: round2(grandTotal - rawGrand),
    grandTotal,
    hsnSummary: Array.from(hsnMap.values()),
  };
};

const formatProfile = (user) => ({
  id: String(user._id),
  businessName: user.businessName || "",
  contactPerson: user.contactPerson || "",
  email: user.email || "",
  phone: user.mobile || "",
  gstin: user.gstNumber || "",
  dlNo20B: user.drugLicenseNumber || "",
  dlNo21B: user.dlNo21B || "",
  state: user.state || "",
  stateCode: user.stateCode || "27",
  city: user.city || "",
  address: user.address || "",
  bankName: user.bankName || "",
  accountNo: user.accountNo || "",
  ifsc: user.ifsc || "",
  upiId: user.upiId || "",
  username: user.username,
});

const formatBuyer = (company) => {
  const addr = company.address || {};
  const fullAddr = [addr.addressLine1, addr.addressLine2, addr.city, addr.state, addr.pincode]
    .filter(Boolean)
    .join(", ");
  const gstin = company.gstNumber || "";
  return {
    id: String(company._id),
    name: company.name || company.legalName || "ERP Buyer",
    code: company.code || "",
    gstin,
    dlNo: company.drugLicenseNumber || "",
    state: addr.state || "",
    stateCode: gstin.length >= 2 ? gstin.slice(0, 2) : "27",
    city: addr.city || "",
    phone: company.phone || company.mobile || "",
    email: company.email || "",
    address: fullAddr,
  };
};

const formatBatch = (doc) => ({
  id: String(doc._id),
  sku: doc.sku,
  productName: doc.productName,
  manufacturer: doc.manufacturer || "Generic Pharma",
  batchNo: doc.batchNo,
  expiry: doc.expiry,
  hsn: doc.hsn || "3004",
  pack: doc.pack || "10 Tabs",
  mrp: doc.mrp,
  ptr: doc.ptr,
  gstPercent: doc.gstPercent,
  qty: doc.qty,
  freeQty: doc.freeQty || 0,
  reorderLevel: doc.reorderLevel || 50,
  source: doc.source || "IMPORT",
  isRecentlyUpdated: Boolean(doc.isRecentlyUpdated),
  lastImportBatchId: doc.lastImportBatchId || null,
  updatedAt: doc.updatedAt,
});

const formatAddressObj = (addr = {}) =>
  [addr.addressLine1, addr.addressLine2, addr.city, addr.district, addr.state, addr.pincode]
    .filter(Boolean)
    .join(", ");

const buildDestinationSnapshot = (company, branch) => {
  const companyAddr = company?.address || {};
  const branchAddr = branch?.address || {};
  const hasBranchAddr = Boolean(
    branchAddr.addressLine1 || branchAddr.city || branchAddr.state || branchAddr.pincode,
  );
  const addr = hasBranchAddr ? branchAddr : companyAddr;
  const gstin = company?.gstNumber || "";
  return {
    name: company?.name || company?.legalName || "ERP Buyer",
    branchName: branch?.name || "",
    branchCode: branch?.branchCode || "",
    address: formatAddressObj(addr),
    city: addr.city || companyAddr.city || "",
    state: addr.state || companyAddr.state || "",
    stateCode: gstin.length >= 2 ? gstin.slice(0, 2) : "27",
    pincode: addr.pincode || companyAddr.pincode || "",
    phone:
      branch?.phone?.mobile ||
      branch?.phone?.landline ||
      company?.phone ||
      company?.mobile ||
      "",
    gstin,
  };
};

const formatOrder = (doc, destination = null) => ({
  id: String(doc._id),
  orderNo: doc.orderNo,
  poNumber: doc.poNumber,
  buyerId: String(doc.buyerCompanyId),
  branchId: doc.branchId ? String(doc.branchId) : "",
  supplierId: String(doc.supplierId),
  orderDate: doc.orderDate,
  expectedDelivery: doc.expectedDelivery,
  status: doc.status,
  linkedBillIds: doc.linkedBillIds || [],
  notes: doc.notes || "",
  items: doc.items || [],
  destination,
});

const formatBill = (doc, fallbackDestination = null) => {
  const dest =
    doc.destination && (doc.destination.address || doc.destination.branchName || doc.destination.name)
      ? doc.destination
      : fallbackDestination;
  return {
    id: String(doc._id),
    billNo: doc.billNo,
    source: doc.source,
    status: doc.status,
    buyerId: String(doc.buyerCompanyId),
    branchId: doc.branchId ? String(doc.branchId) : "",
    orderId: doc.orderId ? String(doc.orderId) : "",
    poNumber: doc.poNumber || "",
    billDate: doc.billDate,
    dueDate: doc.dueDate,
    paymentTerms: doc.paymentTerms || "NET_30",
    isInterState: Boolean(doc.isInterState),
    transportRef: doc.transportRef || "",
    ewayBillNo: doc.ewayBillNo || "",
    dispatchBoxCount: Number(doc.dispatchBoxCount) || 1,
    dispatchedAt: doc.dispatchedAt || null,
    linkedPurchaseBillId: doc.linkedPurchaseBillId ? String(doc.linkedPurchaseBillId) : "",
    linkedPurchaseBillNo: doc.linkedPurchaseBillNo || "",
    inwardStatus: doc.inwardStatus || "PENDING",
    inwardRejectionReason: doc.inwardRejectionReason || "",
    destination: dest || null,
    notes: doc.notes || "",
    attachment: doc.attachment?.name ? doc.attachment : null,
    items: doc.items || [],
    totals: doc.totals || {},
    createdAt: doc.createdAt,
  };
};

const formatDebitNote = (doc) => ({
  id: String(doc._id),
  dnNumber: doc.dnNumber,
  buyerId: String(doc.buyerCompanyId),
  linkedBillNo: doc.linkedBillNo || "",
  issueDate: doc.issueDate,
  reason: doc.reason,
  reasonLabel: doc.reasonLabel,
  taxableAmount: doc.taxableAmount,
  gstPercent: doc.gstPercent,
  totalAmount: doc.totalAmount,
  status: doc.status,
  notes: doc.notes || "",
  attachment: doc.attachment?.name ? doc.attachment : null,
  createdAt: doc.createdAt,
});

const getBootstrap = async (req) => {
  const { supplierUser, activeConnections = [], buyerCompanyIds = [], supplierPartyIds = [] } = req;
  const userId = supplierUser._id;

  const companyObjectIds = buyerCompanyIds
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id));
  const supplierObjectIds = supplierPartyIds
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id));

  const [
    companies,
    suppliers,
    inventoryDocs,
    importDocs,
    orderDocs,
    billDocs,
    manualLedgerDocs,
    debitNoteDocs,
    creditNoteDocs,
  ] = await Promise.all([
    companyObjectIds.length > 0
      ? Company.find({ _id: { $in: companyObjectIds } })
          .select("name legalName code gstNumber drugLicenseNumber address phone mobile email workspaceId createdBy")
          .lean()
      : [],
    supplierObjectIds.length > 0
      ? Supplier.find({ _id: { $in: supplierObjectIds }, isDeleted: false })
          .select("companyId ledgerAccountId openingBalance openingBalanceType")
          .lean()
      : [],
    SupplierInventoryBatch.find({ supplierUserId: userId }).sort({ updatedAt: -1 }).lean(),
    SupplierInventoryImportLog.find({ supplierUserId: userId }).sort({ createdAt: -1 }).limit(20).lean(),
    SupplierSalesOrder.find({ supplierUserId: userId, status: { $ne: "DRAFT" } }).sort({ createdAt: -1 }).lean(),
    SupplierSaleBill.find({ supplierUserId: userId }).sort({ createdAt: -1 }).lean(),
    SupplierLedgerEntry.find({ supplierUserId: userId }).sort({ date: 1, createdAt: 1 }).lean(),
    SupplierDebitNote.find({ supplierUserId: userId }).sort({ createdAt: -1 }).lean(),
    supplierObjectIds.length > 0
      ? CreditNote.find({
          partyType: "SUPPLIER",
          supplierId: { $in: supplierObjectIds },
        })
          .sort({ issueDate: -1, createdAt: -1 })
          .lean()
      : [],
  ]);

  // Real ERP ledger entries from connected buyers (flipped Dr/Cr for supplier perspective)
  const accountToCompany = new Map();
  const ledgerAccountIds = [];
  for (const s of suppliers) {
    if (s.ledgerAccountId) {
      ledgerAccountIds.push(s.ledgerAccountId);
      accountToCompany.set(String(s.ledgerAccountId), String(s.companyId));
    }
  }

  const erpLedgerDocs =
    ledgerAccountIds.length > 0
      ? await Ledger.find({ accountId: { $in: ledgerAccountIds } })
          .sort({ voucherDate: 1, createdAt: 1 })
          .lean()
      : [];

  const mergedLedgers = [
    ...erpLedgerDocs.map((e) => ({
      id: `ERP-${e._id}`,
      buyerId: accountToCompany.get(String(e.accountId)) || "",
      date: e.voucherDate ? new Date(e.voucherDate).toISOString().slice(0, 10) : "",
      entryType: "SALE_BILL",
      refNo: e.voucherNumber || "",
      description: e.narration || "ERP Ledger Entry",
      // Flip buyer perspective (buyer Cr = supplier Dr receivable; buyer Dr = supplier Cr received)
      debit: Number(e.credit) || 0,
      credit: Number(e.debit) || 0,
      paymentMode: "",
      isManual: false,
      createdAt: e.createdAt,
    })),
    ...manualLedgerDocs.map((m) => ({
      id: String(m._id),
      buyerId: String(m.buyerCompanyId),
      date: m.date,
      entryType: m.entryType,
      refNo: m.refNo,
      description: m.description,
      debit: Number(m.debit) || 0,
      credit: Number(m.credit) || 0,
      paymentMode: m.paymentMode || "",
      isManual: true,
      createdAt: m.createdAt,
    })),
  ];

  const creditNotes = creditNoteDocs.map((cn) => {
    const derivedStatus =
      cn.status === "CANCELLED"
        ? "REJECTED"
        : cn.isApproved
        ? "APPROVED"
        : "PENDING";
    return {
      id: String(cn._id),
      cnNumber: cn.creditNoteNo,
      buyerId: String(cn.companyId),
      linkedBillNo: cn.originalInvoiceNo || cn.sourceReturnNo || "",
      issueDate: cn.issueDate ? new Date(cn.issueDate).toISOString().slice(0, 10) : "",
      reason: cn.notes || cn.source || "Supplier Credit Note",
      status: derivedStatus,
      claimedAmount: Number(cn.totalAmount) || 0,
      approvedAmount: cn.isApproved ? Number(cn.totalAmount) || 0 : derivedStatus === "REJECTED" ? 0 : null,
      supplierRemarks: cn.approvalNote || cn.cancelReason || "",
      inventoryFilled: Boolean(cn.inventoryFilled),
      inventoryFilledAt: cn.inventoryFilledAt || null,
      items: (cn.items || []).map((it) => ({
        sku: it.sku || "",
        productName: it.productName || it.name || "Item",
        batchNo: it.batchNo || it.batch || "—",
        expiry: it.expiry || "",
        pack: it.pack || "",
        hsn: it.hsn || "3004",
        mrp: Number(it.mrp || 0),
        qty: Number(it.qty || it.returnQty || 0),
        rate: Number(it.rate || 0),
        gstPercent: Number(it.gstPct || it.gst || 0),
        amount: Number(it.totalAmount || it.amount || 0),
      })),
      attachmentName: "",
      createdAt: cn.createdAt,
    };
  });

  const billSeq = billDocs.length + 1;
  const dnSeq = debitNoteDocs.length + 1;
  const year = new Date().getFullYear();

  const activities = [
    ...importDocs.slice(0, 5).map((imp) => ({
      id: `IMP-${imp._id}`,
      type: "IMPORT",
      title: `Inventory imported from ${imp.fileName}`,
      detail: `${imp.addedCount} added, ${imp.updatedCount} updated`,
      timestamp: imp.createdAt,
    })),
    ...billDocs.slice(0, 5).map((b) => ({
      id: `BILL-${b._id}`,
      type: b.source === "UPLOADED" ? "UPLOAD_BILL" : "CREATE_BILL",
      title: `Sale bill ${b.billNo} ${b.source === "UPLOADED" ? "uploaded" : "generated"}`,
      detail: `₹${Number(b.totals?.grandTotal || 0).toLocaleString("en-IN")}`,
      timestamp: b.createdAt,
    })),
    ...debitNoteDocs.slice(0, 5).map((d) => ({
      id: `DN-${d._id}`,
      type: "DEBIT_NOTE",
      title: `Debit note ${d.dnNumber} uploaded`,
      detail: `₹${Number(d.totalAmount || 0).toLocaleString("en-IN")}`,
      timestamp: d.createdAt,
    })),
  ]
    .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
    .slice(0, 12);

  const companyMap = new Map(companies.map((c) => [String(c._id), c]));
  const branchIdSet = new Set();
  for (const o of orderDocs) {
    if (o.branchId) branchIdSet.add(String(o.branchId));
  }
  for (const b of billDocs) {
    if (b.branchId) branchIdSet.add(String(b.branchId));
  }
  const orderBranchMap = new Map(
    orderDocs.filter((o) => o.branchId).map((o) => [String(o._id), String(o.branchId)]),
  );
  const branchIds = Array.from(branchIdSet).filter((id) => mongoose.Types.ObjectId.isValid(id));
  const branches =
    branchIds.length > 0
      ? await Branch.find({ _id: { $in: branchIds } })
          .select("name branchCode address phone")
          .lean()
      : [];
  const branchMap = new Map(branches.map((br) => [String(br._id), br]));

  const resolveDestination = (buyerCompanyId, branchId) => {
    const company = companyMap.get(String(buyerCompanyId));
    const branch = branchId ? branchMap.get(String(branchId)) : null;
    return company ? buildDestinationSnapshot(company, branch) : null;
  };

  return {
    supplierProfile: formatProfile(supplierUser),
    buyers: companies.map(formatBuyer),
    connectionsCount: activeConnections.length,
    inventory: inventoryDocs.map(formatBatch),
    importHistory: importDocs.map((h) => ({
      id: h.importCode,
      fileName: h.fileName,
      importedAt: h.createdAt,
      totalRows: h.totalRows,
      addedCount: h.addedCount,
      updatedCount: h.updatedCount,
      skippedCount: h.skippedCount,
      conflictMode: h.conflictMode,
      totalValue: h.totalValue,
    })),
    orders: orderDocs.map((o) => formatOrder(o, resolveDestination(o.buyerCompanyId, o.branchId))),
    bills: billDocs.map((b) => {
      const effectiveBranchId = b.branchId || (b.orderId ? orderBranchMap.get(String(b.orderId)) : null);
      return formatBill(b, resolveDestination(b.buyerCompanyId, effectiveBranchId));
    }),
    ledgers: mergedLedgers,
    creditNotes,
    debitNotes: debitNoteDocs.map(formatDebitNote),
    activities,
    nextBillNo: `SB-${year}-${String(billSeq).padStart(4, "0")}`,
    nextDebitNoteNo: `DN-${year}-${String(dnSeq).padStart(4, "0")}`,
  };
};

const updateProfile = async (supplierUserId, payload) => {
  const user = await SupplierUser.findById(supplierUserId);
  if (!user) throw new ApiError(404, "Supplier account not found");

  const map = {
    businessName: "businessName",
    contactPerson: "contactPerson",
    email: "email",
    phone: "mobile",
    gstin: "gstNumber",
    dlNo20B: "drugLicenseNumber",
    dlNo21B: "dlNo21B",
    state: "state",
    stateCode: "stateCode",
    city: "city",
    address: "address",
    bankName: "bankName",
    accountNo: "accountNo",
    ifsc: "ifsc",
    upiId: "upiId",
  };

  Object.entries(map).forEach(([frontKey, dbKey]) => {
    if (payload[frontKey] !== undefined) {
      user[dbKey] = payload[frontKey];
    }
  });

  await user.save();
  return formatProfile(user);
};

const getInventoryPage = async (
  supplierUserId,
  { page = 1, limit = 40, search = "", status = "ALL", manufacturer = "ALL" } = {},
) => {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(10, Number(limit) || 40));

  const filter = { supplierUserId };
  if (manufacturer && manufacturer !== "ALL") {
    filter.manufacturer = manufacturer;
  }
  if (status === "RECENT") {
    filter.isRecentlyUpdated = true;
  } else if (status === "OUT_OF_STOCK") {
    filter.qty = { $lte: 0 };
  } else if (status === "LOW_STOCK") {
    filter.qty = { $gt: 0, $lte: 50 };
  } else if (status === "EXPIRED") {
    const nowYm = new Date().toISOString().slice(0, 7);
    filter.expiry = { $lt: nowYm };
  } else if (status === "NEAR_EXPIRY") {
    const now = new Date();
    const nowYm = now.toISOString().slice(0, 7);
    const future = new Date(now);
    future.setDate(future.getDate() + 90);
    const futureYm = future.toISOString().slice(0, 7);
    filter.expiry = { $gte: nowYm, $lte: futureYm };
  } else if (status === "IN_STOCK") {
    const future = new Date();
    future.setDate(future.getDate() + 90);
    filter.qty = { $gt: 50 };
    filter.expiry = { $gt: future.toISOString().slice(0, 7) };
  }

  if (search && search.trim()) {
    const escaped = search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(escaped, "i");
    filter.$or = [
      { productName: regex },
      { sku: regex },
      { batchNo: regex },
      { manufacturer: regex },
      { hsn: regex },
    ];
  }

  const nowDate = new Date();
  const nowYm = nowDate.toISOString().slice(0, 7);
  const futureDate = new Date(nowDate);
  futureDate.setDate(futureDate.getDate() + 90);
  const futureYm = futureDate.toISOString().slice(0, 7);

  const [docs, total, manufacturers, agg] = await Promise.all([
    SupplierInventoryBatch.find(filter)
      .sort({ isRecentlyUpdated: -1, updatedAt: -1, _id: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .lean(),
    SupplierInventoryBatch.countDocuments(filter),
    SupplierInventoryBatch.distinct("manufacturer", { supplierUserId }),
    SupplierInventoryBatch.aggregate([
      { $match: { supplierUserId } },
      {
        $group: {
          _id: null,
          totalBatches: { $sum: 1 },
          totalUnits: { $sum: "$qty" },
          totalValue: { $sum: { $multiply: ["$qty", "$ptr"] } },
          recentCount: { $sum: { $cond: ["$isRecentlyUpdated", 1, 0] } },
          alertCount: {
            $sum: {
              $cond: [
                {
                  $or: [
                    { $lte: ["$qty", 50] },
                    { $lte: ["$expiry", futureYm] },
                    { $lt: ["$expiry", nowYm] },
                  ],
                },
                1,
                0,
              ],
            },
          },
        },
      },
    ]),
  ]);

  const statRow = agg[0] || {
    totalBatches: 0,
    totalUnits: 0,
    totalValue: 0,
    recentCount: 0,
    alertCount: 0,
  };

  return {
    items: docs.map(formatBatch),
    total,
    page: safePage,
    limit: safeLimit,
    hasMore: safePage * safeLimit < total,
    manufacturers: manufacturers.filter(Boolean).sort(),
    stats: {
      totalBatches: statRow.totalBatches,
      totalUnits: statRow.totalUnits,
      totalValue: round2(statRow.totalValue),
      alertCount: statRow.alertCount,
      recentCount: statRow.recentCount,
    },
  };
};

const importInventory = async (
  supplierUserId,
  {
    rows = [],
    fileName = "inventory.xlsx",
    conflictMode = "merge",
    importCode: requestedImportCode = "",
    isFirstChunk = true,
    isLastChunk = true,
    totalFileRows = 0,
  },
) => {
  const validRows = rows.filter((r) => r && r.status !== "ERROR" && r.batchNo && r.productName);

  let importCode = requestedImportCode;
  if (!importCode) {
    const count = await SupplierInventoryImportLog.countDocuments({ supplierUserId });
    importCode = `IMP-${String(count + 1).padStart(3, "0")}`;
  }

  let addedCount = 0;
  let updatedCount = 0;
  let skippedCount = rows.length - validRows.length;
  let totalValue = 0;

  if (validRows.length > 0) {
    // Deduplicate existing lookup in a single query for this chunk
    const normalized = validRows.map((row) => ({
      sku: String(row.sku || "").trim().toUpperCase(),
      batchNo: String(row.batchNo || "").trim().toUpperCase(),
      productName: String(row.productName || "").trim(),
      manufacturer: String(row.manufacturer || "Generic Pharma").trim(),
      expiry: String(row.expiry || "").trim(),
      hsn: String(row.hsn || "3004").trim(),
      pack: String(row.pack || "PCS").trim(),
      mrp: round2(Number(row.mrp) || 0),
      ptr: round2(Number(row.ptr) || 0),
      gstPercent: Number(row.gstPercent ?? 12),
      qty: Math.max(0, Math.round(Number(row.qty) || 0)),
      freeQty: Math.max(0, Math.round(Number(row.freeQty) || 0)),
    }));

    const existingDocs = await SupplierInventoryBatch.find({
      supplierUserId,
      $or: normalized.map((r) => ({ sku: r.sku, batchNo: r.batchNo })),
    })
      .select("sku batchNo qty freeQty")
      .lean();

    const existingMap = new Map(
      existingDocs.map((d) => [`${d.sku}::${d.batchNo}`, d]),
    );

    const ops = [];
    for (const row of normalized) {
      const key = `${row.sku}::${row.batchNo}`;
      const existing = existingMap.get(key);
      totalValue += row.qty * row.ptr;

      if (existing) {
        if (conflictMode === "skip") {
          skippedCount += 1;
          continue;
        }
        const nextQty = conflictMode === "merge" ? existing.qty + row.qty : row.qty;
        const nextFree =
          conflictMode === "merge" ? (existing.freeQty || 0) + row.freeQty : row.freeQty;
        existing.qty = nextQty;
        existing.freeQty = nextFree;

        ops.push({
          updateOne: {
            filter: { supplierUserId, sku: row.sku, batchNo: row.batchNo },
            update: {
              $set: {
                productName: row.productName,
                manufacturer: row.manufacturer,
                expiry: row.expiry,
                hsn: row.hsn,
                pack: row.pack,
                mrp: row.mrp,
                ptr: row.ptr,
                gstPercent: row.gstPercent,
                qty: nextQty,
                freeQty: nextFree,
                source: "IMPORT",
                isRecentlyUpdated: true,
                lastImportBatchId: importCode,
              },
            },
          },
        });
        updatedCount += 1;
      } else {
        existingMap.set(key, { sku: row.sku, batchNo: row.batchNo, qty: row.qty, freeQty: row.freeQty });
        ops.push({
          updateOne: {
            filter: { supplierUserId, sku: row.sku, batchNo: row.batchNo },
            update: {
              $set: {
                productName: row.productName,
                manufacturer: row.manufacturer,
                expiry: row.expiry,
                hsn: row.hsn,
                pack: row.pack,
                mrp: row.mrp,
                ptr: row.ptr,
                gstPercent: row.gstPercent,
                qty: row.qty,
                freeQty: row.freeQty,
                source: "IMPORT",
                isRecentlyUpdated: true,
                lastImportBatchId: importCode,
              },
            },
            upsert: true,
          },
        });
        addedCount += 1;
      }
    }

    if (ops.length > 0) {
      await SupplierInventoryBatch.bulkWrite(ops, { ordered: false });
    }
  }

  // Accumulate all chunks into ONE import log record
  const log = await SupplierInventoryImportLog.findOneAndUpdate(
    { supplierUserId, importCode },
    {
      $setOnInsert: {
        supplierUserId,
        importCode,
        fileName,
        conflictMode,
      },
      $inc: {
        totalRows: isFirstChunk && totalFileRows > 0 ? totalFileRows : totalFileRows > 0 ? 0 : rows.length,
        addedCount,
        updatedCount,
        skippedCount,
        totalValue: round2(totalValue),
      },
    },
    { new: true, upsert: true },
  );

  return {
    id: log.importCode,
    importCode: log.importCode,
    fileName: log.fileName,
    importedAt: log.createdAt,
    totalRows: log.totalRows,
    addedCount: log.addedCount,
    updatedCount: log.updatedCount,
    skippedCount: log.skippedCount,
    chunkAdded: addedCount,
    chunkUpdated: updatedCount,
    chunkSkipped: skippedCount,
    conflictMode: log.conflictMode,
    totalValue: round2(log.totalValue),
    isLastChunk,
  };
};

const updateInventoryBatch = async (supplierUserId, id, patch) => {
  const batch = await SupplierInventoryBatch.findOne({ _id: id, supplierUserId });
  if (!batch) throw new ApiError(404, "Inventory batch not found");

  if (patch.qty !== undefined) batch.qty = Math.max(0, Math.round(Number(patch.qty) || 0));
  if (patch.freeQty !== undefined) batch.freeQty = Math.max(0, Math.round(Number(patch.freeQty) || 0));
  if (patch.mrp !== undefined) batch.mrp = round2(Number(patch.mrp) || 0);
  if (patch.ptr !== undefined) batch.ptr = round2(Number(patch.ptr) || 0);
  if (patch.expiry !== undefined) batch.expiry = patch.expiry;

  await batch.save();
  return formatBatch(batch);
};

const clearRecentInventoryFlags = async (supplierUserId) => {
  await SupplierInventoryBatch.updateMany({ supplierUserId }, { isRecentlyUpdated: false });
  return { cleared: true };
};

const updateOrderStatus = async (supplierUserId, orderId, status) => {
  const order = await SupplierSalesOrder.findOne({
    _id: orderId,
    supplierUserId,
    status: { $ne: "DRAFT" },
  });
  if (!order) throw new ApiError(404, "Sales order not found");
  order.status = status;
  await order.save();
  return formatOrder(order);
};

const finalizeGeneratedSaleBill = async ({
  supplierUserId,
  buyerId,
  bill,
  items,
  totals,
  orderId,
  poNumber,
}) => {
  for (const line of items) {
    if (!line.inventoryId) continue;
    await SupplierInventoryBatch.updateOne(
      { _id: line.inventoryId, supplierUserId },
      {
        $inc: {
          qty: -Math.max(0, Number(line.qty) || 0),
          freeQty: -Math.max(0, Number(line.freeQty) || 0),
        },
      },
    );
  }

  if (orderId && mongoose.Types.ObjectId.isValid(orderId)) {
    const order = await SupplierSalesOrder.findOne({ _id: orderId, supplierUserId });
    if (order) {
      order.items = order.items.map((oi) => {
        const billed = items
          .filter((l) => (l.sku && oi.sku && l.sku === oi.sku) || l.productName === oi.productName)
          .reduce((s, l) => s + (Number(l.qty) || 0), 0);
        return { ...(oi.toObject?.() || oi), billedQty: (Number(oi.billedQty) || 0) + billed };
      });
      order.status = order.items.every((i) => i.billedQty >= i.orderedQty) ? "BILLED" : "PARTIAL";
      order.linkedBillIds = Array.from(new Set([...(order.linkedBillIds || []), bill.billNo]));
      await order.save();
    }
  }

  await SupplierLedgerEntry.create({
    supplierUserId,
    buyerCompanyId: buyerId,
    date: bill.billDate,
    entryType: "SALE_BILL",
    refNo: bill.billNo,
    description: `Sale bill generated${poNumber ? ` for ${poNumber}` : ""}`,
    debit: totals.grandTotal,
    credit: 0,
  });
};

const validateStockForBillItems = async (supplierUserId, items = []) => {
  for (const line of items) {
    if (!line.inventoryId) continue;
    const batch = await SupplierInventoryBatch.findOne({ _id: line.inventoryId, supplierUserId });
    if (!batch) throw new ApiError(404, `Batch not found for ${line.productName}`);
    if (Number(line.qty) > Number(batch.qty)) {
      throw new ApiError(400, `Insufficient stock for ${line.productName} (${batch.batchNo}): avail ${batch.qty}`);
    }
  }
};

const createSaleBill = async (req, payload) => {
  const { supplierUserId, activeConnections = [] } = req;
  const {
    buyerId,
    orderId = "",
    poNumber = "",
    billNo,
    billDate,
    dueDate = "",
    paymentTerms = "NET_30",
    isInterState = false,
    transportRef = "",
    ewayBillNo = "",
    notes = "",
    status = "GENERATED",
    items = [],
  } = payload;

  const conn = activeConnections.find((c) => String(c.buyerCompanyId?._id || c.buyerCompanyId) === String(buyerId));
  if (!conn) throw new ApiError(403, "Buyer is not connected to your Supplier Panel");

  const validOrderId = orderId && mongoose.Types.ObjectId.isValid(orderId) ? orderId : null;

  // If a draft already exists for this sales order, update & reuse it instead of creating duplicates
  if (validOrderId) {
    const existingDraft = await SupplierSaleBill.findOne({
      supplierUserId,
      orderId: validOrderId,
      source: "CREATED",
      status: "DRAFT",
    });
    if (existingDraft) {
      return updateSaleBill(req, String(existingDraft._id), payload);
    }
  }

  const shouldDeduct = status === "GENERATED";
  if (shouldDeduct) {
    await validateStockForBillItems(supplierUserId, items);
  }

  const count = await SupplierSaleBill.countDocuments({ supplierUserId });
  const finalBillNo = (billNo || "").trim() || `SB-${new Date().getFullYear()}-${String(count + 1).padStart(4, "0")}`;
  const totals = computeTotals(items, isInterState);
  const linkedOrder = validOrderId
    ? await SupplierSalesOrder.findOne({ _id: validOrderId, supplierUserId }).select("branchId").lean()
    : null;

  const bill = await SupplierSaleBill.create({
    supplierUserId,
    buyerCompanyId: buyerId,
    branchId: linkedOrder?.branchId || null,
    supplierId: conn.supplierId,
    billNo: finalBillNo,
    source: "CREATED",
    status,
    orderId: validOrderId,
    poNumber,
    billDate: billDate || new Date().toISOString().slice(0, 10),
    dueDate,
    paymentTerms,
    isInterState,
    transportRef,
    ewayBillNo,
    notes,
    items,
    totals,
  });

  if (shouldDeduct) {
    await finalizeGeneratedSaleBill({
      supplierUserId,
      buyerId,
      bill,
      items,
      totals,
      orderId: validOrderId,
      poNumber,
    });
  }

  return formatBill(bill);
};

const updateSaleBill = async (req, id, payload) => {
  const { supplierUserId, activeConnections = [] } = req;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ApiError(400, "Invalid sale bill id");
  }

  const bill = await SupplierSaleBill.findOne({ _id: id, supplierUserId });
  if (!bill) throw new ApiError(404, "Sale bill not found");
  if (bill.status !== "DRAFT") {
    throw new ApiError(400, "Only draft sale bills can be edited");
  }

  const nextBuyerId = payload.buyerId || String(bill.buyerCompanyId);
  const conn = activeConnections.find(
    (c) => String(c.buyerCompanyId?._id || c.buyerCompanyId) === String(nextBuyerId),
  );
  if (!conn) throw new ApiError(403, "Buyer is not connected to your Supplier Panel");

  const nextStatus = payload.status || "DRAFT";
  const nextItems = Array.isArray(payload.items) ? payload.items : bill.items || [];
  const nextIsInterState =
    payload.isInterState !== undefined ? Boolean(payload.isInterState) : Boolean(bill.isInterState);
  const nextOrderId =
    payload.orderId !== undefined
      ? (payload.orderId && mongoose.Types.ObjectId.isValid(payload.orderId) ? payload.orderId : null)
      : bill.orderId;

  const shouldDeduct = nextStatus === "GENERATED";
  if (shouldDeduct) {
    await validateStockForBillItems(supplierUserId, nextItems);
  }

  const linkedOrder = nextOrderId
    ? await SupplierSalesOrder.findOne({ _id: nextOrderId, supplierUserId }).select("branchId").lean()
    : null;

  const totals = computeTotals(nextItems, nextIsInterState);

  bill.buyerCompanyId = nextBuyerId;
  bill.supplierId = conn.supplierId;
  bill.orderId = nextOrderId;
  bill.branchId = linkedOrder?.branchId || bill.branchId || null;
  if (payload.poNumber !== undefined) bill.poNumber = payload.poNumber;
  if (payload.billNo && String(payload.billNo).trim()) bill.billNo = String(payload.billNo).trim();
  if (payload.billDate) bill.billDate = payload.billDate;
  if (payload.dueDate !== undefined) bill.dueDate = payload.dueDate;
  if (payload.paymentTerms) bill.paymentTerms = payload.paymentTerms;
  bill.isInterState = nextIsInterState;
  if (payload.transportRef !== undefined) bill.transportRef = payload.transportRef;
  if (payload.ewayBillNo !== undefined) bill.ewayBillNo = payload.ewayBillNo;
  if (payload.notes !== undefined) bill.notes = payload.notes;
  bill.items = nextItems;
  bill.totals = totals;
  bill.status = nextStatus;

  await bill.save();

  if (shouldDeduct) {
    await finalizeGeneratedSaleBill({
      supplierUserId,
      buyerId: nextBuyerId,
      bill,
      items: nextItems,
      totals,
      orderId: nextOrderId ? String(nextOrderId) : "",
      poNumber: bill.poNumber || "",
    });
  }

  return formatBill(bill);
};

const uploadSaleBill = async (req, payload) => {
  const { supplierUserId, activeConnections = [] } = req;
  const {
    buyerId,
    orderId = "",
    poNumber = "",
    billNo = "",
    billDate,
    dueDate = "",
    paymentTerms = "NET_30",
    isInterState = false,
    transportRef = "",
    ewayBillNo = "",
    notes = "",
    attachment = null,
    items = [],
    declaredGrandTotal = 0,
  } = payload;

  const conn = activeConnections.find((c) => String(c.buyerCompanyId?._id || c.buyerCompanyId) === String(buyerId));
  if (!conn) throw new ApiError(403, "Buyer is not connected to your Supplier Panel");

  const count = await SupplierSaleBill.countDocuments({ supplierUserId });
  const finalBillNo = billNo.trim() || `SB-UP-${String(count + 1).padStart(4, "0")}`;
  const computed = computeTotals(items, isInterState);
  const totals =
    items.length > 0
      ? computed
      : { ...computed, grandTotal: Number(declaredGrandTotal) || 0, taxableTotal: Number(declaredGrandTotal) || 0 };
  const linkedOrder =
    orderId && mongoose.Types.ObjectId.isValid(orderId)
      ? await SupplierSalesOrder.findOne({ _id: orderId, supplierUserId }).select("branchId").lean()
      : null;

  const bill = await SupplierSaleBill.create({
    supplierUserId,
    buyerCompanyId: buyerId,
    branchId: linkedOrder?.branchId || null,
    supplierId: conn.supplierId,
    billNo: finalBillNo,
    source: "UPLOADED",
    status: "SUBMITTED",
    orderId: orderId && mongoose.Types.ObjectId.isValid(orderId) ? orderId : null,
    poNumber,
    billDate: billDate || new Date().toISOString().slice(0, 10),
    dueDate,
    paymentTerms,
    isInterState,
    transportRef,
    ewayBillNo,
    notes,
    attachment: attachment?.name ? { ...attachment, uploadedAt: new Date() } : undefined,
    items,
    totals,
  });

  await SupplierLedgerEntry.create({
    supplierUserId,
    buyerCompanyId: buyerId,
    date: bill.billDate,
    entryType: "SALE_BILL",
    refNo: finalBillNo,
    description: `Sale bill uploaded${poNumber ? ` for ${poNumber}` : ""}`,
    debit: totals.grandTotal,
    credit: 0,
  });

  return formatBill(bill);
};

const addLedgerEntry = async (req, payload) => {
  const { supplierUserId, activeConnections = [] } = req;
  const conn = activeConnections.find((c) => String(c.buyerCompanyId?._id || c.buyerCompanyId) === String(payload.buyerId));
  if (!conn) throw new ApiError(403, "Buyer is not connected to your Supplier Panel");

  const entry = await SupplierLedgerEntry.create({
    supplierUserId,
    buyerCompanyId: payload.buyerId,
    date: payload.date || new Date().toISOString().slice(0, 10),
    entryType: payload.entryType || "PAYMENT",
    refNo: payload.refNo || "",
    description: payload.description || "",
    debit: Math.max(0, round2(Number(payload.debit) || 0)),
    credit: Math.max(0, round2(Number(payload.credit) || 0)),
    paymentMode: payload.paymentMode || "",
  });

  return { ...entry.toObject(), id: String(entry._id), buyerId: String(entry.buyerCompanyId), isManual: true };
};

const deleteLedgerEntry = async (supplierUserId, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ApiError(400, "ERP synced ledger entries cannot be deleted from the Supplier Panel");
  }
  const deleted = await SupplierLedgerEntry.findOneAndDelete({ _id: id, supplierUserId });
  if (!deleted) throw new ApiError(404, "Ledger entry not found");
  return { deleted: true };
};

const respondCreditNote = async (req, id, action, { approvedAmount, supplierRemarks = "" } = {}) => {
  const { supplierUser, supplierUserId, supplierPartyIds = [] } = req;
  const note = await CreditNote.findOne({
    _id: id,
    partyType: "SUPPLIER",
    supplierId: { $in: supplierPartyIds },
  });
  if (!note) throw new ApiError(404, "Credit note not found");

  if (action === "APPROVE") {
    note.isApproved = true;
    note.approvedAt = new Date();
    note.approvedByName = supplierUser.businessName || supplierUser.username;
    note.approvalNote = supplierRemarks.trim() || "Approved by supplier";
    await note.save();

    const finalAmt = approvedAmount !== undefined && approvedAmount !== "" ? Number(approvedAmount) : note.totalAmount;
    await SupplierLedgerEntry.create({
      supplierUserId,
      buyerCompanyId: note.companyId,
      date: new Date().toISOString().slice(0, 10),
      entryType: "CREDIT_NOTE",
      refNo: note.creditNoteNo,
      description: `Approved credit note — ${supplierRemarks || note.notes || "Credit Note"}`,
      debit: 0,
      credit: Math.max(0, round2(finalAmt || 0)),
    });
  } else {
    note.status = "CANCELLED";
    note.cancelledAt = new Date();
    note.cancelReason = supplierRemarks.trim() || "Rejected by supplier";
    note.approvalNote = note.cancelReason;
    await note.save();
  }

  return { id: String(note._id), status: action === "APPROVE" ? "APPROVED" : "REJECTED" };
};

const fillInventoryFromCreditNote = async (req, id) => {
  const { supplierUserId, supplierPartyIds = [] } = req;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ApiError(400, "Invalid credit note id");
  }

  const note = await CreditNote.findOne({
    _id: id,
    partyType: "SUPPLIER",
    supplierId: { $in: supplierPartyIds },
  });
  if (!note) throw new ApiError(404, "Credit note not found");
  if (note.status === "CANCELLED") {
    throw new ApiError(400, "Cannot fill inventory from a rejected credit note");
  }
  if (note.inventoryFilled) {
    throw new ApiError(400, "Inventory has already been filled from this credit note");
  }

  const items = Array.isArray(note.items) ? note.items : [];
  if (items.length === 0) {
    throw new ApiError(400, "This credit note has no line items to fill inventory");
  }

  let updatedCount = 0;
  let createdCount = 0;

  for (const it of items) {
    const qty = Math.max(0, Math.round(Number(it.qty || it.returnQty || 0)));
    if (qty <= 0) continue;

    const productName = String(it.productName || it.name || "Returned Item").trim();
    const batchNo = String(it.batchNo || it.batch || `CN-${note.creditNoteNo}`)
      .trim()
      .toUpperCase();
    const sku = String(
      it.sku ||
        productName
          .replace(/[^a-zA-Z0-9]+/g, "")
          .toUpperCase()
          .slice(0, 12) ||
        "ITEM",
    )
      .trim()
      .toUpperCase();
    const rate = Math.max(0, Number(it.rate || 0));
    const mrp = Math.max(0, Number(it.mrp || rate || 0));
    const gstPercent = Math.max(0, Number(it.gstPct || it.gst || 12));
    const expiry = String(it.expiry || "").trim();
    const pack = String(it.pack || "10 Tabs").trim();
    const hsn = String(it.hsn || "3004").trim();

    const escName = productName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const existing = await SupplierInventoryBatch.findOne({
      supplierUserId,
      batchNo,
      $or: [
        ...(it.sku ? [{ sku }] : []),
        { productName: new RegExp(`^${escName}$`, "i") },
      ],
    });

    if (existing) {
      existing.qty = Number(existing.qty || 0) + qty;
      existing.isRecentlyUpdated = true;
      await existing.save();
      updatedCount += 1;
    } else {
      await SupplierInventoryBatch.findOneAndUpdate(
        { supplierUserId, sku, batchNo },
        {
          $inc: { qty },
          $setOnInsert: {
            productName,
            manufacturer: "Returned Stock",
            expiry: expiry || new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 7),
            hsn,
            pack,
            mrp,
            ptr: rate,
            gstPercent,
            freeQty: 0,
            reorderLevel: 50,
            source: "MANUAL",
          },
          $set: { isRecentlyUpdated: true },
        },
        { upsert: true, new: true },
      );
      createdCount += 1;
    }
  }

  note.inventoryFilled = true;
  note.inventoryFilledAt = new Date();
  await note.save();

  return {
    id: String(note._id),
    inventoryFilled: true,
    inventoryFilledAt: note.inventoryFilledAt,
    updatedCount,
    createdCount,
  };
};

const uploadDebitNote = async (req, payload) => {
  const { supplierUserId, activeConnections = [] } = req;
  const conn = activeConnections.find((c) => String(c.buyerCompanyId?._id || c.buyerCompanyId) === String(payload.buyerId));
  if (!conn) throw new ApiError(403, "Buyer is not connected to your Supplier Panel");

  const taxable = Math.max(0, round2(Number(payload.taxableAmount) || 0));
  const gst = Math.max(0, Number(payload.gstPercent) || 0);
  const totalAmount = round2(taxable * (1 + gst / 100));
  if (totalAmount <= 0) throw new ApiError(400, "Debit note amount must be greater than 0");

  const count = await SupplierDebitNote.countDocuments({ supplierUserId });
  const dnNumber = (payload.dnNumber || "").trim() || `DN-${new Date().getFullYear()}-${String(count + 1).padStart(4, "0")}`;

  const doc = await SupplierDebitNote.create({
    supplierUserId,
    buyerCompanyId: payload.buyerId,
    supplierId: conn.supplierId,
    dnNumber,
    linkedBillNo: payload.linkedBillNo || "",
    issueDate: payload.issueDate || new Date().toISOString().slice(0, 10),
    reason: payload.reason || "RATE_DIFF",
    reasonLabel: payload.reasonLabel || payload.reason || "Debit Adjustment",
    taxableAmount: taxable,
    gstPercent: gst,
    totalAmount,
    status: "SUBMITTED",
    notes: payload.notes || "",
    attachment: payload.attachment?.name ? { ...payload.attachment, uploadedAt: new Date() } : undefined,
  });

  await SupplierLedgerEntry.create({
    supplierUserId,
    buyerCompanyId: payload.buyerId,
    date: doc.issueDate,
    entryType: "DEBIT_NOTE",
    refNo: dnNumber,
    description: `${doc.reasonLabel}${doc.linkedBillNo ? ` (Ref: ${doc.linkedBillNo})` : ""}`,
    debit: totalAmount,
    credit: 0,
  });

  return formatDebitNote(doc);
};

const dispatchSaleBill = async (req, billId, payload = {}) => {
  const { supplierUserId } = req;
  if (!mongoose.Types.ObjectId.isValid(billId)) {
    throw new ApiError(400, "Invalid sale bill id");
  }

  const bill = await SupplierSaleBill.findOne({ _id: billId, supplierUserId });
  if (!bill) throw new ApiError(404, "Sale bill not found");
  if (bill.status === "DISPATCHED") {
    throw new ApiError(400, "Sale bill has already been dispatched");
  }
  if (bill.status === "DRAFT") {
    throw new ApiError(400, "Cannot dispatch a draft sale bill");
  }

  const linkedOrder = bill.orderId
    ? await SupplierSalesOrder.findById(bill.orderId)
    : null;

  const originBranchId = bill.branchId || linkedOrder?.branchId || null;

  const [company, branch] = await Promise.all([
    Company.findById(bill.buyerCompanyId)
      .select("name legalName code gstNumber drugLicenseNumber address phone mobile email workspaceId createdBy")
      .lean(),
    originBranchId
      ? Branch.findById(originBranchId).select("name branchCode address phone").lean()
      : null,
  ]);

  if (!company) throw new ApiError(404, "Destination buyer company not found");

  const destination = buildDestinationSnapshot(company, branch);
  const transportRef = String(payload.transportRef ?? bill.transportRef ?? "").trim();
  const ewayBillNo = String(payload.ewayBillNo ?? bill.ewayBillNo ?? "").trim();
  const dispatchBoxCount = Math.max(1, Math.round(Number(payload.boxCount ?? bill.dispatchBoxCount ?? 1) || 1));

  // Send into the buyer's Incoming Purchases queue (routed to the exact origin branchId)
  // Buyer reviews and clicks Accept to materialize the ERP Purchase Bill.
  bill.branchId = originBranchId || null;
  bill.status = "DISPATCHED";
  bill.inwardStatus = "PENDING";
  bill.inwardRejectionReason = null;
  bill.transportRef = transportRef;
  bill.ewayBillNo = ewayBillNo;
  bill.dispatchBoxCount = dispatchBoxCount;
  bill.dispatchedAt = new Date();
  bill.destination = destination;
  await bill.save();

  if (linkedOrder) {
    linkedOrder.status = "DISPATCHED";
    linkedOrder.linkedBillIds = Array.from(
      new Set([...(linkedOrder.linkedBillIds || []), bill.billNo]),
    );
    await linkedOrder.save();
  }

  return formatBill(bill, destination);
};

export default {
  getBootstrap,
  getInventoryPage,
  updateProfile,
  importInventory,
  updateInventoryBatch,
  clearRecentInventoryFlags,
  updateOrderStatus,
  createSaleBill,
  updateSaleBill,
  uploadSaleBill,
  dispatchSaleBill,
  addLedgerEntry,
  deleteLedgerEntry,
  respondCreditNote,
  fillInventoryFromCreditNote,
  uploadDebitNote,
};


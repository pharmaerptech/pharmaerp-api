import mongoose from "mongoose";
import ApiError from "../../../../utils/ApiError.js";
import Supplier from "../../../parties/suppliers/models/supplier.model.js";
import SupplierConnection from "../../../../apps/supplier/auth/models/supplierConnection.model.js";
import { SUPPLIER_CONNECTION_STATUS } from "../../../../apps/supplier/auth/constants/supplierAuth.constant.js";
import SupplierSalesOrder from "../../../../apps/supplier/orders/models/supplierOrder.model.js";

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const computeOrderTotals = (items = []) => {
  let subtotal = 0;
  let gstAmount = 0;

  for (const item of items) {
    const qty = Math.max(0, Number(item.orderedQty) || 0);
    const rate = Math.max(0, Number(item.rate) || 0);
    const gstPct = Math.max(0, Number(item.gstPercent) || 0);
    const lineSub = qty * rate;
    subtotal += lineSub;
    gstAmount += (lineSub * gstPct) / 100;
  }

  return {
    subtotal: round2(subtotal),
    gstAmount: round2(gstAmount),
    grandTotal: round2(subtotal + gstAmount),
  };
};

const formatPurchaseOrder = (doc, connectionMap = new Map()) => {
  const supplierObj = doc.supplierId && typeof doc.supplierId === "object" ? doc.supplierId : null;
  const supplierIdStr = String(supplierObj?._id || doc.supplierId);
  const connStatus = connectionMap.get(supplierIdStr) || "NONE";
  const isUsingPharmaErp = Boolean(supplierObj?.isUsingPharmaErp);
  const isSyncedToPanel =
    doc.status !== "DRAFT" && Boolean(doc.supplierUserId) && !isUsingPharmaErp;
  const totals = computeOrderTotals(doc.items || []);
  const items = (doc.items || []).map((it) => {
    const orderedQty = Number(it.orderedQty) || 0;
    const billedQty = Number(it.billedQty) || 0;
    const rate = Number(it.rate) || 0;
    const gstPercent = Number(it.gstPercent) || 0;
    const taxable = round2(orderedQty * rate);
    return {
      sku: it.sku || "",
      productName: it.productName || "",
      hsn: it.hsn || "3004",
      pack: it.pack || "",
      orderedQty,
      billedQty,
      rate,
      mrp: Number(it.mrp) || 0,
      gstPercent,
      lineTotal: round2(taxable * (1 + gstPercent / 100)),
    };
  });

  return {
    id: String(doc._id),
    _id: String(doc._id),
    orderNo: doc.orderNo,
    poNumber: doc.poNumber || doc.orderNo,
    orderDate: doc.orderDate,
    expectedDelivery: doc.expectedDelivery || "",
    status: doc.status,
    notes: doc.notes || "",
    linkedBillIds: doc.linkedBillIds || [],
    isSyncedToPanel,
    connectionStatus: isUsingPharmaErp ? "MIGRATED_TO_ERP" : connStatus,
    supplierId: supplierIdStr,
    supplier: {
      id: supplierIdStr,
      businessName: supplierObj?.businessName || "Supplier",
      supplierCode: supplierObj?.supplierCode || "",
      mobile: supplierObj?.mobile || "",
      gstNumber: supplierObj?.gstNumber || "",
      isUsingPharmaErp,
    },
    branchId: doc.branchId?._id ? String(doc.branchId._id) : doc.branchId ? String(doc.branchId) : null,
    branch: doc.branchId && typeof doc.branchId === "object"
      ? { id: String(doc.branchId._id), name: doc.branchId.name, code: doc.branchId.code }
      : null,
    items,
    itemCount: items.length,
    totals,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
};

const buildNextOrderNumbers = async (buyerCompanyId) => {
  const year = new Date().getFullYear();
  const prefixPo = `PO-${year}-`;
  const existingCount = await SupplierSalesOrder.countDocuments({
    buyerCompanyId,
    poNumber: { $regex: `^${prefixPo}` },
  });

  let seq = existingCount + 1;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const padded = String(seq + attempt).padStart(4, "0");
    const poNumber = `${prefixPo}${padded}`;
    const orderNo = `SO-${year}-${padded}`;
    const clash = await SupplierSalesOrder.exists({ buyerCompanyId, poNumber });
    if (!clash) return { poNumber, orderNo };
  }

  const suffix = String(Date.now()).slice(-6);
  return { poNumber: `${prefixPo}${suffix}`, orderNo: `SO-${year}-${suffix}` };
};

const getPurchaseOrderSuppliers = async (companyId) => {
  const connections = await SupplierConnection.find({
    buyerCompanyId: companyId,
    status: SUPPLIER_CONNECTION_STATUS.ACCEPTED,
  })
    .populate(
      "supplierId",
      "businessName supplierCode mobile email gstNumber isUsingPharmaErp isDeleted status",
    )
    .lean();

  return connections
    .map((c) => c.supplierId)
    .filter((s) => s && !s.isDeleted && !s.isUsingPharmaErp)
    .sort((a, b) =>
      String(a.businessName || "").localeCompare(String(b.businessName || "")),
    )
    .map((s) => ({
      id: String(s._id),
      businessName: s.businessName,
      supplierCode: s.supplierCode || "",
      mobile: s.mobile || "",
      email: s.email || "",
      gstNumber: s.gstNumber || "",
      isUsingPharmaErp: false,
      connectionStatus: SUPPLIER_CONNECTION_STATUS.ACCEPTED,
      isPanelConnected: true,
    }));
};

const listPurchaseOrders = async (companyId, query = {}) => {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
  const skip = (page - 1) * limit;

  const baseFilter = { buyerCompanyId: companyId };
  if (query.branchId && query.branchId !== "all" && mongoose.Types.ObjectId.isValid(query.branchId)) {
    baseFilter.branchId = new mongoose.Types.ObjectId(query.branchId);
  }

  const filter = { ...baseFilter };
  if (query.status && query.status !== "all" && query.status !== "ALL") {
    filter.status = query.status;
  }
  if (query.supplierId && mongoose.Types.ObjectId.isValid(query.supplierId)) {
    filter.supplierId = new mongoose.Types.ObjectId(query.supplierId);
  }

  const trimmedSearch = String(query.search || "").trim();
  if (trimmedSearch) {
    const rx = new RegExp(trimmedSearch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const matchingSuppliers = await Supplier.find({
      companyId,
      isDeleted: false,
      $or: [{ businessName: rx }, { supplierCode: rx }, { mobile: rx }, { gstNumber: rx }],
    })
      .select("_id")
      .lean();
    const supplierIds = matchingSuppliers.map((s) => s._id);

    filter.$or = [
      { poNumber: rx },
      { orderNo: rx },
      { notes: rx },
      { "items.productName": rx },
      ...(supplierIds.length > 0 ? [{ supplierId: { $in: supplierIds } }] : []),
    ];
  }

  const [docs, total, allCompanyDocs, connections] = await Promise.all([
    SupplierSalesOrder.find(filter)
      .populate("supplierId", "businessName supplierCode mobile gstNumber isUsingPharmaErp")
      .populate("branchId", "name code")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    SupplierSalesOrder.countDocuments(filter),
    SupplierSalesOrder.find(baseFilter).select("status items").lean(),
    SupplierConnection.find({ buyerCompanyId: companyId })
      .select("supplierId status")
      .lean(),
  ]);

  const connectionMap = new Map();
  for (const c of connections) {
    connectionMap.set(String(c.supplierId), c.status);
  }

  let draft = 0;
  let pending = 0;
  let inProgress = 0;
  let billed = 0;
  let totalValue = 0;
  for (const row of allCompanyDocs) {
    if (row.status === "DRAFT") draft += 1;
    else if (row.status === "PENDING") pending += 1;
    else if (row.status === "ACCEPTED" || row.status === "PARTIAL") inProgress += 1;
    else if (row.status === "BILLED" || row.status === "DISPATCHED") billed += 1;
    if (row.status !== "CANCELLED") {
      totalValue += computeOrderTotals(row.items || []).grandTotal;
    }
  }

  const orders = docs.map((d) => formatPurchaseOrder(d, connectionMap));

  return {
    orders,
    total,
    page,
    limit,
    hasMore: skip + orders.length < total,
    stats: {
      total: allCompanyDocs.length,
      draft,
      pending,
      inProgress,
      billed,
      totalValue: round2(totalValue),
    },
  };
};

const sanitizeItems = (items = []) =>
  items.map((it) => ({
    sku: String(it.sku || "").trim().toUpperCase(),
    productName: String(it.productName || "").trim(),
    hsn: String(it.hsn || "3004").trim() || "3004",
    pack: String(it.pack || "").trim(),
    orderedQty: Number(it.orderedQty),
    billedQty: 0,
    rate: Math.max(0, Number(it.rate) || 0),
    mrp: Math.max(0, Number(it.mrp) || 0),
    gstPercent: Math.max(0, Number(it.gstPercent ?? 0)),
  }));

const loadFormattedOrder = async (companyId, orderId) => {
  const populated = await SupplierSalesOrder.findById(orderId)
    .populate("supplierId", "businessName supplierCode mobile gstNumber isUsingPharmaErp")
    .populate("branchId", "name code")
    .lean();

  const conn = await SupplierConnection.findOne({
    buyerCompanyId: companyId,
    supplierId: populated.supplierId?._id || populated.supplierId,
  })
    .select("status")
    .lean();

  const connMap = new Map([[String(populated.supplierId?._id || populated.supplierId), conn?.status || "NONE"]]);
  return formatPurchaseOrder(populated, connMap);
};

const createPurchaseOrder = async ({ workspaceId, companyId, branchId = null, userId = null }, payload) => {
  const { supplierId, expectedDelivery = "", notes = "", items = [] } = payload;

  const supplier = await Supplier.findOne({
    _id: supplierId,
    companyId,
    isDeleted: false,
  })
    .select("_id isUsingPharmaErp")
    .lean();

  if (!supplier) {
    throw new ApiError(404, "Supplier not found in this company");
  }

  const { poNumber, orderNo } = await buildNextOrderNumbers(companyId);
  const safeBranchId =
    branchId && mongoose.Types.ObjectId.isValid(branchId) ? branchId : null;

  // Always create as DRAFT first; supplierUserId stays null until explicitly sent.
  const created = await SupplierSalesOrder.create({
    supplierUserId: null,
    workspaceId: workspaceId || null,
    buyerCompanyId: companyId,
    branchId: safeBranchId,
    supplierId: supplier._id,
    createdBy: userId || null,
    orderNo,
    poNumber,
    orderDate: new Date().toISOString().slice(0, 10),
    expectedDelivery: String(expectedDelivery || "").trim(),
    status: "DRAFT",
    linkedBillIds: [],
    notes: String(notes || "").trim(),
    items: sanitizeItems(items),
  });

  return loadFormattedOrder(companyId, created._id);
};

const updatePurchaseOrder = async (companyId, orderId, payload) => {
  const order = await SupplierSalesOrder.findOne({
    _id: orderId,
    buyerCompanyId: companyId,
  });

  if (!order) {
    throw new ApiError(404, "Purchase order not found");
  }

  if (order.status !== "DRAFT") {
    throw new ApiError(400, "Only draft purchase orders can be edited");
  }

  if (payload.supplierId) {
    const supplier = await Supplier.findOne({
      _id: payload.supplierId,
      companyId,
      isDeleted: false,
    })
      .select("_id")
      .lean();
    if (!supplier) {
      throw new ApiError(404, "Supplier not found in this company");
    }
    order.supplierId = supplier._id;
  }

  if (payload.expectedDelivery !== undefined) {
    order.expectedDelivery = String(payload.expectedDelivery || "").trim();
  }
  if (payload.notes !== undefined) {
    order.notes = String(payload.notes || "").trim();
  }
  if (Array.isArray(payload.items)) {
    order.items = sanitizeItems(payload.items);
  }

  await order.save();
  return loadFormattedOrder(companyId, order._id);
};

const sendPurchaseOrder = async (companyId, orderId) => {
  const order = await SupplierSalesOrder.findOne({
    _id: orderId,
    buyerCompanyId: companyId,
  });

  if (!order) {
    throw new ApiError(404, "Purchase order not found");
  }

  if (order.status !== "DRAFT") {
    throw new ApiError(400, `Purchase order is already ${order.status}`);
  }

  if (!order.items || order.items.length === 0) {
    throw new ApiError(400, "Add at least one item before sending this PO");
  }

  const supplier = await Supplier.findOne({
    _id: order.supplierId,
    companyId,
    isDeleted: false,
  })
    .select("isUsingPharmaErp")
    .lean();

  if (!supplier) {
    throw new ApiError(404, "Supplier not found in this company");
  }

  let supplierUserId = null;
  if (!supplier.isUsingPharmaErp) {
    const conn = await SupplierConnection.findOne({
      buyerCompanyId: companyId,
      supplierId: order.supplierId,
      status: SUPPLIER_CONNECTION_STATUS.ACCEPTED,
    })
      .select("supplierUserId")
      .lean();
    if (conn?.supplierUserId) {
      supplierUserId = conn.supplierUserId;
    }
  }

  order.supplierUserId = supplierUserId;
  order.status = "PENDING";
  order.orderDate = new Date().toISOString().slice(0, 10);
  await order.save();

  return loadFormattedOrder(companyId, order._id);
};

const cancelPurchaseOrder = async (companyId, orderId) => {
  const order = await SupplierSalesOrder.findOne({
    _id: orderId,
    buyerCompanyId: companyId,
  });

  if (!order) {
    throw new ApiError(404, "Purchase order not found");
  }

  if (["BILLED", "DISPATCHED", "CANCELLED"].includes(order.status)) {
    throw new ApiError(
      400,
      `Cannot cancel order in ${order.status} status`,
    );
  }

  order.status = "CANCELLED";
  await order.save();

  const populated = await SupplierSalesOrder.findById(order._id)
    .populate("supplierId", "businessName supplierCode mobile gstNumber isUsingPharmaErp")
    .populate("branchId", "name code")
    .lean();

  const conn = await SupplierConnection.findOne({
    buyerCompanyId: companyId,
    supplierId: order.supplierId,
  })
    .select("status")
    .lean();

  const connMap = new Map([[String(order.supplierId), conn?.status || "NONE"]]);
  return formatPurchaseOrder(populated, connMap);
};

export default {
  getPurchaseOrderSuppliers,
  listPurchaseOrders,
  createPurchaseOrder,
  updatePurchaseOrder,
  sendPurchaseOrder,
  cancelPurchaseOrder,
};


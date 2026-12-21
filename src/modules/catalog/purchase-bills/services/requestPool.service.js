import mongoose from "mongoose";
import ApiError from "../../../../utils/ApiError.js";
import PurchaseRequestPool from "../models/purchaseRequestPool.model.js";
import purchaseOrderService from "./purchaseOrder.service.js";
import SupplierConnection from "../../../../apps/supplier/auth/models/supplierConnection.model.js";
import { SUPPLIER_CONNECTION_STATUS } from "../../../../apps/supplier/auth/constants/supplierAuth.constant.js";
import SupplierInventoryBatch from "../../../../apps/supplier/inventory/models/supplierInventoryBatch.model.js";
import ProductFacility from "../../products/models/productFacility.model.js";

const escapeRx = (s) => String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const formatRequestItem = (doc, connectedSupplierIds = new Set()) => {
  const supObj =
    doc.preferredSupplierId && typeof doc.preferredSupplierId === "object"
      ? doc.preferredSupplierId
      : null;
  const supId = supObj?._id
    ? String(supObj._id)
    : doc.preferredSupplierId
      ? String(doc.preferredSupplierId)
      : "";
  const branchObj =
    doc.branchId && typeof doc.branchId === "object" ? doc.branchId : null;

  return {
    id: String(doc._id),
    productId: doc.productId ? String(doc.productId) : "",
    sku: doc.sku || "",
    productName: doc.productName,
    pack: doc.pack || "",
    hsn: doc.hsn || "3004",
    requestedQty: Number(doc.requestedQty) || 1,
    rate: Number(doc.rate) || 0,
    mrp: Number(doc.mrp) || 0,
    preferredSupplierId: supId,
    preferredSupplier: supObj
      ? {
          id: supId,
          businessName: supObj.businessName,
          supplierCode: supObj.supplierCode || "",
          mobile: supObj.mobile || "",
          isPanelConnected: connectedSupplierIds.has(supId),
        }
      : null,
    isSupplierPanelReady: Boolean(supId && connectedSupplierIds.has(supId)),
    branchId: branchObj?._id
      ? String(branchObj._id)
      : doc.branchId
        ? String(doc.branchId)
        : "",
    branch: branchObj
      ? { id: String(branchObj._id), name: branchObj.name, code: branchObj.branchCode }
      : null,
    priority: doc.priority || "NORMAL",
    source: doc.source || "MANUAL",
    status: doc.status || "OPEN",
    purchaseOrderId: doc.purchaseOrderId ? String(doc.purchaseOrderId) : "",
    poNumber: doc.poNumber || "",
    notes: doc.notes || "",
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
};

const getConnectedMappings = async (companyId) => {
  const connections = await SupplierConnection.find({
    buyerCompanyId: companyId,
    status: SUPPLIER_CONNECTION_STATUS.ACCEPTED,
  })
    .populate("supplierId", "businessName supplierCode mobile isUsingPharmaErp isDeleted")
    .lean();

  const valid = connections.filter(
    (c) => c.supplierId && !c.supplierId.isDeleted && !c.supplierId.isUsingPharmaErp,
  );

  const connectedSupplierIds = new Set(valid.map((c) => String(c.supplierId._id)));
  const userToSupplierMap = new Map();
  for (const c of valid) {
    userToSupplierMap.set(String(c.supplierUserId), String(c.supplierId._id));
  }

  return { validConnections: valid, connectedSupplierIds, userToSupplierMap };
};

const findBestSupplierMatchForProduct = async (companyId, { productName, sku }) => {
  const { userToSupplierMap } = await getConnectedMappings(companyId);
  const supplierUserIds = Array.from(userToSupplierMap.keys());
  if (supplierUserIds.length === 0) return null;

  const orConditions = [];
  if (sku) orConditions.push({ sku: String(sku).trim().toUpperCase() });
  if (productName) {
    orConditions.push({ productName: new RegExp(`^${escapeRx(productName.trim())}$`, "i") });
  }
  if (orConditions.length === 0) return null;

  const match = await SupplierInventoryBatch.findOne({
    supplierUserId: { $in: supplierUserIds },
    qty: { $gt: 0 },
    $or: orConditions,
  })
    .sort({ qty: -1 })
    .lean();

  if (!match) return null;
  return {
    supplierId: userToSupplierMap.get(String(match.supplierUserId)) || "",
    ptr: Number(match.ptr) || 0,
    mrp: Number(match.mrp) || 0,
    pack: match.pack || "",
    hsn: match.hsn || "3004",
  };
};

const listRequestPool = async (companyId, query = {}) => {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 40));
  const skip = (page - 1) * limit;

  const baseFilter = { companyId };
  if (query.branchId && query.branchId !== "all" && mongoose.Types.ObjectId.isValid(query.branchId)) {
    baseFilter.branchId = new mongoose.Types.ObjectId(query.branchId);
  }

  const filter = { ...baseFilter };
  if (query.status && query.status !== "all" && query.status !== "ALL") {
    filter.status = query.status;
  }
  if (query.priority && query.priority !== "all" && query.priority !== "ALL") {
    filter.priority = query.priority;
  }
  if (query.source && query.source !== "all" && query.source !== "ALL") {
    filter.source = query.source;
  }
  if (query.supplierId === "UNASSIGNED") {
    filter.preferredSupplierId = null;
  } else if (
    query.supplierId &&
    query.supplierId !== "all" &&
    query.supplierId !== "ALL" &&
    mongoose.Types.ObjectId.isValid(query.supplierId)
  ) {
    filter.preferredSupplierId = new mongoose.Types.ObjectId(query.supplierId);
  }
  if (query.search && String(query.search).trim()) {
    const rx = new RegExp(escapeRx(String(query.search).trim()), "i");
    filter.$or = [{ productName: rx }, { sku: rx }, { poNumber: rx }, { notes: rx }];
  }

  const [{ connectedSupplierIds }, docs, total, allDocs] = await Promise.all([
    getConnectedMappings(companyId),
    PurchaseRequestPool.find(filter)
      .populate("preferredSupplierId", "businessName supplierCode mobile")
      .populate("branchId", "name branchCode")
      .sort({ priority: -1, createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    PurchaseRequestPool.countDocuments(filter),
    PurchaseRequestPool.find(baseFilter).select("status priority preferredSupplierId").lean(),
  ]);

  let open = 0;
  let urgent = 0;
  let ready = 0;
  let sentOrDrafted = 0;
  for (const row of allDocs) {
    if (row.status === "OPEN") {
      open += 1;
      if (row.priority === "URGENT") urgent += 1;
      if (row.preferredSupplierId && connectedSupplierIds.has(String(row.preferredSupplierId))) {
        ready += 1;
      }
    } else if (row.status === "PO_DRAFTED" || row.status === "SENT") {
      sentOrDrafted += 1;
    }
  }

  const items = docs.map((d) => formatRequestItem(d, connectedSupplierIds));

  return {
    items,
    total,
    page,
    limit,
    hasMore: skip + items.length < total,
    stats: {
      total: allDocs.length,
      open,
      urgent,
      ready,
      sentOrDrafted,
    },
  };
};

const createRequestPoolItem = async ({ workspaceId, companyId, branchId = null, userId = null }, payload) => {
  const {
    productId = null,
    sku = "",
    productName,
    pack = "",
    hsn = "3004",
    requestedQty = 10,
    rate = 0,
    mrp = 0,
    preferredSupplierId = null,
    priority = "NORMAL",
    source = "MANUAL",
    notes = "",
  } = payload;

  const { connectedSupplierIds } = await getConnectedMappings(companyId);

  let resolvedSupplierId =
    preferredSupplierId && mongoose.Types.ObjectId.isValid(preferredSupplierId)
      ? preferredSupplierId
      : null;
  let resolvedRate = Math.max(0, Number(rate) || 0);
  let resolvedMrp = Math.max(0, Number(mrp) || 0);
  let resolvedPack = String(pack || "").trim();
  let resolvedHsn = String(hsn || "3004").trim() || "3004";

  if (!resolvedSupplierId || resolvedRate <= 0) {
    const match = await findBestSupplierMatchForProduct(companyId, { productName, sku });
    if (match) {
      if (!resolvedSupplierId && match.supplierId) resolvedSupplierId = match.supplierId;
      if (resolvedRate <= 0 && match.ptr > 0) resolvedRate = match.ptr;
      if (resolvedMrp <= 0 && match.mrp > 0) resolvedMrp = match.mrp;
      if (!resolvedPack && match.pack) resolvedPack = match.pack;
      if (!resolvedHsn && match.hsn) resolvedHsn = match.hsn;
    }
  }

  const safeBranchId =
    branchId && mongoose.Types.ObjectId.isValid(branchId) ? branchId : null;

  const created = await PurchaseRequestPool.create({
    workspaceId,
    companyId,
    branchId: safeBranchId,
    productId: productId && mongoose.Types.ObjectId.isValid(productId) ? productId : null,
    sku: String(sku || "").trim().toUpperCase(),
    productName: String(productName || "").trim(),
    pack: resolvedPack,
    hsn: resolvedHsn,
    requestedQty: Math.max(1, Math.round(Number(requestedQty) || 1)),
    rate: resolvedRate,
    mrp: resolvedMrp,
    preferredSupplierId: resolvedSupplierId,
    priority,
    source,
    status: "OPEN",
    notes: String(notes || "").trim(),
    createdBy: userId || null,
  });

  const populated = await PurchaseRequestPool.findById(created._id)
    .populate("preferredSupplierId", "businessName supplierCode mobile")
    .populate("branchId", "name branchCode")
    .lean();

  return formatRequestItem(populated, connectedSupplierIds);
};

const updateRequestPoolItem = async (companyId, requestId, payload) => {
  const item = await PurchaseRequestPool.findOne({ _id: requestId, companyId });
  if (!item) throw new ApiError(404, "Request pool item not found");
  if (item.status !== "OPEN") {
    throw new ApiError(400, `Cannot modify item in ${item.status} status`);
  }

  if (payload.requestedQty !== undefined) {
    item.requestedQty = Math.max(1, Math.round(Number(payload.requestedQty) || 1));
  }
  if (payload.rate !== undefined) {
    item.rate = Math.max(0, Number(payload.rate) || 0);
  }
  if (payload.pack !== undefined) {
    item.pack = String(payload.pack || "").trim();
  }
  if (payload.preferredSupplierId !== undefined) {
    item.preferredSupplierId =
      payload.preferredSupplierId && mongoose.Types.ObjectId.isValid(payload.preferredSupplierId)
        ? payload.preferredSupplierId
        : null;
  }
  if (payload.priority !== undefined) {
    item.priority = payload.priority;
  }
  if (payload.notes !== undefined) {
    item.notes = String(payload.notes || "").trim();
  }
  if (payload.status === "CANCELLED") {
    item.status = "CANCELLED";
  }

  await item.save();

  const { connectedSupplierIds } = await getConnectedMappings(companyId);
  const populated = await PurchaseRequestPool.findById(item._id)
    .populate("preferredSupplierId", "businessName supplierCode mobile")
    .populate("branchId", "name branchCode")
    .lean();

  return formatRequestItem(populated, connectedSupplierIds);
};

const deleteRequestPoolItem = async (companyId, requestId) => {
  const item = await PurchaseRequestPool.findOne({ _id: requestId, companyId });
  if (!item) throw new ApiError(404, "Request pool item not found");
  if (!["OPEN", "CANCELLED"].includes(item.status)) {
    throw new ApiError(400, "Cannot delete an item that has already been converted to a PO");
  }
  await item.deleteOne();
  return { deleted: true, id: String(requestId) };
};

const importLowStockToPool = async ({ workspaceId, companyId, branchId = null, userId = null }, { threshold = 10, limit = 50 } = {}) => {
  const pfFilter = {
    workspaceId,
    isDeleted: false,
    qoh: { $lt: Math.max(1, Number(threshold) || 10) },
  };
  if (branchId && branchId !== "all" && mongoose.Types.ObjectId.isValid(branchId)) {
    pfFilter.facility_id = new mongoose.Types.ObjectId(branchId);
  }

  const [lowFacilities, openPoolDocs, { userToSupplierMap }] = await Promise.all([
    ProductFacility.find(pfFilter)
      .populate("product_id", "name productCode pack mrp ptr hsnCode isDeleted")
      .sort({ qoh: 1 })
      .limit(Math.min(100, Math.max(1, Number(limit) || 50)))
      .lean(),
    PurchaseRequestPool.find({ companyId, status: "OPEN" }).select("productName sku").lean(),
    getConnectedMappings(companyId),
  ]);

  const existingNames = new Set(
    openPoolDocs.map((d) => String(d.productName || "").trim().toLowerCase()),
  );
  const supplierUserIds = Array.from(userToSupplierMap.keys());
  const supplierBatches =
    supplierUserIds.length > 0
      ? await SupplierInventoryBatch.find({
          supplierUserId: { $in: supplierUserIds },
          qty: { $gt: 0 },
        })
          .sort({ qty: -1 })
          .lean()
      : [];

  const batchByName = new Map();
  for (const b of supplierBatches) {
    const key = String(b.productName || "").trim().toLowerCase();
    if (key && !batchByName.has(key)) batchByName.set(key, b);
  }

  const toInsert = [];
  const seenBatchNames = new Set();

  for (const pf of lowFacilities) {
    const prod = pf.product_id;
    if (!prod || prod.isDeleted || !prod.name) continue;
    const key = String(prod.name).trim().toLowerCase();
    if (existingNames.has(key) || seenBatchNames.has(key)) continue;
    seenBatchNames.add(key);

    const supBatch = batchByName.get(key);
    const currentQoh = Math.max(0, Number(pf.qoh) || 0);
    const suggestedQty = Math.max(10, 20 - currentQoh);

    toInsert.push({
      workspaceId,
      companyId,
      branchId: pf.facility_id || (branchId && mongoose.Types.ObjectId.isValid(branchId) ? branchId : null),
      productId: prod._id,
      sku: String(prod.productCode || pf.itemCode || "").trim().toUpperCase(),
      productName: prod.name,
      pack: prod.pack || supBatch?.pack || "",
      hsn: prod.hsnCode || supBatch?.hsn || "3004",
      requestedQty: suggestedQty,
      rate: Number(supBatch?.ptr ?? prod.ptr ?? 0),
      mrp: Number(supBatch?.mrp ?? prod.mrp ?? 0),
      preferredSupplierId: supBatch ? userToSupplierMap.get(String(supBatch.supplierUserId)) || null : null,
      priority: currentQoh <= 2 ? "URGENT" : "NORMAL",
      source: "LOW_STOCK",
      status: "OPEN",
      notes: `Low stock alert (Current QOH: ${currentQoh})`,
      createdBy: userId || null,
    });
  }

  if (toInsert.length > 0) {
    await PurchaseRequestPool.insertMany(toInsert);
  }

  return { addedCount: toInsert.length };
};

const convertPoolToPurchaseOrders = async (
  { workspaceId, companyId, branchId = null, userId = null },
  { requestIds = [], supplierId = "", sendImmediately = true, expectedDelivery = "", notes = "" },
) => {
  const validIds = requestIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
  if (validIds.length === 0) {
    throw new ApiError(400, "Select at least one open request item");
  }

  const [{ connectedSupplierIds }, poolItems] = await Promise.all([
    getConnectedMappings(companyId),
    PurchaseRequestPool.find({
      _id: { $in: validIds },
      companyId,
      status: "OPEN",
    }),
  ]);

  if (poolItems.length === 0) {
    throw new ApiError(404, "No eligible open requests found for conversion");
  }

  const overrideSupplierId =
    supplierId && mongoose.Types.ObjectId.isValid(supplierId) ? supplierId : "";

  if (overrideSupplierId && !connectedSupplierIds.has(overrideSupplierId)) {
    throw new ApiError(400, "Selected supplier is not connected to the Supplier Panel");
  }

  // Group items by target connected supplier
  const groups = new Map();
  for (const item of poolItems) {
    const targetSupplierId =
      overrideSupplierId || (item.preferredSupplierId ? String(item.preferredSupplierId) : "");
    if (!targetSupplierId) {
      throw new ApiError(
        400,
        `Assign a connected supplier for "${item.productName}" before creating a PO`,
      );
    }
    if (!connectedSupplierIds.has(targetSupplierId)) {
      throw new ApiError(
        400,
        `Supplier for "${item.productName}" is not actively connected to Supplier Panel`,
      );
    }
    if (!groups.has(targetSupplierId)) groups.set(targetSupplierId, []);
    groups.get(targetSupplierId).push(item);
  }

  const createdOrders = [];

  for (const [targetSupplierId, groupItems] of groups.entries()) {
    const poItems = groupItems.map((it) => ({
      sku: it.sku || "",
      productName: it.productName,
      hsn: it.hsn || "3004",
      pack: it.pack || "",
      orderedQty: Math.max(1, Number(it.requestedQty) || 1),
      rate: Math.max(0, Number(it.rate) || 0),
      mrp: Math.max(0, Number(it.mrp) || 0),
      gstPercent: 0,
    }));

    const itemBranchId = groupItems.find((g) => g.branchId)?.branchId || branchId || null;
    const draftPO = await purchaseOrderService.createPurchaseOrder(
      { workspaceId, companyId, branchId: itemBranchId, userId },
      {
        supplierId: targetSupplierId,
        expectedDelivery,
        notes: notes || `Created from Request Pool (${groupItems.length} items)`,
        items: poItems,
      },
    );

    let finalPO = draftPO;
    if (sendImmediately) {
      finalPO = await purchaseOrderService.sendPurchaseOrder(companyId, draftPO.id);
    }

    await PurchaseRequestPool.updateMany(
      { _id: { $in: groupItems.map((g) => g._id) } },
      {
        $set: {
          preferredSupplierId: targetSupplierId,
          status: sendImmediately ? "SENT" : "PO_DRAFTED",
          purchaseOrderId: finalPO.id,
          poNumber: finalPO.poNumber,
        },
      },
    );

    createdOrders.push(finalPO);
  }

  return {
    orders: createdOrders,
    orderCount: createdOrders.length,
    itemCount: poolItems.length,
    sentImmediately: Boolean(sendImmediately),
  };
};

export default {
  listRequestPool,
  createRequestPoolItem,
  updateRequestPoolItem,
  deleteRequestPoolItem,
  importLowStockToPool,
  convertPoolToPurchaseOrders,
};


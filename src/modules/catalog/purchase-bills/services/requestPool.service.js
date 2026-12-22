import mongoose from "mongoose";
import ApiError from "../../../../utils/ApiError.js";
import PurchaseRequestPool from "../models/purchaseRequestPool.model.js";
import purchaseOrderService from "./purchaseOrder.service.js";
import SupplierConnection from "../../../../apps/supplier/auth/models/supplierConnection.model.js";
import { SUPPLIER_CONNECTION_STATUS } from "../../../../apps/supplier/auth/constants/supplierAuth.constant.js";
import SupplierInventoryBatch from "../../../../apps/supplier/inventory/models/supplierInventoryBatch.model.js";
import ProductFacility from "../../products/models/productFacility.model.js";
import Branch from "../../../organization/branches/models/branch.model.js";
import Batch from "../../products/models/batch.model.js";
import WorkspaceProduct from "../../products/models/workspaceProduct.model.js";
import SupplierSaleBill from "../../../../apps/supplier/sale-bills/models/supplierSaleBill.model.js";
import transferOrderService from "../../../transfer-order/services/transferOrder.service.js";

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
    transferOrderId: doc.transferOrderId ? String(doc.transferOrderId) : "",
    transferNo: doc.transferNo || "",
    transferSourceBranchId: doc.transferSourceBranchId ? String(doc.transferSourceBranchId) : "",
    isTransferEligible: !doc.transferOrderId && ["OPEN", "PO_DRAFTED", "SENT"].includes(doc.status || "OPEN"),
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

const getCompanyBranchIds = async (companyId) => {
  if (!companyId) return [];
  const docs = await Branch.find({
    companyId,
    isDeleted: { $ne: true },
  })
    .select("_id")
    .lean();
  return (docs || []).map((b) => b._id);
};

const listRequestPool = async (companyId, query = {}) => {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 40));
  const skip = (page - 1) * limit;

  const companyBranchIds = await getCompanyBranchIds(companyId);
  const companyBranchSet = new Set(companyBranchIds.map((id) => String(id)));

  const baseFilter = { companyId };
  if (query.branchId && query.branchId !== "all" && mongoose.Types.ObjectId.isValid(query.branchId)) {
    if (companyBranchSet.has(String(query.branchId))) {
      baseFilter.branchId = new mongoose.Types.ObjectId(query.branchId);
    } else {
      baseFilter.branchId = { $in: [] };
    }
  } else {
    baseFilter.branchId = { $in: [null, ...companyBranchIds] };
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
  let transferred = 0;
  for (const row of allDocs) {
    if (row.status === "OPEN") {
      open += 1;
      if (row.priority === "URGENT") urgent += 1;
      if (row.preferredSupplierId && connectedSupplierIds.has(String(row.preferredSupplierId))) {
        ready += 1;
      }
    } else if (row.status === "PO_DRAFTED" || row.status === "SENT") {
      sentOrDrafted += 1;
    } else if (row.status === "TRANSFER_CREATED") {
      transferred += 1;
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
      transferred,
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

  let safeBranchId = null;
  if (branchId && mongoose.Types.ObjectId.isValid(branchId)) {
    const ownedBranch = await Branch.findOne({
      _id: branchId,
      companyId,
      isDeleted: { $ne: true },
    })
      .select("_id")
      .lean();
    if (ownedBranch?._id) {
      safeBranchId = ownedBranch._id;
    }
  }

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
  const companyBranchIds = await getCompanyBranchIds(companyId);
  if (companyBranchIds.length === 0) {
    return { addedCount: 0 };
  }
  const companyBranchSet = new Set(companyBranchIds.map((id) => String(id)));

  const pfFilter = {
    workspaceId,
    isDeleted: false,
    qoh: { $lt: Math.max(1, Number(threshold) || 10) },
  };
  if (branchId && branchId !== "all" && mongoose.Types.ObjectId.isValid(branchId)) {
    if (!companyBranchSet.has(String(branchId))) {
      return { addedCount: 0 };
    }
    pfFilter.facility_id = new mongoose.Types.ObjectId(branchId);
  } else {
    pfFilter.facility_id = { $in: companyBranchIds };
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

const parseExpiryTimestamp = (raw) => {
  if (!raw) return Number.MAX_SAFE_INTEGER;
  const str = String(raw).trim();
  if (!str) return Number.MAX_SAFE_INTEGER;

  const slashMatch = str.match(/^(\d{1,2})[/\-](\d{2,4})$/);
  if (slashMatch) {
    const month = parseInt(slashMatch[1], 10);
    let year = parseInt(slashMatch[2], 10);
    if (!Number.isNaN(month) && month >= 1 && month <= 12 && !Number.isNaN(year)) {
      if (year < 100) year += 2000;
      return new Date(year, month, 0, 23, 59, 59, 999).getTime();
    }
  }

  const parsed = new Date(str).getTime();
  return Number.isNaN(parsed) ? Number.MAX_SAFE_INTEGER : parsed;
};

const isExpiredTimestamp = (expiryTs, startOfTodayTs) =>
  expiryTs !== Number.MAX_SAFE_INTEGER && expiryTs < startOfTodayTs;

const pickDefaultSourceBranch = (branches = [], poolItems = [], activeBranchId = null) => {
  if (activeBranchId) {
    const active = branches.find((b) => String(b._id) === String(activeBranchId));
    if (active) return active;
  }

  const destBranchIds = new Set(
    poolItems.map((it) => (it.branchId ? String(it.branchId) : "")).filter(Boolean)
  );
  const warehouseFirst = branches.find(
    (b) =>
      !destBranchIds.has(String(b._id)) &&
      /(main|warehouse|central|store|hq|head)/i.test(String(b.name || ""))
  );
  if (warehouseFirst) return warehouseFirst;

  const nonDest = branches.find((b) => !destBranchIds.has(String(b._id)));
  if (nonDest) return nonDest;

  return (
    branches.find((b) => /(main|warehouse|central|store|hq|head)/i.test(String(b.name || ""))) ||
    branches[0] ||
    null
  );
};

const buildTransferPlan = async (
  { workspaceId, companyId, activeBranchId = null, workAccessLevel = null },
  {
    requestIds = [],
    sourceBranchId = "",
    fallbackDestinationBranchId = "",
    itemQuantities = {},
  }
) => {
  const validIds = (requestIds || []).filter((id) => mongoose.Types.ObjectId.isValid(id));
  if (validIds.length === 0) {
    throw new ApiError(400, "Select at least one request pool item");
  }

  const [branches, poolItems] = await Promise.all([
    Branch.find({ companyId, isDeleted: { $ne: true } })
      .select("_id name branchCode")
      .sort({ name: 1 })
      .lean(),
    PurchaseRequestPool.find({
      _id: { $in: validIds },
      companyId,
      transferOrderId: null,
      status: { $in: ["OPEN", "PO_DRAFTED", "SENT"] },
    })
      .populate("branchId", "name branchCode")
      .lean(),
  ]);

  if (poolItems.length === 0) {
    throw new ApiError(404, "No eligible untransferred request items found");
  }

  if (!branches || branches.length < 2) {
    throw new ApiError(400, "At least two branches are required to create inter-branch transfer orders");
  }

  const isStoreScoped = workAccessLevel === "store" && Boolean(activeBranchId);
  let resolvedSourceBranch = null;

  if (sourceBranchId && mongoose.Types.ObjectId.isValid(sourceBranchId)) {
    resolvedSourceBranch = branches.find((b) => String(b._id) === String(sourceBranchId));
    if (!resolvedSourceBranch) {
      throw new ApiError(404, "Selected source branch not found in this company");
    }
  } else {
    resolvedSourceBranch = pickDefaultSourceBranch(branches, poolItems, activeBranchId);
  }

  if (!resolvedSourceBranch) {
    throw new ApiError(400, "Unable to resolve a source branch");
  }

  if (isStoreScoped && String(resolvedSourceBranch._id) !== String(activeBranchId)) {
    throw new ApiError(403, "Transfer orders can only be dispatched from your current active branch");
  }

  const resolvedSourceId = String(resolvedSourceBranch._id);
  const validFallbackDestId =
    fallbackDestinationBranchId &&
    mongoose.Types.ObjectId.isValid(fallbackDestinationBranchId) &&
    branches.some((b) => String(b._id) === String(fallbackDestinationBranchId))
      ? String(fallbackDestinationBranchId)
      : "";

  const branchById = new Map(branches.map((b) => [String(b._id), b]));

  // Resolve missing WorkspaceProduct IDs by SKU / exact Product Name so manual items also match batches
  const unlinkedItems = poolItems.filter((it) => !it.productId);
  const resolvedProductByRequestId = new Map();
  const allProductIds = new Set(
    poolItems.filter((it) => it.productId).map((it) => String(it.productId))
  );

  if (unlinkedItems.length > 0) {
    const skuList = Array.from(
      new Set(unlinkedItems.map((it) => String(it.sku || "").trim().toUpperCase()).filter(Boolean))
    );
    const nameRegexes = Array.from(
      new Set(unlinkedItems.map((it) => String(it.productName || "").trim()).filter(Boolean))
    ).map((n) => new RegExp(`^${escapeRx(n)}$`, "i"));

    const wpOr = [];
    if (skuList.length > 0) wpOr.push({ productCode: { $in: skuList } });
    if (nameRegexes.length > 0) wpOr.push({ name: { $in: nameRegexes } });

    if (wpOr.length > 0) {
      const matchedProducts = await WorkspaceProduct.find({
        workspaceId,
        isDeleted: { $ne: true },
        $or: wpOr,
      })
        .select("_id name productCode pack rack marketer manufacturer")
        .lean();

      const bySku = new Map();
      const byName = new Map();
      for (const wp of matchedProducts || []) {
        if (wp.productCode) bySku.set(String(wp.productCode).trim().toUpperCase(), wp);
        if (wp.name) byName.set(String(wp.name).trim().toLowerCase(), wp);
      }

      for (const it of unlinkedItems) {
        const skuKey = String(it.sku || "").trim().toUpperCase();
        const nameKey = String(it.productName || "").trim().toLowerCase();
        const wp = (skuKey && bySku.get(skuKey)) || (nameKey && byName.get(nameKey)) || null;
        if (wp?._id) {
          resolvedProductByRequestId.set(String(it._id), String(wp._id));
          allProductIds.add(String(wp._id));
        }
      }
    }
  }

  const productIdList = Array.from(allProductIds);
  const [workspaceProducts, sourceBatches] = await Promise.all([
    productIdList.length > 0
      ? WorkspaceProduct.find({ _id: { $in: productIdList }, isDeleted: { $ne: true } })
          .populate("manufacturer", "name")
          .select("_id name pack rack marketer manufacturer")
          .lean()
      : [],
    productIdList.length > 0
      ? Batch.find({
          workspaceId,
          branch_id: resolvedSourceBranch._id,
          product: { $in: productIdList },
          isDeleted: { $ne: true },
          scrapType: { $in: ["NONE", null] },
          batchQty: { $gt: 0 },
        })
          .select("_id product batchNo originalBatchNo expiryDate batchQty")
          .lean()
      : [],
  ]);

  const productMetaMap = new Map(
    (workspaceProducts || []).map((wp) => {
      const mfr =
        typeof wp.manufacturer === "object"
          ? wp.manufacturer?.name
          : wp.manufacturer;
      return [
        String(wp._id),
        {
          companyName: String(mfr || wp.marketer || "").trim(),
          rack: String(wp.rack || "").trim(),
          pack: String(wp.pack || "").trim(),
        },
      ];
    })
  );

  const now = new Date();
  const startOfTodayTs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

  const batchesByProductId = new Map();
  const remainingByBatchId = new Map();

  for (const b of sourceBatches || []) {
    const expiryTs = parseExpiryTimestamp(b.expiryDate);
    if (isExpiredTimestamp(expiryTs, startOfTodayTs)) continue;

    const pKey = String(b.product);
    if (!batchesByProductId.has(pKey)) batchesByProductId.set(pKey, []);
    batchesByProductId.get(pKey).push({ ...b, _expiryTs: expiryTs });
    remainingByBatchId.set(String(b._id), Number(b.batchQty) || 0);
  }

  for (const list of batchesByProductId.values()) {
    list.sort((a, b) => {
      if (a._expiryTs !== b._expiryTs) return a._expiryTs - b._expiryTs;
      return String(a.batchNo || "").localeCompare(String(b.batchNo || ""));
    });
  }

  const groupsMap = new Map();
  const unassignedItems = [];
  const skippedSameBranchItems = [];

  // Sort URGENT items first so scarce source stock goes to urgent requests before normal ones
  const prioritizedItems = [...poolItems].sort((a, b) => {
    const aUrg = a.priority === "URGENT" ? 0 : 1;
    const bUrg = b.priority === "URGENT" ? 0 : 1;
    if (aUrg !== bUrg) return aUrg - bUrg;
    return new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
  });

  for (const item of prioritizedItems) {
    const itemBranchObj =
      item.branchId && typeof item.branchId === "object" ? item.branchId : null;
    const rawBranchId = itemBranchObj?._id
      ? String(itemBranchObj._id)
      : item.branchId
        ? String(item.branchId)
        : "";
    const destBranchId = rawBranchId || validFallbackDestId;

    if (!destBranchId || !branchById.has(destBranchId)) {
      unassignedItems.push({
        requestId: String(item._id),
        productName: item.productName,
        requestedQty: Number(item.requestedQty) || 1,
        reason: "No requesting branch assigned",
      });
      continue;
    }

    if (destBranchId === resolvedSourceId) {
      skippedSameBranchItems.push({
        requestId: String(item._id),
        productName: item.productName,
        requestedQty: Number(item.requestedQty) || 1,
        branchName: branchById.get(destBranchId)?.name || "Source Branch",
        reason: "Request belongs to the selected source branch",
      });
      continue;
    }

    if (!groupsMap.has(destBranchId)) {
      const destBranch = branchById.get(destBranchId);
      groupsMap.set(destBranchId, {
        destinationBranchId: destBranchId,
        destinationBranch: {
          id: destBranchId,
          name: destBranch.name,
          branchCode: destBranch.branchCode || "",
        },
        items: [],
        transferPayloadItems: [],
        transferableRequestIds: [],
        requestedUnits: 0,
        allocatedUnits: 0,
      });
    }

    const group = groupsMap.get(destBranchId);
    const reqIdStr = String(item._id);
    const rawOverride = itemQuantities?.[reqIdStr];
    const desiredQty =
      rawOverride !== undefined && rawOverride !== null && rawOverride !== ""
        ? Math.max(1, Math.round(Number(rawOverride) || 1))
        : Math.max(1, Number(item.requestedQty) || 1);

    const resolvedProdId = item.productId
      ? String(item.productId)
      : resolvedProductByRequestId.get(reqIdStr) || "";
    const prodMeta = resolvedProdId ? productMetaMap.get(resolvedProdId) || {} : {};
    const candidateBatches = resolvedProdId ? batchesByProductId.get(resolvedProdId) || [] : [];

    let totalAvailableBefore = 0;
    for (const b of candidateBatches) {
      totalAvailableBefore += remainingByBatchId.get(String(b._id)) || 0;
    }

    let remainingNeed = desiredQty;
    const allocations = [];

    for (const b of candidateBatches) {
      if (remainingNeed <= 0) break;
      const bKey = String(b._id);
      const avail = remainingByBatchId.get(bKey) || 0;
      if (avail <= 0) continue;

      const takeQty = Math.min(avail, remainingNeed);
      remainingByBatchId.set(bKey, avail - takeQty);
      remainingNeed -= takeQty;

      allocations.push({
        product: resolvedProdId,
        batch: String(b._id),
        batchNo: b.batchNo,
        originalBatchNo: b.originalBatchNo || b.batchNo,
        expiryDate: b.expiryDate || "",
        availableQty: avail,
        transferQty: takeQty,
        companyName: prodMeta.companyName || "",
        rack: prodMeta.rack || "",
        scrapType: "NONE",
      });

      group.transferPayloadItems.push({
        product: resolvedProdId,
        batch: String(b._id),
        batchNo: b.batchNo,
        originalBatchNo: b.originalBatchNo || b.batchNo,
        transferQty: takeQty,
        scrapType: "NONE",
        companyName: prodMeta.companyName || "",
        rack: prodMeta.rack || "",
      });
    }

    const allocatedQty = desiredQty - remainingNeed;
    const shortfallQty = Math.max(0, desiredQty - allocatedQty);
    let allocationStatus = "READY";
    if (!resolvedProdId) allocationStatus = "UNLINKED_PRODUCT";
    else if (allocatedQty === 0) allocationStatus = "OUT_OF_STOCK";
    else if (allocatedQty < desiredQty) allocationStatus = "PARTIAL";

    group.items.push({
      requestId: reqIdStr,
      productId: resolvedProdId,
      productName: item.productName,
      sku: item.sku || "",
      pack: item.pack || prodMeta.pack || "",
      priority: item.priority || "NORMAL",
      poolStatus: item.status || "OPEN",
      poNumber: item.poNumber || "",
      requestedQty: Number(item.requestedQty) || 1,
      desiredQty,
      availableInSource: totalAvailableBefore,
      allocatedQty,
      shortfallQty,
      allocationStatus,
      allocations,
    });

    group.requestedUnits += desiredQty;
    group.allocatedUnits += allocatedQty;
    if (allocatedQty > 0) {
      group.transferableRequestIds.push(reqIdStr);
    }
  }

  const groups = Array.from(groupsMap.values()).sort((a, b) =>
    a.destinationBranch.name.localeCompare(b.destinationBranch.name)
  );

  const totalAllocatedUnits = groups.reduce((s, g) => s + g.allocatedUnits, 0);
  const totalRequestedUnits = groups.reduce((s, g) => s + g.requestedUnits, 0);

  return {
    sourceBranch: {
      id: resolvedSourceId,
      name: resolvedSourceBranch.name,
      branchCode: resolvedSourceBranch.branchCode || "",
    },
    branches: branches.map((b) => ({
      id: String(b._id),
      name: b.name,
      branchCode: b.branchCode || "",
    })),
    groups,
    unassignedItems,
    skippedSameBranchItems,
    summary: {
      selectedCount: poolItems.length,
      branchOrderCount: groups.filter((g) => g.transferPayloadItems.length > 0).length,
      readyItemCount: groups.reduce(
        (s, g) => s + g.items.filter((it) => it.allocatedQty > 0).length,
        0
      ),
      outOfStockCount: groups.reduce(
        (s, g) => s + g.items.filter((it) => it.allocatedQty === 0).length,
        0
      ),
      totalRequestedUnits,
      totalAllocatedUnits,
      unassignedCount: unassignedItems.length,
      skippedSameBranchCount: skippedSameBranchItems.length,
    },
  };
};

const previewPoolTransfer = async (ctx, payload = {}) => {
  return buildTransferPlan(ctx, payload);
};

const convertPoolToTransferOrders = async (
  { workspaceId, companyId, activeBranchId = null, user = null },
  {
    requestIds = [],
    sourceBranchId = "",
    fallbackDestinationBranchId = "",
    remarks = "",
    itemQuantities = {},
    status = "IN_TRANSIT",
  }
) => {
  const targetStatus = status === "DRAFT" ? "DRAFT" : "IN_TRANSIT";
  const plan = await buildTransferPlan(
    {
      workspaceId,
      companyId,
      activeBranchId,
      workAccessLevel: activeBranchId ? "store" : "business",
    },
    { requestIds, sourceBranchId, fallbackDestinationBranchId, itemQuantities }
  );

  const dispatchGroups = plan.groups.filter((g) => g.transferPayloadItems.length > 0);
  if (dispatchGroups.length === 0) {
    throw new ApiError(
      400,
      "No transferable stock available in the selected source branch for these requests"
    );
  }

  const createdOrders = [];
  let transferredItemCount = 0;

  for (const group of dispatchGroups) {
    const defaultRemark = `Fulfilled ${group.transferableRequestIds.length} Request Pool item${
      group.transferableRequestIds.length === 1 ? "" : "s"
    } for ${group.destinationBranch.name}`;

    const createdOrder = await transferOrderService.createTransferOrder(
      workspaceId,
      {
        sourceBranchId: plan.sourceBranch.id,
        destinationBranchId: group.destinationBranchId,
        transferType: "STANDARD",
        status: targetStatus,
        items: group.transferPayloadItems,
        remarks: String(remarks || "").trim() || defaultRemark,
      },
      user,
      companyId,
      plan.sourceBranch.id
    );

    await PurchaseRequestPool.updateMany(
      { _id: { $in: group.transferableRequestIds }, companyId },
      {
        $set: {
          branchId: group.destinationBranchId,
          status: "TRANSFER_CREATED",
          transferOrderId: createdOrder._id,
          transferNo: createdOrder.transferNo,
          transferSourceBranchId: plan.sourceBranch.id,
        },
      }
    );

    transferredItemCount += group.transferableRequestIds.length;
    createdOrders.push({
      id: String(createdOrder._id),
      transferNo: createdOrder.transferNo,
      destinationBranchId: group.destinationBranchId,
      destinationBranchName: group.destinationBranch.name,
      itemCount: group.transferableRequestIds.length,
      totalQty: group.allocatedUnits,
    });
  }

  return {
    orders: createdOrders,
    orderCount: createdOrders.length,
    itemCount: transferredItemCount,
    status: targetStatus,
    sourceBranch: plan.sourceBranch,
    skippedCount:
      plan.unassignedItems.length +
      plan.skippedSameBranchItems.length +
      plan.summary.outOfStockCount,
  };
};

/**
 * Resolve untransferred Request Pool items connected to a Purchase Bill
 * (primarily via incoming SupplierSaleBill -> PO -> PurchaseRequestPool,
 * with fallback to matching items by productId / SKU / productName).
 */
const findLinkedTransferRequestsForBill = async (bill, companyId) => {
  if (!bill?._id || !companyId) {
    return {
      billId: "",
      purchaseBillNo: "",
      sourceBranchId: "",
      matchMode: "NONE",
      poNumber: "",
      requestIds: [],
      requestCount: 0,
      branchCount: 0,
      branches: [],
    };
  }

  const sourceBranchId = bill.branchId
    ? String(bill.branchId?._id || bill.branchId)
    : "";

  const companyBranches = await Branch.find({
    companyId,
    isDeleted: { $ne: true },
  })
    .select("_id name branchCode")
    .lean();

  const branchById = new Map((companyBranches || []).map((b) => [String(b._id), b]));
  const destBranchIds = (companyBranches || [])
    .map((b) => b._id)
    .filter((id) => !sourceBranchId || String(id) !== sourceBranchId);

  if (destBranchIds.length === 0) {
    return {
      billId: String(bill._id),
      purchaseBillNo: bill.purchaseBillNo || "",
      sourceBranchId,
      matchMode: "NONE",
      poNumber: "",
      requestIds: [],
      requestCount: 0,
      branchCount: 0,
      branches: [],
    };
  }

  let linkedSupBill = null;
  const supLookupClauses = [{ linkedPurchaseBillId: bill._id }];
  if (bill.originSaleInvoiceId) {
    supLookupClauses.unshift({ _id: bill.originSaleInvoiceId });
  }
  linkedSupBill = await SupplierSaleBill.findOne({
    buyerCompanyId: companyId,
    $or: supLookupClauses,
  })
    .select("_id orderId poNumber")
    .lean();

  const baseReqFilter = {
    companyId,
    transferOrderId: null,
    status: { $in: ["OPEN", "PO_DRAFTED", "SENT"] },
    branchId: { $in: destBranchIds },
  };

  let matchedDocs = [];
  let matchMode = "NONE";
  const resolvedPoNo = String(linkedSupBill?.poNumber || "").trim();

  if (linkedSupBill?.orderId || resolvedPoNo) {
    const poClauses = [];
    if (linkedSupBill?.orderId) poClauses.push({ purchaseOrderId: linkedSupBill.orderId });
    if (resolvedPoNo) poClauses.push({ poNumber: resolvedPoNo });

    matchedDocs = await PurchaseRequestPool.find({
      ...baseReqFilter,
      $or: poClauses,
    })
      .select("_id branchId productName requestedQty poNumber")
      .lean();

    if (matchedDocs.length > 0) {
      matchMode = "PO_LINKED";
    }
  }

  if (matchedDocs.length === 0 && Array.isArray(bill.items) && bill.items.length > 0) {
    const prodIds = [];
    const nameRegexes = [];
    const seenNames = new Set();

    for (const it of bill.items) {
      if (it?.productId) {
        const pid = it.productId?._id || it.productId;
        if (mongoose.Types.ObjectId.isValid(pid)) prodIds.push(pid);
      }
      const cleanName = String(it?.name || it?.productName || "").trim();
      const lower = cleanName.toLowerCase();
      if (cleanName && !seenNames.has(lower)) {
        seenNames.add(lower);
        nameRegexes.push(new RegExp(`^${escapeRx(cleanName)}$`, "i"));
      }
    }

    const itemOr = [];
    if (prodIds.length > 0) itemOr.push({ productId: { $in: prodIds } });
    if (nameRegexes.length > 0) itemOr.push({ productName: { $in: nameRegexes } });

    if (itemOr.length > 0) {
      matchedDocs = await PurchaseRequestPool.find({
        ...baseReqFilter,
        $or: itemOr,
      })
        .select("_id branchId productName requestedQty poNumber")
        .lean();

      if (matchedDocs.length > 0) {
        matchMode = "PRODUCT_MATCH";
      }
    }
  }

  const branchSummaryMap = new Map();
  for (const doc of matchedDocs) {
    const bId = doc.branchId ? String(doc.branchId) : "";
    if (!bId) continue;
    const br = branchById.get(bId);
    if (!branchSummaryMap.has(bId)) {
      branchSummaryMap.set(bId, {
        id: bId,
        name: br?.name || "Branch",
        branchCode: br?.branchCode || "",
        itemCount: 0,
        totalQty: 0,
      });
    }
    const entry = branchSummaryMap.get(bId);
    entry.itemCount += 1;
    entry.totalQty += Number(doc.requestedQty) || 0;
  }

  return {
    billId: String(bill._id),
    purchaseBillNo: bill.purchaseBillNo || "",
    sourceBranchId,
    matchMode,
    poNumber: resolvedPoNo,
    requestIds: matchedDocs.map((d) => String(d._id)),
    requestCount: matchedDocs.length,
    branchCount: branchSummaryMap.size,
    branches: Array.from(branchSummaryMap.values()),
  };
};

export default {
  listRequestPool,
  createRequestPoolItem,
  updateRequestPoolItem,
  deleteRequestPoolItem,
  importLowStockToPool,
  convertPoolToPurchaseOrders,
  previewPoolTransfer,
  convertPoolToTransferOrders,
  findLinkedTransferRequestsForBill,
};


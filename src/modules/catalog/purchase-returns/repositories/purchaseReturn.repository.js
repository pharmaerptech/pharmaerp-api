import mongoose from "mongoose";
import PurchaseReturn from "../models/purchaseReturn.model.js";
import CreditNote from "../../../sales/credit-notes/models/creditNote.model.js";
import "../../products/models/workspaceProduct.model.js";
import "../../../platform/global-catalog/manufacturer-master/models/manufacturerMaster.model.js";
import "../../../parties/suppliers/models/supplier.model.js";
import "../../../organization/branches/models/branch.model.js";
import { getISTParts } from "../../../../utils/istDate.js";

/**
 * Create a new purchase return record
 */
const createPurchaseReturn = async (returnData, options = {}) => {
  const purchaseReturn = new PurchaseReturn(returnData);
  return purchaseReturn.save({ session: options.session || null });
};

/**
 * Find single purchase return by ID or return number
 */
const findPurchaseReturnById = async (
  returnId,
  companyId,
  workspaceId,
  session = null
) => {
  const isObjectId = mongoose.Types.ObjectId.isValid(returnId);
  const targetIdFilter = isObjectId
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
      };

  const query = {
    isDeleted: false,
    $and: [
      {
        $or: [
          {
            workspaceId: new mongoose.Types.ObjectId(workspaceId),
            companyId: new mongoose.Types.ObjectId(companyId),
          },
          { "shippingDetails.destinationCompanyId": new mongoose.Types.ObjectId(companyId) },
        ],
      },
      targetIdFilter,
    ],
  };

  const queryBuilder = PurchaseReturn.findOne(query)
    .populate("companyId", "name legalName gstin code")
    .populate(
      "supplierId",
      "businessName contactPerson mobile email gstNumber address drugLicenseNumber"
    )
    .populate("branchId", "name branchCode address")
    .populate("sourceBranchId", "name branchCode address")
    .populate("shippingDetails.destinationCompanyId", "name legalName gstin")
    .populate("shippingDetails.destinationBranchId", "name branchCode address phone")
    .populate("shippingDetails.destinationSupplierId", "businessName name contactPerson mobile phone gstNumber address")
    .populate("shippingDetails.dispatchedBy", "name email")
    .populate("shippingDetails.receivedBy", "name email")
    .populate("createdBy", "name email")
    .populate({
      path: "items.productId",
      select: "name rack marketer manufacturer otcDetails.marketingCompany",
      populate: { path: "manufacturer", select: "name" },
    })
    .lean();

  if (session) {
    queryBuilder.session(session);
  }

  return queryBuilder.exec();
};

/**
 * Query purchase returns with pagination, filters, and sorting
 */
const findPurchaseReturns = async (query = {}, options = {}) => {
  const page = Math.max(1, parseInt(options.page, 10) || 1);
  const limit = Math.max(1, parseInt(options.limit, 10) || 50);
  const skip = (page - 1) * limit;
  const sort = options.sort || { returnDate: -1, createdAt: -1 };
  const includeSummary = options.includeSummary !== false && page === 1;

  const [data, total, summaryAgg] = await Promise.all([
    PurchaseReturn.find(query)
      .populate("companyId", "name legalName gstin code")
      .populate(
        "supplierId",
        "businessName contactPerson mobile gstNumber drugLicenseNumber"
      )
      .populate("branchId", "name branchCode address")
      .populate("sourceBranchId", "name branchCode address")
      .populate("shippingDetails.destinationCompanyId", "name legalName gstin")
      .populate("shippingDetails.destinationBranchId", "name branchCode address phone")
      .populate("shippingDetails.destinationSupplierId", "businessName name contactPerson mobile phone gstNumber address")
      .populate("shippingDetails.receivedBy", "name")
      .populate("createdBy", "name")
      .populate({
        path: "items.productId",
        select: "name rack marketer manufacturer otcDetails.marketingCompany",
        populate: { path: "manufacturer", select: "name" },
      })
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .lean(),
    PurchaseReturn.countDocuments(query),
    includeSummary
      ? PurchaseReturn.aggregate([
          { $match: query },
          {
            $group: {
              _id: null,
              totalDebitValue: { $sum: { $ifNull: ["$grandTotal", 0] } },
              totalGstValue: { $sum: { $ifNull: ["$totalGst", 0] } },
              inTransitCount: {
                $sum: {
                  $cond: [{ $eq: ["$shippingDetails.transitStatus", "IN_TRANSIT"] }, 1, 0],
                },
              },
              receivedCount: {
                $sum: {
                  $cond: [{ $eq: ["$shippingDetails.transitStatus", "RECEIVED"] }, 1, 0],
                },
              },
              scrapCount: {
                $sum: {
                  $cond: [{ $in: ["$returnMotive", ["EXPIRED", "BROKEN"]] }, 1, 0],
                },
              },
              sellableCount: {
                $sum: {
                  $cond: [{ $eq: ["$returnMotive", "SELLABLE"] }, 1, 0],
                },
              },
              approvedCount: {
                $sum: {
                  $cond: [{ $eq: ["$isApproved", true] }, 1, 0],
                },
              },
            },
          },
        ])
      : Promise.resolve([]),
  ]);

  const summary = summaryAgg?.[0]
    ? {
        totalDebitValue: Number(summaryAgg[0].totalDebitValue || 0),
        totalGstValue: Number(summaryAgg[0].totalGstValue || 0),
        inTransitCount: Number(summaryAgg[0].inTransitCount || 0),
        receivedCount: Number(summaryAgg[0].receivedCount || 0),
        scrapCount: Number(summaryAgg[0].scrapCount || 0),
        sellableCount: Number(summaryAgg[0].sellableCount || 0),
        approvedCount: Number(summaryAgg[0].approvedCount || 0),
      }
    : undefined;

  return {
    data,
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
    hasMore: page * limit < total,
    ...(summary ? { summary } : {}),
  };
};

/**
 * Update purchase return
 */
const updatePurchaseReturn = async (
  returnId,
  companyId,
  workspaceId,
  updateData,
  session = null
) => {
  const options = { new: true, runValidators: true };
  if (session) options.session = session;

  return PurchaseReturn.findOneAndUpdate(
    {
      _id: returnId,
      companyId: new mongoose.Types.ObjectId(companyId),
      workspaceId: new mongoose.Types.ObjectId(workspaceId),
      isDeleted: false,
    },
    { $set: updateData },
    options
  );
};

/**
 * Generate sequential return number (e.g. PR-BR01-2026-0001)
 */
const generateNextReturnNo = async (companyId, workspaceId, branchCode = "BR01") => {
  const wId = workspaceId?._id || workspaceId;
  const year = getISTParts(new Date()).year;
  const cleanBranch = String(branchCode || "BR01").trim();
  const prefix = `PR-${cleanBranch}-${year}-`;
  const workspaceObjectId = new mongoose.Types.ObjectId(wId);

  const prDocs = await PurchaseReturn.find({
    workspaceId: workspaceObjectId,
    returnNo: { $regex: `^${prefix}` },
  })
    .select("returnNo")
    .lean();

  let maxSequence = 0;
  for (const doc of prDocs || []) {
    if (doc?.returnNo) {
      const parts = doc.returnNo.split("-");
      const lastSeq = parseInt(parts[parts.length - 1], 10);
      if (!isNaN(lastSeq) && lastSeq > maxSequence) {
        maxSequence = lastSeq;
      }
    }
  }

  let candidateSeq = maxSequence + 1;
  let finalNo = `${prefix}${String(candidateSeq).padStart(4, "0")}`;

  while (await PurchaseReturn.exists({ workspaceId: workspaceObjectId, returnNo: finalNo })) {
    candidateSeq += 1;
    finalNo = `${prefix}${String(candidateSeq).padStart(4, "0")}`;
  }

  return finalNo;
};

/**
 * Generate sequential debit note number (e.g. DN-BR01-2026-0001)
 */
const generateNextDebitNoteNo = async (companyId, workspaceId, branchCode = "BR01") => {
  const wId = workspaceId?._id || workspaceId;
  const year = getISTParts(new Date()).year;
  const cleanBranch = String(branchCode || "BR01").trim();
  const prefix = `DN-${cleanBranch}-${year}-`;
  const workspaceObjectId = new mongoose.Types.ObjectId(wId);

  const dnDocs = await PurchaseReturn.find({
    workspaceId: workspaceObjectId,
    debitNoteNo: { $regex: `^${prefix}` },
  })
    .select("debitNoteNo")
    .lean();

  let maxSequence = 0;
  for (const doc of dnDocs || []) {
    if (doc?.debitNoteNo) {
      const parts = doc.debitNoteNo.split("-");
      const lastSeq = parseInt(parts[parts.length - 1], 10);
      if (!isNaN(lastSeq) && lastSeq > maxSequence) {
        maxSequence = lastSeq;
      }
    }
  }

  let candidateSeq = maxSequence + 1;
  let finalNo = `${prefix}${String(candidateSeq).padStart(4, "0")}`;

  while (await PurchaseReturn.exists({ workspaceId: workspaceObjectId, debitNoteNo: finalNo })) {
    candidateSeq += 1;
    finalNo = `${prefix}${String(candidateSeq).padStart(4, "0")}`;
  }

  return finalNo;
};

/**
 * Generate sequential credit note number for returns (e.g. CN-BR01-2026-0001)
 * Scans both CreditNote and PurchaseReturn collections across workspace to guarantee uniqueness and prevent E11000 duplicate key collisions.
 */
const generateNextCreditNoteNo = async (companyId, workspaceId, branchCode = "BR01") => {
  const wId = workspaceId?._id || workspaceId;
  const year = getISTParts(new Date()).year;
  const cleanBranch = String(branchCode || "BR01").trim();
  const prefix = `CN-${cleanBranch}-${year}-`;
  const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const prefixRegex = new RegExp(`^${escapedPrefix}`);

  const workspaceObjectId = new mongoose.Types.ObjectId(wId);

  // Retrieve candidate numbers from both PurchaseReturn and CreditNote collections
  const [prDocs, cnDocs] = await Promise.all([
    PurchaseReturn.find({
      workspaceId: workspaceObjectId,
      creditNoteNo: { $regex: prefixRegex },
    })
      .select("creditNoteNo")
      .lean(),
    CreditNote.find({
      workspaceId: workspaceObjectId,
      creditNoteNo: { $regex: prefixRegex },
    })
      .select("creditNoteNo")
      .lean(),
  ]);

  const extractSeq = (docNo) => {
    if (!docNo || typeof docNo !== "string") return 0;
    const parts = docNo.split("-");
    const lastSeq = parseInt(parts[parts.length - 1], 10);
    return !isNaN(lastSeq) && lastSeq > 0 ? lastSeq : 0;
  };

  let maxSequence = 0;
  for (const doc of prDocs || []) {
    const seq = extractSeq(doc?.creditNoteNo);
    if (seq > maxSequence) maxSequence = seq;
  }
  for (const doc of cnDocs || []) {
    const seq = extractSeq(doc?.creditNoteNo);
    if (seq > maxSequence) maxSequence = seq;
  }

  let candidateSeq = maxSequence + 1;
  let finalNo = `${prefix}${String(candidateSeq).padStart(4, "0")}`;

  // Collision loop to ensure generated sequence does not clash with any concurrent or existing record
  let collision = await Promise.all([
    CreditNote.exists({
      workspaceId: workspaceObjectId,
      creditNoteNo: finalNo,
    }),
    PurchaseReturn.exists({
      workspaceId: workspaceObjectId,
      creditNoteNo: finalNo,
    }),
  ]);

  while (collision[0] || collision[1]) {
    candidateSeq += 1;
    finalNo = `${prefix}${String(candidateSeq).padStart(4, "0")}`;
    collision = await Promise.all([
      CreditNote.exists({
        workspaceId: workspaceObjectId,
        creditNoteNo: finalNo,
      }),
      PurchaseReturn.exists({
        workspaceId: workspaceObjectId,
        creditNoteNo: finalNo,
      }),
    ]);
  }

  return finalNo;
};

/**
 * Get all confirmed returns referencing a specific purchase bill
 */
const getReturnsForBill = async (purchaseBillId, workspaceId) => {
  return PurchaseReturn.find({
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    "items.purchaseBillId": new mongoose.Types.ObjectId(purchaseBillId),
    status: { $ne: "CANCELLED" },
    isDeleted: false,
  })
    .select("items returnNo debitNoteNo returnDate status")
    .lean();
};

const purchaseReturnRepository = {
  createPurchaseReturn,
  findPurchaseReturnById,
  findPurchaseReturns,
  updatePurchaseReturn,
  generateNextReturnNo,
  generateNextDebitNoteNo,
  generateNextCreditNoteNo,
  getReturnsForBill,
};

export default purchaseReturnRepository;


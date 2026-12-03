import mongoose from "mongoose";
import SalesReturn from "../models/salesReturn.model.js";
import "../../../parties/customers/models/customer.model.js";
import "../../../operations/shifts/shift.model.js";

/**
 * Create a new sales return memo in the dedicated collection
 */
const createSalesReturn = async (returnData, options = {}) => {
  const salesReturn = new SalesReturn(returnData);
  return salesReturn.save({ session: options.session || null });
};

/**
 * Find single sales return by ID or memo number
 */
const findSalesReturnById = async (returnId, companyId, workspaceId, session = null) => {
  const isObjectId = mongoose.Types.ObjectId.isValid(returnId);
  const query = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    isDeleted: false,
    ...(companyId && mongoose.Types.ObjectId.isValid(companyId)
      ? { companyId: new mongoose.Types.ObjectId(companyId) }
      : {}),
    ...(isObjectId
      ? {
          $or: [
            { _id: new mongoose.Types.ObjectId(returnId) },
            { returnNo: returnId },
            { invoiceNo: returnId },
          ],
        }
      : {
          $or: [{ returnNo: returnId }, { invoiceNo: returnId }],
        }),
  };

  const queryBuilder = SalesReturn.findOne(query)
    .populate(
      "customerId",
      "name mobile phone customerCode gstNumber billingAddress advanceBalance creditLimit"
    )
    .populate("branchId", "name branchCode")
    .populate("doctorId", "name doctorCode specialty")
    .populate("shiftId", "shiftNo shiftNumber openedAt status")
    .populate("originalInvoiceId", "invoiceNo grandTotal date billingMode")
    .lean();

  if (session) {
    queryBuilder.session(session);
  }

  return queryBuilder.exec();
};

/**
 * Query sales returns with pagination, filters, and sorting
 */
const findSalesReturns = async (query = {}, options = {}) => {
  const page = Math.max(1, parseInt(options.page, 10) || 1);
  const limit = Math.max(1, parseInt(options.limit, 10) || 50);
  const skip = (page - 1) * limit;
  const sort = options.sort || { date: -1, createdAt: -1 };
  const isSummary = options.isSummary !== false;

  let queryBuilder = SalesReturn.find(query);

  if (isSummary) {
    queryBuilder = queryBuilder.select(
      "_id returnNo invoiceNo debitNoteNo originalInvoiceNo originalInvoiceId customerId doctorId branchId returnDate date createdAt updatedAt billingMode subtotal discount tax roundOff grandTotal returnAmount returnType paymentMethod refundMethod status isApproved approvedAt approvedBy approvedByName approvalNote creditNoteNo creditNoteId isInterCompany returnMotive reason notes"
    );
  }

  const [returns, total] = await Promise.all([
    queryBuilder
      .populate("customerId", "name mobile phone customerCode gstNumber")
      .populate("doctorId", "name doctorCode specialty")
      .populate("branchId", "name branchCode")
      .populate("originalInvoiceId", "invoiceNo grandTotal date")
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .lean(),
    SalesReturn.countDocuments(query),
  ]);

  return {
    returns,
    meta: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    },
  };
};

/**
 * Query customer sales returns with item details and total return amount
 */
const getReturnsByCustomerId = async (
  customerId,
  companyId,
  workspaceId,
  filters = {},
  pagination = {}
) => {
  const page = Math.max(1, parseInt(pagination.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(pagination.limit, 10) || 15));
  const skip = (page - 1) * limit;

  const query = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    isDeleted: false,
  };

  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    query.companyId = new mongoose.Types.ObjectId(companyId);
  }

  if (Array.isArray(customerId)) {
    query.customerId = { $in: customerId.map((id) => new mongoose.Types.ObjectId(id)) };
  } else {
    query.customerId = new mongoose.Types.ObjectId(customerId);
  }

  if (filters.branchId && mongoose.Types.ObjectId.isValid(filters.branchId)) {
    query.branchId = new mongoose.Types.ObjectId(filters.branchId);
  }

  if (filters.search && String(filters.search).trim()) {
    const escaped = String(filters.search)
      .trim()
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(escaped, "i");
    query.$or = [
      { returnNo: regex },
      { invoiceNo: regex },
      { originalInvoiceNo: regex },
      { debitNoteNo: regex },
    ];
  }

  const [returns, total, aggregate] = await Promise.all([
    SalesReturn.find(query)
      .select(
        "_id returnNo invoiceNo debitNoteNo originalInvoiceNo originalInvoiceId customerId branchId date createdAt billingMode subtotal discount tax roundOff grandTotal returnAmount returnType paymentMethod refundMethod payments status isApproved creditNoteNo creditNoteId items"
      )
      .populate("customerId", "name mobile customerCode gender")
      .populate("branchId", "name branchCode")
      .populate("originalInvoiceId", "invoiceNo grandTotal date")
      .sort({ date: -1, createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    SalesReturn.countDocuments(query),
    SalesReturn.aggregate([
      { $match: query },
      {
        $group: {
          _id: null,
          totalAmount: {
            $sum: {
              $abs: {
                $ifNull: ["$grandTotal", { $ifNull: ["$returnAmount", 0] }],
              },
            },
          },
        },
      },
    ]),
  ]);

  const totalReturnAmount = aggregate[0]?.totalAmount || 0;

  return {
    returns,
    total,
    page,
    limit,
    totalReturnAmount,
  };
};

/**
 * Count sales returns matching filter
 */
const countSalesReturns = async (query = {}) => {
  return SalesReturn.countDocuments(query);
};

export default {
  createSalesReturn,
  findSalesReturnById,
  findSalesReturns,
  getReturnsByCustomerId,
  countSalesReturns,
};

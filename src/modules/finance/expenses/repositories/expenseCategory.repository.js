import mongoose from "mongoose";
import ExpenseCategory from "../models/expenseCategory.model.js";
import Expense from "../models/expense.model.js";
import { EXPENSE_STATUS } from "../constants/expense.constant.js";

const escapeRegex = (s) => String(s || "").trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const createCategory = async (payload, options = {}) => {
  const [doc] = await ExpenseCategory.create([payload], {
    session: options.session || null,
  });
  return doc;
};

const findById = async (categoryId, companyId, workspaceId, options = {}) => {
  if (
    !mongoose.Types.ObjectId.isValid(categoryId) ||
    !mongoose.Types.ObjectId.isValid(companyId) ||
    !mongoose.Types.ObjectId.isValid(workspaceId)
  ) {
    return null;
  }
  return ExpenseCategory.findOne({
    _id: categoryId,
    companyId,
    workspaceId,
    isDeleted: false,
  })
    .populate("ledgerAccountId", "accountCode accountName accountNature accountCategory accountGroupId status")
    .session(options.session || null);
};

const findByCode = async (companyId, categoryCode, options = {}) => {
  return ExpenseCategory.findOne({
    companyId,
    categoryCode: String(categoryCode || "").trim().toUpperCase(),
    isDeleted: false,
  }).session(options.session || null);
};

const countByCompany = async (companyId, options = {}) => {
  return ExpenseCategory.countDocuments({ companyId, isDeleted: false }).session(
    options.session || null
  );
};

const listCategories = async (workspaceId, companyId, filters = {}, options = {}) => {
  const query = {
    workspaceId,
    isDeleted: false,
  };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    query.companyId = companyId;
  }
  if (filters.status && filters.status !== "all") {
    query.status = filters.status;
  }
  if (filters.isStoreAllowed === true || filters.isStoreAllowed === "true") {
    query.isStoreAllowed = true;
  }
  if (filters.categoryKind && filters.categoryKind !== "all") {
    query.categoryKind = filters.categoryKind;
  }
  if (filters.search && String(filters.search).trim()) {
    const rx = new RegExp(escapeRegex(filters.search), "i");
    query.$or = [
      { categoryName: rx },
      { categoryCode: rx },
      { description: rx },
    ];
  }

  const page = Math.max(1, parseInt(options.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(options.limit, 10) || 50));
  const skip = (page - 1) * limit;
  const sort = { sortOrder: 1, categoryName: 1 };

  const findQ = ExpenseCategory.find(query)
    .populate("ledgerAccountId", "accountCode accountName accountNature accountCategory accountGroupId status")
    .sort(sort);

  let categories;
  let total;
  if (options.all === true) {
    categories = await findQ.lean();
    total = categories.length;
  } else {
    [categories, total] = await Promise.all([
      findQ.skip(skip).limit(limit).lean(),
      ExpenseCategory.countDocuments(query),
    ]);
  }

  // Attach live spent totals & entry counts for returned categories
  const categoryIds = categories.map((c) => c._id);
  const statsMap = new Map();
  if (categoryIds.length > 0 && filters.includeStats !== false) {
    const match = {
      workspaceId: new mongoose.Types.ObjectId(workspaceId),
      isDeleted: false,
      status: EXPENSE_STATUS.POSTED,
      categoryId: { $in: categoryIds },
    };
    if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
      match.companyId = new mongoose.Types.ObjectId(companyId);
    }
    if (filters.branchId && mongoose.Types.ObjectId.isValid(filters.branchId)) {
      match.branchId = new mongoose.Types.ObjectId(filters.branchId);
    }
    const agg = await Expense.aggregate([
      { $match: match },
      {
        $group: {
          _id: "$categoryId",
          totalSpent: { $sum: "$totalAmount" },
          totalTaxable: { $sum: "$taxableAmount" },
          entryCount: { $sum: 1 },
          lastExpenseDate: { $max: "$expenseDate" },
        },
      },
    ]);
    for (const row of agg) {
      statsMap.set(String(row._id), row);
    }
  }

  const enriched = categories.map((cat) => {
    const st = statsMap.get(String(cat._id));
    return {
      ...cat,
      totalSpent: Math.round((st?.totalSpent || 0) * 100) / 100,
      totalTaxable: Math.round((st?.totalTaxable || 0) * 100) / 100,
      entryCount: st?.entryCount || 0,
      lastExpenseDate: st?.lastExpenseDate || null,
    };
  });

  return {
    categories: enriched,
    total,
    page: options.all === true ? 1 : page,
    limit: options.all === true ? total : limit,
    totalPages: options.all === true ? 1 : Math.ceil(total / limit) || 1,
    hasMore: options.all === true ? false : page * limit < total,
  };
};

const countExpensesForCategory = async (categoryId, companyId, options = {}) => {
  return Expense.countDocuments({
    companyId,
    categoryId,
    isDeleted: false,
  }).session(options.session || null);
};

export default {
  createCategory,
  findById,
  findByCode,
  countByCompany,
  listCategories,
  countExpensesForCategory,
};

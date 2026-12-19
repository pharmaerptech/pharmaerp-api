import mongoose from "mongoose";
import ApiError from "../../../../utils/ApiError.js";
import Account from "../../chart-of-accounts/models/account.model.js";
import AccountGroup from "../../chart-of-accounts/models/accountGroup.model.js";
import accountRepository from "../../chart-of-accounts/repositories/account.repository.js";
import findOrCreateSystemAccount from "../../treasury/shared/findOrCreateSystemAccount.js";
import ExpenseCategory from "../models/expenseCategory.model.js";
import expenseCategoryRepository from "../repositories/expenseCategory.repository.js";
import DEFAULT_EXPENSE_CATEGORIES from "../constants/defaultExpenseCategories.constant.js";
import { EXPENSE_CATEGORY_STATUS } from "../constants/expense.constant.js";

const RESERVED_EXPENSE_CODES = new Set([
  "COGS",
  "PURCHASE-DISCOUNT",
  "EXPIRED-STOCK-LOSS",
]);

const assertValidOperatingExpenseAccount = (account) => {
  if (!account) {
    throw new ApiError(404, "Linked expense ledger account not found");
  }
  if (account.status && account.status !== "active") {
    throw new ApiError(400, `Account '${account.accountName}' is inactive`);
  }
  if (account.accountNature !== "EXPENSE") {
    throw new ApiError(
      400,
      `Account '${account.accountName}' must have nature EXPENSE (got ${account.accountNature}). PREPAID-EXPENSES and Asset/Liability accounts cannot be linked as operating expense categories.`
    );
  }
  if (
    account.accountCategory === "PURCHASE" ||
    RESERVED_EXPENSE_CODES.has(account.accountCode)
  ) {
    throw new ApiError(
      400,
      `Account '${account.accountCode}' is reserved for COGS/Inventory and cannot be used as an operating expense category.`
    );
  }
};

/**
 * Lazily and idempotently seeds the 14 default pharmacy ExpenseCategories for a company,
 * reusing existing seeded COA accounts (RENT-EXPENSE, SALARY-EXPENSE, UTILITY-EXPENSE, BANK-CHARGES).
 */
export const ensureDefaultCategories = async (workspaceId, companyId, userId, options = {}) => {
  if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) return;

  const existingCount = await expenseCategoryRepository.countByCompany(companyId, options);
  if (existingCount > 0) return;

  for (const def of DEFAULT_EXPENSE_CATEGORIES) {
    const existingCat = await expenseCategoryRepository.findByCode(
      companyId,
      def.categoryCode,
      options
    );
    if (existingCat) continue;

    // Resolve or lazily create the linked COA account under OPERATING_EXPENSES
    const ledgerAccount = await findOrCreateSystemAccount(
      workspaceId,
      companyId,
      userId,
      def.accountCode,
      def.accountName,
      "EXPENSE",
      "EXPENSE",
      "OPERATING_EXPENSES",
      "Operating Expenses",
      options.session || null
    );

    try {
      await expenseCategoryRepository.createCategory(
        {
          workspaceId,
          companyId,
          categoryCode: def.categoryCode,
          categoryName: def.categoryName,
          categoryKind: def.categoryKind,
          ledgerAccountId: ledgerAccount._id,
          defaultPaymentMode: def.defaultPaymentMode,
          isGstEligible: def.isGstEligible,
          requiresPayee: def.requiresPayee,
          isStoreAllowed: def.isStoreAllowed,
          iconKey: def.iconKey,
          description: def.description,
          sortOrder: def.sortOrder,
          isSystemCategory: def.isSystemCategory,
          status: EXPENSE_CATEGORY_STATUS.ACTIVE,
          createdBy: userId || null,
        },
        options
      );
    } catch (err) {
      // Ignore concurrent E11000 seeding races cleanly
      if (err?.code !== 11000) throw err;
    }
  }
};

const getCategories = async (
  workspaceId,
  companyId,
  userId,
  query = {},
  { isStoreLevel = false } = {}
) => {
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    await ensureDefaultCategories(workspaceId, companyId, userId);
  }

  const filters = {
    search: query.search,
    status: query.status || "all",
    categoryKind: query.categoryKind,
    branchId: query.branchId,
    includeStats: query.includeStats !== false && query.includeStats !== "false",
    ...(isStoreLevel ? { isStoreAllowed: true, status: EXPENSE_CATEGORY_STATUS.ACTIVE } : {}),
  };

  return expenseCategoryRepository.listCategories(workspaceId, companyId, filters, {
    page: query.page,
    limit: query.limit,
    all: query.all === true || query.all === "true",
  });
};

const createCategory = async (workspaceId, companyId, userId, payload) => {
  if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
    throw new ApiError(400, "Select a single company before creating an expense category.");
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const code = String(payload.categoryCode || "").trim().toUpperCase();
    const existing = await expenseCategoryRepository.findByCode(companyId, code, { session });
    if (existing) {
      throw new ApiError(409, `Expense category code '${code}' already exists.`);
    }

    let ledgerAccount = null;

    if (payload.ledgerAccountId) {
      ledgerAccount = await Account.findOne({
        _id: payload.ledgerAccountId,
        workspaceId,
        companyId,
        isDeleted: false,
      }).session(session);
      assertValidOperatingExpenseAccount(ledgerAccount);
    } else {
      // Auto-create linked EXPENSE COA account under chosen EXPENSE group or OPERATING_EXPENSES
      let targetGroup = null;
      if (payload.accountGroupId) {
        targetGroup = await AccountGroup.findOne({
          _id: payload.accountGroupId,
          workspaceId,
          companyId,
          isDeleted: false,
        }).session(session);
        if (!targetGroup || targetGroup.nature !== "EXPENSE") {
          throw new ApiError(400, "Selected account group must belong to EXPENSE nature.");
        }
      } else {
        targetGroup = await AccountGroup.findOne({
          companyId,
          groupCode: "OPERATING_EXPENSES",
          isDeleted: false,
        }).session(session);
        if (!targetGroup) {
          const [createdGrp] = await AccountGroup.create(
            [
              {
                workspaceId,
                companyId,
                groupCode: "OPERATING_EXPENSES",
                groupName: "Operating Expenses",
                parentGroupId: null,
                nature: "EXPENSE",
                isSystemGroup: true,
                createdBy: userId,
              },
            ],
            { session }
          );
          targetGroup = createdGrp;
        }
      }

      const generatedAccCode = `${code.replace(/[^A-Z0-9]+/g, "-")}-EXP`;
      const existingAcc = await accountRepository.findAccountByCode(
        companyId,
        generatedAccCode,
        { session }
      );
      if (existingAcc) {
        assertValidOperatingExpenseAccount(existingAcc);
        ledgerAccount = existingAcc;
      } else {
        ledgerAccount = await accountRepository.createAccount(
          {
            workspaceId,
            companyId,
            accountCode: generatedAccCode,
            accountName: payload.categoryName.trim(),
            accountGroupId: targetGroup._id,
            accountNature: "EXPENSE",
            accountCategory: "EXPENSE",
            openingBalance: 0,
            openingBalanceType: "dr",
            isSystemAccount: false,
            status: "active",
            createdBy: userId,
          },
          { session }
        );
      }
    }

    const category = await expenseCategoryRepository.createCategory(
      {
        workspaceId,
        companyId,
        categoryCode: code,
        categoryName: payload.categoryName.trim(),
        categoryKind: payload.categoryKind || "GENERAL",
        ledgerAccountId: ledgerAccount._id,
        defaultPaymentMode: payload.defaultPaymentMode || null,
        isGstEligible: Boolean(payload.isGstEligible),
        requiresPayee: Boolean(payload.requiresPayee),
        isStoreAllowed: payload.isStoreAllowed !== false,
        iconKey: payload.iconKey || "receipt",
        description: payload.description || "",
        sortOrder: payload.sortOrder ?? 100,
        isSystemCategory: false,
        status: EXPENSE_CATEGORY_STATUS.ACTIVE,
        createdBy: userId,
      },
      { session }
    );

    await session.commitTransaction();

    return expenseCategoryRepository.findById(category._id, companyId, workspaceId);
  } catch (err) {
    if (typeof session.inTransaction === "function" ? session.inTransaction() : true) {
      await session.abortTransaction();
    }
    throw err;
  } finally {
    session.endSession();
  }
};

const updateCategory = async (categoryId, workspaceId, companyId, userId, payload) => {
  if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
    throw new ApiError(400, "Select a single company before updating an expense category.");
  }

  const category = await ExpenseCategory.findOne({
    _id: categoryId,
    workspaceId,
    companyId,
    isDeleted: false,
  });
  if (!category) {
    throw new ApiError(404, "Expense category not found.");
  }

  const allowed = [
    "categoryName",
    "categoryKind",
    "defaultPaymentMode",
    "isGstEligible",
    "requiresPayee",
    "isStoreAllowed",
    "iconKey",
    "description",
    "sortOrder",
    "status",
  ];
  for (const field of allowed) {
    if (payload[field] !== undefined) {
      category[field] = payload[field] === "" && field === "defaultPaymentMode" ? null : payload[field];
    }
  }
  category.updatedBy = userId;
  await category.save();

  return expenseCategoryRepository.findById(category._id, companyId, workspaceId);
};

const deleteCategory = async (categoryId, workspaceId, companyId, userId) => {
  if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
    throw new ApiError(400, "Select a single company before deleting an expense category.");
  }

  const category = await ExpenseCategory.findOne({
    _id: categoryId,
    workspaceId,
    companyId,
    isDeleted: false,
  });
  if (!category) {
    throw new ApiError(404, "Expense category not found.");
  }
  if (category.isSystemCategory) {
    throw new ApiError(400, "System expense categories cannot be deleted. You may mark them inactive instead.");
  }

  const usedCount = await expenseCategoryRepository.countExpensesForCategory(
    category._id,
    companyId
  );
  if (usedCount > 0) {
    throw new ApiError(
      409,
      `Cannot delete '${category.categoryName}' because ${usedCount} expense(s) reference it. Mark it inactive instead.`
    );
  }

  category.isDeleted = true;
  category.deletedAt = new Date();
  category.deletedBy = userId;
  await category.save();

  return { deleted: true, _id: category._id };
};

export default {
  ensureDefaultCategories,
  getCategories,
  createCategory,
  updateCategory,
  deleteCategory,
  assertValidOperatingExpenseAccount,
};

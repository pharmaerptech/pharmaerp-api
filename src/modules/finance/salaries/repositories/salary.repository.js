import mongoose from "mongoose";
import Expense from "../../expenses/models/expense.model.js";
import {
  EXPENSE_CATEGORY_KIND,
  EXPENSE_PAYMENT_SOURCE_TYPE,
  EXPENSE_STATUS,
} from "../../expenses/constants/expense.constant.js";
import { SALARY_PAYMENT_NATURE } from "../constants/salary.constant.js";

const toObjectId = (value) => {
  if (!value || !mongoose.Types.ObjectId.isValid(value)) return null;
  return new mongoose.Types.ObjectId(value);
};

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const buildSalaryScopeOr = () => [
  { categoryKind: EXPENSE_CATEGORY_KIND.SALARY },
  { employeeId: { $ne: null } },
  { "salaryMeta.paymentNature": { $ne: null } },
];

const listSalaries = async (workspaceId, companyId, filters = {}) => {
  const wsObjId = toObjectId(workspaceId);
  if (!wsObjId) {
    return {
      salaries: [],
      total: 0,
      page: Number(filters.page) || 1,
      limit: Number(filters.limit) || 25,
      hasMore: false,
      summary: {
        voucherCount: 0,
        totalPaidOut: 0,
        cashPaid: 0,
        bankPaid: 0,
        advancesGiven: 0,
        advancesRecovered: 0,
      },
    };
  }

  const andClauses = [{ $or: buildSalaryScopeOr() }];

  const match = {
    workspaceId: wsObjId,
    isDeleted: false,
  };

  if (companyId && companyId !== "all") {
    const compObjId = toObjectId(companyId);
    if (compObjId) match.companyId = compObjId;
  }

  if (filters.branchId && filters.branchId !== "all") {
    const brObjId = toObjectId(filters.branchId);
    if (brObjId) match.branchId = brObjId;
  }

  if (filters.employeeId) {
    const empObjId = toObjectId(filters.employeeId);
    if (empObjId) match.employeeId = empObjId;
  }

  if (filters.paymentNature && filters.paymentNature !== "all") {
    if (filters.paymentNature === SALARY_PAYMENT_NATURE.SALARY) {
      match["salaryMeta.paymentNature"] = {
        $in: [SALARY_PAYMENT_NATURE.SALARY, "MONTHLY_SALARY", "WEEKLY_WAGES", "BONUS_INCENTIVE"],
      };
    } else if (filters.paymentNature === SALARY_PAYMENT_NATURE.ADVANCE) {
      match["salaryMeta.paymentNature"] = {
        $in: [SALARY_PAYMENT_NATURE.ADVANCE, "SALARY_ADVANCE"],
      };
    } else {
      match["salaryMeta.paymentNature"] = filters.paymentNature;
    }
  }

  if (filters.month && /^\d{4}-\d{2}$/.test(filters.month)) {
    const monthPrefix = new RegExp(`^${escapeRegex(filters.month)}`);
    andClauses.push({
      $or: [
        { "salaryMeta.payPeriodMonth": filters.month },
        { "periodMeta.forMonth": filters.month },
        {
          "salaryMeta.payPeriodMonth": { $in: ["", null] },
          istDate: monthPrefix,
        },
      ],
    });
  }

  if (filters.status && filters.status !== "all") {
    match.status = filters.status;
  }

  if (filters.paymentStatus && filters.paymentStatus !== "all") {
    match.paymentStatus = filters.paymentStatus;
  }

  if (filters.search && String(filters.search).trim()) {
    const rx = new RegExp(escapeRegex(String(filters.search).trim()), "i");
    andClauses.push({
      $or: [
        { expenseNumber: rx },
        { title: rx },
        { payeeName: rx },
        { "salaryMeta.employeeNameSnapshot": rx },
        { "salaryMeta.employeeCodeSnapshot": rx },
      ],
    });
  }

  match.$and = andClauses;

  const summaryMatch = { ...match };
  if (!filters.status || filters.status === "all") {
    summaryMatch.status = { $ne: EXPENSE_STATUS.CANCELLED };
  }

  let sortSpec = { expenseDate: -1, createdAt: -1, _id: -1 };
  if (filters.sort === "date_asc") sortSpec = { expenseDate: 1, _id: 1 };
  else if (filters.sort === "amount_desc") sortSpec = { totalAmount: -1, _id: -1 };
  else if (filters.sort === "amount_asc") sortSpec = { totalAmount: 1, _id: 1 };
  else if (filters.sort === "recent") sortSpec = { updatedAt: -1, _id: -1 };

  const page = Math.max(1, Number(filters.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(filters.limit) || 25));
  const skip = (page - 1) * limit;

  const [rows, total, summaryAgg] = await Promise.all([
    Expense.find(match)
      .populate("branchId", "name branchCode")
      .populate("companyId", "name companyCode")
      .populate("employeeId", "employeeCode fullName designation employmentType advanceBalance branchId")
      .populate("categoryId", "categoryCode categoryName categoryKind iconKey")
      .populate("expenseAccountId", "accountCode accountName accountNature")
      .sort(sortSpec)
      .skip(skip)
      .limit(limit)
      .lean(),
    Expense.countDocuments(match),
    Expense.aggregate([
      { $match: summaryMatch },
      {
        $facet: {
          totals: [
            {
              $group: {
                _id: null,
                voucherCount: { $sum: 1 },
                totalPaidOut: { $sum: { $ifNull: ["$paidAmount", 0] } },
                totalDue: { $sum: { $ifNull: ["$dueAmount", 0] } },
                advancesGiven: {
                  $sum: {
                    $cond: [
                      {
                        $in: [
                          "$salaryMeta.paymentNature",
                          [SALARY_PAYMENT_NATURE.ADVANCE, "SALARY_ADVANCE"],
                        ],
                      },
                      { $ifNull: ["$paidAmount", 0] },
                      0,
                    ],
                  },
                },
                advancesRecovered: {
                  $sum: { $ifNull: ["$salaryMeta.advanceRecoveredAmount", 0] },
                },
              },
            },
          ],
          paymentChannels: [
            { $unwind: { path: "$payments", preserveNullAndEmptyArrays: false } },
            { $match: { "payments.status": { $ne: "CANCELLED" } } },
            {
              $group: {
                _id: "$payments.sourceType",
                total: { $sum: "$payments.amount" },
              },
            },
          ],
        },
      },
    ]),
  ]);

  const raw = summaryAgg?.[0]?.totals?.[0] || {};
  const channelMap = new Map(
    (summaryAgg?.[0]?.paymentChannels || []).map((c) => [c._id, c.total])
  );

  return {
    salaries: rows,
    total,
    page,
    limit,
    hasMore: skip + rows.length < total,
    summary: {
      voucherCount: Number(raw.voucherCount) || 0,
      totalPaidOut: Math.round((Number(raw.totalPaidOut) || 0) * 100) / 100,
      totalDue: Math.round((Number(raw.totalDue) || 0) * 100) / 100,
      cashPaid:
        Math.round(
          ((Number(channelMap.get(EXPENSE_PAYMENT_SOURCE_TYPE.CASH_COUNTER)) || 0) +
            (Number(channelMap.get(EXPENSE_PAYMENT_SOURCE_TYPE.COMPANY_CASH)) || 0)) *
            100
        ) / 100,
      bankPaid:
        Math.round((Number(channelMap.get(EXPENSE_PAYMENT_SOURCE_TYPE.BANK_ACCOUNT)) || 0) * 100) /
        100,
      advancesGiven: Math.round((Number(raw.advancesGiven) || 0) * 100) / 100,
      advancesRecovered: Math.round((Number(raw.advancesRecovered) || 0) * 100) / 100,
    },
  };
};

export default {
  listSalaries,
};

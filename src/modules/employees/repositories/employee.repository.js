import mongoose from "mongoose";
import Employee from "../models/employee.model.js";
import Expense from "../../finance/expenses/models/expense.model.js";
import AccountBalance from "../../finance/account-balances/models/accountBalance.model.js";
import { EMPLOYEE_STATUS, SALARY_CYCLE } from "../constants/employee.constant.js";

const toObjectId = (value) => {
  if (!value || !mongoose.Types.ObjectId.isValid(value)) return null;
  return new mongoose.Types.ObjectId(value);
};

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const buildSortSpec = (sortKey = "recent") => {
  switch (sortKey) {
    case "name_asc":
      return { fullName: 1, _id: 1 };
    case "name_desc":
      return { fullName: -1, _id: -1 };
    case "salary_desc":
      return { "salaryConfig.baseSalary": -1, fullName: 1, _id: -1 };
    case "balance_desc":
      return { outstandingAmount: -1, fullName: 1, _id: -1 };
    case "code_asc":
      return { employeeCode: 1, _id: 1 };
    case "recent":
    default:
      return { updatedAt: -1, _id: -1 };
  }
};

const buildMatchFilter = (workspaceId, companyId, filters = {}) => {
  const wsObjId = toObjectId(workspaceId);
  if (!wsObjId) return null;

  const match = {
    workspaceId: wsObjId,
    isDeleted: false,
  };

  if (companyId && companyId !== "all") {
    const compObjId = toObjectId(companyId);
    if (!compObjId) return null;
    match.companyId = compObjId;
  }

  if (filters.branchId && filters.branchId !== "all") {
    const branchObjId = toObjectId(filters.branchId);
    if (!branchObjId) return null;
    match.branchId = branchObjId;
  }

  if (filters.status && filters.status !== "all") {
    match.status = filters.status;
  }

  if (filters.employmentType && filters.employmentType !== "all") {
    match.employmentType = filters.employmentType;
  }

  if (filters.designation && filters.designation !== "all") {
    match.designation = String(filters.designation).trim().toLowerCase();
  }

  if (filters.hasErpAccess === "true" || filters.hasErpAccess === true) {
    match.hasErpAccess = true;
  } else if (filters.hasErpAccess === "false" || filters.hasErpAccess === false) {
    match.hasErpAccess = false;
  }

  if (filters.search && String(filters.search).trim()) {
    const safeRegex = new RegExp(escapeRegex(String(filters.search).trim()), "i");
    match.$or = [
      { fullName: safeRegex },
      { employeeCode: safeRegex },
      { phone: safeRegex },
      { alternatePhone: safeRegex },
      { email: safeRegex },
      { designation: safeRegex },
    ];
  }

  return match;
};

const createEmployee = async (payload, { session = null } = {}) => {
  if (session) {
    const [doc] = await Employee.create([payload], { session });
    return doc;
  }
  return Employee.create(payload);
};

const findById = async (employeeId, workspaceId, companyId = null, options = {}) => {
  if (!mongoose.Types.ObjectId.isValid(employeeId)) return null;

  const query = {
    _id: employeeId,
    isDeleted: false,
  };

  if (workspaceId) query.workspaceId = workspaceId;
  if (companyId && companyId !== "all") query.companyId = companyId;

  let q = Employee.findOne(query);
  if (options.session) q = q.session(options.session);
  if (!options.raw) {
    q = q
      .populate("branchId", "name branchCode code address isActive")
      .populate("companyId", "name legalName code")
      .populate("userId", "fullName email phone userCode isActive")
      .populate("workspaceMemberId", "roleId status isOwner");
  }
  return q;
};

const findByUserInWorkspace = async (
  workspaceId,
  userId,
  excludeEmployeeId = null,
  { session = null } = {}
) => {
  if (!mongoose.Types.ObjectId.isValid(workspaceId) || !mongoose.Types.ObjectId.isValid(userId)) {
    return null;
  }

  const query = {
    workspaceId,
    userId,
    isDeleted: false,
  };

  if (excludeEmployeeId && mongoose.Types.ObjectId.isValid(excludeEmployeeId)) {
    query._id = { $ne: excludeEmployeeId };
  }

  let q = Employee.findOne(query);
  if (session) q = q.session(session);
  return q;
};

const findLinkedUserIdsInWorkspace = async (workspaceId, excludeEmployeeId = null) => {
  if (!mongoose.Types.ObjectId.isValid(workspaceId)) return [];

  const query = {
    workspaceId,
    isDeleted: false,
    userId: { $ne: null },
  };

  if (excludeEmployeeId && mongoose.Types.ObjectId.isValid(excludeEmployeeId)) {
    query._id = { $ne: excludeEmployeeId };
  }

  const rows = await Employee.find(query).select("userId").lean();
  return rows.map((r) => String(r.userId)).filter(Boolean);
};

const listEmployees = async (workspaceId, companyId, filters = {}) => {
  const match = buildMatchFilter(workspaceId, companyId, filters);
  if (!match) {
    return {
      employees: [],
      total: 0,
      page: Number(filters.page) || 1,
      limit: Number(filters.limit) || 25,
      hasMore: false,
      summary: {
        totalEmployees: 0,
        activeCount: 0,
        inactiveCount: 0,
        erpLinkedCount: 0,
        nonErpCount: 0,
        estimatedMonthlyPayroll: 0,
        totalAdvanceHeld: 0,
        totalPayableCr: 0,
        totalAdvanceDr: 0,
        netPayrollBalance: 0,
        netPayrollBalanceType: "settled",
      },
    };
  }

  const fetchAll = filters.all === true || filters.all === "true";
  const page = Math.max(1, Number(filters.page) || 1);
  const limit = fetchAll ? 500 : Math.min(200, Math.max(1, Number(filters.limit) || 25));
  const skip = fetchAll ? 0 : (page - 1) * limit;
  const sort = buildSortSpec(filters.sort);
  const accountBalanceCollection = AccountBalance.collection?.name || "accountbalances";

  const pipeline = [
    { $match: match },
    {
      $lookup: {
        from: accountBalanceCollection,
        localField: "ledgerAccountId",
        foreignField: "accountId",
        as: "_ledgerBalDoc",
        pipeline: [{ $project: { debitTotal: 1, creditTotal: 1, balance: 1, balanceType: 1 } }],
      },
    },
    {
      $addFields: {
        _balDoc: { $arrayElemAt: ["$_ledgerBalDoc", 0] },
        _opAmt: { $ifNull: ["$openingBalance", 0] },
        _opType: { $toLower: { $ifNull: ["$openingBalanceType", "cr"] } },
      },
    },
    {
      $addFields: {
        totalDebit: {
          $cond: [
            { $ne: ["$_balDoc", null] },
            { $ifNull: ["$_balDoc.debitTotal", 0] },
            { $cond: [{ $eq: ["$_opType", "dr"] }, "$_opAmt", 0] },
          ],
        },
        totalCredit: {
          $cond: [
            { $ne: ["$_balDoc", null] },
            { $ifNull: ["$_balDoc.creditTotal", 0] },
            { $cond: [{ $eq: ["$_opType", "cr"] }, "$_opAmt", 0] },
          ],
        },
      },
    },
    {
      $addFields: {
        _netDiff: { $subtract: ["$totalCredit", "$totalDebit"] },
      },
    },
    {
      $addFields: {
        outstandingAmount: { $round: [{ $abs: "$_netDiff" }, 2] },
        balanceType: {
          $cond: [
            { $lte: [{ $abs: "$_netDiff" }, 0.005] },
            "settled",
            { $cond: [{ $gt: ["$_netDiff", 0] }, "cr", "dr"] },
          ],
        },
        payableBalance: {
          $cond: [{ $gt: ["$_netDiff", 0.005] }, { $round: ["$_netDiff", 2] }, 0],
        },
        advanceBalance: {
          $cond: [
            { $lt: ["$_netDiff", -0.005] },
            { $round: [{ $abs: "$_netDiff" }, 2] },
            0,
          ],
        },
      },
    },
    {
      $project: {
        _ledgerBalDoc: 0,
        _balDoc: 0,
        _opAmt: 0,
        _opType: 0,
        _netDiff: 0,
      },
    },
  ];

  if (filters.balanceType && filters.balanceType !== "all") {
    pipeline.push({ $match: { balanceType: String(filters.balanceType).toLowerCase() } });
  }

  pipeline.push({
    $facet: {
      summary: [
        {
          $group: {
            _id: null,
            totalEmployees: { $sum: 1 },
            activeCount: {
              $sum: { $cond: [{ $in: ["$status", [EMPLOYEE_STATUS.ACTIVE, "on_leave"]] }, 1, 0] },
            },
            inactiveCount: {
              $sum: {
                $cond: [{ $in: ["$status", [EMPLOYEE_STATUS.INACTIVE, "resigned"]] }, 1, 0],
              },
            },
            erpLinkedCount: {
              $sum: { $cond: [{ $eq: ["$hasErpAccess", true] }, 1, 0] },
            },
            nonErpCount: {
              $sum: { $cond: [{ $ne: ["$hasErpAccess", true] }, 1, 0] },
            },
            totalAdvanceHeld: {
              $sum: { $ifNull: ["$advanceBalance", 0] },
            },
            totalPayableCr: {
              $sum: { $ifNull: ["$payableBalance", 0] },
            },
            totalAdvanceDr: {
              $sum: { $ifNull: ["$advanceBalance", 0] },
            },
            estimatedMonthlyPayroll: {
              $sum: {
                $cond: [
                  { $in: ["$status", [EMPLOYEE_STATUS.ACTIVE, "on_leave"]] },
                  {
                    $switch: {
                      branches: [
                        {
                          case: { $eq: ["$salaryConfig.salaryCycle", SALARY_CYCLE.WEEKLY] },
                          then: { $multiply: [{ $ifNull: ["$salaryConfig.baseSalary", 0] }, 4] },
                        },
                        {
                          case: { $eq: ["$salaryConfig.salaryCycle", SALARY_CYCLE.DAILY] },
                          then: { $multiply: [{ $ifNull: ["$salaryConfig.baseSalary", 0] }, 26] },
                        },
                      ],
                      default: { $ifNull: ["$salaryConfig.baseSalary", 0] },
                    },
                  },
                  0,
                ],
              },
            },
          },
        },
      ],
      rows: [
        { $sort: sort },
        { $skip: skip },
        { $limit: limit },
        {
          $lookup: {
            from: "branches",
            localField: "branchId",
            foreignField: "_id",
            as: "branchDoc",
            pipeline: [{ $project: { name: 1, branchCode: 1, code: 1 } }],
          },
        },
        {
          $lookup: {
            from: "companies",
            localField: "companyId",
            foreignField: "_id",
            as: "companyDoc",
            pipeline: [{ $project: { name: 1, legalName: 1, code: 1 } }],
          },
        },
        {
          $lookup: {
            from: "users",
            localField: "userId",
            foreignField: "_id",
            as: "userDoc",
            pipeline: [{ $project: { fullName: 1, email: 1, phone: 1, userCode: 1, isActive: 1 } }],
          },
        },
        {
          $addFields: {
            branch: { $arrayElemAt: ["$branchDoc", 0] },
            company: { $arrayElemAt: ["$companyDoc", 0] },
            user: { $arrayElemAt: ["$userDoc", 0] },
          },
        },
        { $project: { branchDoc: 0, companyDoc: 0, userDoc: 0 } },
      ],
    },
  });

  const [facetResult] = await Employee.aggregate(pipeline);

  const rawSummary = facetResult?.summary?.[0] || {};
  const total = Number(rawSummary.totalEmployees) || 0;
  const employees = facetResult?.rows || [];
  const totalPayableCr = Math.round((Number(rawSummary.totalPayableCr) || 0) * 100) / 100;
  const totalAdvanceDr =
    Math.round(
      (Number(rawSummary.totalAdvanceDr ?? rawSummary.totalAdvanceHeld) || 0) * 100
    ) / 100;
  const netDiff = Math.round((totalPayableCr - totalAdvanceDr) * 100) / 100;
  const netPayrollBalance = Math.round(Math.abs(netDiff) * 100) / 100;
  const netPayrollBalanceType =
    netPayrollBalance <= 0.005 ? "settled" : netDiff > 0 ? "cr" : "dr";

  return {
    employees,
    total,
    page: fetchAll ? 1 : page,
    limit,
    hasMore: fetchAll ? false : skip + employees.length < total,
    summary: {
      totalEmployees: total,
      activeCount: Number(rawSummary.activeCount) || 0,
      inactiveCount: Number(rawSummary.inactiveCount) || 0,
      erpLinkedCount: Number(rawSummary.erpLinkedCount) || 0,
      nonErpCount: Number(rawSummary.nonErpCount) || 0,
      estimatedMonthlyPayroll: Math.round((Number(rawSummary.estimatedMonthlyPayroll) || 0) * 100) / 100,
      totalAdvanceHeld: totalAdvanceDr,
      totalPayableCr,
      totalAdvanceDr,
      netPayrollBalance,
      netPayrollBalanceType,
    },
  };
};

const getEmployeeSalaryStats = async (workspaceId, employeeId) => {
  const wsObjId = toObjectId(workspaceId);
  const empObjId = toObjectId(employeeId);
  if (!wsObjId || !empObjId) {
    return { totalPaidAllTime: 0, totalPaidYtd: 0, pendingDueAmount: 0, voucherCount: 0 };
  }

  const currentYear = new Date().getFullYear();
  const ytdStart = new Date(Date.UTC(currentYear, 0, 1, 0, 0, 0));

  const [stats] = await Expense.aggregate([
    {
      $match: {
        workspaceId: wsObjId,
        employeeId: empObjId,
        isDeleted: false,
        status: { $ne: "CANCELLED" },
      },
    },
    {
      $group: {
        _id: null,
        totalPaidAllTime: { $sum: { $ifNull: ["$paidAmount", 0] } },
        totalPaidYtd: {
          $sum: {
            $cond: [
              { $gte: ["$expenseDate", ytdStart] },
              { $ifNull: ["$paidAmount", 0] },
              0,
            ],
          },
        },
        pendingDueAmount: { $sum: { $ifNull: ["$dueAmount", 0] } },
        voucherCount: { $sum: 1 },
      },
    },
  ]);

  return {
    totalPaidAllTime: Math.round((Number(stats?.totalPaidAllTime) || 0) * 100) / 100,
    totalPaidYtd: Math.round((Number(stats?.totalPaidYtd) || 0) * 100) / 100,
    pendingDueAmount: Math.round((Number(stats?.pendingDueAmount) || 0) * 100) / 100,
    voucherCount: Number(stats?.voucherCount) || 0,
  };
};

const findUnpaidSalaryExpenseCount = async (workspaceId, employeeId, { session = null } = {}) => {
  const query = {
    workspaceId,
    employeeId,
    isDeleted: false,
    status: { $ne: "CANCELLED" },
    dueAmount: { $gt: 0.01 },
  };
  let q = Expense.countDocuments(query);
  if (session) q = q.session(session);
  return q;
};

const saveEmployee = async (employeeDoc, { session = null } = {}) => {
  if (session) return employeeDoc.save({ session });
  return employeeDoc.save();
};

export default {
  createEmployee,
  findById,
  findByUserInWorkspace,
  findLinkedUserIdsInWorkspace,
  listEmployees,
  getEmployeeSalaryStats,
  findUnpaidSalaryExpenseCount,
  saveEmployee,
};

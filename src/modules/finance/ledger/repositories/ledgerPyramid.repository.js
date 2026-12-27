import mongoose from "mongoose";
import Account from "../../chart-of-accounts/models/account.model.js";
import AccountGroup from "../../chart-of-accounts/models/accountGroup.model.js";
import AccountBalance from "../../account-balances/models/accountBalance.model.js";
import { ACCOUNT_NATURE } from "../../chart-of-accounts/constants/account.constant.js";

const NATURE_ORDER = [
  ACCOUNT_NATURE.ASSET,
  ACCOUNT_NATURE.LIABILITY,
  ACCOUNT_NATURE.EQUITY,
  ACCOUNT_NATURE.INCOME,
  ACCOUNT_NATURE.EXPENSE,
];

const escapeRegex = (val = "") =>
  String(val)
    .trim()
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const computeNetStanding = (debitTotal = 0, creditTotal = 0) => {
  const debit = Number(debitTotal) || 0;
  const credit = Number(creditTotal) || 0;
  if (debit >= credit) {
    return { netBalance: debit - credit, netBalanceType: "dr" };
  }
  return { netBalance: credit - debit, netBalanceType: "cr" };
};

const resolveExcludedBranchCashIds = async (workspaceId, companyId, branchId) => {
  if (!branchId || !mongoose.Types.ObjectId.isValid(branchId)) {
    return [];
  }

  const cashFilter = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    isDeleted: false,
    accountCategory: "CASH",
    accountCode: {
      $nin: [
        "SYS-COUNTER-CASH",
        "SYS-CASH-IN-TRANSIT",
        "SYS-COMPANY-CASH-TRANSIT",
      ],
    },
  };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    cashFilter.companyId = new mongoose.Types.ObjectId(companyId);
  }

  const allCashAccounts = await Account.find(cashFilter).select("_id");
  const allCashIds = allCashAccounts.map((a) => a._id.toString());
  if (allCashIds.length === 0) return [];

  const BranchCash = mongoose.model("BranchCash");
  const branchCashFilter = {
    isActive: true,
    branchId: new mongoose.Types.ObjectId(branchId),
  };
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    branchCashFilter.companyId = new mongoose.Types.ObjectId(companyId);
  }

  const validBranchCash = await BranchCash.find(branchCashFilter).select("ledgerAccountId");
  const validIds = new Set(
    validBranchCash.map((c) => c.ledgerAccountId?.toString()).filter(Boolean),
  );

  return allCashIds
    .filter((id) => !validIds.has(id))
    .map((id) => new mongoose.Types.ObjectId(id));
};

const buildEffectiveBalanceStages = () => {
  const balanceCollection = AccountBalance.collection?.name || "accountbalances";

  return [
    {
      $lookup: {
        from: balanceCollection,
        localField: "_id",
        foreignField: "accountId",
        as: "_balDocs",
      },
    },
    {
      $addFields: {
        _balDoc: { $arrayElemAt: ["$_balDocs", 0] },
      },
    },
    {
      $addFields: {
        _openingAmt: { $ifNull: ["$openingBalance", 0] },
        _openingType: { $toLower: { $ifNull: ["$openingBalanceType", "dr"] } },
        _defaultNatureType: {
          $cond: [
            { $in: ["$accountNature", ["LIABILITY", "INCOME", "EQUITY"]] },
            "cr",
            "dr",
          ],
        },
      },
    },
    {
      $addFields: {
        debitTotal: {
          $cond: [
            { $ifNull: ["$_balDoc", false] },
            { $ifNull: ["$_balDoc.debitTotal", 0] },
            {
              $cond: [
                {
                  $and: [
                    { $gt: ["$_openingAmt", 0] },
                    { $eq: ["$_openingType", "dr"] },
                  ],
                },
                "$_openingAmt",
                0,
              ],
            },
          ],
        },
        creditTotal: {
          $cond: [
            { $ifNull: ["$_balDoc", false] },
            { $ifNull: ["$_balDoc.creditTotal", 0] },
            {
              $cond: [
                {
                  $and: [
                    { $gt: ["$_openingAmt", 0] },
                    { $eq: ["$_openingType", "cr"] },
                  ],
                },
                "$_openingAmt",
                0,
              ],
            },
          ],
        },
        balance: {
          $cond: [
            { $ifNull: ["$_balDoc", false] },
            { $ifNull: ["$_balDoc.balance", 0] },
            "$_openingAmt",
          ],
        },
        balanceType: {
          $cond: [
            { $ifNull: ["$_balDoc", false] },
            { $toLower: { $ifNull: ["$_balDoc.balanceType", "$_defaultNatureType"] } },
            {
              $cond: [
                { $gt: ["$_openingAmt", 0] },
                "$_openingType",
                "$_defaultNatureType",
              ],
            },
          ],
        },
        lastTransactionAt: { $ifNull: ["$_balDoc.lastTransactionAt", null] },
      },
    },
    {
      $project: {
        _balDocs: 0,
        _balDoc: 0,
        _openingAmt: 0,
        _openingType: 0,
        _defaultNatureType: 0,
      },
    },
  ];
};

const getAccountTypesSummary = async (workspaceId, companyId = null, filters = {}) => {
  if (
    !mongoose.Types.ObjectId.isValid(workspaceId) ||
    (companyId && !mongoose.Types.ObjectId.isValid(companyId))
  ) {
    return { types: [], summary: { totalGroups: 0, totalAccounts: 0, totalDebit: 0, totalCredit: 0 } };
  }

  const wsObjId = new mongoose.Types.ObjectId(workspaceId);
  const baseMatch = {
    workspaceId: wsObjId,
    isDeleted: false,
  };
  if (companyId) {
    baseMatch.companyId = new mongoose.Types.ObjectId(companyId);
  }

  const excludedCashIds = await resolveExcludedBranchCashIds(
    workspaceId,
    companyId,
    filters.branchId,
  );
  const accountMatch = { ...baseMatch };
  if (excludedCashIds.length > 0) {
    accountMatch._id = { $nin: excludedCashIds };
  }

  const [groupStats, accountStats] = await Promise.all([
    AccountGroup.aggregate([
      { $match: baseMatch },
      {
        $group: {
          _id: "$nature",
          groupCount: { $sum: 1 },
          activeGroupCount: {
            $sum: { $cond: [{ $eq: ["$status", "active"] }, 1, 0] },
          },
        },
      },
    ]),
    Account.aggregate([
      { $match: accountMatch },
      ...buildEffectiveBalanceStages(),
      {
        $group: {
          _id: "$accountNature",
          accountCount: { $sum: 1 },
          activeAccountCount: {
            $sum: { $cond: [{ $eq: ["$status", "active"] }, 1, 0] },
          },
          debitTotal: { $sum: "$debitTotal" },
          creditTotal: { $sum: "$creditTotal" },
        },
      },
    ]),
  ]);

  const groupMap = new Map((groupStats || []).map((g) => [String(g._id).toUpperCase(), g]));
  const accountMap = new Map((accountStats || []).map((a) => [String(a._id).toUpperCase(), a]));

  let totalGroups = 0;
  let totalAccounts = 0;
  let totalDebit = 0;
  let totalCredit = 0;

  const types = NATURE_ORDER.map((nature) => {
    const g = groupMap.get(nature) || {};
    const a = accountMap.get(nature) || {};
    const groupCount = Number(g.groupCount) || 0;
    const activeGroupCount = Number(g.activeGroupCount) || 0;
    const accountCount = Number(a.accountCount) || 0;
    const activeAccountCount = Number(a.activeAccountCount) || 0;
    const debit = Number(a.debitTotal) || 0;
    const credit = Number(a.creditTotal) || 0;
    const { netBalance, netBalanceType } = computeNetStanding(debit, credit);

    totalGroups += groupCount;
    totalAccounts += accountCount;
    totalDebit += debit;
    totalCredit += credit;

    return {
      nature,
      groupCount,
      activeGroupCount,
      accountCount,
      activeAccountCount,
      debitTotal: debit,
      creditTotal: credit,
      netBalance,
      netBalanceType,
    };
  });

  const { netBalance: globalNetBalance, netBalanceType: globalNetBalanceType } =
    computeNetStanding(totalDebit, totalCredit);

  return {
    types,
    summary: {
      totalTypes: types.length,
      totalGroups,
      totalAccounts,
      totalDebit,
      totalCredit,
      netBalance: globalNetBalance,
      netBalanceType: globalNetBalanceType,
    },
  };
};

const getGroupsByNatureWithSummary = async (
  workspaceId,
  companyId = null,
  nature,
  filters = {},
) => {
  if (
    !mongoose.Types.ObjectId.isValid(workspaceId) ||
    (companyId && !mongoose.Types.ObjectId.isValid(companyId))
  ) {
    return { groups: [], summary: { totalGroups: 0, rootGroups: 0, subgroups: 0, totalAccounts: 0, totalDebit: 0, totalCredit: 0 } };
  }

  const normalizedNature = String(nature || "").trim().toUpperCase();
  const groupQuery = {
    workspaceId,
    nature: normalizedNature,
    isDeleted: false,
  };
  if (companyId) {
    groupQuery.companyId = companyId;
  }
  if (filters.status && filters.status !== "all") {
    groupQuery.status = filters.status;
  }
  if (filters.parentGroupId !== undefined && filters.parentGroupId !== "") {
    groupQuery.parentGroupId = filters.parentGroupId;
  }
  if (filters.search && String(filters.search).trim()) {
    const searchRegex = new RegExp(escapeRegex(filters.search), "i");
    groupQuery.$or = [{ groupName: searchRegex }, { groupCode: searchRegex }];
  }

  // Fetch all active/matching groups for this nature so tree rollups remain exact even when filtered
  const allNatureGroupsQuery = {
    workspaceId,
    nature: normalizedNature,
    isDeleted: false,
  };
  if (companyId) {
    allNatureGroupsQuery.companyId = companyId;
  }

  const excludedCashIds = await resolveExcludedBranchCashIds(
    workspaceId,
    companyId,
    filters.branchId,
  );

  const accountMatch = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    accountNature: normalizedNature,
    isDeleted: false,
  };
  if (companyId) {
    accountMatch.companyId = new mongoose.Types.ObjectId(companyId);
  }
  if (excludedCashIds.length > 0) {
    accountMatch._id = { $nin: excludedCashIds };
  }

  const [matchedGroups, allNatureGroups, accountStatsByGroup] = await Promise.all([
    AccountGroup.find(groupQuery)
      .populate("parentGroupId", "groupName groupCode nature")
      .populate("companyId", "name code")
      .populate("createdBy", "name email")
      .sort({ groupName: 1 })
      .lean(),
    filters.search || (filters.status && filters.status !== "all") || filters.parentGroupId
      ? AccountGroup.find(allNatureGroupsQuery).select("_id parentGroupId").lean()
      : Promise.resolve(null),
    Account.aggregate([
      { $match: accountMatch },
      ...buildEffectiveBalanceStages(),
      {
        $group: {
          _id: "$accountGroupId",
          accountCount: { $sum: 1 },
          debitTotal: { $sum: "$debitTotal" },
          creditTotal: { $sum: "$creditTotal" },
        },
      },
    ]),
  ]);

  const hierarchySource = allNatureGroups || matchedGroups;
  const childrenMap = new Map();
  hierarchySource.forEach((grp) => {
    const pId = grp.parentGroupId?._id?.toString() || grp.parentGroupId?.toString() || null;
    if (pId) {
      if (!childrenMap.has(pId)) childrenMap.set(pId, []);
      childrenMap.get(pId).push(grp._id.toString());
    }
  });

  const directStatsMap = new Map();
  (accountStatsByGroup || []).forEach((row) => {
    if (row._id) {
      directStatsMap.set(row._id.toString(), {
        accountCount: Number(row.accountCount) || 0,
        debitTotal: Number(row.debitTotal) || 0,
        creditTotal: Number(row.creditTotal) || 0,
      });
    }
  });

  const getDescendantIds = (rootId, visited = new Set()) => {
    const children = childrenMap.get(rootId) || [];
    const collected = [];
    for (const cid of children) {
      if (!visited.has(cid)) {
        visited.add(cid);
        collected.push(cid);
        collected.push(...getDescendantIds(cid, visited));
      }
    }
    return collected;
  };

  let rootGroups = 0;
  let subgroups = 0;
  let sumTotalAccounts = 0;
  let sumTotalDebit = 0;
  let sumTotalCredit = 0;

  const enrichedGroups = matchedGroups.map((grp) => {
    const idStr = grp._id.toString();
    const direct = directStatsMap.get(idStr) || { accountCount: 0, debitTotal: 0, creditTotal: 0 };
    const directChildren = childrenMap.get(idStr) || [];
    const descendantIds = getDescendantIds(idStr);

    let rolledAccounts = direct.accountCount;
    let rolledDebit = direct.debitTotal;
    let rolledCredit = direct.creditTotal;

    for (const dId of descendantIds) {
      const dStats = directStatsMap.get(dId);
      if (dStats) {
        rolledAccounts += dStats.accountCount;
        rolledDebit += dStats.debitTotal;
        rolledCredit += dStats.creditTotal;
      }
    }

    const { netBalance, netBalanceType } = computeNetStanding(rolledDebit, rolledCredit);
    const { netBalance: directNetBalance, netBalanceType: directNetBalanceType } =
      computeNetStanding(direct.debitTotal, direct.creditTotal);

    const hasParent = Boolean(grp.parentGroupId);
    if (hasParent) subgroups += 1;
    else rootGroups += 1;

    // Avoid double-counting descendants in nature-level KPI summary
    sumTotalAccounts += direct.accountCount;
    sumTotalDebit += direct.debitTotal;
    sumTotalCredit += direct.creditTotal;

    return {
      ...grp,
      directAccountCount: direct.accountCount,
      totalAccountCount: rolledAccounts,
      subgroupCount: directChildren.length,
      directDebitTotal: direct.debitTotal,
      directCreditTotal: direct.creditTotal,
      directNetBalance,
      directNetBalanceType,
      debitTotal: rolledDebit,
      creditTotal: rolledCredit,
      netBalance,
      netBalanceType,
    };
  });

  const { netBalance: summaryNetBalance, netBalanceType: summaryNetBalanceType } =
    computeNetStanding(sumTotalDebit, sumTotalCredit);

  return {
    groups: enrichedGroups,
    summary: {
      totalGroups: enrichedGroups.length,
      rootGroups,
      subgroups,
      totalAccounts: sumTotalAccounts,
      totalDebit: sumTotalDebit,
      totalCredit: sumTotalCredit,
      netBalance: summaryNetBalance,
      netBalanceType: summaryNetBalanceType,
    },
  };
};

const findGroupByIdAndScope = async (accountGroupId, workspaceId, companyId = null) => {
  if (
    !mongoose.Types.ObjectId.isValid(accountGroupId) ||
    !mongoose.Types.ObjectId.isValid(workspaceId) ||
    (companyId && !mongoose.Types.ObjectId.isValid(companyId))
  ) {
    return null;
  }

  const query = {
    _id: accountGroupId,
    workspaceId,
    isDeleted: false,
  };
  if (companyId) {
    query.companyId = companyId;
  }

  return AccountGroup.findOne(query)
    .populate("parentGroupId", "groupName groupCode nature")
    .populate("companyId", "name code")
    .populate("createdBy", "name email")
    .lean();
};

const getChildGroups = async (parentGroupId, workspaceId, companyId = null) => {
  if (!mongoose.Types.ObjectId.isValid(parentGroupId)) return [];
  const query = {
    parentGroupId,
    workspaceId,
    isDeleted: false,
  };
  if (companyId) {
    query.companyId = companyId;
  }
  return AccountGroup.find(query)
    .select("_id groupName groupCode nature status parentGroupId")
    .sort({ groupName: 1 })
    .lean();
};

const getAllNatureGroupsForTree = async (workspaceId, companyId, nature) => {
  const query = {
    workspaceId,
    nature,
    isDeleted: false,
  };
  if (companyId) {
    query.companyId = companyId;
  }
  return AccountGroup.find(query).select("_id parentGroupId").lean();
};

const buildEmptyAccountsResult = (page = 1, limit = 10) => ({
  accounts: [],
  total: 0,
  page,
  limit,
  summary: {
    totalAccounts: 0,
    activeAccounts: 0,
    totalDebit: 0,
    totalCredit: 0,
    drCount: 0,
    crCount: 0,
    netBalance: 0,
    netBalanceType: "dr",
  },
});

const resolveMatchingGroupIds = async (workspaceId, companyId, searchRegex) => {
  const groupQuery = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    isDeleted: false,
    $or: [{ groupName: searchRegex }, { groupCode: searchRegex }],
  };
  if (companyId) {
    groupQuery.companyId = new mongoose.Types.ObjectId(companyId);
  }
  const matched = await AccountGroup.find(groupQuery).select("_id");
  return Array.isArray(matched) ? matched.map((g) => g._id).filter(Boolean) : [];
};

const queryAccountsWithBalances = async (
  workspaceId,
  companyId = null,
  baseMatch = {},
  filters = {},
  options = {},
  defaultLimit = 20,
) => {
  const matchQuery = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    isDeleted: false,
    ...baseMatch,
  };

  if (companyId) {
    matchQuery.companyId = new mongoose.Types.ObjectId(companyId);
  }
  if (filters.status && filters.status !== "all") {
    matchQuery.status = filters.status;
  }
  if (filters.search && String(filters.search).trim()) {
    const searchRegex = new RegExp(escapeRegex(filters.search), "i");
    const orClauses = [{ accountName: searchRegex }, { accountCode: searchRegex }];
    if (!baseMatch.accountGroupId) {
      orClauses.push({ accountCategory: searchRegex });
      const matchedGroupIds = await resolveMatchingGroupIds(workspaceId, companyId, searchRegex);
      if (matchedGroupIds.length > 0) {
        orClauses.push({ accountGroupId: { $in: matchedGroupIds } });
      }
    }
    matchQuery.$or = orClauses;
  }

  const excludedCashIds = await resolveExcludedBranchCashIds(
    workspaceId,
    companyId,
    filters.branchId,
  );
  if (excludedCashIds.length > 0) {
    matchQuery._id = { $nin: excludedCashIds };
  }

  const page = Math.max(1, parseInt(options.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(options.limit, 10) || defaultLimit));
  const skip = (page - 1) * limit;

  const sortOrder = options.sortOrder === "desc" ? -1 : 1;
  const sortFieldMap = {
    name: "accountName",
    accountName: "accountName",
    code: "accountCode",
    accountCode: "accountCode",
    groupName: "accountGroupId.groupName",
    accountNature: "accountNature",
    balance: "balance",
    debitTotal: "debitTotal",
    creditTotal: "creditTotal",
    lastTransactionAt: "lastTransactionAt",
  };
  const resolvedSortField = sortFieldMap[options.sortBy] || "accountName";
  const sortStage = { [resolvedSortField]: sortOrder, _id: 1 };

  const pipeline = [
    { $match: matchQuery },
    ...buildEffectiveBalanceStages(),
  ];

  if (filters.balanceType && filters.balanceType !== "all") {
    pipeline.push({
      $match: { balanceType: String(filters.balanceType).toLowerCase() },
    });
  }

  pipeline.push(
    {
      $lookup: {
        from: "companies",
        localField: "companyId",
        foreignField: "_id",
        pipeline: [{ $project: { name: 1, code: 1 } }],
        as: "_companyArr",
      },
    },
    {
      $lookup: {
        from: "accountgroups",
        localField: "accountGroupId",
        foreignField: "_id",
        pipeline: [{ $project: { groupName: 1, groupCode: 1, nature: 1 } }],
        as: "_groupArr",
      },
    },
    {
      $addFields: {
        companyId: { $ifNull: [{ $arrayElemAt: ["$_companyArr", 0] }, "$companyId"] },
        accountGroupId: { $ifNull: [{ $arrayElemAt: ["$_groupArr", 0] }, "$accountGroupId"] },
      },
    },
    {
      $project: {
        _companyArr: 0,
        _groupArr: 0,
      },
    },
    {
      $facet: {
        accounts: [
          { $sort: sortStage },
          { $skip: skip },
          { $limit: limit },
        ],
        totalCount: [{ $count: "count" }],
        summary: [
          {
            $group: {
              _id: null,
              totalAccounts: { $sum: 1 },
              activeAccounts: {
                $sum: { $cond: [{ $eq: ["$status", "active"] }, 1, 0] },
              },
              totalDebit: { $sum: "$debitTotal" },
              totalCredit: { $sum: "$creditTotal" },
              drCount: {
                $sum: { $cond: [{ $eq: ["$balanceType", "dr"] }, 1, 0] },
              },
              crCount: {
                $sum: { $cond: [{ $eq: ["$balanceType", "cr"] }, 1, 0] },
              },
            },
          },
        ],
      },
    },
  );

  const aggResult = await Account.aggregate(pipeline);
  const facet = aggResult[0] || {};
  const accounts = facet.accounts || [];
  const total = facet.totalCount?.[0]?.count || 0;
  const rawSummary = facet.summary?.[0] || {
    totalAccounts: 0,
    activeAccounts: 0,
    totalDebit: 0,
    totalCredit: 0,
    drCount: 0,
    crCount: 0,
  };
  const { netBalance, netBalanceType } = computeNetStanding(
    rawSummary.totalDebit,
    rawSummary.totalCredit,
  );

  return {
    accounts,
    total,
    page,
    limit,
    summary: {
      totalAccounts: rawSummary.totalAccounts || 0,
      activeAccounts: rawSummary.activeAccounts || 0,
      totalDebit: rawSummary.totalDebit || 0,
      totalCredit: rawSummary.totalCredit || 0,
      drCount: rawSummary.drCount || 0,
      crCount: rawSummary.crCount || 0,
      netBalance,
      netBalanceType,
    },
  };
};

const getAccountsByGroupWithBalances = async (
  workspaceId,
  companyId = null,
  targetGroupIds = [],
  filters = {},
  options = {},
) => {
  if (
    !mongoose.Types.ObjectId.isValid(workspaceId) ||
    (companyId && !mongoose.Types.ObjectId.isValid(companyId)) ||
    !Array.isArray(targetGroupIds) ||
    targetGroupIds.length === 0
  ) {
    return buildEmptyAccountsResult(1, 20);
  }

  const groupObjectIds = targetGroupIds
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id));

  if (groupObjectIds.length === 0) {
    return buildEmptyAccountsResult(1, 20);
  }

  const baseMatch = {
    accountGroupId: groupObjectIds.length === 1 ? groupObjectIds[0] : { $in: groupObjectIds },
  };

  return queryAccountsWithBalances(workspaceId, companyId, baseMatch, filters, options, 20);
};

const getAllAccountsWithBalances = async (
  workspaceId,
  companyId = null,
  filters = {},
  options = {},
) => {
  if (
    !mongoose.Types.ObjectId.isValid(workspaceId) ||
    (companyId && !mongoose.Types.ObjectId.isValid(companyId))
  ) {
    return buildEmptyAccountsResult(1, 10);
  }

  const baseMatch = {};
  if (filters.nature && String(filters.nature).toUpperCase() !== "ALL") {
    baseMatch.accountNature = String(filters.nature).toUpperCase();
  }
  if (filters.accountGroupId && mongoose.Types.ObjectId.isValid(filters.accountGroupId)) {
    baseMatch.accountGroupId = new mongoose.Types.ObjectId(filters.accountGroupId);
  }
  if (filters.accountCategory && String(filters.accountCategory).toUpperCase() !== "ALL") {
    baseMatch.accountCategory = String(filters.accountCategory).toUpperCase();
  }

  return queryAccountsWithBalances(workspaceId, companyId, baseMatch, filters, options, 10);
};

export default {
  getAccountTypesSummary,
  getGroupsByNatureWithSummary,
  findGroupByIdAndScope,
  getChildGroups,
  getAllNatureGroupsForTree,
  getAccountsByGroupWithBalances,
  getAllAccountsWithBalances,
  resolveExcludedBranchCashIds,
};

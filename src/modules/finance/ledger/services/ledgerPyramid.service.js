import ApiError from "../../../../utils/ApiError.js";
import { ACCOUNT_NATURE } from "../../chart-of-accounts/constants/account.constant.js";
import ledgerPyramidRepository from "../repositories/ledgerPyramid.repository.js";

const VALID_NATURES = new Set(Object.values(ACCOUNT_NATURE));

const resolveCompanyScope = (companyId, query = {}) => {
  if (companyId) return String(companyId);
  const queryCompanyId = query?.companyId;
  if (queryCompanyId && queryCompanyId !== "all" && String(queryCompanyId).trim() !== "") {
    return String(queryCompanyId).trim();
  }
  return null;
};

const extractParentGroupId = (group) => {
  const parent = group?.parentGroupId;
  if (!parent) return null;
  if (typeof parent === "object" && parent._id) return String(parent._id);
  return String(parent);
};

const sortGroupsByName = (a, b) =>
  String(a?.groupName || "").localeCompare(String(b?.groupName || ""), undefined, {
    sensitivity: "base",
  });

const flattenGroupsTree = (groups = []) => {
  const byId = new Map();
  groups.forEach((group) => {
    byId.set(String(group._id), group);
  });

  const roots = [];
  const childrenMap = new Map();

  groups.forEach((group) => {
    const parentId = extractParentGroupId(group);
    if (parentId && byId.has(parentId)) {
      if (!childrenMap.has(parentId)) {
        childrenMap.set(parentId, []);
      }
      childrenMap.get(parentId).push(group);
    } else {
      roots.push(group);
    }
  });

  roots.sort(sortGroupsByName);
  childrenMap.forEach((children) => children.sort(sortGroupsByName));

  const ordered = [];
  const visited = new Set();

  const walk = (node, depth) => {
    const id = String(node._id);
    if (visited.has(id)) return;
    visited.add(id);

    ordered.push({
      ...node,
      depth,
    });

    const children = childrenMap.get(id) || [];
    children.forEach((child) => walk(child, depth + 1));
  };

  roots.forEach((root) => walk(root, 0));

  // Fallback for any circular/disconnected items not reached from roots
  groups.forEach((group) => {
    const id = String(group._id);
    if (!visited.has(id)) {
      walk(group, 0);
    }
  });

  return ordered;
};

const collectDescendantGroupIds = (rootGroupId, allGroups = []) => {
  const childrenByParent = new Map();
  allGroups.forEach((group) => {
    const parentId = extractParentGroupId(group);
    if (!parentId) return;
    if (!childrenByParent.has(parentId)) {
      childrenByParent.set(parentId, []);
    }
    childrenByParent.get(parentId).push(String(group._id));
  });

  const collected = [];
  const visited = new Set();
  const queue = [String(rootGroupId)];

  while (queue.length > 0) {
    const currentId = queue.shift();
    if (visited.has(currentId)) continue;
    visited.add(currentId);
    collected.push(currentId);

    const children = childrenByParent.get(currentId) || [];
    children.forEach((childId) => {
      if (!visited.has(childId)) {
        queue.push(childId);
      }
    });
  }

  return collected;
};

const getPyramidTypes = async (workspaceId, companyId = null, query = {}) => {
  const scopedCompanyId = resolveCompanyScope(companyId, query);
  const filters = {
    search: query?.search,
    branchId: query?.branchId,
  };

  return ledgerPyramidRepository.getAccountTypesSummary(workspaceId, scopedCompanyId, filters);
};

const getPyramidGroupsByNature = async (
  workspaceId,
  companyId = null,
  natureParam,
  query = {},
) => {
  const normalizedNature = String(natureParam || "").trim().toUpperCase();
  if (!VALID_NATURES.has(normalizedNature)) {
    throw new ApiError(400, "Invalid account nature");
  }

  const scopedCompanyId = resolveCompanyScope(companyId, query);
  const filters = {
    search: query?.search,
    status: query?.status,
    parentGroupId: query?.parentGroupId,
    branchId: query?.branchId,
  };

  const result = await ledgerPyramidRepository.getGroupsByNatureWithSummary(
    workspaceId,
    scopedCompanyId,
    normalizedNature,
    filters,
  );

  const orderedGroups = flattenGroupsTree(result.groups || []);
  const returnAll = query?.all === undefined || query?.all === true || query?.all === "true";
  const page = Math.max(1, parseInt(query?.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(query?.limit, 10) || 100));

  const paginatedGroups = returnAll
    ? orderedGroups
    : orderedGroups.slice((page - 1) * limit, page * limit);

  return {
    nature: normalizedNature,
    groups: paginatedGroups,
    total: orderedGroups.length,
    page: returnAll ? 1 : page,
    limit: returnAll ? orderedGroups.length : limit,
    summary: result.summary,
  };
};

const getPyramidGroupAccounts = async (
  workspaceId,
  companyId = null,
  accountGroupId,
  query = {},
) => {
  const scopedCompanyId = resolveCompanyScope(companyId, query);
  const group = await ledgerPyramidRepository.findGroupByIdAndScope(
    accountGroupId,
    workspaceId,
    scopedCompanyId,
  );

  if (!group) {
    throw new ApiError(404, "Account group not found");
  }

  const groupCompanyId = group.companyId?._id
    ? String(group.companyId._id)
    : group.companyId
      ? String(group.companyId)
      : scopedCompanyId;

  const includeSubgroups =
    query?.includeSubgroups === undefined
      ? true
      : query?.includeSubgroups === true || query?.includeSubgroups === "true";

  const childGroups = await ledgerPyramidRepository.getChildGroups(
    group._id,
    workspaceId,
    groupCompanyId,
  );

  let targetGroupIds = [String(group._id)];
  if (includeSubgroups) {
    const natureGroups = await ledgerPyramidRepository.getAllNatureGroupsForTree(
      workspaceId,
      groupCompanyId,
      group.nature,
    );
    targetGroupIds = collectDescendantGroupIds(group._id, natureGroups);
  }

  const filters = {
    search: query?.search,
    status: query?.status,
    balanceType: query?.balanceType,
    branchId: query?.branchId,
  };
  const options = {
    page: Math.max(1, parseInt(query?.page, 10) || 1),
    limit: Math.min(100, Math.max(1, parseInt(query?.limit, 10) || 20)),
    sortBy: query?.sortBy,
    sortOrder: query?.sortOrder,
  };

  const accountsResult = await ledgerPyramidRepository.getAccountsByGroupWithBalances(
    workspaceId,
    scopedCompanyId,
    targetGroupIds,
    filters,
    options,
  );

  return {
    group,
    childGroups,
    includeSubgroups,
    ...accountsResult,
  };
};

const getAllAccountsDirectory = async (workspaceId, companyId = null, query = {}) => {
  const scopedCompanyId = resolveCompanyScope(companyId, query);
  const rawNature = query?.nature ? String(query.nature).trim().toUpperCase() : "";
  const normalizedNature =
    rawNature && rawNature !== "ALL" && VALID_NATURES.has(rawNature)
      ? rawNature
      : undefined;

  const rawCategory = query?.accountCategory
    ? String(query.accountCategory).trim().toUpperCase()
    : "";
  const normalizedCategory =
    rawCategory && rawCategory !== "ALL" ? rawCategory : undefined;

  const rawGroupId = query?.accountGroupId ? String(query.accountGroupId).trim() : "";
  const normalizedGroupId = rawGroupId && rawGroupId !== "all" ? rawGroupId : undefined;

  const filters = {
    search: query?.search,
    nature: normalizedNature,
    accountGroupId: normalizedGroupId,
    accountCategory: normalizedCategory,
    status: query?.status,
    balanceType: query?.balanceType,
    branchId: query?.branchId,
  };
  const options = {
    page: Math.max(1, parseInt(query?.page, 10) || 1),
    limit: Math.min(100, Math.max(1, parseInt(query?.limit, 10) || 10)),
    sortBy: query?.sortBy,
    sortOrder: query?.sortOrder,
  };

  return ledgerPyramidRepository.getAllAccountsWithBalances(
    workspaceId,
    scopedCompanyId,
    filters,
    options,
  );
};

export default {
  getPyramidTypes,
  getPyramidGroupsByNature,
  getPyramidGroupAccounts,
  getAllAccountsDirectory,
};

import mongoose from "mongoose";
import ApiError from "../../../../utils/ApiError.js";
import customerRepository from "../repositories/customer.repository.js";
import Customer from "../models/customer.model.js";
import SharedContactGroup from "../models/sharedContactGroup.model.js";
import CustomerRelationship from "../models/customerRelationship.model.js";

/**
 * Safely coerces boolean query options (including "true"/"false" strings from Express req.query).
 */
export const parseBooleanOption = (value, defaultValue = false) => {
  if (value === undefined || value === null || value === "") {
    return defaultValue;
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "false" || normalized === "0" || normalized === "no") {
      return false;
    }
    if (normalized === "true" || normalized === "1" || normalized === "yes") {
      return true;
    }
  }
  return Boolean(value);
};

/**
 * Validates customer tenant ownership (workspace + optional company), resolves effectiveCompanyId,
 * and loads SharedContactGroup family members for purchase/return history queries.
 */
export const resolveCustomerHistoryScope = async ({
  customerId,
  companyId = null,
  workspaceId = null,
  memberId = null,
  includeFamily,
  defaultIncludeFamily = false,
}) => {
  const customer = await customerRepository.findCustomerById(customerId);

  if (!customer) {
    throw new ApiError(404, "Customer not found");
  }

  if (
    workspaceId &&
    customer.workspaceId &&
    customer.workspaceId.toString() !== workspaceId.toString()
  ) {
    throw new ApiError(404, "Customer not found");
  }

  if (
    companyId &&
    mongoose.Types.ObjectId.isValid(companyId) &&
    customer.companyId &&
    customer.companyId.toString() !== companyId.toString()
  ) {
    throw new ApiError(404, "Customer not found");
  }

  const effectiveCompanyId =
    companyId && mongoose.Types.ObjectId.isValid(companyId)
      ? companyId
      : customer.companyId || null;

  const effectiveWorkspaceId = workspaceId || customer.workspaceId || null;
  const shouldIncludeFamily = parseBooleanOption(includeFamily, defaultIncludeFamily);

  const familyMembers = [];
  const familyMemberMap = new Map();

  const selfMember = {
    customerId: customer._id,
    _id: customer._id,
    name: customer.name,
    customerCode: customer.customerCode,
    mobile: customer.mobile,
    gender: customer.gender || null,
    relation: "Self",
    isSelf: true,
  };
  familyMembers.push(selfMember);
  familyMemberMap.set(customer._id.toString(), selfMember);

  if (customer.sharedContactGroupId && effectiveWorkspaceId && effectiveCompanyId) {
    try {
      const group = await SharedContactGroup.findOne({
        _id: customer.sharedContactGroupId,
        workspaceId: effectiveWorkspaceId,
        companyId: effectiveCompanyId,
      }).lean();

      if (group && Array.isArray(group.members) && group.members.length > 0) {
        const sortedMembers = [...group.members].sort(
          (a, b) => (a.sequence || 1) - (b.sequence || 1)
        );
        const otherMemberIds = sortedMembers
          .map((m) => m.customerId)
          .filter((id) => id && id.toString() !== customer._id.toString());

        if (otherMemberIds.length > 0) {
          const [relatedCustomers, relationshipRecords] = await Promise.all([
            Customer.find({
              _id: { $in: otherMemberIds },
              workspaceId: effectiveWorkspaceId,
              companyId: effectiveCompanyId,
              isDeleted: false,
            })
              .select("_id customerCode name mobile gender")
              .lean(),
            CustomerRelationship.find({
              workspaceId: effectiveWorkspaceId,
              companyId: effectiveCompanyId,
              sourceCustomerId: customer._id,
              targetCustomerId: { $in: otherMemberIds },
            }).lean(),
          ]);

          const relMap = new Map(
            relationshipRecords.map((r) => [r.targetCustomerId.toString(), r])
          );
          const custMap = new Map(
            relatedCustomers.map((c) => [c._id.toString(), c])
          );

          for (const m of sortedMembers) {
            const mIdStr = m.customerId?.toString();
            if (!mIdStr || mIdStr === customer._id.toString()) continue;
            const targetCust = custMap.get(mIdStr);
            if (!targetCust) continue;

            const relRecord = relMap.get(mIdStr);
            const relation = relRecord?.relationship || "Other";
            const memberObj = {
              customerId: targetCust._id,
              _id: targetCust._id,
              name: targetCust.name,
              customerCode: targetCust.customerCode,
              mobile: targetCust.mobile,
              gender: targetCust.gender || null,
              relation,
              isSelf: false,
            };
            familyMembers.push(memberObj);
            familyMemberMap.set(mIdStr, memberObj);
          }
        }
      }
    } catch (err) {
      console.warn("Failed to load family members for customer history:", err.message);
    }
  }

  let targetCustomerIds = [customer._id];
  if (memberId && mongoose.Types.ObjectId.isValid(memberId)) {
    const memberIdStr = memberId.toString();
    if (!familyMemberMap.has(memberIdStr)) {
      throw new ApiError(404, "Selected family member does not belong to this customer group");
    }
    targetCustomerIds = [memberId];
  } else if (shouldIncludeFamily && familyMembers.length > 1) {
    targetCustomerIds = familyMembers.map((m) => m.customerId);
  }

  return {
    customer,
    effectiveCompanyId,
    effectiveWorkspaceId,
    familyMembers,
    familyMemberMap,
    targetCustomerIds,
    shouldIncludeFamily,
  };
};

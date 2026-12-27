import CompanyCash from "../models/companyCash.model.js";
import CompanyCashBalance from "../models/companyCashBalance.model.js";
import ApiError from "../../../../../../utils/ApiError.js";
import {
  round2,
  validateDenominationArray,
  toDenominationMap,
  sumDenominations,
} from "../../branch-cash/utils/denomination.util.js";

const mapToSortedDenomList = (map) =>
  [...map.entries()]
    .filter(([, qty]) => qty > 0)
    .map(([denomination, quantity]) => ({
      denomination,
      quantity,
      subtotal: round2(denomination * quantity),
    }))
    .sort((a, b) => b.denomination - a.denomination);

const findByCompanyId = async (companyId, { session = null } = {}) => {
  let query = CompanyCash.findOne({ companyId, isActive: true }).populate(
    "ledgerAccountId",
    "accountName accountCode accountNature accountCategory",
  );
  if (session) query = query.session(session);
  return query;
};

const findBalanceByCompanyId = async (companyId, { session = null } = {}) => {
  let query = CompanyCashBalance.findOne({ companyId });
  if (session) query = query.session(session);
  return query;
};

const createCompanyCash = async (payload, { session = null } = {}) => {
  const [doc] = await CompanyCash.create([payload], { session });
  return doc;
};

const createCompanyCashBalance = async (payload, { session = null } = {}) => {
  const [doc] = await CompanyCashBalance.create([payload], { session });
  return doc;
};

const validateSufficientDenominations = async (
  companyId,
  denominations,
  { session = null } = {},
) => {
  const { denominations: normalized } = validateDenominationArray(denominations, {
    label: "company cash denominations",
  });
  if (normalized.length === 0) return;

  const bal = await findBalanceByCompanyId(companyId, { session });
  if (!bal) {
    throw new ApiError(400, "Company cash is not initialized for this company.");
  }

  const balMap = toDenominationMap(bal.denominations || []);
  for (const d of normalized) {
    const available = balMap.get(d.denomination) || 0;
    if (available < d.quantity) {
      throw new ApiError(
        400,
        `Insufficient company cash denomination: need ${d.quantity}× ₹${d.denomination}, have ${available}.`,
      );
    }
  }
};

const addDenominations = async (
  companyId,
  denominations,
  userId,
  { session = null } = {},
) => {
  const { denominations: cleanDenoms } = validateDenominationArray(denominations, {
    requireNonEmpty: true,
    label: "company cash denominations",
  });

  const bal = await findBalanceByCompanyId(companyId, { session });
  if (!bal) {
    throw new ApiError(400, "Company cash is not initialized for this company.");
  }

  const merged = toDenominationMap(bal.denominations || []);
  for (const d of cleanDenoms) {
    merged.set(d.denomination, (merged.get(d.denomination) || 0) + d.quantity);
  }

  const nextDenominations = mapToSortedDenomList(merged);
  const nextTotal = sumDenominations(nextDenominations);

  return CompanyCashBalance.findOneAndUpdate(
    { _id: bal._id },
    {
      $set: {
        denominations: nextDenominations,
        totalBalance: nextTotal,
        lastUpdatedAt: new Date(),
        lastUpdatedBy: userId || null,
      },
    },
    { returnDocument: "after", session },
  );
};

const subtractDenominations = async (
  companyId,
  denominations,
  userId,
  { session = null } = {},
) => {
  const { denominations: cleanDenoms } = validateDenominationArray(denominations, {
    requireNonEmpty: true,
    label: "company cash denominations",
  });

  await validateSufficientDenominations(companyId, cleanDenoms, { session });

  const bal = await findBalanceByCompanyId(companyId, { session });
  const merged = toDenominationMap(bal.denominations || []);
  for (const d of cleanDenoms) {
    const nextQty = (merged.get(d.denomination) || 0) - d.quantity;
    if (nextQty < 0) {
      throw new ApiError(
        400,
        `Insufficient company cash denomination: ₹${d.denomination}.`,
      );
    }
    if (nextQty === 0) {
      merged.delete(d.denomination);
    } else {
      merged.set(d.denomination, nextQty);
    }
  }

  const nextDenominations = mapToSortedDenomList(merged);
  const nextTotal = sumDenominations(nextDenominations);

  return CompanyCashBalance.findOneAndUpdate(
    { _id: bal._id },
    {
      $set: {
        denominations: nextDenominations,
        totalBalance: nextTotal,
        lastUpdatedAt: new Date(),
        lastUpdatedBy: userId || null,
      },
    },
    { returnDocument: "after", session },
  );
};

const pushCashLedgerEntry = async (
  companyId,
  entry,
  { session = null } = {},
) => {
  const updated = await CompanyCashBalance.findOneAndUpdate(
    { companyId },
    { $push: { cashLedger: entry } },
    { returnDocument: "after", session },
  );
  if (!updated) {
    throw new ApiError(400, "Company cash is not initialized for this company.");
  }
  return updated;
};

export default {
  findByCompanyId,
  findBalanceByCompanyId,
  createCompanyCash,
  createCompanyCashBalance,
  validateSufficientDenominations,
  addDenominations,
  subtractDenominations,
  pushCashLedgerEntry,
};

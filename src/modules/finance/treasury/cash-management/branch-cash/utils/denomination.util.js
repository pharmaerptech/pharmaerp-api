import ApiError from "../../../../../../utils/ApiError.js";

export const STANDARD_DENOMINATIONS = [500, 200, 100, 50, 20, 10, 5, 2, 1];

export const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export const decomposeCashAmount = (amount) => {
  let rem = Math.max(0, Math.round(Number(amount) || 0));
  const result = [];
  for (const denom of STANDARD_DENOMINATIONS) {
    if (rem >= denom) {
      const count = Math.floor(rem / denom);
      rem = rem % denom;
      result.push({ denomination: denom, quantity: count, subtotal: denom * count });
    }
  }
  return result;
};

/**
 * Normalizes, validates, and deduplicates a denomination array:
 * - coerces denomination and quantity/count to numbers
 * - rejects non-positive/non-finite denominations
 * - rejects negative or non-integer quantities
 * - aggregates duplicate denomination keys into a single sorted list
 */
export const validateDenominationArray = (
  denominations = [],
  { expectedAmount = null, requireNonEmpty = false, label = "denominations" } = {}
) => {
  if (!Array.isArray(denominations)) {
    throw new ApiError(400, `${label} must be an array`);
  }

  const map = new Map();
  for (const raw of denominations) {
    if (!raw || typeof raw !== "object") {
      throw new ApiError(400, `Invalid entry in ${label}`);
    }
    const denom = Number(raw.denomination);
    const qtyRaw = raw.quantity !== undefined ? raw.quantity : raw.count;
    const qty = qtyRaw === undefined || qtyRaw === null || qtyRaw === "" ? 0 : Number(qtyRaw);

    if (!Number.isFinite(denom) || denom <= 0) {
      throw new ApiError(400, `Invalid denomination value in ${label}: ${raw.denomination}`);
    }
    if (!Number.isFinite(qty) || qty < 0 || !Number.isInteger(qty)) {
      throw new ApiError(
        400,
        `Denomination quantity for ₹${denom} must be a non-negative integer`
      );
    }
    if (qty > 0) {
      map.set(denom, (map.get(denom) || 0) + qty);
    }
  }

  const normalized = [...map.entries()]
    .map(([denomination, quantity]) => ({
      denomination,
      quantity,
      subtotal: round2(denomination * quantity),
    }))
    .sort((a, b) => b.denomination - a.denomination);

  if (requireNonEmpty && normalized.length === 0) {
    throw new ApiError(400, `At least one denomination entry with quantity > 0 is required`);
  }

  const total = round2(normalized.reduce((s, d) => s + d.subtotal, 0));
  if (expectedAmount !== null && expectedAmount !== undefined) {
    const exp = round2(expectedAmount);
    if (!Number.isFinite(exp) || Math.abs(total - exp) > 0.01) {
      throw new ApiError(
        400,
        `Denomination total (₹${total.toFixed(2)}) must match amount (₹${exp.toFixed(2)})`
      );
    }
  }

  return { denominations: normalized, total, map };
};

export const toDenominationMap = (denominations = []) => {
  const map = new Map();
  for (const raw of denominations || []) {
    const denom = Number(raw?.denomination);
    const qty = Number(raw?.quantity !== undefined ? raw.quantity : raw?.count) || 0;
    if (Number.isFinite(denom) && denom > 0 && qty > 0) {
      map.set(denom, (map.get(denom) || 0) + qty);
    }
  }
  return map;
};

export const sumDenominations = (denominations = []) =>
  round2(
    (denominations || []).reduce((s, d) => {
      const denom = Number(d?.denomination) || 0;
      const qty = Number(d?.quantity !== undefined ? d.quantity : d?.count) || 0;
      return s + denom * qty;
    }, 0)
  );

export default {
  STANDARD_DENOMINATIONS,
  round2,
  decomposeCashAmount,
  validateDenominationArray,
  toDenominationMap,
  sumDenominations,
};

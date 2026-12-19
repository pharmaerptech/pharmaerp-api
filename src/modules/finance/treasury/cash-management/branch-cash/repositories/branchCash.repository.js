import ApiError from "../../../../../../utils/ApiError.js";
import BranchCash from "../models/branchCash.model.js";
import BranchCashBalance from "../models/branchCashBalance.model.js";
import {
  STANDARD_DENOMINATIONS,
  round2,
  decomposeCashAmount,
  validateDenominationArray,
  toDenominationMap,
  sumDenominations,
} from "../utils/denomination.util.js";

/**
 * Merge a denomination delta into an existing denominations array.
 * mode = "add" | "subtract"
 * By default, throws ApiError(400) if subtracting would go below 0 (never silently clamps!).
 */
const mergeDenominations = (existing, delta, mode, { allowClamp = false } = {}) => {
  const map = toDenominationMap(existing);

  for (const raw of delta || []) {
    const denom = Number(raw?.denomination);
    const qty = Number(raw?.quantity !== undefined ? raw.quantity : raw?.count) || 0;
    if (!Number.isFinite(denom) || denom <= 0) {
      throw new ApiError(400, `Invalid denomination value: ${raw?.denomination}`);
    }
    if (!Number.isFinite(qty) || qty < 0 || !Number.isInteger(qty)) {
      throw new ApiError(
        400,
        `Denomination quantity for ₹${denom} must be a non-negative integer`
      );
    }
    if (qty === 0) continue;

    const currentQty = map.get(denom) || 0;
    const newQty = mode === "add" ? currentQty + qty : currentQty - qty;
    if (mode === "subtract" && newQty < 0 && !allowClamp) {
      throw new ApiError(
        400,
        `Insufficient denomination ₹${denom}: need ${qty}, have ${currentQty}`
      );
    }
    map.set(denom, Math.max(0, newQty));
  }

  return [...map.entries()]
    .filter(([, qty]) => qty > 0)
    .map(([denomination, quantity]) => ({
      denomination,
      quantity,
      subtotal: round2(denomination * quantity),
    }))
    .sort((a, b) => b.denomination - a.denomination);
};

/**
 * Compute the running/frozen totals directly from denomination sums.
 */
const computeTotals = (balance) => {
  if (!balance) return { runningTotal: 0, frozenTotal: 0 };
  return {
    runningTotal: sumDenominations(balance.runningDenominations),
    frozenTotal: sumDenominations(balance.frozenDenominations),
  };
};

// ─────────────────────────────────────────────────────────────────────────────
// READS
// ─────────────────────────────────────────────────────────────────────────────

const findByBranchId = async (branchId, companyId, options = {}) => {
  const { session } = options;
  const query = BranchCash.findOne({ branchId, companyId, isActive: true });
  if (session) query.session(session);
  return query.lean(false);
};

const findBalanceByBranchId = async (branchId, companyId, options = {}) => {
  const { session } = options;
  const query = BranchCashBalance.findOne({ branchId, companyId });
  if (session) query.session(session);
  return query.lean(false);
};

const findAllByCompany = async (workspaceId, companyId, options = {}) => {
  const { session } = options;
  const query = BranchCash.find({ workspaceId, companyId, isActive: true }).populate(
    "branchId",
    "name branchCode"
  );
  if (session) query.session(session);
  return query.lean(false);
};

// ─────────────────────────────────────────────────────────────────────────────
// CREATE / INITIALIZE
// ─────────────────────────────────────────────────────────────────────────────

const createBranchCash = async (payload, options = {}) => {
  const { session } = options;
  const [doc] = await BranchCash.create([payload], session ? { session } : {});
  return doc;
};

const createBranchCashBalance = async (payload, options = {}) => {
  const { session } = options;
  const [doc] = await BranchCashBalance.create(
    [payload],
    session ? { session } : {}
  );
  return doc;
};

// ─────────────────────────────────────────────────────────────────────────────
// DENOMINATION BALANCE MUTATIONS (STRICT — NO CLAMPING, NO INVERTED SUBTRACT)
// ─────────────────────────────────────────────────────────────────────────────

const addRunningDenominations = async (
  branchId,
  companyId,
  denominations,
  userId,
  options = {}
) => {
  const { session = null, workspaceId = null } = options;
  const { denominations: cleanDenoms } = validateDenominationArray(denominations, {
    label: "running denominations",
  });

  const bal = await BranchCashBalance.findOne({ branchId, companyId }).session(session);
  if (!bal) {
    let resolvedWorkspaceId = workspaceId;
    if (!resolvedWorkspaceId) {
      const bc = await BranchCash.findOne({ branchId, companyId }).select("workspaceId").session(session);
      resolvedWorkspaceId = bc?.workspaceId || null;
    }
    if (!resolvedWorkspaceId) {
      throw new ApiError(404, "Branch cash balance not initialized");
    }
    const merged = mergeDenominations([], cleanDenoms, "add");
    const runningTotal = sumDenominations(merged);
    const [createdBal] = await BranchCashBalance.create(
      [
        {
          workspaceId: resolvedWorkspaceId,
          branchId,
          companyId,
          runningTotal,
          runningDenominations: merged,
          frozenTotal: 0,
          frozenDenominations: [],
          lastUpdatedAt: new Date(),
          lastUpdatedBy: userId,
        },
      ],
      session ? { session } : {}
    );
    return createdBal;
  }

  const merged = mergeDenominations(bal.runningDenominations, cleanDenoms, "add");
  const runningTotal = sumDenominations(merged);

  return BranchCashBalance.findOneAndUpdate(
    { _id: bal._id, branchId, companyId },
    {
      $set: {
        runningDenominations: merged,
        runningTotal,
        lastUpdatedAt: new Date(),
        lastUpdatedBy: userId,
      },
    },
    { new: true, session }
  );
};

/**
 * Subtract denominations from the running partition.
 * NEVER creates or adds to a missing balance doc; NEVER silently clamps to 0.
 */
const subtractRunningDenominations = async (
  branchId,
  companyId,
  denominations,
  userId,
  options = {}
) => {
  const { session = null, allowClamp = false } = options;
  const { denominations: cleanDenoms } = validateDenominationArray(denominations, {
    label: "running denominations",
  });

  const bal = await BranchCashBalance.findOne({ branchId, companyId }).session(session);
  if (!bal) {
    throw new ApiError(404, "Branch cash balance not initialized");
  }

  const merged = mergeDenominations(bal.runningDenominations, cleanDenoms, "subtract", {
    allowClamp,
  });
  const runningTotal = sumDenominations(merged);

  return BranchCashBalance.findOneAndUpdate(
    { _id: bal._id, branchId, companyId },
    {
      $set: {
        runningDenominations: merged,
        runningTotal,
        lastUpdatedAt: new Date(),
        lastUpdatedBy: userId,
      },
    },
    { new: true, session }
  );
};

/**
 * Deduct running cash for a refund, cash dispensing, or withdrawal.
 * Rejects uninitialized balances and insufficient total cash (never clamps to 0).
 */
const deductRunningCash = async (
  branchId,
  companyId,
  netAmount,
  dispensedDenoms = [],
  changeDenoms = [],
  userId = null,
  options = {}
) => {
  const { session = null, allowDecompose = true } = options;
  const bal = await BranchCashBalance.findOne({ branchId, companyId }).session(session);
  if (!bal) {
    throw new ApiError(404, "Branch cash balance not initialized");
  }

  const oldTotal = sumDenominations(bal.runningDenominations);
  const net = round2(netAmount);
  if (!Number.isFinite(net) || net < 0) {
    throw new ApiError(400, "Deduction amount must be a non-negative finite number");
  }

  const targetTotal = round2(oldTotal - net);
  if (targetTotal < -0.005) {
    throw new ApiError(
      400,
      `Insufficient running cash: need ₹${net.toFixed(2)}, have ₹${oldTotal.toFixed(2)}`
    );
  }
  const safeTargetTotal = Math.max(0, targetTotal);

  let merged;
  try {
    merged = mergeDenominations(bal.runningDenominations, dispensedDenoms, "subtract", {
      allowClamp: false,
    });
    if (Array.isArray(changeDenoms) && changeDenoms.length > 0) {
      merged = mergeDenominations(merged, changeDenoms, "add");
    }
  } catch (err) {
    if (!allowDecompose) throw err;
    merged = decomposeCashAmount(safeTargetTotal);
  }

  let finalDenoms = merged;
  const mergedTotal = sumDenominations(merged);
  if (Math.abs(mergedTotal - safeTargetTotal) >= 0.01) {
    if (!allowDecompose) {
      throw new ApiError(
        400,
        `Denomination mismatch during deduction (expected ₹${safeTargetTotal.toFixed(2)}, got ₹${mergedTotal.toFixed(2)})`
      );
    }
    finalDenoms = decomposeCashAmount(safeTargetTotal);
  }

  return BranchCashBalance.findOneAndUpdate(
    { _id: bal._id, branchId, companyId },
    {
      $set: {
        runningDenominations: finalDenoms,
        runningTotal: sumDenominations(finalDenoms),
        lastUpdatedAt: new Date(),
        lastUpdatedBy: userId,
      },
    },
    { new: true, session }
  );
};

const addFrozenDenominations = async (
  branchId,
  companyId,
  denominations,
  userId,
  options = {}
) => {
  const { session = null } = options;
  const { denominations: cleanDenoms } = validateDenominationArray(denominations, {
    label: "frozen denominations",
  });

  const bal = await BranchCashBalance.findOne({ branchId, companyId }).session(session);
  if (!bal) {
    throw new ApiError(404, "Branch cash balance not initialized");
  }

  const merged = mergeDenominations(bal.frozenDenominations, cleanDenoms, "add");
  const frozenTotal = sumDenominations(merged);

  return BranchCashBalance.findOneAndUpdate(
    { _id: bal._id, branchId, companyId },
    {
      $set: {
        frozenDenominations: merged,
        frozenTotal,
        lastUpdatedAt: new Date(),
        lastUpdatedBy: userId,
      },
    },
    { new: true, session }
  );
};

const subtractFrozenDenominations = async (
  branchId,
  companyId,
  denominations,
  userId,
  options = {}
) => {
  const { session = null, allowClamp = false } = options;
  const { denominations: cleanDenoms } = validateDenominationArray(denominations, {
    label: "frozen denominations",
  });

  const bal = await BranchCashBalance.findOne({ branchId, companyId }).session(session);
  if (!bal) {
    throw new ApiError(404, "Branch cash balance not initialized");
  }

  const merged = mergeDenominations(bal.frozenDenominations, cleanDenoms, "subtract", {
    allowClamp,
  });
  const frozenTotal = sumDenominations(merged);

  return BranchCashBalance.findOneAndUpdate(
    { _id: bal._id, branchId, companyId },
    {
      $set: {
        frozenDenominations: merged,
        frozenTotal,
        lastUpdatedAt: new Date(),
        lastUpdatedBy: userId,
      },
    },
    { new: true, session }
  );
};

/**
 * Move denominations from running -> frozen (at shift close).
 * Strictly validates running sufficiency BEFORE mutating so cash is NEVER minted out of thin air.
 */
const moveDenominationsRunningToFrozen = async (
  branchId,
  companyId,
  denominations,
  userId,
  options = {}
) => {
  const { session = null } = options;
  const { denominations: cleanDenoms } = validateDenominationArray(denominations, {
    requireNonEmpty: true,
    label: "freeze denominations",
  });

  const bal = await BranchCashBalance.findOne({ branchId, companyId }).session(session);
  if (!bal) {
    throw new ApiError(404, "Branch cash balance not initialized");
  }

  const newRunning = mergeDenominations(bal.runningDenominations, cleanDenoms, "subtract", {
    allowClamp: false,
  });
  const newFrozen = mergeDenominations(bal.frozenDenominations, cleanDenoms, "add");

  return BranchCashBalance.findOneAndUpdate(
    { _id: bal._id, branchId, companyId },
    {
      $set: {
        runningDenominations: newRunning,
        runningTotal: sumDenominations(newRunning),
        frozenDenominations: newFrozen,
        frozenTotal: sumDenominations(newFrozen),
        lastUpdatedAt: new Date(),
        lastUpdatedBy: userId,
      },
    },
    { new: true, session }
  );
};

const setRunningDenominations = async (
  branchId,
  companyId,
  denominations,
  userId,
  options = {}
) => {
  const { session = null } = options;
  const { denominations: merged, total: runningTotal } = validateDenominationArray(
    denominations,
    { label: "running denominations" }
  );

  const updated = await BranchCashBalance.findOneAndUpdate(
    { branchId, companyId },
    {
      $set: {
        runningDenominations: merged,
        runningTotal,
        lastUpdatedAt: new Date(),
        lastUpdatedBy: userId,
      },
    },
    { new: true, session }
  );

  if (!updated) {
    throw new ApiError(404, "Branch cash balance not initialized");
  }
  return updated;
};

// ─────────────────────────────────────────────────────────────────────────────
// VALIDATION (aggregates duplicates & coerces numeric keys)
// ─────────────────────────────────────────────────────────────────────────────

const validateDenomsAgainstPool = async (
  branchId,
  companyId,
  denominations,
  partition,
  options = {}
) => {
  const { session = null } = options;
  const { denominations: normalized } = validateDenominationArray(denominations, {
    label: `${partition} denominations`,
  });
  if (normalized.length === 0) return;

  const bal = await BranchCashBalance.findOne({ branchId, companyId }).session(session);
  if (!bal) {
    throw new ApiError(404, "Branch cash balance not initialized");
  }

  const pool = partition === "frozen" ? bal.frozenDenominations : bal.runningDenominations;
  const balMap = toDenominationMap(pool);

  for (const d of normalized) {
    const available = balMap.get(d.denomination) || 0;
    if (available < d.quantity) {
      throw new ApiError(
        400,
        `Insufficient ${partition} denomination: need ${d.quantity}× ₹${d.denomination}, have ${available}`
      );
    }
  }
};

const validateSufficientFrozenDenominations = (
  branchId,
  companyId,
  denominations,
  options = {}
) => validateDenomsAgainstPool(branchId, companyId, denominations, "frozen", options);

const validateSufficientRunningDenominations = (
  branchId,
  companyId,
  denominations,
  options = {}
) => validateDenomsAgainstPool(branchId, companyId, denominations, "running", options);

const pushFrozenLedgerEntry = async (
  branchId,
  companyId,
  entry,
  options = {}
) => {
  const { session = null } = options;
  const updated = await BranchCashBalance.findOneAndUpdate(
    { branchId, companyId },
    { $push: { frozenLedger: entry } },
    { new: true, session }
  );
  if (!updated) {
    throw new ApiError(404, "Branch cash balance not initialized");
  }
  return updated;
};

export { computeTotals, STANDARD_DENOMINATIONS };

export default {
  findByBranchId,
  findBalanceByBranchId,
  findAllByCompany,
  createBranchCash,
  createBranchCashBalance,
  addRunningDenominations,
  subtractRunningDenominations,
  deductRunningCash,
  subtractRunningAmount: deductRunningCash,
  addFrozenDenominations,
  subtractFrozenDenominations,
  moveDenominationsRunningToFrozen,
  setRunningDenominations,
  validateSufficientFrozenDenominations,
  validateSufficientRunningDenominations,
  pushFrozenLedgerEntry,
  computeTotals,
  decomposeCashAmount,
  validateDenominationArray,
};

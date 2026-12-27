import mongoose from "mongoose";
import SequenceCounter from "./sequenceCounter.model.js";
import { getISTParts } from "../../../utils/istDate.js";

const MAX_COLLISION_RETRIES = 5;

const SEQUENCE_COLLECTION_TARGETS = {
  BT: { modelName: "BankTransaction", field: "transactionNumber", includeDeleted: true },
  CT: { modelName: "CashTransaction", field: "transactionNumber", includeDeleted: true },
  ADJ: { modelName: "CashTransaction", field: "transactionNumber", includeDeleted: true },
  EMPLOYEE: { modelName: "Employee", field: "employeeCode", includeDeleted: false },
  EXPENSE_DOC: { modelName: "Expense", field: "expenseNumber", includeDeleted: false },
  SALARY_DOC: { modelName: "Expense", field: "expenseNumber", includeDeleted: false },
  CCT: { modelName: "CompanyCashTransaction", field: "transactionNumber", includeDeleted: true },
  CCS: { modelName: "CompanyCashTransferSlip", field: "slipNumber", includeDeleted: false },
};

const escapeRegex = (value) => String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const formatSequenceCode = (prefix, year, seq, padLength = 5) =>
  `${String(prefix).trim().toUpperCase()}-${Number(year)}-${String(seq).padStart(padLength, "0")}`;

const resolveSequenceTarget = (normalizedScope) => {
  const spec = SEQUENCE_COLLECTION_TARGETS[normalizedScope];
  if (!spec) return null;
  const model = mongoose.models?.[spec.modelName] || null;
  return { ...spec, model };
};

const isModelConnected = (model) =>
  Boolean(model && (model.db?.readyState ?? mongoose.connection?.readyState) === 1);

const checkCodeExistsInTarget = async (target, companyId, code, { session = null, existsFn = null } = {}) => {
  const filter = {
    companyId: new mongoose.Types.ObjectId(companyId),
    [target.field]: code,
    ...(target.includeDeleted ? {} : { isDeleted: false }),
  };

  if (typeof existsFn === "function") {
    return Boolean(await existsFn(filter, { session }));
  }

  let q = target.model.exists(filter);
  if (session && typeof q?.session === "function") {
    q = q.session(session);
  }
  const found = await q;
  return Boolean(found);
};

/**
 * Scans existing company documents matching `<PREFIX>-<YEAR>-<digits>` to compute
 * the true highest numeric sequence (safe past 99,999 where string sorting breaks).
 */
export const findMaxExistingSequence = async (
  target,
  companyId,
  prefix,
  year,
  { session = null, findMaxSeqFn = null } = {}
) => {
  const normalizedPrefix = String(prefix).trim().toUpperCase();
  const numericYear = Number(year) || getISTParts(new Date()).year;

  if (typeof findMaxSeqFn === "function") {
    const customMax = await findMaxSeqFn({
      companyId,
      field: target?.field,
      prefix: normalizedPrefix,
      year: numericYear,
      session,
    });
    return Math.max(0, Number(customMax) || 0);
  }

  if (!target?.model) return 0;

  const prefixRegex = new RegExp(`^${escapeRegex(normalizedPrefix)}-${numericYear}-(\\d+)$`, "i");
  const findFilter = {
    companyId: new mongoose.Types.ObjectId(companyId),
    [target.field]: { $regex: prefixRegex },
    ...(target.includeDeleted ? {} : { isDeleted: false }),
  };

  let q = target.model.find(findFilter).select({ [target.field]: 1, _id: 0 });
  if (session && typeof q?.session === "function") {
    q = q.session(session);
  }
  if (typeof q?.lean === "function") {
    q = q.lean();
  }

  const rows = await q;
  let maxSeq = 0;
  for (const row of rows || []) {
    const value = String(row?.[target.field] || "");
    const match = value.match(prefixRegex);
    if (!match) continue;
    const numeric = parseInt(match[1], 10);
    if (Number.isFinite(numeric) && numeric > maxSeq) {
      maxSeq = numeric;
    }
  }
  return maxSeq;
};

/**
 * Atomically ensures SequenceCounter.seq is at least `minSeq` without ever moving backwards.
 */
export const advanceCounterFloor = async (
  companyId,
  scope,
  year,
  minSeq,
  options = {}
) => {
  const normalizedScope = String(scope || "").trim().toUpperCase();
  const numericYear = Number(year) || getISTParts(new Date()).year;
  const numericFloor = Math.max(0, Math.floor(Number(minSeq) || 0));

  return SequenceCounter.findOneAndUpdate(
    {
      companyId: new mongoose.Types.ObjectId(companyId),
      scope: normalizedScope,
      year: numericYear,
    },
    { $max: { seq: numericFloor } },
    {
      upsert: true,
      new: true,
      setDefaultsOnInsert: true,
      session: options.session || null,
    }
  );
};

/**
 * Atomically increments and returns the next integer sequence for (companyId, scope, year).
 * Safe against concurrent writes and lexicographic sorting past 99,999.
 */
export const getNextSequence = async (
  companyId,
  scope,
  year = getISTParts(new Date()).year,
  options = {}
) => {
  if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
    throw new Error("Valid companyId is required for sequence generation");
  }

  const normalizedScope = String(scope || "").trim().toUpperCase();
  if (!normalizedScope) {
    throw new Error("Sequence scope is required");
  }

  const numericYear = Number(year) || getISTParts(new Date()).year;
  const session = options.session || null;

  const doc = await SequenceCounter.findOneAndUpdate(
    {
      companyId: new mongoose.Types.ObjectId(companyId),
      scope: normalizedScope,
      year: numericYear,
    },
    { $inc: { seq: 1 } },
    {
      upsert: true,
      new: true,
      setDefaultsOnInsert: true,
      session,
    }
  );

  return doc.seq;
};

/**
 * Generates a formatted code like `CT-2026-00001` using atomic integer sequences.
 * Self-heals if SequenceCounter was unseeded or behind existing documents in the backing collection.
 */
export const generateFormattedNumber = async (
  companyId,
  scope,
  prefix = scope,
  options = {}
) => {
  const {
    year = getISTParts(new Date()).year,
    padLength = 5,
    session = null,
    existsFn = null,
    findMaxSeqFn = null,
  } = options;

  const normalizedScope = String(scope || "").trim().toUpperCase();
  const normalizedPrefix = String(prefix || scope || "").trim().toUpperCase();
  const numericYear = Number(year) || getISTParts(new Date()).year;

  const target = resolveSequenceTarget(normalizedScope);
  const hasCustomHooks = typeof existsFn === "function" || typeof findMaxSeqFn === "function";
  const shouldCheckCollision = Boolean(
    (target && isModelConnected(target.model)) || (target && hasCustomHooks) || hasCustomHooks
  );

  for (let attempt = 0; attempt < MAX_COLLISION_RETRIES; attempt += 1) {
    const seq = await getNextSequence(companyId, normalizedScope, numericYear, { session });
    const candidate = formatSequenceCode(normalizedPrefix, numericYear, seq, padLength);

    if (!shouldCheckCollision) {
      return candidate;
    }

    const exists = await checkCodeExistsInTarget(target || { field: "transactionNumber", includeDeleted: true }, companyId, candidate, {
      session,
      existsFn,
    });
    if (!exists) {
      return candidate;
    }

    const maxExistingSeq = await findMaxExistingSequence(
      target,
      companyId,
      normalizedPrefix,
      numericYear,
      { session, findMaxSeqFn }
    );
    const floorSeq = Math.max(seq, maxExistingSeq);
    await advanceCounterFloor(companyId, normalizedScope, numericYear, floorSeq, { session });
  }

  throw new Error(
    `Unable to allocate unique sequence number for ${normalizedScope} (${normalizedPrefix}-${numericYear})`
  );
};

export default {
  SEQUENCE_COLLECTION_TARGETS,
  formatSequenceCode,
  findMaxExistingSequence,
  advanceCounterFloor,
  getNextSequence,
  generateFormattedNumber,
};

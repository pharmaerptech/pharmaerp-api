import mongoose from "mongoose";
import SequenceCounter from "./sequenceCounter.model.js";
import { getISTParts } from "../../../utils/istDate.js";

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
 */
export const generateFormattedNumber = async (
  companyId,
  scope,
  prefix = scope,
  { year = getISTParts(new Date()).year, padLength = 5, session = null } = {}
) => {
  const numericYear = Number(year) || getISTParts(new Date()).year;
  const seq = await getNextSequence(companyId, scope, numericYear, { session });
  return `${String(prefix).trim().toUpperCase()}-${numericYear}-${String(seq).padStart(padLength, "0")}`;
};

export default {
  getNextSequence,
  generateFormattedNumber,
};

import { getISTDateString, getTodayISTString } from "../../../utils/istDate.js";

/**
 * Resolves the IST calendar date string ("YYYY-MM-DD") of a BusinessDay or Shift.
 * Returns null only when neither `istDate` nor the primary date field is present
 * (e.g., synthetic unit-test stubs).
 */
export const getSessionISTDate = (doc, dateField = "businessDate") => {
  if (!doc) return null;
  if (typeof doc.istDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(doc.istDate.trim())) {
    return doc.istDate.trim();
  }
  const fallbackDate = doc[dateField];
  if (fallbackDate) {
    return getISTDateString(fallbackDate);
  }
  return null;
};

export const isBusinessDayForTodayIST = (businessDay, referenceDate = new Date()) => {
  if (!businessDay) return false;
  const sessionDate = getSessionISTDate(businessDay, "businessDate");
  if (sessionDate === null) return true;
  return sessionDate === getISTDateString(referenceDate);
};

export const isShiftForTodayIST = (shift, referenceDate = new Date()) => {
  if (!shift) return false;
  const sessionDate = getSessionISTDate(shift, "date");
  if (sessionDate === null) return true;
  return sessionDate === getISTDateString(referenceDate);
};

export { getTodayISTString };

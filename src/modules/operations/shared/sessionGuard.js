import ApiError from "../../../utils/ApiError.js";
import { getISTDateString, getTodayISTString } from "../../../utils/istDate.js";
import { BusinessDay } from "../business-days/businessDay.model.js";
import { Shift } from "../shifts/shift.model.js";
import {
  getSessionISTDate,
  isBusinessDayForTodayIST,
  isShiftForTodayIST,
} from "./sessionDate.js";

export { getSessionISTDate, isBusinessDayForTodayIST, isShiftForTodayIST };

const withOptionalSession = (query, session = null) =>
  session && typeof query?.session === "function" ? query.session(session) : query;

const buildConflictError = (message, code) => {
  const err = new ApiError(409, message);
  err.code = code;
  return err;
};

/**
 * Enforces that the branch has an active Business Day and Shift strictly matching
 * today's real IST calendar date (Asia/Kolkata), and neither is currently closing
 * or expired past midnight (00:00:00 IST).
 */
export const assertActiveTodaySession = async ({
  branchId,
  shiftId = null,
  companyId = null,
  operationLabel = "create sale bill",
  session = null,
  requireShift = true,
  requireBusinessDay = true,
  referenceDate = new Date(),
}) => {
  if (!branchId) {
    throw new ApiError(
      400,
      `Cannot ${operationLabel}. A valid branch with an open Business Day and open Shift is required.`
    );
  }

  const dayQuery = BusinessDay.findOne({
    branchId,
    ...(companyId ? { companyId } : {}),
    status: { $in: ["open", "closing"] },
  });

  const shiftQuery = shiftId
    ? Shift.findOne({ _id: shiftId, ...(companyId ? { companyId } : {}) })
    : Shift.findOne({
        branchId,
        ...(companyId ? { companyId } : {}),
        status: { $in: ["open", "closing"] },
      });

  // Execute sequentially when inside an active ClientSession (Mongoose 9 driver rule)
  let activeBusinessDay = null;
  let candidateShift = null;
  if (session) {
    activeBusinessDay = requireBusinessDay ? await withOptionalSession(dayQuery, session) : null;
    candidateShift = requireShift ? await withOptionalSession(shiftQuery, session) : null;
  } else {
    [activeBusinessDay, candidateShift] = await Promise.all([
      requireBusinessDay ? withOptionalSession(dayQuery, null) : Promise.resolve(null),
      requireShift ? withOptionalSession(shiftQuery, null) : Promise.resolve(null),
    ]);
  }

  const todayIST = getISTDateString(referenceDate || new Date());

  if (requireBusinessDay) {
    if (activeBusinessDay && !isBusinessDayForTodayIST(activeBusinessDay, referenceDate)) {
      const dayIST = getSessionISTDate(activeBusinessDay, "businessDate");
      throw buildConflictError(
        `Cannot ${operationLabel}. Business Day (${dayIST}) expired at 12:00 AM IST and is on hold until closed. Today is ${todayIST}.`,
        "BUSINESS_DAY_EXPIRED_MIDNIGHT"
      );
    }

    if (activeBusinessDay && activeBusinessDay.status === "closing") {
      throw buildConflictError(
        `Cannot ${operationLabel}. Business Day closing has been initiated on another device. Operations are locked.`,
        "BUSINESS_DAY_CLOSING_IN_PROGRESS"
      );
    }
  }

  if (requireShift && candidateShift) {
    if (
      (candidateShift.status === "open" || candidateShift.status === "closing") &&
      !isShiftForTodayIST(candidateShift, referenceDate)
    ) {
      const shiftIST = getSessionISTDate(candidateShift, "date");
      throw buildConflictError(
        `Cannot ${operationLabel}. Shift (${shiftIST}) expired at 12:00 AM IST and is on hold until closed. Today is ${todayIST}.`,
        "SHIFT_EXPIRED_MIDNIGHT"
      );
    }

    if (candidateShift.status === "closing") {
      throw buildConflictError(
        `Cannot ${operationLabel}. Shift closing has been initiated on another device. Operations are locked.`,
        "SHIFT_CLOSING_IN_PROGRESS"
      );
    }
  }

  const isDayClosed = requireBusinessDay && (!activeBusinessDay || activeBusinessDay.status === "closed");
  const isShiftClosed = requireShift && (!candidateShift || candidateShift.status === "closed");

  if (isDayClosed && isShiftClosed) {
    throw new ApiError(
      400,
      `Cannot ${operationLabel}. The shift is closed, the business day is closed. Please open today's business day and shift first.`
    );
  }

  if (isDayClosed) {
    throw new ApiError(
      400,
      `Cannot ${operationLabel}. The Business Day is closed for this branch. Please open today's Business Day first.`
    );
  }

  if (requireShift && (isShiftClosed || candidateShift.status !== "open")) {
    const isCancelled = candidateShift?.status === "cancelled";
    throw new ApiError(
      400,
      isCancelled
        ? `Cannot ${operationLabel}. The shift was cancelled. Please open a new shift first.`
        : `Cannot ${operationLabel}. The shift is closed. Please open a new shift first.`
    );
  }

  if (
    requireShift &&
    candidateShift?.branchId &&
    candidateShift.branchId.toString() !== branchId.toString()
  ) {
    throw new ApiError(400, `Cannot ${operationLabel}. Specified shift does not belong to this branch.`);
  }

  if (
    requireBusinessDay &&
    requireShift &&
    candidateShift?.businessDayId &&
    activeBusinessDay?._id &&
    candidateShift.businessDayId.toString() !== activeBusinessDay._id.toString()
  ) {
    throw new ApiError(
      400,
      `Cannot ${operationLabel}. Active shift does not belong to the open Business Day.`
    );
  }

  return {
    businessDay: activeBusinessDay,
    shift: candidateShift,
    todayIST,
  };
};

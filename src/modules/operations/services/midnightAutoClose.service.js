import logger from "../../../config/logger.js";
import { getISTDayBounds, getTodayISTString } from "../../../utils/istDate.js";
import { Shift } from "../shifts/shift.model.js";
import { BusinessDay } from "../business-days/businessDay.model.js";
import * as shiftService from "../shifts/shift.service.js";
import * as businessDayService from "../business-days/businessDay.service.js";
import { getSessionISTDate } from "../shared/sessionDate.js";

let isCutoffSweepRunning = false;

const isEligibleForCutoff = (sessionIstDate, todayIST, includeToday) => {
  if (!sessionIstDate) return false;
  if (sessionIstDate < todayIST) return true;
  return Boolean(includeToday && sessionIstDate === todayIST);
};

const resolveClosedAtOverride = (sessionIstDate, todayIST) => {
  // Past-date sessions that missed midnight cron are timestamped at 23:59:59.999 IST of their own day
  if (sessionIstDate && sessionIstDate < todayIST) {
    return getISTDayBounds(sessionIstDate).endOfDay;
  }
  return null;
};

/**
 * Auto-closes open or closing shifts for today (at 23:58 IST) and/or expired past IST dates.
 */
export const autoCloseShiftsForCutoff = async ({
  includeToday = true,
  reason = "Auto-closed at midnight IST",
  autoCloseShiftFn = shiftService.autoCloseShift,
} = {}) => {
  const todayIST = getTodayISTString();
  const candidates = await Shift.find({ status: { $in: ["open", "closing"] } })
    .sort({ openedAt: 1 })
    .lean();

  let closedCount = 0;
  let failedCount = 0;
  const errors = [];

  for (const shift of candidates) {
    const shiftIstDate = getSessionISTDate(shift, "date");
    if (!isEligibleForCutoff(shiftIstDate, todayIST, includeToday)) {
      continue;
    }

    try {
      const closedAtOverride = resolveClosedAtOverride(shiftIstDate, todayIST);
      await autoCloseShiftFn(shift._id, { reason, closedAtOverride });
      closedCount += 1;
    } catch (err) {
      failedCount += 1;
      errors.push({ shiftId: shift._id, branchId: shift.branchId, error: err?.message });
      logger.error(
        `[MidnightAutoClose] Failed to auto-close shift ${shift._id} (${shiftIstDate}): ${err?.message}`
      );
    }
  }

  return { todayIST, closedCount, failedCount, errors };
};

/**
 * Auto-closes open or closing Business Days for today (at 23:59 IST) and/or expired past IST dates.
 * Defensively closes any lingering shifts linked to each Business Day FIRST so day-closing never fails.
 */
export const autoCloseBusinessDaysForCutoff = async ({
  includeToday = true,
  reason = "Auto-closed at midnight IST",
  autoCloseShiftFn = shiftService.autoCloseShift,
  closeBusinessDayFn = businessDayService.closeBusinessDay,
} = {}) => {
  const todayIST = getTodayISTString();
  const candidates = await BusinessDay.find({ status: { $in: ["open", "closing"] } })
    .sort({ businessDate: 1 })
    .lean();

  let closedCount = 0;
  let failedCount = 0;
  let extraShiftsClosed = 0;
  const errors = [];

  for (const day of candidates) {
    const dayIstDate = getSessionISTDate(day, "businessDate");
    if (!isEligibleForCutoff(dayIstDate, todayIST, includeToday)) {
      continue;
    }

    const closedAtOverride = resolveClosedAtOverride(dayIstDate, todayIST);

    try {
      // Safety net: ensure all shifts attached to this Business Day (or branch on that date) are closed first
      const lingeringShifts = await Shift.find({
        branchId: day.branchId,
        businessDayId: day._id,
        status: { $in: ["open", "closing"] },
      })
        .sort({ openedAt: 1 })
        .lean();

      for (const sh of lingeringShifts) {
        await autoCloseShiftFn(sh._id, {
          reason: `${reason} (pre-day-close sweep)`,
          closedAtOverride,
        });
        extraShiftsClosed += 1;
      }

      await closeBusinessDayFn(day._id, null, {
        isAutoClose: true,
        autoCloseReason: reason,
        closedAtOverride,
      });
      closedCount += 1;
    } catch (err) {
      failedCount += 1;
      errors.push({ businessDayId: day._id, branchId: day.branchId, error: err?.message });
      logger.error(
        `[MidnightAutoClose] Failed to auto-close BusinessDay ${day._id} (${dayIstDate}): ${err?.message}`
      );
    }
  }

  return { todayIST, closedCount, failedCount, extraShiftsClosed, errors };
};

/**
 * Catch-up sweep run on server boot (closes only sessions strictly BEFORE todayIST).
 */
export const runExpiredSessionCatchUp = async ({
  autoCloseShiftFn = shiftService.autoCloseShift,
  closeBusinessDayFn = businessDayService.closeBusinessDay,
} = {}) => {
  if (isCutoffSweepRunning) {
    return { skipped: true, reason: "Sweep already in progress" };
  }
  isCutoffSweepRunning = true;
  try {
    const reason = "Auto-closed after midnight IST expiration (catch-up)";
    const shifts = await autoCloseShiftsForCutoff({
      includeToday: false,
      reason,
      autoCloseShiftFn,
    });
    const days = await autoCloseBusinessDaysForCutoff({
      includeToday: false,
      reason,
      autoCloseShiftFn,
      closeBusinessDayFn,
    });
    if (shifts.closedCount > 0 || days.closedCount > 0) {
      logger.info(
        `[MidnightAutoClose] Startup catch-up closed ${shifts.closedCount} shift(s) and ${days.closedCount} business day(s).`
      );
    }
    return { skipped: false, shifts, days };
  } finally {
    isCutoffSweepRunning = false;
  }
};

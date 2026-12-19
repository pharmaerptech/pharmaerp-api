import cron from "node-cron";
import logger from "../config/logger.js";
import { IST_TIMEZONE } from "../utils/istDate.js";
import {
  autoCloseShiftsForCutoff,
  autoCloseBusinessDaysForCutoff,
} from "../modules/operations/services/midnightAutoClose.service.js";

let shiftAutoCloseTask = null;
let businessDayAutoCloseTask = null;

/**
 * Starts daily IST (Asia/Kolkata) midnight auto-close cron jobs:
 *   1. 23:58:00 IST — Auto-closes active Shifts (1 minute before Business Day close)
 *   2. 23:59:00 IST — Auto-closes active Business Days (and any remaining shifts defensively)
 */
export const startMidnightAutoCloseJobs = () => {
  if (!shiftAutoCloseTask) {
    shiftAutoCloseTask = cron.schedule(
      "58 23 * * *",
      async () => {
        try {
          logger.info("[Cron] Running 23:58 IST Shift auto-close job...");
          const res = await autoCloseShiftsForCutoff({
            includeToday: true,
            reason: "Auto-closed at 11:58 PM IST",
          });
          logger.info(
            `[Cron] 23:58 IST Shift auto-close finished: closed=${res.closedCount}, failed=${res.failedCount}`
          );
        } catch (err) {
          logger.error(`[Cron] 23:58 IST Shift auto-close error: ${err?.message}`);
        }
      },
      { timezone: IST_TIMEZONE }
    );
  }

  if (!businessDayAutoCloseTask) {
    businessDayAutoCloseTask = cron.schedule(
      "59 23 * * *",
      async () => {
        try {
          logger.info("[Cron] Running 23:59 IST Business Day auto-close job...");
          const res = await autoCloseBusinessDaysForCutoff({
            includeToday: true,
            reason: "Auto-closed at 11:59 PM IST",
          });
          logger.info(
            `[Cron] 23:59 IST Business Day auto-close finished: closed=${res.closedCount}, extraShifts=${res.extraShiftsClosed}, failed=${res.failedCount}`
          );
        } catch (err) {
          logger.error(`[Cron] 23:59 IST Business Day auto-close error: ${err?.message}`);
        }
      },
      { timezone: IST_TIMEZONE }
    );
  }

  logger.info("⏰ Midnight IST auto-close cron jobs scheduled (23:58 Shift, 23:59 BusinessDay, Asia/Kolkata)");
};

export const stopMidnightAutoCloseJobs = () => {
  if (shiftAutoCloseTask) {
    shiftAutoCloseTask.stop();
    shiftAutoCloseTask = null;
  }
  if (businessDayAutoCloseTask) {
    businessDayAutoCloseTask.stop();
    businessDayAutoCloseTask = null;
  }
};

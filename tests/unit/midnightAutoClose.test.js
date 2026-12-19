import { describe, it, expect, jest, afterEach } from "@jest/globals";
import mongoose from "mongoose";
import cron from "node-cron";
import { Shift } from "../../src/modules/operations/shifts/shift.model.js";
import { BusinessDay } from "../../src/modules/operations/business-days/businessDay.model.js";
import {
  autoCloseShiftsForCutoff,
  autoCloseBusinessDaysForCutoff,
  runExpiredSessionCatchUp,
} from "../../src/modules/operations/services/midnightAutoClose.service.js";
import {
  startMidnightAutoCloseJobs,
  stopMidnightAutoCloseJobs,
} from "../../src/jobs/businessDayAutoClose.job.js";
import { getISTDayBounds, getTodayISTString, getISTParts } from "../../src/utils/istDate.js";

const getOffsetISTDateStr = (deltaDays) => {
  const { year, month, day } = getISTParts(new Date());
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays, 12, 0, 0));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
};

describe("Midnight Auto-Close Orchestrator, Cron Schedule & Catch-Up", () => {
  afterEach(() => {
    stopMidnightAutoCloseJobs();
    jest.restoreAllMocks();
  });

  it("autoCloseShiftsForCutoff closes active/closing shifts <= todayIST and skips future/unrelated failures", async () => {
    const todayIST = getTodayISTString();
    const yesterdayIST = getOffsetISTDateStr(-1);
    const tomorrowIST = getOffsetISTDateStr(1);

    const s1 = { _id: new mongoose.Types.ObjectId(), istDate: yesterdayIST, date: getISTDayBounds(yesterdayIST).canonicalDate, status: "open" };
    const s2 = { _id: new mongoose.Types.ObjectId(), istDate: todayIST, date: getISTDayBounds(todayIST).canonicalDate, status: "closing" };
    const sFuture = { _id: new mongoose.Types.ObjectId(), istDate: tomorrowIST, date: getISTDayBounds(tomorrowIST).canonicalDate, status: "open" };

    jest.spyOn(Shift, "find").mockReturnValue({
      sort: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([s1, s2, sFuture]),
      }),
    });

    const autoCloseShiftFn = jest
      .fn()
      .mockImplementationOnce(async () => {
        throw new Error("Transient DB error");
      })
      .mockResolvedValueOnce({ ...s2, status: "closed", autoClosed: true });

    const summary = await autoCloseShiftsForCutoff({
      includeToday: true,
      autoCloseShiftFn,
    });

    expect(autoCloseShiftFn).toHaveBeenCalledTimes(2);
    expect(summary.closedCount).toBe(1);
    expect(summary.failedCount).toBe(1);
    expect(autoCloseShiftFn.mock.calls[0][1].closedAtOverride.toISOString()).toBe(
      getISTDayBounds(yesterdayIST).endOfDay.toISOString()
    );
  });

  it("autoCloseBusinessDaysForCutoff defensively closes remaining linked shifts FIRST, then closes BusinessDay", async () => {
    const todayIST = getTodayISTString();
    const dayId = new mongoose.Types.ObjectId();
    const branchId = new mongoose.Types.ObjectId();
    const leftoverShiftId = new mongoose.Types.ObjectId();

    const bdDoc = {
      _id: dayId,
      branchId,
      istDate: todayIST,
      businessDate: getISTDayBounds(todayIST).canonicalDate,
      status: "open",
    };

    jest.spyOn(BusinessDay, "find").mockReturnValue({
      sort: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([bdDoc]),
      }),
    });

    jest.spyOn(Shift, "find").mockReturnValue({
      sort: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([
          { _id: leftoverShiftId, branchId, businessDayId: dayId, istDate: todayIST, status: "open" },
        ]),
      }),
    });

    const callOrder = [];
    const autoCloseShiftFn = jest.fn(async (id) => {
      callOrder.push(`shift:${id}`);
      return { _id: id, status: "closed" };
    });
    const closeBusinessDayFn = jest.fn(async (id, userId, opts) => {
      callOrder.push(`day:${id}`);
      expect(userId).toBeNull();
      expect(opts.isAutoClose).toBe(true);
      return { _id: id, status: "closed", autoClosed: true };
    });

    const res = await autoCloseBusinessDaysForCutoff({
      includeToday: true,
      autoCloseShiftFn,
      closeBusinessDayFn,
    });

    expect(res.closedCount).toBe(1);
    expect(res.failedCount).toBe(0);
    expect(callOrder).toEqual([`shift:${leftoverShiftId}`, `day:${dayId}`]);
  });

  it("runExpiredSessionCatchUp closes only sessions strictly BEFORE todayIST (includeToday = false)", async () => {
    const todayIST = getTodayISTString();
    const yesterdayIST = getOffsetISTDateStr(-1);

    const oldShiftId = new mongoose.Types.ObjectId();
    const todayShiftId = new mongoose.Types.ObjectId();
    const oldDayId = new mongoose.Types.ObjectId();
    const todayDayId = new mongoose.Types.ObjectId();

    jest.spyOn(Shift, "find")
      .mockReturnValueOnce({
        sort: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([
            { _id: oldShiftId, istDate: yesterdayIST, status: "open" },
            { _id: todayShiftId, istDate: todayIST, status: "open" },
          ]),
        }),
      })
      .mockReturnValue({
        sort: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([]),
        }),
      });
    jest.spyOn(BusinessDay, "find").mockReturnValue({
      sort: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([
          { _id: oldDayId, istDate: yesterdayIST, status: "open" },
          { _id: todayDayId, istDate: todayIST, status: "open" },
        ]),
      }),
    });

    const autoCloseShiftFn = jest.fn().mockResolvedValue({ status: "closed" });
    const closeBusinessDayFn = jest.fn().mockResolvedValue({ status: "closed" });

    const res = await runExpiredSessionCatchUp({
      autoCloseShiftFn,
      closeBusinessDayFn,
    });

    expect(autoCloseShiftFn).toHaveBeenCalledTimes(1);
    expect(autoCloseShiftFn).toHaveBeenCalledWith(oldShiftId, expect.any(Object));
    expect(closeBusinessDayFn).toHaveBeenCalledTimes(1);
    expect(closeBusinessDayFn.mock.calls[0][0]).toEqual(oldDayId);
    expect(res.days.closedCount).toBe(1);
  });

  it("schedules 23:58 IST Shift cron and 23:59 IST Business Day cron in Asia/Kolkata", () => {
    const fakeTask = { stop: jest.fn() };
    const scheduleSpy = jest.spyOn(cron, "schedule").mockReturnValue(fakeTask);

    startMidnightAutoCloseJobs();

    expect(scheduleSpy).toHaveBeenCalledTimes(2);
    expect(scheduleSpy.mock.calls[0][0]).toBe("58 23 * * *");
    expect(scheduleSpy.mock.calls[0][2]).toEqual({ timezone: "Asia/Kolkata" });
    expect(scheduleSpy.mock.calls[1][0]).toBe("59 23 * * *");
    expect(scheduleSpy.mock.calls[1][2]).toEqual({ timezone: "Asia/Kolkata" });

    stopMidnightAutoCloseJobs();
    expect(fakeTask.stop).toHaveBeenCalledTimes(2);
  });
});

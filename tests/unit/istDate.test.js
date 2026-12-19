import { describe, it, expect } from "@jest/globals";
import {
  IST_TIMEZONE,
  IST_OFFSET_MS,
  getISTParts,
  getISTDateString,
  getTodayISTString,
  getISTDayBounds,
  getISTRange,
  getISTFinancialYearCode,
  isSameISTDay,
  isTodayIST,
} from "../../src/utils/istDate.js";
import {
  getBusinessDateRange,
  formatBusinessDate,
  parseISTTransactionDate,
} from "../../src/utils/businessDate.js";
import { getTimePeriod } from "../../src/utils/timePeriod.js";

describe("IST Date/Time Utilities (Asia/Kolkata, UTC+05:30)", () => {
  it("exposes Asia/Kolkata timezone and 5.5 hour offset", () => {
    expect(IST_TIMEZONE).toBe("Asia/Kolkata");
    expect(IST_OFFSET_MS).toBe(5.5 * 60 * 60 * 1000);
  });

  it("switches calendar date cleanly across 23:59:59 IST and 00:00:01 IST", () => {
    // 2026-12-18 23:59:59 IST == 2026-12-18T18:29:59.000Z
    const beforeMidnight = new Date("2026-12-18T18:29:59.000Z");
    // 2026-12-19 00:00:01 IST == 2026-12-18T18:30:01.000Z
    const afterMidnight = new Date("2026-12-18T18:30:01.000Z");

    expect(getISTDateString(beforeMidnight)).toBe("2026-12-18");
    expect(getISTDateString(afterMidnight)).toBe("2026-12-19");
    expect(isSameISTDay(beforeMidnight, afterMidnight)).toBe(false);

    const partsAfter = getISTParts(afterMidnight);
    expect(partsAfter.year).toBe(2026);
    expect(partsAfter.month).toBe(12);
    expect(partsAfter.day).toBe(19);
    expect(partsAfter.hour).toBe(0);
    expect(partsAfter.minute).toBe(0);
    expect(partsAfter.second).toBe(1);
  });

  it("builds exact 00:00:00.000 IST to 23:59:59.999 IST bounds", () => {
    const bounds = getISTDayBounds("2026-12-18");
    expect(bounds.dateStr).toBe("2026-12-18");
    expect(bounds.startOfDay.toISOString()).toBe("2026-12-17T18:30:00.000Z");
    expect(bounds.endOfDay.toISOString()).toBe("2026-12-18T18:29:59.999Z");
    expect(bounds.canonicalDate.toISOString()).toBe("2026-12-17T18:30:00.000Z");
  });

  it("computes IST date range for date-only strings and preserves explicit ISO timestamps", () => {
    const range = getISTRange("2026-12-18", "2026-12-18");
    expect(range.start.toISOString()).toBe("2026-12-17T18:30:00.000Z");
    expect(range.end.toISOString()).toBe("2026-12-18T18:29:59.999Z");

    const explicitIso = getISTRange("2026-12-17T18:30:00.000Z", "2026-12-18T18:29:59.999Z");
    expect(explicitIso.start.toISOString()).toBe("2026-12-17T18:30:00.000Z");
    expect(explicitIso.end.toISOString()).toBe("2026-12-18T18:29:59.999Z");
  });

  it("computes Indian Financial Year cleanly across March 31 23:59 IST and April 1 00:01 IST", () => {
    // 2027-03-31 23:59:00 IST == 2027-03-31T18:29:00.000Z
    expect(getISTFinancialYearCode(new Date("2027-03-31T18:29:00.000Z"))).toBe("2627");
    // 2027-04-01 00:01:00 IST == 2027-03-31T18:31:00.000Z
    expect(getISTFinancialYearCode(new Date("2027-03-31T18:31:00.000Z"))).toBe("2728");
  });

  it("prevents midnight UTC (05:30 AM IST) drift in parseISTTransactionDate for today", () => {
    const todayIST = getTodayISTString();
    expect(isTodayIST(new Date())).toBe(true);

    const fromDateStr = parseISTTransactionDate(todayIST);
    const fromUtcMidnight = parseISTTransactionDate(`${todayIST}T00:00:00.000Z`);
    const nowMs = Date.now();

    expect(Math.abs(fromDateStr.getTime() - nowMs)).toBeLessThan(5000);
    expect(Math.abs(fromUtcMidnight.getTime() - nowMs)).toBeLessThan(5000);
    expect(getBusinessDateRange(todayIST).dateStr).toBe(todayIST);
    expect(formatBusinessDate(new Date())).toBe(todayIST);
  });

  it("resolves shift time periods using IST hour rather than OS local hour", () => {
    // 00:15 IST == 18:45 UTC previous day -> morning
    expect(getTimePeriod(new Date("2026-12-18T18:45:00.000Z")).id).toBe("morning");
    // 14:00 IST == 08:30 UTC -> afternoon
    expect(getTimePeriod(new Date("2026-12-18T08:30:00.000Z")).id).toBe("afternoon");
    // 18:00 IST == 12:30 UTC -> evening
    expect(getTimePeriod(new Date("2026-12-18T12:30:00.000Z")).id).toBe("evening");
    // 23:58 IST == 18:28 UTC -> night
    expect(getTimePeriod(new Date("2026-12-18T18:28:00.000Z")).id).toBe("night");
  });
});

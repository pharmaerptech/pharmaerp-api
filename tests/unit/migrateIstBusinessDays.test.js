import { jest } from "@jest/globals";
import { runMigration } from "../../src/scripts/migrate-ist-business-days-and-shifts.js";

const buildQuery = (docs) => ({
  sort() {
    return this;
  },
  lean: async () => docs,
});

describe("migrate-ist-business-days-and-shifts", () => {
  test("backfills istDate in IST, avoids duplicate unique index conflicts, and invokes expired catch-up in live mode", async () => {
    const businessDays = [
      {
        _id: "bd-1",
        branchId: "br-1",
        status: "closed",
        // 2026-12-17T18:30:00Z is 2026-12-18 00:00:00 IST
        businessDate: new Date("2026-12-17T18:30:00.000Z"),
      },
      {
        _id: "bd-dup-active",
        branchId: "br-1",
        status: "closed",
        // Same IST date 2026-12-18 -> should be skipped to protect partial unique index
        businessDate: new Date("2026-12-18T10:00:00.000Z"),
      },
      {
        _id: "bd-dup-cancelled",
        branchId: "br-1",
        status: "cancelled",
        // Cancelled docs are excluded from partial unique index so istDate can still be populated
        businessDate: new Date("2026-12-18T11:00:00.000Z"),
      },
      {
        _id: "bd-already",
        branchId: "br-1",
        status: "open",
        istDate: "2026-12-17",
        businessDate: new Date("2026-12-16T18:30:00.000Z"),
      },
    ];

    const shifts = [
      {
        _id: "sh-1",
        branchId: "br-1",
        status: "closed",
        // 2026-12-17T18:29:59Z is 2026-12-17 23:59:59 IST
        date: new Date("2026-12-17T18:29:59.000Z"),
      },
      {
        _id: "sh-2",
        branchId: "br-1",
        status: "open",
        openedAt: new Date("2026-12-17T18:31:00.000Z"),
      },
      {
        _id: "sh-already",
        branchId: "br-1",
        status: "closed",
        istDate: "2026-12-16",
        date: new Date("2026-12-16T05:00:00.000Z"),
      },
    ];

    const bdUpdates = [];
    const shiftUpdates = [];

    const BusinessDayModel = {
      find: jest.fn(() => buildQuery(businessDays)),
      updateOne: jest.fn(async (filter, update) => {
        bdUpdates.push({ filter, update });
        return { modifiedCount: 1 };
      }),
    };

    const ShiftModel = {
      find: jest.fn(() => buildQuery(shifts)),
      updateOne: jest.fn(async (filter, update) => {
        shiftUpdates.push({ filter, update });
        return { modifiedCount: 1 };
      }),
    };

    const catchUpSpy = jest.fn(async () => ({
      skipped: false,
      shifts: { closedCount: 1, failedCount: 0 },
      days: { closedCount: 1, failedCount: 0 },
    }));

    const result = await runMigration({
      dryRun: false,
      BusinessDayModel,
      ShiftModel,
      runExpiredSessionCatchUpFn: catchUpSpy,
      now: new Date("2026-12-18T19:00:00.000Z"), // 2026-12-19 00:30 IST
    });

    expect(bdUpdates).toEqual([
      { filter: { _id: "bd-1" }, update: { $set: { istDate: "2026-12-18" } } },
      { filter: { _id: "bd-dup-cancelled" }, update: { $set: { istDate: "2026-12-18" } } },
    ]);
    expect(result.businessDaysUpdated).toBe(2);
    expect(result.businessDaysSkippedDuplicates).toBe(1);
    expect(result.businessDaysAlreadySet).toBe(1);

    expect(shiftUpdates).toEqual([
      { filter: { _id: "sh-1" }, update: { $set: { istDate: "2026-12-17" } } },
      { filter: { _id: "sh-2" }, update: { $set: { istDate: "2026-12-18" } } },
    ]);
    expect(result.shiftsUpdated).toBe(2);
    expect(result.shiftsAlreadySet).toBe(1);

    expect(catchUpSpy).toHaveBeenCalledTimes(1);
    expect(result.catchUpResult).toEqual({
      skipped: false,
      shifts: { closedCount: 1, failedCount: 0 },
      days: { closedCount: 1, failedCount: 0 },
    });
  });

  test("dry-run previews updates and expired counts without mutating database or running catch-up", async () => {
    const businessDays = [
      {
        _id: "bd-expired",
        branchId: "br-1",
        status: "open",
        businessDate: new Date("2026-12-16T18:30:00.000Z"), // 2026-12-17 IST
      },
    ];
    const shifts = [
      {
        _id: "sh-expired",
        branchId: "br-1",
        status: "closing",
        openedAt: new Date("2026-12-16T19:00:00.000Z"), // 2026-12-17 IST
      },
    ];

    const BusinessDayModel = {
      find: jest.fn(() => buildQuery(businessDays)),
      updateOne: jest.fn(),
    };
    const ShiftModel = {
      find: jest.fn(() => buildQuery(shifts)),
      updateOne: jest.fn(),
    };
    const catchUpSpy = jest.fn();

    const result = await runMigration({
      dryRun: true,
      BusinessDayModel,
      ShiftModel,
      runExpiredSessionCatchUpFn: catchUpSpy,
      now: new Date("2026-12-18T19:00:00.000Z"), // 2026-12-19 00:30 IST
    });

    expect(BusinessDayModel.updateOne).not.toHaveBeenCalled();
    expect(ShiftModel.updateOne).not.toHaveBeenCalled();
    expect(catchUpSpy).not.toHaveBeenCalled();
    expect(result.dryRun).toBe(true);
    expect(result.businessDaysUpdated).toBe(1);
    expect(result.shiftsUpdated).toBe(1);
    expect(result.expiredBusinessDaysPendingCatchUp).toBe(1);
    expect(result.expiredShiftsPendingCatchUp).toBe(1);
  });
});

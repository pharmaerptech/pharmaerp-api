import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "@jest/globals";

import operationsRouter from "../../src/modules/operations/operations.routes.js";
import {
  PERMISSIONS,
  ALL_PERMISSIONS,
  DEFAULT_ROLE_PERMISSIONS,
} from "../../src/modules/core/access-control/constants/permission.constant.js";
import BankDepositSlip from "../../src/modules/finance/treasury/bank-deposit-slips/models/bankDepositSlip.model.js";
import FundTransfer from "../../src/modules/finance/treasury/fund-transfers/models/fundTransfer.model.js";
import CashTransaction from "../../src/modules/finance/treasury/cash-management/cash-transactions/models/cashTransaction.model.js";
import { BusinessDay } from "../../src/modules/operations/business-days/businessDay.model.js";
import { EVENT_TYPES } from "../../src/modules/operations/utils/cash.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const apiRoot = path.resolve(__dirname, "../..");

describe("Legacy DayClosing Complete Removal (Replaced by BusinessDay)", () => {
  it("removes legacy operations/day-closings directory and migration script", () => {
    expect(fs.existsSync(path.join(apiRoot, "src/modules/operations/day-closings"))).toBe(false);
    expect(fs.existsSync(path.join(apiRoot, "src/scripts/migrate-dayclosing-to-businessday.js"))).toBe(false);
  });

  it("operations router mounts /shifts and /business-days without /day-closings", () => {
    const mounted = (operationsRouter.stack || []).map((layer) => String(layer.regexp || ""));
    expect(mounted.some((r) => r.includes("day-closings"))).toBe(false);
    expect(mounted.some((r) => r.includes("business-days"))).toBe(true);
    expect(mounted.some((r) => r.includes("shifts"))).toBe(true);
  });

  it("removes DAY_CLOSING permissions while preserving BUSINESS_DAY permissions", () => {
    expect(PERMISSIONS.DAY_CLOSING_VIEW).toBeUndefined();
    expect(PERMISSIONS.DAY_CLOSING_CREATE).toBeUndefined();
    expect(ALL_PERMISSIONS).not.toContain("day-closing:view");
    expect(ALL_PERMISSIONS).not.toContain("day-closing:create");
    expect(PERMISSIONS.BUSINESS_DAY_VIEW).toBe("business-day:view");

    for (const perms of Object.values(DEFAULT_ROLE_PERMISSIONS)) {
      expect(perms).not.toContain("day-closing:view");
      expect(perms).not.toContain("day-closing:create");
    }
  });

  it("removes dayClosingId from BankDepositSlip and FundTransfer schemas while keeping businessDayId and CashTransaction.dayClosingVoucherId", () => {
    expect(BankDepositSlip.schema.path("dayClosingId")).toBeUndefined();
    expect(BankDepositSlip.schema.path("businessDayId")).toBeDefined();

    expect(FundTransfer.schema.path("dayClosingId")).toBeUndefined();
    expect(FundTransfer.schema.path("businessDayId")).toBeDefined();

    expect(BusinessDay.schema.path("_legacyDayClosingId")).toBeUndefined();
    // Active BusinessDay cash consolidation still uses dayClosingVoucherId
    expect(CashTransaction.schema.path("dayClosingVoucherId")).toBeDefined();
    expect(EVENT_TYPES).not.toContain("DAY_CLOSING_COUNT");
  });
});

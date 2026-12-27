import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";
import Account from "../../src/modules/finance/chart-of-accounts/models/account.model.js";
import Ledger from "../../src/modules/finance/ledger/models/ledger.model.js";
import Employee from "../../src/modules/employees/models/employee.model.js";
import employeeLedgerService from "../../src/modules/employees/services/employeeLedger.service.js";
import { employeeLedgerQuerySchema } from "../../src/modules/finance/reports/validations/reports.validation.js";
import reportsService, { buildDateRangeFilter } from "../../src/modules/finance/reports/services/reports.service.js";
import pharmacyReportsService from "../../src/modules/reports/services/pharmacyReports.service.js";
import SalesInvoice from "../../src/modules/sales/invoices/models/invoice.model.js";
import { Shift } from "../../src/modules/operations/shifts/shift.model.js";
import { getISTDayBounds } from "../../src/utils/istDate.js";

describe("Reports Accuracy, IST Bounds & Branch Isolation (Task R10)", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("buildDateRangeFilter uses strict IST boundaries (00:00:00 IST .. 23:59:59.999 IST)", () => {
    const filter = buildDateRangeFilter("2026-04-01", "2026-04-30");
    expect(filter.$gte.toISOString()).toBe(getISTDayBounds("2026-04-01").startOfDay.toISOString());
    expect(filter.$lte.toISOString()).toBe(getISTDayBounds("2026-04-30").endOfDay.toISOString());

    // Explicit ISO timestamp must NOT be clobbered
    const explicit = "2026-04-30T18:29:59.999Z";
    const isoFilter = buildDateRangeFilter("2026-04-01T00:00:00.000Z", explicit);
    expect(isoFilter.$lte.toISOString()).toBe(explicit);
  });

  it("getCashBook excludes CHEQ_IN_TRANSIT, SYS-CASH-IN-TRANSIT, SYS-COUNTER-CASH, SYS-COMPANY-CASH-TRANSIT", async () => {
    const accSpy = jest.spyOn(Account, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([]),
      }),
    });

    await reportsService.getCashBook(workspaceId, companyId, {});

    expect(accSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        accountCategory: "CASH",
        accountCode: {
          $nin: [
            "CHEQ_IN_TRANSIT",
            "SYS-CASH-IN-TRANSIT",
            "SYS-COUNTER-CASH",
            "SYS-COMPANY-CASH-TRANSIT",
          ],
        },
      })
    );
  });

  it("getBankBook excludes SYS-UPI-CLEARING", async () => {
    const accSpy = jest.spyOn(Account, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([]),
      }),
    });

    await reportsService.getBankBook(workspaceId, companyId, {});

    expect(accSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        accountCategory: "BANK",
        accountCode: { $nin: ["SYS-UPI-CLEARING"] },
      })
    );
  });

  it("getCashRegisterTallyReport uses real Shift fields, companyId filter, and p.paymentType", async () => {
    jest.spyOn(SalesInvoice, "find").mockReturnValue({
      lean: jest.fn().mockResolvedValue([
        { paymentMethod: "Cash", grandTotal: 500, cashTendered: 500, changeDue: 0 },
        {
          paymentMethod: "Split",
          grandTotal: 1000,
          payments: [
            { paymentType: "CASH", amount: 400 },
            { paymentType: "UPI", amount: 600 },
          ],
        },
      ]),
    });

    const shiftSpy = jest.spyOn(Shift, "find").mockReturnValue({
      populate: jest.fn().mockReturnValue({
        populate: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([
            {
              _id: new mongoose.Types.ObjectId(),
              shiftName: "Morning Shift",
              openingFloatAmount: 2000,
              cashSalesTotal: 900,
              cashExpenseTotal: 300,
              cashPurchaseTotal: 100,
              expectedClosingCashAmount: 2500,
              actualClosingCashAmount: 2450,
              status: "closed",
              closedBy: { name: "Ravi" },
            },
          ]),
        }),
      }),
    });

    const report = await pharmacyReportsService.getCashRegisterTallyReport({
      workspaceId,
      companyId,
      date: "2026-12-19",
    });

    expect(shiftSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: expect.anything(),
        status: { $ne: "cancelled" },
      })
    );
    expect(report.summary.totalCashCollected).toBe(900);
    expect(report.summary.cashExpenses).toBe(300);
    expect(report.summary.cashPurchases).toBe(100);
    expect(report.summary.countedCash).toBe(2450);
    expect(report.summary.cashVariance).toBe(-50);
    expect(report.rows[0].cashier).toBe("Ravi");
  });

  it("getBalanceSheet with asOfDate aggregates cumulative Ledger <= asOfDate", async () => {
    const accId = new mongoose.Types.ObjectId();
    jest.spyOn(Account, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([
          { _id: accId, accountCode: "CASH-1", accountName: "Cash", accountNature: "ASSET", accountCategory: "CASH" },
        ]),
      }),
    });
    const aggSpy = jest.spyOn(Ledger, "aggregate").mockResolvedValue([
      { _id: accId, debitTotal: 1000, creditTotal: 200 },
    ]);
    jest.spyOn(reportsService, "getProfitLoss").mockResolvedValue({ netProfit: 0 });

    const bs = await reportsService.getBalanceSheet(workspaceId, companyId, {
      asOfDate: "2026-04-30",
    });

    expect(aggSpy).toHaveBeenCalled();
    expect(bs.totalAssets).toBe(800);
  });

  it("getEmployeeLedger validates query schema, resolves employee personal ledger, and computes Dr/Cr totals", async () => {
    const empId = new mongoose.Types.ObjectId();
    const accId = new mongoose.Types.ObjectId();

    const q = await employeeLedgerQuerySchema.validateAsync({
      employeeId: empId.toString(),
      startDate: "2026-12-01",
      endDate: "2026-12-31",
    });
    expect(q.employeeId).toBe(empId.toString());

    jest.spyOn(Employee, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: empId,
        workspaceId,
        companyId,
        employeeCode: "EMP-2026-00001",
        fullName: "Ramesh Helper",
        openingBalance: 0,
        openingBalanceType: "cr",
        ledgerAccountId: null,
      }),
    });
    jest
      .spyOn(employeeLedgerService, "ensureEmployeeLedgerAccount")
      .mockResolvedValue({ _id: accId, accountCode: "EMP-2026-00001" });
    jest.spyOn(Ledger, "exists").mockResolvedValue(null);
    jest.spyOn(Ledger, "aggregate").mockResolvedValue([
      { _id: null, totalDebit: 5000, totalCredit: 12000 },
    ]);
    jest.spyOn(Ledger, "find").mockReturnValue({
      populate: () => ({
        populate: () => ({
          sort: () => ({
            skip: () => ({
              limit: () => ({
                lean: jest.fn().mockResolvedValue([
                  { _id: "e1", voucherNumber: "SAL-02", debit: 0, credit: 12000, runningBalance: 7000 },
                  { _id: "e2", voucherNumber: "SAL-01", debit: 5000, credit: 0, runningBalance: -5000 },
                ]),
              }),
            }),
          }),
        }),
      }),
    });
    jest.spyOn(Ledger, "countDocuments").mockResolvedValue(2);

    const report = await reportsService.getEmployeeLedger(workspaceId, companyId, {
      employeeId: empId.toString(),
      startDate: "2026-12-01",
      endDate: "2026-12-31",
    });

    expect(report.total).toBe(2);
    expect(report.totals).toEqual({
      debit: 5000,
      credit: 12000,
      closingBalance: 7000,
      closingBalanceType: "CR",
    });
  });
});

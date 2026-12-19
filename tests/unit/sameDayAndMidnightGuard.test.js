import { describe, it, expect, jest, afterEach } from "@jest/globals";
import mongoose from "mongoose";
import BusinessDay from "../../src/modules/operations/business-days/businessDay.model.js";
import { Shift } from "../../src/modules/operations/shifts/shift.model.js";
import * as businessDayService from "../../src/modules/operations/business-days/businessDay.service.js";
import * as shiftService from "../../src/modules/operations/shifts/shift.service.js";
import {
  assertActiveTodaySession,
  isBusinessDayForTodayIST,
  isShiftForTodayIST,
} from "../../src/modules/operations/shared/sessionGuard.js";
import { getISTDayBounds, getTodayISTString, getISTParts } from "../../src/utils/istDate.js";
import SalesInvoice from "../../src/modules/sales/invoices/models/invoice.model.js";
import SalesReturn from "../../src/modules/sales/returns/models/salesReturn.model.js";
import CustomerAdvanceTransaction from "../../src/modules/parties/customers/models/customerAdvanceTransaction.model.js";
import BankTransaction from "../../src/modules/finance/treasury/bank-management/bank-transactions/models/bankTransaction.model.js";
import branchCashRepository from "../../src/modules/finance/treasury/cash-management/branch-cash/repositories/branchCash.repository.js";
import branchCashService from "../../src/modules/finance/treasury/cash-management/branch-cash/services/branchCash.service.js";
import BankAccount from "../../src/modules/finance/treasury/bank-management/bank-accounts/models/bankAccount.model.js";
import bankTransactionService from "../../src/modules/finance/treasury/bank-management/bank-transactions/services/bankTransaction.service.js";
import accountRepository from "../../src/modules/finance/chart-of-accounts/repositories/account.repository.js";
import CashTransaction from "../../src/modules/finance/treasury/cash-management/cash-transactions/models/cashTransaction.model.js";
import journalVoucherService from "../../src/modules/finance/journal-vouchers/services/journalVoucher.service.js";
import voucherNumberService from "../../src/modules/finance/journal-vouchers/services/voucherNumber.service.js";

const getOffsetISTDateStr = (deltaDays) => {
  const { year, month, day } = getISTParts(new Date());
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays, 12, 0, 0));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
};

describe("Strict Same-Day IST Business Day, Shift & Midnight Guardrails", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("Schema fields", () => {
    it("supports istDate and autoClosed metadata on BusinessDay and Shift", () => {
      expect(BusinessDay.schema.path("istDate")).toBeDefined();
      expect(BusinessDay.schema.path("autoClosed")).toBeDefined();
      expect(BusinessDay.schema.path("autoClosedAt")).toBeDefined();
      expect(BusinessDay.schema.path("autoCloseReason")).toBeDefined();

      expect(Shift.schema.path("istDate")).toBeDefined();
      expect(Shift.schema.path("autoClosed")).toBeDefined();
      expect(Shift.schema.path("autoClosedAt")).toBeDefined();
      expect(Shift.schema.path("autoCloseReason")).toBeDefined();
    });
  });

  describe("getSuggestedBusinessDate (Today-only IST, never tomorrow)", () => {
    it("suggests today when no business day exists today and never returns tomorrowDate", async () => {
      const branchId = new mongoose.Types.ObjectId();
      const todayIST = getTodayISTString();

      jest.spyOn(BusinessDay, "findOne").mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      });

      const res = await businessDayService.getSuggestedBusinessDate(branchId);
      expect(res.hasOpenDay).toBe(false);
      expect(res.isTodayClosed).toBe(false);
      expect(res.canOpen).toBe(true);
      expect(res.todayIST).toBe(todayIST);
      expect(res.suggestedDate).toBeInstanceOf(Date);
      expect(res.tomorrowDate).toBeUndefined();
    });

    it("does NOT suggest tomorrow when today's Business Day is already closed", async () => {
      const branchId = new mongoose.Types.ObjectId();
      const todayIST = getTodayISTString();
      const findOneSpy = jest.spyOn(BusinessDay, "findOne");

      findOneSpy
        .mockReturnValueOnce({ lean: jest.fn().mockResolvedValue(null) }) // no open day
        .mockReturnValueOnce({
          lean: jest.fn().mockResolvedValue({
            _id: new mongoose.Types.ObjectId(),
            istDate: todayIST,
            status: "closed",
          }),
        });

      const res = await businessDayService.getSuggestedBusinessDate(branchId);
      expect(res.hasOpenDay).toBe(false);
      expect(res.isTodayClosed).toBe(true);
      expect(res.canOpen).toBe(false);
      expect(res.suggestedDate).toBeNull();
      expect(res.tomorrowDate).toBeUndefined();
    });

    it("flags expired open day when open Business Day belongs to yesterday", async () => {
      const branchId = new mongoose.Types.ObjectId();
      const yesterdayIST = getOffsetISTDateStr(-1);
      const expiredId = new mongoose.Types.ObjectId();

      jest.spyOn(BusinessDay, "findOne").mockReturnValueOnce({
        lean: jest.fn().mockResolvedValue({
          _id: expiredId,
          istDate: yesterdayIST,
          businessDate: getISTDayBounds(yesterdayIST).canonicalDate,
          status: "open",
        }),
      });

      const res = await businessDayService.getSuggestedBusinessDate(branchId);
      expect(res.hasOpenDay).toBe(true);
      expect(res.hasExpiredOpenDay).toBe(true);
      expect(res.expiredDayId).toEqual(expiredId);
    });
  });

  describe("openBusinessDay strict today-only validation", () => {
    it("rejects opening a Business Day for yesterday or tomorrow", async () => {
      const basePayload = {
        workspaceId: new mongoose.Types.ObjectId(),
        companyId: new mongoose.Types.ObjectId(),
        branchId: new mongoose.Types.ObjectId(),
        createdBy: new mongoose.Types.ObjectId(),
      };

      jest.spyOn(BusinessDay, "findOne").mockResolvedValue(null);

      const yesterdayIST = getOffsetISTDateStr(-1);
      await expect(
        businessDayService.openBusinessDay({ ...basePayload, businessDate: yesterdayIST })
      ).rejects.toThrow(/yesterday|tomorrow|only.*today/i);

      const tomorrowIST = getOffsetISTDateStr(1);
      await expect(
        businessDayService.openBusinessDay({ ...basePayload, businessDate: tomorrowIST })
      ).rejects.toThrow(/yesterday|tomorrow|only.*today/i);
    });

    it("allows opening a Business Day strictly for today's IST date and saves istDate", async () => {
      const todayIST = getTodayISTString();
      const basePayload = {
        workspaceId: new mongoose.Types.ObjectId(),
        companyId: new mongoose.Types.ObjectId(),
        branchId: new mongoose.Types.ObjectId(),
        createdBy: new mongoose.Types.ObjectId(),
        businessDate: todayIST,
      };

      jest.spyOn(BusinessDay, "findOne").mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      });
      // For direct await BusinessDay.findOne(...) calls without .lean()
      jest.spyOn(BusinessDay, "findOne").mockImplementation(() => {
        const res = Promise.resolve(null);
        res.lean = jest.fn().mockResolvedValue(null);
        return res;
      });
      const createSpy = jest.spyOn(BusinessDay, "create").mockImplementation(async (doc) => doc);

      const created = await businessDayService.openBusinessDay(basePayload);
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(created.istDate).toBe(todayIST);
      expect(created.businessDate.toISOString()).toBe(getISTDayBounds(todayIST).canonicalDate.toISOString());
    });
  });

  describe("Midnight Expiration Session Guardrail (sessionGuard)", () => {
    it("blocks billing/transactions with 409 BUSINESS_DAY_EXPIRED_MIDNIGHT if open Business Day is from yesterday", async () => {
      const branchId = new mongoose.Types.ObjectId();
      const yesterdayIST = getOffsetISTDateStr(-1);

      jest.spyOn(BusinessDay, "findOne").mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        branchId,
        status: "open",
        istDate: yesterdayIST,
        businessDate: getISTDayBounds(yesterdayIST).canonicalDate,
      });
      jest.spyOn(Shift, "findOne").mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        branchId,
        status: "open",
        istDate: yesterdayIST,
        date: getISTDayBounds(yesterdayIST).canonicalDate,
      });

      await expect(
        assertActiveTodaySession({ branchId, operationLabel: "create sale bill" })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "BUSINESS_DAY_EXPIRED_MIDNIGHT",
      });
    });

    it("blocks transactions with 409 SHIFT_EXPIRED_MIDNIGHT if open Shift is from yesterday", async () => {
      const branchId = new mongoose.Types.ObjectId();
      const todayIST = getTodayISTString();
      const yesterdayIST = getOffsetISTDateStr(-1);
      const dayId = new mongoose.Types.ObjectId();

      jest.spyOn(BusinessDay, "findOne").mockResolvedValue({
        _id: dayId,
        branchId,
        status: "open",
        istDate: todayIST,
        businessDate: getISTDayBounds(todayIST).canonicalDate,
      });
      jest.spyOn(Shift, "findOne").mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        branchId,
        businessDayId: dayId,
        status: "open",
        istDate: yesterdayIST,
        date: getISTDayBounds(yesterdayIST).canonicalDate,
      });

      await expect(
        assertActiveTodaySession({ branchId, operationLabel: "create sale bill" })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "SHIFT_EXPIRED_MIDNIGHT",
      });
    });

    it("allows transactions when both BusinessDay and Shift match todayIST", async () => {
      const branchId = new mongoose.Types.ObjectId();
      const todayIST = getTodayISTString();
      const dayId = new mongoose.Types.ObjectId();
      const shiftId = new mongoose.Types.ObjectId();

      const bd = {
        _id: dayId,
        branchId,
        status: "open",
        istDate: todayIST,
        businessDate: getISTDayBounds(todayIST).canonicalDate,
      };
      const sh = {
        _id: shiftId,
        branchId,
        businessDayId: dayId,
        status: "open",
        istDate: todayIST,
        date: getISTDayBounds(todayIST).canonicalDate,
      };

      expect(isBusinessDayForTodayIST(bd)).toBe(true);
      expect(isShiftForTodayIST(sh)).toBe(true);

      jest.spyOn(BusinessDay, "findOne").mockResolvedValue(bd);
      jest.spyOn(Shift, "findOne").mockResolvedValue(sh);

      const res = await assertActiveTodaySession({ branchId, operationLabel: "create sale bill" });
      expect(res.businessDay._id).toEqual(dayId);
      expect(res.shift._id).toEqual(shiftId);
    });
  });

  describe("autoCloseShift (Zero false shortage adjustment)", () => {
    it("carries forward expectedCash without posting shortage/adjustment JV or freezing drawer", async () => {
      const shiftId = new mongoose.Types.ObjectId();
      const branchId = new mongoose.Types.ObjectId();
      const companyId = new mongoose.Types.ObjectId();
      const workspaceId = new mongoose.Types.ObjectId();
      const todayIST = getTodayISTString();

      const shiftDoc = {
        _id: shiftId,
        workspaceId,
        companyId,
        branchId,
        businessDayId: new mongoose.Types.ObjectId(),
        shiftNo: "SHF-001",
        status: "open",
        openPeriod: "evening",
        date: getISTDayBounds(todayIST).canonicalDate,
        istDate: todayIST,
        openedAt: new Date(),
        openingFloatAmount: 1000,
        manualDeposits: [],
        manualWithdrawals: [],
        save: jest.fn().mockResolvedValue(true),
      };

      jest.spyOn(Shift, "findById").mockResolvedValue(shiftDoc);
      jest.spyOn(Shift, "countDocuments").mockResolvedValue(0);
      jest.spyOn(BankTransaction, "find").mockResolvedValue([]);
      jest.spyOn(SalesInvoice, "find").mockReturnValue({
        populate: jest.fn().mockResolvedValue([
          {
            _id: new mongoose.Types.ObjectId(),
            shiftId,
            status: "Paid",
            paymentMethod: "Cash",
            grandTotal: 500,
            cashTendered: 500,
            changeDue: 0,
          },
        ]),
      });
      jest.spyOn(SalesReturn, "find").mockReturnValue({
        populate: jest.fn().mockResolvedValue([]),
      });
      jest.spyOn(CustomerAdvanceTransaction, "find").mockReturnValue({
        lean: jest.fn().mockResolvedValue([]),
      });
      jest.spyOn(CashTransaction, "find").mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([]),
        }),
      });
      jest.spyOn(branchCashRepository, "findBalanceByBranchId").mockResolvedValue({
        runningDenominations: [{ denomination: 500, quantity: 3, subtotal: 1500 }],
      });
      jest.spyOn(CashTransaction, "find").mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([]),
        }),
      });
      jest.spyOn(branchCashService, "getByBranchId").mockResolvedValue({
        runningCash: 1500,
        frozenCash: 2000,
      });
      const freezeSpy = jest.spyOn(branchCashService, "freezeAtShiftClose").mockResolvedValue({});
      const adjSpy = jest.spyOn(branchCashService, "postShiftAdjustment").mockResolvedValue({});

      const closed = await shiftService.autoCloseShift(shiftId, {
        reason: "Auto-closed at 11:58 PM IST",
      });

      expect(closed.status).toBe("closed");
      expect(closed.autoClosed).toBe(true);
      expect(closed.closedBy).toBeNull();
      expect(closed.expectedClosingCashAmount).toBe(1500);
      expect(closed.actualClosingCashAmount).toBe(1500);
      expect(closed.carryForwardAmount).toBe(1500);
      expect(closed.frozenAtClose).toBe(0);
      expect(closed.cashDifferenceAmount).toBe(0);
      expect(closed.isAdjusted).toBe(false);
      expect(freezeSpy).not.toHaveBeenCalled();
      expect(adjSpy).not.toHaveBeenCalled();
      expect(shiftDoc.save).toHaveBeenCalledTimes(1);
    });
  });

  describe("closeBusinessDay auto-close fallback user resolution", () => {
    it("resolves accounting createdBy from businessDay.createdBy when userId is null while keeping closedBy null", async () => {
      const bdId = new mongoose.Types.ObjectId();
      const workspaceId = new mongoose.Types.ObjectId();
      const companyId = new mongoose.Types.ObjectId();
      const branchId = new mongoose.Types.ObjectId();
      const createdBy = new mongoose.Types.ObjectId();
      const bankAccountId = new mongoose.Types.ObjectId();
      const upiClearingId = new mongoose.Types.ObjectId();
      const salesClearingId = new mongoose.Types.ObjectId();
      const salesRevenueId = new mongoose.Types.ObjectId();
      const yesterdayIST = getOffsetISTDateStr(-1);

      const bdDoc = {
        _id: bdId,
        workspaceId,
        companyId,
        branchId,
        createdBy,
        businessDayNo: "BD-OLD-001",
        status: "open",
        istDate: yesterdayIST,
        businessDate: getISTDayBounds(yesterdayIST).canonicalDate,
        cashSettlementStatus: "SETTLED",
        save: jest.fn().mockResolvedValue(true),
      };

      const fakeSession = {
        startTransaction: jest.fn(),
        commitTransaction: jest.fn(),
        abortTransaction: jest.fn(),
        endSession: jest.fn(),
      };
      jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);

      jest.spyOn(BusinessDay, "findById").mockResolvedValue(bdDoc);
      jest
        .spyOn(Shift, "find")
        .mockResolvedValueOnce([]) // activeShifts guard
        .mockReturnValueOnce({
          sort: jest.fn().mockResolvedValue([
            {
              _id: new mongoose.Types.ObjectId(),
              openedBy: createdBy,
              shiftName: "Morning Shift",
              shiftNo: "SHF-001",
              openingFloatAmount: 500,
              cashSalesTotal: 0,
              expectedClosingCashAmount: 500,
              actualClosingCashAmount: 500,
              closingDenominations: [],
              upiBreakdown: [
                {
                  bankAccountId,
                  bankName: "HDFC",
                  accountNumber: "1234",
                  totalAmount: 250,
                  transactionCount: 1,
                  billCount: 1,
                },
              ],
            },
          ]),
        });
      jest.spyOn(Shift, "updateMany").mockResolvedValue({ modifiedCount: 1 });
      jest.spyOn(BankAccount, "findOne").mockResolvedValue(null);
      jest.spyOn(accountRepository, "findAccountByCode").mockImplementation(async (_co, code) => {
        if (code === "SYS-UPI-CLEARING") return { _id: upiClearingId };
        if (code === "SYS-SALES-CLEARING") return { _id: salesClearingId };
        if (code === "SALES-REVENUE") return { _id: salesRevenueId };
        return null;
      });
      jest.spyOn(SalesInvoice, "find").mockReturnValue({
        select: jest.fn().mockReturnValue({
          session: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue([
              { invoiceNo: "INV-1", grandTotal: 250, tax: 0, items: [{ totalCost: 150 }] },
            ]),
          }),
        }),
      });
      jest.spyOn(SalesReturn, "find").mockReturnValue({
        select: jest.fn().mockReturnValue({
          session: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue([]),
          }),
        }),
      });
      jest.spyOn(CashTransaction, "find").mockReturnValue({
        session: jest.fn().mockResolvedValue([]),
      });
      jest.spyOn(voucherNumberService, "generateVoucherNumber").mockResolvedValue("JV-BD-1");

      const btSpy = jest
        .spyOn(bankTransactionService, "createBankTransaction")
        .mockResolvedValue({ _id: new mongoose.Types.ObjectId() });
      const jvSpy = jest
        .spyOn(journalVoucherService, "createJournalVoucher")
        .mockResolvedValue({ _id: new mongoose.Types.ObjectId() });

      const closed = await businessDayService.closeBusinessDay(bdId, null, {
        isAutoClose: true,
        autoCloseReason: "Auto-closed after midnight IST expiration (catch-up)",
      });

      expect(closed.status).toBe("closed");
      expect(closed.autoClosed).toBe(true);
      expect(closed.closedBy).toBeNull();
      expect(closed.upiSettledBy).toBeNull();
      expect(btSpy).toHaveBeenCalledTimes(1);
      expect(btSpy.mock.calls[0][2]).toEqual(createdBy);
      expect(jvSpy).toHaveBeenCalledTimes(1);
      expect(jvSpy.mock.calls[0][2]).toEqual(createdBy);
    });

    it("permits net-negative cashSalesTotal and expectedClosingCashAmount on high-return shifts and days", async () => {
      const workspaceId = new mongoose.Types.ObjectId();
      const companyId = new mongoose.Types.ObjectId();
      const branchId = new mongoose.Types.ObjectId();
      const bdId = new mongoose.Types.ObjectId();
      const shiftId = new mongoose.Types.ObjectId();
      const todayIST = getTodayISTString();

      const actorId = new mongoose.Types.ObjectId();

      const shiftInstance = new Shift({
        _id: shiftId,
        workspaceId,
        companyId,
        branchId,
        businessDayId: bdId,
        openedBy: actorId,
        shiftNo: "SHF-NEG-1",
        status: "open",
        openPeriod: "morning",
        date: getISTDayBounds(todayIST).canonicalDate,
        istDate: todayIST,
        openedAt: new Date(),
        openingFloatAmount: 2605,
        manualDeposits: [],
        manualWithdrawals: [],
      });
      shiftInstance.save = jest.fn().mockResolvedValue(shiftInstance);

      jest.spyOn(Shift, "findById").mockResolvedValue(shiftInstance);
      jest.spyOn(Shift, "countDocuments").mockResolvedValue(0);
      jest.spyOn(BankTransaction, "find").mockResolvedValue([]);
      jest.spyOn(SalesInvoice, "find").mockReturnValue({
        populate: jest.fn().mockResolvedValue([]),
      });
      jest.spyOn(SalesReturn, "find").mockReturnValue({
        populate: jest.fn().mockResolvedValue([
          {
            _id: new mongoose.Types.ObjectId(),
            shiftId,
            returnNo: "RET-1",
            isReturn: true,
            returnType: "cash_refund",
            paymentMethod: "Cash",
            grandTotal: 3095,
          },
        ]),
      });
      jest.spyOn(CustomerAdvanceTransaction, "find").mockReturnValue({
        lean: jest.fn().mockResolvedValue([]),
      });
      jest.spyOn(CashTransaction, "find").mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([]),
        }),
      });
      jest.spyOn(branchCashRepository, "findBalanceByBranchId").mockResolvedValue({
        runningDenominations: [],
      });
      jest.spyOn(branchCashService, "getByBranchId").mockResolvedValue({
        runningCash: 0,
        frozenCash: 0,
      });

      const closedShift = await shiftService.autoCloseShift(shiftId, {
        reason: "Auto-closed catch-up",
      });

      expect(closedShift.cashSalesTotal).toBe(-3095);
      expect(closedShift.expectedClosingCashAmount).toBe(-490);
      expect(closedShift.actualClosingCashAmount).toBe(0);
      expect(shiftInstance.validateSync()).toBeUndefined();

      const bdInstance = new BusinessDay({
        _id: bdId,
        workspaceId,
        companyId,
        branchId,
        createdBy: actorId,
        businessDayNo: "BD-NEG-1",
        status: "closed",
        istDate: todayIST,
        businessDate: getISTDayBounds(todayIST).canonicalDate,
        openingFloatAmount: 2605,
        expectedClosingCashAmount: closedShift.expectedClosingCashAmount,
        actualClosingCashAmount: closedShift.actualClosingCashAmount,
      });
      expect(bdInstance.validateSync()).toBeUndefined();
    });
  });
});

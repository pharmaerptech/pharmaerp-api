import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";
import AccountBalance from "../../src/modules/finance/account-balances/models/accountBalance.model.js";
import BankAccount from "../../src/modules/finance/treasury/bank-management/bank-accounts/models/bankAccount.model.js";
import Expense from "../../src/modules/finance/expenses/models/expense.model.js";
import CompanyCash from "../../src/modules/finance/treasury/cash-management/company-cash/models/companyCash.model.js";
import CompanyCashBalance from "../../src/modules/finance/treasury/cash-management/company-cash/models/companyCashBalance.model.js";
import companyCashRepository from "../../src/modules/finance/treasury/cash-management/company-cash/repositories/companyCash.repository.js";
import companyCashTransactionRepository from "../../src/modules/finance/treasury/cash-management/company-cash/repositories/companyCashTransaction.repository.js";
import expensePaymentSourceService from "../../src/modules/finance/expenses/services/expensePaymentSource.service.js";
import expenseAccountingService from "../../src/modules/finance/expenses/services/expenseAccounting.service.js";
import { EXPENSE_PAYMENT_SOURCE_TYPE } from "../../src/modules/finance/expenses/constants/expense.constant.js";
import { COMPANY_CASH_SOURCE_TYPE } from "../../src/modules/finance/treasury/cash-management/company-cash/constants/companyCash.constant.js";
import purchaseBillService from "../../src/modules/catalog/purchase-bills/services/purchaseBill.service.js";
import purchaseBillRepository from "../../src/modules/catalog/purchase-bills/repositories/purchaseBill.repository.js";
import Supplier from "../../src/modules/parties/suppliers/models/supplier.model.js";
import journalVoucherService from "../../src/modules/finance/journal-vouchers/services/journalVoucher.service.js";

const makeSession = () => ({
  startTransaction: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(true),
  abortTransaction: jest.fn().mockResolvedValue(true),
  endSession: jest.fn(),
  inTransaction: jest.fn().mockReturnValue(true),
});

describe("CompanyCash Spend Integration — Expenses, Salaries & Bulk Purchases (Phase 3)", () => {
  const workspaceId = new mongoose.Types.ObjectId();
  const companyId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const ccId = new mongoose.Types.ObjectId();
  const ccLedgerId = new mongoose.Types.ObjectId();
  const supplierId = new mongoose.Types.ObjectId();
  const supplierLedgerId = new mongoose.Types.ObjectId();
  const billId = new mongoose.Types.ObjectId();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("getPaymentSources returns companyCash at Business level and null / allowCompanyCash:false at Store level", async () => {
    jest.spyOn(BankAccount, "find").mockReturnValue({
      populate: jest.fn().mockReturnValue({
        sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
      }),
    });
    jest.spyOn(CompanyCash, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue({ _id: ccId, ledgerAccountId: ccLedgerId }),
    });
    jest.spyOn(CompanyCashBalance, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        denominations: [{ denomination: 500, quantity: 30, subtotal: 15000 }],
      }),
    });

    const biz = await expensePaymentSourceService.getPaymentSources(workspaceId, companyId.toString(), {
      isBusinessLevel: true,
    });
    expect(biz.allowCompanyCash).toBe(true);
    expect(biz.companyCash).toMatchObject({
      isInitialized: true,
      companyCashId: ccId,
      ledgerAccountId: ccLedgerId,
      totalBalance: 15000,
    });

    const store = await expensePaymentSourceService.getPaymentSources(workspaceId, companyId.toString(), {
      isBusinessLevel: false,
    });
    expect(store.allowCompanyCash).toBe(false);
    expect(store.companyCash).toBeNull();
  });

  it("preparePaymentSource blocks COMPANY_CASH at Store level (403) and prepares single-pool cash without shift gate at Business level", async () => {
    await expect(
      expenseAccountingService.preparePaymentSource({
        workspaceId,
        companyId: companyId.toString(),
        userId,
        paymentInput: {
          sourceType: EXPENSE_PAYMENT_SOURCE_TYPE.COMPANY_CASH,
          amount: 1000,
          denominations: [{ denomination: 500, quantity: 2 }],
        },
        isBusinessLevel: false,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });

    jest.spyOn(CompanyCash, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({ _id: ccId, ledgerAccountId: ccLedgerId }),
    });
    jest.spyOn(companyCashRepository, "validateSufficientDenominations").mockResolvedValue();

    const prepared = await expenseAccountingService.preparePaymentSource({
      workspaceId,
      companyId: companyId.toString(),
      userId,
      paymentInput: {
        sourceType: EXPENSE_PAYMENT_SOURCE_TYPE.COMPANY_CASH,
        amount: 1000,
        denominations: [{ denomination: 500, quantity: 2 }],
      },
      isBusinessLevel: true,
    });

    expect(prepared.sourceType).toBe("COMPANY_CASH");
    expect(prepared.cashPartition).toBeNull();
    expect(prepared.creditAccountId).toEqual(ccLedgerId);
    expect(prepared.shiftId).toBeNull();
    expect(prepared.businessDayId).toBeNull();
  });

  it("prepareSalaryPayments uses COMPANY_CASH at Business level (CASH, COMPANY_CASH, SPLIT) and rejects CASH_COUNTER", async () => {
    jest.spyOn(CompanyCash, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({ _id: ccId, ledgerAccountId: ccLedgerId }),
    });
    jest.spyOn(companyCashRepository, "validateSufficientDenominations").mockResolvedValue();

    const bankAccId = new mongoose.Types.ObjectId();
    const bankLedgerId = new mongoose.Types.ObjectId();
    const BankAccountModel = mongoose.models.BankAccount;
    const bankAccountDoc = {
      _id: bankAccId,
      companyId,
      ledgerAccountId: bankLedgerId,
      currentBalance: 50000,
      isActive: true,
    };
    jest.spyOn(BankAccountModel, "findOne").mockReturnValue({
      populate: jest.fn().mockReturnValue({
        session: jest.fn().mockResolvedValue(bankAccountDoc),
      }),
      session: jest.fn().mockResolvedValue(bankAccountDoc),
    });
    const bankBalChain = {
      lean: jest.fn().mockResolvedValue({ balance: 50000, balanceType: "dr" }),
      session: function () {
        return this;
      },
    };
    jest.spyOn(AccountBalance, "findOne").mockReturnValue({
      select: () => bankBalChain,
    });

    const resExplicit = await expenseAccountingService.prepareSalaryPayments({
      workspaceId,
      companyId: companyId.toString(),
      userId,
      netPayable: 12000,
      paymentSplitMode: "COMPANY_CASH",
      cashPayment: {
        sourceType: "COMPANY_CASH",
        denominations: [{ denomination: 500, quantity: 24 }],
      },
      isBusinessLevel: true,
    });

    expect(resExplicit.cashAmount).toBe(12000);
    expect(resExplicit.preparedCash.sourceType).toBe("COMPANY_CASH");
    expect(resExplicit.preparedCash.cashPartition).toBeNull();
    expect(resExplicit.preparedCash.creditAccountId).toEqual(ccLedgerId);

    const resDefaultCash = await expenseAccountingService.prepareSalaryPayments({
      workspaceId,
      companyId: companyId.toString(),
      userId,
      netPayable: 5000,
      paymentSplitMode: "CASH",
      cashPayment: {
        cashPartition: "running",
        denominations: [{ denomination: 500, quantity: 10 }],
      },
      isBusinessLevel: true,
    });

    expect(resDefaultCash.cashAmount).toBe(5000);
    expect(resDefaultCash.preparedCash.sourceType).toBe("COMPANY_CASH");
    expect(resDefaultCash.preparedCash.cashPartition).toBeNull();
    expect(resDefaultCash.preparedCash.creditAccountId).toEqual(ccLedgerId);

    const resSplit = await expenseAccountingService.prepareSalaryPayments({
      workspaceId,
      companyId: companyId.toString(),
      userId,
      netPayable: 10000,
      paymentSplitMode: "SPLIT",
      cashPayment: {
        amount: 4000,
        denominations: [{ denomination: 500, quantity: 8 }],
      },
      bankPayment: {
        bankAccountId: bankAccId.toString(),
        paymentMode: "BANK_TRANSFER",
        amount: 6000,
        referenceNumber: "UTR-SAL-100",
      },
      isBusinessLevel: true,
    });

    expect(resSplit.cashAmount).toBe(4000);
    expect(resSplit.bankAmount).toBe(6000);
    expect(resSplit.preparedCash.sourceType).toBe("COMPANY_CASH");
    expect(resSplit.preparedCash.cashPartition).toBeNull();
    expect(resSplit.preparedBank.sourceType).toBe("BANK_ACCOUNT");

    await expect(
      expenseAccountingService.prepareSalaryPayments({
        workspaceId,
        companyId: companyId.toString(),
        userId,
        netPayable: 5000,
        paymentSplitMode: "CASH",
        cashPayment: {
          sourceType: "CASH_COUNTER",
          denominations: [{ denomination: 500, quantity: 10 }],
        },
        isBusinessLevel: true,
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    await expect(
      expenseAccountingService.prepareSalaryPayments({
        workspaceId,
        companyId: companyId.toString(),
        userId,
        netPayable: 10000,
        paymentSplitMode: "SPLIT",
        cashPayment: {
          sourceType: "CASH_COUNTER",
          amount: 4000,
          denominations: [{ denomination: 500, quantity: 8 }],
        },
        bankPayment: {
          bankAccountId: bankAccId.toString(),
          paymentMode: "BANK_TRANSFER",
          amount: 6000,
        },
        isBusinessLevel: true,
      })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("recordPaymentTreasuryEntry deducts CompanyCash and writes CCT with SALARY sourceType", async () => {
    const subSpy = jest.spyOn(companyCashRepository, "subtractDenominations").mockResolvedValue({});
    jest.spyOn(companyCashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CCT-2026-00010");
    const cctSpy = jest
      .spyOn(companyCashTransactionRepository, "createTransaction")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), transactionNumber: "CCT-2026-00010" });
    const ledgerSpy = jest.spyOn(companyCashRepository, "pushCashLedgerEntry").mockResolvedValue({});

    const ids = await expenseAccountingService.recordPaymentTreasuryEntry({
      workspaceId,
      companyId: companyId.toString(),
      userId,
      expense: { _id: new mongoose.Types.ObjectId(), expenseNumber: "SAL-2026-00001", title: "Salary" },
      prepared: {
        sourceType: "COMPANY_CASH",
        payAmount: 12000,
        denominations: [{ denomination: 500, quantity: 24, subtotal: 12000 }],
        creditAccountId: ccLedgerId,
      },
      journalVoucher: { _id: new mongoose.Types.ObjectId() },
      expenseAccountId: new mongoose.Types.ObjectId(),
      sourceType: "EXPENSE",
      companyCashSourceType: COMPANY_CASH_SOURCE_TYPE.SALARY,
      voucherDate: new Date(),
      session: null,
    });

    expect(subSpy).toHaveBeenCalled();
    expect(cctSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: "DEBIT",
        sourceType: COMPANY_CASH_SOURCE_TYPE.SALARY,
        amount: 12000,
      }),
      expect.anything(),
    );
    expect(ledgerSpy).toHaveBeenCalledWith(
      companyId.toString(),
      expect.objectContaining({ action: "salary", amount: 12000 }),
      expect.anything(),
    );
    expect(ids.companyCashTransactionId).toBeDefined();
    expect(ids.cashTransactionId).toBeNull();
  });

  it("payPurchaseBill blocks COMPANY_CASH at Store level (403) and pays atomically from CCASH at Business level", async () => {
    await expect(
      purchaseBillService.payPurchaseBill(
        billId,
        workspaceId,
        companyId.toString(),
        userId,
        {
          amount: 5000,
          paymentSource: "COMPANY_CASH",
          denominations: [{ denomination: 500, quantity: 10 }],
        },
        { isBusinessLevel: false },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });

    const session = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(session);
    jest.spyOn(purchaseBillRepository, "findPurchaseBillByIdAndWorkspace").mockResolvedValue({
      _id: billId,
      purchaseBillNo: "PB-001",
      supplierId,
      grandTotal: 5000,
      amountPaid: 0,
      amountDue: 5000,
      status: "RECEIVED",
    });
    jest.spyOn(Supplier, "findById").mockReturnValue({
      session: jest.fn().mockResolvedValue({ _id: supplierId, ledgerAccountId: supplierLedgerId }),
    });
    jest.spyOn(CompanyCash, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({ _id: ccId, ledgerAccountId: ccLedgerId }),
    });
    const jvSpy = jest
      .spyOn(journalVoucherService, "createJournalVoucher")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), voucherNumber: "PAY-2026-00050" });
    const subSpy = jest.spyOn(companyCashRepository, "subtractDenominations").mockResolvedValue({});
    jest.spyOn(companyCashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CCT-2026-00011");
    const cctSpy = jest
      .spyOn(companyCashTransactionRepository, "createTransaction")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), transactionNumber: "CCT-2026-00011" });
    jest.spyOn(companyCashRepository, "pushCashLedgerEntry").mockResolvedValue({});
    const PurchaseBillModel = mongoose.models.PurchaseBill;
    jest.spyOn(PurchaseBillModel, "findOneAndUpdate").mockResolvedValue({
      _id: billId,
      amountPaid: 5000,
      amountDue: 0,
      status: "PAID",
    });

    const updated = await purchaseBillService.payPurchaseBill(
      billId,
      workspaceId,
      companyId.toString(),
      userId,
      {
        amount: 5000,
        paymentSource: "COMPANY_CASH",
        denominations: [{ denomination: 500, quantity: 10 }],
      },
      { isBusinessLevel: true },
    );

    expect(jvSpy).toHaveBeenCalledWith(
      workspaceId,
      companyId.toString(),
      userId,
      expect.objectContaining({
        voucherType: "PAYMENT",
        lines: [
          expect.objectContaining({ accountId: supplierLedgerId.toString(), debit: 5000 }),
          expect.objectContaining({ accountId: ccLedgerId.toString(), credit: 5000 }),
        ],
      }),
      expect.anything(),
    );
    expect(subSpy).toHaveBeenCalled();
    expect(cctSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: "DEBIT",
        sourceType: COMPANY_CASH_SOURCE_TYPE.PURCHASE_PAYMENT,
        amount: 5000,
      }),
      expect.anything(),
    );
    expect(updated.status).toBe("PAID");
    expect(session.commitTransaction).toHaveBeenCalled();
  });

  it("Expense Mongoose schema accepts COMPANY_CASH in salaryMeta.paymentSplitMode and payments[].sourceType", () => {
    const exp = new Expense({
      workspaceId,
      companyId,
      branchId: new mongoose.Types.ObjectId(),
      expenseNumber: "SAL-2026-00099",
      expenseDate: new Date(),
      istDate: "2026-12-27",
      categoryNameSnapshot: "Staff Salaries",
      expenseAccountId: new mongoose.Types.ObjectId(),
      title: "Salary — Ramesh (2026-12)",
      employeeId: new mongoose.Types.ObjectId(),
      salaryMeta: {
        paymentNature: "SALARY",
        payPeriodMonth: "2026-12",
        paymentSplitMode: "COMPANY_CASH",
        settlementMode: "FULL",
        cashAmount: 15000,
        bankAmount: 0,
      },
      baseAmount: 15000,
      taxableAmount: 15000,
      totalAmount: 15000,
      paidAmount: 15000,
      dueAmount: 0,
      paymentStatus: "PAID",
      payments: [
        {
          paidAt: new Date(),
          istDate: "2026-12-27",
          amount: 15000,
          sourceType: "COMPANY_CASH",
          cashPartition: null,
          paymentMode: "CASH",
          companyCashTransactionId: new mongoose.Types.ObjectId(),
          denominations: [{ denomination: 500, quantity: 30, subtotal: 15000 }],
        },
      ],
      createdFromLevel: "business",
      createdBy: userId,
    });

    const validationError = exp.validateSync();
    expect(validationError).toBeUndefined();
  });
});

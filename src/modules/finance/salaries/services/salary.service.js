import mongoose from "mongoose";
import ApiError from "../../../../utils/ApiError.js";
import { getISTParts } from "../../../../utils/istDate.js";
import Employee from "../../../employees/models/employee.model.js";
import Expense from "../../expenses/models/expense.model.js";
import ExpenseCategory from "../../expenses/models/expenseCategory.model.js";
import Account from "../../chart-of-accounts/models/account.model.js";
import expenseCategoryService from "../../expenses/services/expenseCategory.service.js";
import expenseAccountingService, { round2 } from "../../expenses/services/expenseAccounting.service.js";
import { maskAccountNumber } from "../../expenses/services/expensePaymentSource.service.js";
import expenseRepository from "../../expenses/repositories/expense.repository.js";
import expenseService from "../../expenses/services/expense.service.js";
import employeeLedgerService from "../../../employees/services/employeeLedger.service.js";
import journalVoucherService from "../../journal-vouchers/services/journalVoucher.service.js";
import financialPeriodRepository from "../../financial-periods/repositories/financialPeriod.repository.js";
import sequenceCounterService from "../../shared/sequenceCounter.service.js";
import { CASH_SOURCE_TYPE } from "../../treasury/cash-management/cash-transactions/constants/cashTransaction.constant.js";
import { COMPANY_CASH_SOURCE_TYPE } from "../../treasury/cash-management/company-cash/constants/companyCash.constant.js";
import { VOUCHER_TYPE } from "../../journal-vouchers/constants/voucherType.constant.js";
import { VOUCHER_STATUS } from "../../journal-vouchers/constants/voucherStatus.constant.js";
import {
  EXPENSE_CATEGORY_KIND,
  EXPENSE_PAYMENT_RECORD_STATUS,
  EXPENSE_PAYMENT_SOURCE_TYPE,
  EXPENSE_PAYMENT_STATUS,
  EXPENSE_STATUS,
} from "../../expenses/constants/expense.constant.js";
import salaryRepository from "../repositories/salary.repository.js";
import {
  SALARY_DOC_PREFIX,
  SALARY_PAYMENT_NATURE,
  SALARY_PAYMENT_SPLIT_MODE,
  SALARY_SETTLEMENT_MODE,
} from "../constants/salary.constant.js";

const buildActor = (user) => ({
  id: user?._id || user?.id,
  name: user?.fullName || user?.name || user?.email || "System",
  email: user?.email || "",
});

const buildEmployeeBankSnapshot = (employee) => {
  const bd = employee?.salaryConfig?.bankDetails || {};
  const upiId = String(employee?.salaryConfig?.upiId || "").trim();
  const rawAcc = String(bd.accountNumber || "").trim();
  if (!rawAcc && !upiId && !bd.bankName) {
    return {
      accountHolderName: "",
      bankName: "",
      maskedAccountNumber: "",
      ifscCode: "",
      upiId: "",
    };
  }
  return {
    accountHolderName: bd.accountHolderName || employee?.fullName || "",
    bankName: bd.bankName || "",
    maskedAccountNumber: rawAcc ? maskAccountNumber(rawAcc) : "",
    ifscCode: bd.ifscCode || "",
    upiId,
  };
};

const assertStoreBranchScope = (ctx, targetBranchId, message) => {
  if (!ctx?.isStoreLevel) return;
  if (!ctx.branchId) {
    throw new ApiError(400, "Active store branch context is required");
  }
  if (targetBranchId && String(targetBranchId) !== String(ctx.branchId)) {
    throw new ApiError(403, message || "Store users can only manage salaries of their active branch.");
  }
};

const resolveSalaryExpenseCategoryAndAccount = async ({
  workspaceId,
  companyId,
  userId,
  paymentNature,
  session,
}) => {
  await expenseCategoryService.ensureDefaultCategories(workspaceId, companyId, userId, {
    session,
  });

  let salaryCategory = await ExpenseCategory.findOne({
    workspaceId,
    companyId,
    isDeleted: false,
    $or: [{ categoryCode: "STAFF_SALARY" }, { categoryKind: EXPENSE_CATEGORY_KIND.SALARY }],
  })
    .sort({ isSystemDefault: -1, createdAt: 1 })
    .session(session);

  if (!salaryCategory) {
    salaryCategory = await ExpenseCategory.findOne({
      workspaceId,
      companyId,
      isDeleted: false,
    }).session(session);
  }

  if (
    paymentNature === SALARY_PAYMENT_NATURE.ADVANCE ||
    paymentNature === "SALARY_ADVANCE"
  ) {
    return {
      category: salaryCategory,
      account: null,
      categoryNameSnapshot: "Staff Salary Advance",
      categoryKind: EXPENSE_CATEGORY_KIND.SALARY,
    };
  }

  let salaryAccount = null;
  const categoryLedgerId = salaryCategory?.ledgerAccountId || salaryCategory?.defaultAccountId;
  if (categoryLedgerId) {
    salaryAccount = await Account.findOne({
      _id: categoryLedgerId,
      companyId,
      isDeleted: false,
    }).session(session);
  }

  if (!salaryAccount) {
    salaryAccount = await Account.findOne({
      companyId,
      accountCode: "SALARY-EXPENSE",
      isDeleted: false,
    }).session(session);
  }

  if (!salaryAccount) {
    throw new ApiError(
      400,
      "SALARY-EXPENSE ledger account was not found for this company. Ensure COA defaults are initialized."
    );
  }

  return {
    category: salaryCategory,
    account: salaryAccount,
    categoryNameSnapshot: salaryCategory?.categoryName || "Salaries & Wages",
    categoryKind: EXPENSE_CATEGORY_KIND.SALARY,
  };
};

const recordSalary = async (workspaceId, user, payload, ctx = {}) => {
  const actor = buildActor(user);
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const employee = await Employee.findOne({
      _id: payload.employeeId,
      workspaceId,
      isDeleted: false,
    }).session(session);

    if (!employee) {
      throw new ApiError(404, "Employee not found in this workspace");
    }

    assertStoreBranchScope(
      ctx,
      employee.branchId,
      "Store users can only pay salaries for employees in their active branch."
    );

    const companyId = employee.companyId;
    const branchId = employee.branchId;

    if (payload.idempotencyKey) {
      const dup = await expenseRepository.findByIdempotencyKey(
        companyId,
        payload.idempotencyKey,
        { session }
      );
      if (dup) {
        await session.commitTransaction();
        return expenseRepository.findById(dup._id, workspaceId, companyId);
      }
    }

    const paymentNature =
      payload.paymentNature === SALARY_PAYMENT_NATURE.ADVANCE
        ? SALARY_PAYMENT_NATURE.ADVANCE
        : SALARY_PAYMENT_NATURE.SALARY;
    const payPeriodMonth = String(payload.payPeriodMonth || "").trim();

    const { date: expenseDate, istDate } = expenseService.resolveExpenseDate(payload.expenseDate);
    const period = await financialPeriodRepository.assertPeriodOpen(
      companyId,
      workspaceId,
      expenseDate,
      { session }
    );

    const { category, account, categoryNameSnapshot, categoryKind } =
      await resolveSalaryExpenseCategoryAndAccount({
        workspaceId,
        companyId,
        userId: actor.id,
        paymentNature,
        session,
      });

    const empAccount = await employeeLedgerService.ensureEmployeeLedgerAccount(
      employee,
      workspaceId,
      companyId,
      actor.id,
      session
    );
    const empLedgerId = empAccount?._id || employee.ledgerAccountId;
    if (!empLedgerId) {
      throw new ApiError(500, "Unable to resolve employee personal ledger account.");
    }

    const currentStanding = await employeeLedgerService.computeEmployeeLedgerStanding(
      employee,
      { session }
    );
    const liveAdvanceBalance = Math.max(
      Number(currentStanding?.advanceBalance || 0),
      Number(employee.advanceBalance || 0)
    );

    let salaryAmount = round2(payload.salaryAmount ?? payload.basePay ?? 0);

    if (paymentNature === SALARY_PAYMENT_NATURE.SALARY) {
      const configuredBaseSalary = round2(employee.salaryConfig?.baseSalary || 0);
      if (!Number.isFinite(configuredBaseSalary) || configuredBaseSalary <= 0) {
        throw new ApiError(
          400,
          `${employee.fullName} does not have a base salary configured. Update Base Salary in Employee Profile before recording salary.`
        );
      }
      if (
        Number.isFinite(salaryAmount) &&
        salaryAmount > 0 &&
        Math.abs(salaryAmount - configuredBaseSalary) > 0.01
      ) {
        throw new ApiError(
          400,
          `Salary amount is fixed at ₹${configuredBaseSalary.toFixed(
            2
          )} from the employee profile and cannot be modified.`
        );
      }
      salaryAmount = configuredBaseSalary;
    } else if (!Number.isFinite(salaryAmount) || salaryAmount <= 0) {
      throw new ApiError(400, "Salary / Advance amount must be greater than zero.");
    }

    const settlementMode = SALARY_SETTLEMENT_MODE.FULL;
    let advanceRecoveredAmount = 0;

    if (paymentNature === SALARY_PAYMENT_NATURE.SALARY) {
      const expectedAdvanceRecovery = round2(Math.min(liveAdvanceBalance, salaryAmount));
      if (
        payload.advanceRecoveredAmount !== undefined &&
        payload.advanceRecoveredAmount !== null
      ) {
        const requestedAdvanceRecovery = round2(payload.advanceRecoveredAmount || 0);
        if (Math.abs(requestedAdvanceRecovery - expectedAdvanceRecovery) > 0.01) {
          throw new ApiError(
            400,
            expectedAdvanceRecovery > 0
              ? `Pending staff advance (₹${expectedAdvanceRecovery.toFixed(
                  2
                )}) must be adjusted in full and cannot be modified.`
              : `${employee.fullName} has no pending advance balance to deduct.`
          );
        }
      }
      advanceRecoveredAmount = expectedAdvanceRecovery;
    }

    const netPayable = round2(salaryAmount - advanceRecoveredAmount);
    const paidNow = paymentNature === SALARY_PAYMENT_NATURE.ADVANCE ? salaryAmount : netPayable;
    const dueAmount = 0;
    const paymentStatus = EXPENSE_PAYMENT_STATUS.PAID;

    const paymentSplitMode =
      paidNow > 0.005 ? payload.paymentSplitMode || SALARY_PAYMENT_SPLIT_MODE.CASH : null;

    const preparedPayments =
      paidNow > 0.005
        ? await expenseAccountingService.prepareSalaryPayments({
            workspaceId,
            companyId,
            userId: actor.id,
            netPayable: paidNow,
            paymentSplitMode,
            cashPayment: payload.cashPayment,
            bankPayment: payload.bankPayment,
            fallbackBranchId: branchId,
            isBusinessLevel: !ctx.isStoreLevel,
            session,
          })
        : {
            preparedCash: null,
            preparedBank: null,
            preparedList: [],
            cashAmount: 0,
            bankAmount: 0,
          };

    const year = getISTParts(expenseDate).year;
    const expenseNumber = await sequenceCounterService.generateFormattedNumber(
      companyId,
      "SALARY_DOC",
      SALARY_DOC_PREFIX,
      { year, padLength: 5, session }
    );

    const natureLabel =
      paymentNature === SALARY_PAYMENT_NATURE.ADVANCE ? "Salary Advance" : "Salary";
    const periodLabel = payPeriodMonth || istDate;
    const title = `${natureLabel} — ${employee.fullName} (${periodLabel})`;

    const lines = [];
    if (paymentNature === SALARY_PAYMENT_NATURE.ADVANCE) {
      lines.push({
        accountId: String(empLedgerId),
        debit: paidNow,
        credit: 0,
        narration: `Salary advance paid — ${employee.fullName} (${employee.employeeCode})`,
      });
    } else {
      lines.push({
        accountId: String(account._id),
        debit: salaryAmount,
        credit: 0,
        narration: title,
      });
      lines.push({
        accountId: String(empLedgerId),
        debit: 0,
        credit: salaryAmount,
        narration: `Salary accrued — ${employee.fullName} (${payPeriodMonth})`,
      });

      if (paidNow > 0.005) {
        lines.push({
          accountId: String(empLedgerId),
          debit: paidNow,
          credit: 0,
          narration: `Salary payout — ${employee.fullName} (${payPeriodMonth}) [${expenseNumber}]`,
        });
      }
    }

    for (const prep of preparedPayments.preparedList) {
      const channelText =
        prep.sourceType === EXPENSE_PAYMENT_SOURCE_TYPE.COMPANY_CASH
          ? "Company Cash"
          : prep.sourceType === EXPENSE_PAYMENT_SOURCE_TYPE.CASH_COUNTER
            ? prep.cashPartition === "frozen"
              ? "Branch Vault"
              : "Branch Cash"
            : prep.bankAccountSnapshot?.bankName || prep.bankAccountSnapshot?.accountName || "Bank";
      const srcInput =
        prep.sourceType === EXPENSE_PAYMENT_SOURCE_TYPE.CASH_COUNTER ||
        prep.sourceType === EXPENSE_PAYMENT_SOURCE_TYPE.COMPANY_CASH
          ? payload.cashPayment || {}
          : payload.bankPayment || {};
      const refText = srcInput.referenceNumber || srcInput.chequeNumber || "";
      const refSuffix = refText ? ` [Ref: ${refText}]` : "";
      lines.push({
        accountId: String(prep.creditAccountId),
        debit: 0,
        credit: prep.payAmount,
        narration: `${natureLabel} to ${employee.fullName} (${periodLabel}) via ${channelText} (${prep.paymentMode})${refSuffix} — ${expenseNumber}`,
      });
    }

    const jv = await journalVoucherService.createJournalVoucher(
      workspaceId,
      companyId,
      actor.id,
      {
        lines,
        voucherDate: expenseDate,
        voucherType: VOUCHER_TYPE.EXPENSE,
        referenceNumber: payload.billReferenceNumber || expenseNumber,
        narration: `${expenseNumber}: ${title}`,
        status: VOUCHER_STATUS.POSTED,
      },
      { session }
    );

    const employeeBankSnapshot = buildEmployeeBankSnapshot(employee);
    const primaryExpenseAccId =
      paymentNature === SALARY_PAYMENT_NATURE.ADVANCE ? empLedgerId : account._id;
    const primaryExpenseAccCode =
      paymentNature === SALARY_PAYMENT_NATURE.ADVANCE
        ? empAccount?.accountCode || employee.employeeCode || ""
        : account.accountCode;
    const primaryExpenseAccName =
      paymentNature === SALARY_PAYMENT_NATURE.ADVANCE
        ? empAccount?.accountName || employeeLedgerService.buildEmployeeAccountName(employee)
        : account.accountName;
    const docTotalAmount = Math.max(0.01, netPayable > 0 ? netPayable : salaryAmount);

    const expenseDoc = await expenseRepository.createExpense(
      {
        workspaceId,
        companyId,
        branchId,
        expenseNumber,
        expenseDate,
        istDate,
        financialPeriodId: period?._id || null,
        categoryId: category?._id || null,
        categoryNameSnapshot,
        categoryKind,
        expenseAccountId: primaryExpenseAccId,
        expenseAccountCodeSnapshot: primaryExpenseAccCode,
        expenseAccountNameSnapshot: primaryExpenseAccName,
        payableAccountId: empLedgerId,
        title,
        notes: payload.notes || "",
        payeeName: employee.fullName,
        payeePhone: employee.phone || "",
        billReferenceNumber: payload.billReferenceNumber || "",
        periodMeta: {
          forMonth: payPeriodMonth,
        },
        employeeId: employee._id,
        payrollRunId: null,
        salaryMeta: {
          paymentNature,
          payPeriodMonth,
          employeeCodeSnapshot: employee.employeeCode,
          employeeNameSnapshot: employee.fullName,
          designationSnapshot: employee.designation || "",
          employmentTypeSnapshot: employee.employmentType || "",
          salaryCycle: employee.salaryConfig?.salaryCycle || "MONTHLY",
          paymentSplitMode,
          settlementMode,
          cashAmount: preparedPayments.cashAmount,
          bankAmount: preparedPayments.bankAmount,
          employeeBankSnapshot,
          basePay: salaryAmount,
          overtimePay: 0,
          bonusAmount: 0,
          allowancesAmount: 0,
          deductionsAmount: 0,
          advanceRecoveredAmount,
          netSalaryAmount: netPayable,
        },
        baseAmount: docTotalAmount,
        isGstApplied: false,
        gstInclusive: false,
        gstRate: 0,
        isInterState: false,
        taxableAmount: salaryAmount,
        cgstAmount: 0,
        sgstAmount: 0,
        igstAmount: 0,
        gstAmount: 0,
        roundOffAmount: 0,
        totalAmount: docTotalAmount,
        paidAmount: paidNow,
        dueAmount,
        status: EXPENSE_STATUS.POSTED,
        paymentStatus,
        payments: [],
        journalVoucherId: jv._id,
        journalVoucherNumber: jv.voucherNumber,
        createdFromLevel: ctx.isStoreLevel ? "store" : "business",
        idempotencyKey: payload.idempotencyKey || null,
        postedAt: new Date(),
        createdBy: actor.id,
        createdByName: actor.name,
        createdByEmail: actor.email,
        updatedBy: actor.id,
        updatedByName: actor.name,
        updatedByEmail: actor.email,
      },
      { session }
    );

    for (const prep of preparedPayments.preparedList) {
      const srcInput =
        prep.sourceType === EXPENSE_PAYMENT_SOURCE_TYPE.CASH_COUNTER ||
        prep.sourceType === EXPENSE_PAYMENT_SOURCE_TYPE.COMPANY_CASH
          ? payload.cashPayment || {}
          : payload.bankPayment || {};

      const treasuryIds = await expenseAccountingService.recordPaymentTreasuryEntry({
        workspaceId,
        companyId,
        userId: actor.id,
        expense: expenseDoc,
        prepared: prep,
        journalVoucher: jv,
        expenseAccountId: empLedgerId,
        sourceType: CASH_SOURCE_TYPE.EXPENSE,
        companyCashSourceType:
          paymentNature === SALARY_PAYMENT_NATURE.ADVANCE
            ? COMPANY_CASH_SOURCE_TYPE.SALARY_ADVANCE
            : COMPANY_CASH_SOURCE_TYPE.SALARY,
        voucherDate: expenseDate,
        referenceNumber: srcInput.referenceNumber || expenseNumber,
        chequeNumber: srcInput.chequeNumber || "",
        chequeDate: srcInput.chequeDate || null,
        note: srcInput.note || title,
        session,
      });

      expenseDoc.payments.push({
        paidAt: srcInput.paidAt ? new Date(srcInput.paidAt) : expenseDate,
        istDate,
        amount: prep.payAmount,
        sourceType: prep.sourceType,
        cashPartition: prep.cashPartition,
        paymentMode: prep.paymentMode,
        branchId: prep.branchId,
        bankAccountId: prep.bankAccount?._id || null,
        bankAccountSnapshot: prep.bankAccountSnapshot || {},
        denominations: prep.denominations,
        referenceNumber: srcInput.referenceNumber || "",
        chequeNumber: srcInput.chequeNumber || "",
        chequeDate: srcInput.chequeDate || null,
        note: srcInput.note || "",
        cashTransactionId: treasuryIds.cashTransactionId || null,
        companyCashTransactionId: treasuryIds.companyCashTransactionId || null,
        bankTransactionId: treasuryIds.bankTransactionId || null,
        shiftId: prep.shiftId,
        businessDayId: prep.businessDayId,
        journalVoucherId: jv._id,
        journalVoucherNumber: jv.voucherNumber,
        status: EXPENSE_PAYMENT_RECORD_STATUS.POSTED,
        createdBy: actor.id,
        createdByName: actor.name,
      });
    }

    if (preparedPayments.preparedList.length > 0) {
      await expenseDoc.save({ session });
    }

    // Atomically sync Employee advanceBalance & last salary summary from live personal ledger
    await employeeLedgerService.syncEmployeeAdvanceBalanceFromLedger(employee, {
      session,
      persist: false,
    });
    if (paymentNature === SALARY_PAYMENT_NATURE.SALARY) {
      employee.lastSalaryPaidAt = expenseDate;
      employee.lastSalaryPeriodMonth = payPeriodMonth;
    }
    await employee.save({ session });

    await session.commitTransaction();
    return expenseRepository.findById(expenseDoc._id, workspaceId, companyId);
  } catch (err) {
    if (typeof session.inTransaction === "function" ? session.inTransaction() : true) {
      await session.abortTransaction();
    }
    throw err;
  } finally {
    await session.endSession();
  }
};

const listSalaries = async (workspaceId, companyId, query = {}, ctx = {}) => {
  if (ctx.isStoreLevel && query.branchId && query.branchId !== "all") {
    assertStoreBranchScope(ctx, query.branchId);
  }

  const effectiveCompanyId =
    query.companyId && query.companyId !== "all" ? query.companyId : companyId;
  const effectiveBranchId = ctx.isStoreLevel ? ctx.branchId : query.branchId;

  const [listResult, empStats] = await Promise.all([
    salaryRepository.listSalaries(workspaceId, effectiveCompanyId, {
      ...query,
      branchId: effectiveBranchId,
    }),
    Employee.aggregate([
      {
        $match: {
          workspaceId: new mongoose.Types.ObjectId(workspaceId),
          isDeleted: false,
          ...(effectiveCompanyId && effectiveCompanyId !== "all"
            ? { companyId: new mongoose.Types.ObjectId(effectiveCompanyId) }
            : {}),
          ...(effectiveBranchId && effectiveBranchId !== "all"
            ? { branchId: new mongoose.Types.ObjectId(effectiveBranchId) }
            : {}),
        },
      },
      {
        $group: {
          _id: null,
          activeStaffCount: {
            $sum: { $cond: [{ $in: ["$status", ["active", "on_leave"]] }, 1, 0] },
          },
          totalAdvanceOutstanding: { $sum: { $ifNull: ["$advanceBalance", 0] } },
        },
      },
    ]),
  ]);

  return {
    ...listResult,
    summary: {
      ...listResult.summary,
      activeStaffCount: Number(empStats?.[0]?.activeStaffCount) || 0,
      totalAdvanceOutstanding:
        Math.round((Number(empStats?.[0]?.totalAdvanceOutstanding) || 0) * 100) / 100,
    },
  };
};

const resolveSalaryCompanyForMutation = async (salaryId, workspaceId, fallbackCompanyId) => {
  if (fallbackCompanyId && fallbackCompanyId !== "all") return fallbackCompanyId;
  const existing = await Expense.findOne({
    _id: salaryId,
    workspaceId,
    isDeleted: false,
  })
    .select("companyId")
    .lean();
  if (!existing) throw new ApiError(404, "Salary voucher not found.");
  return existing.companyId;
};

const getSalaryById = async (salaryId, workspaceId, companyId, ctx = {}) => {
  const resolvedCompanyId = await resolveSalaryCompanyForMutation(salaryId, workspaceId, companyId);
  return expenseService.getExpenseById(salaryId, workspaceId, resolvedCompanyId, {
    branchId: ctx.branchId,
    isStoreLevel: ctx.isStoreLevel,
  });
};

const cancelSalary = async (salaryId, workspaceId, companyId, user, reason, ctx = {}) => {
  const resolvedCompanyId = await resolveSalaryCompanyForMutation(salaryId, workspaceId, companyId);
  return expenseService.cancelExpense(salaryId, workspaceId, resolvedCompanyId, user, reason, {
    branchId: ctx.branchId,
    isStoreLevel: ctx.isStoreLevel,
  });
};

export default {
  recordSalary,
  listSalaries,
  getSalaryById,
  cancelSalary,
};

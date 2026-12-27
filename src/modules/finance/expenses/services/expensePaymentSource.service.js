import mongoose from "mongoose";
import ApiError from "../../../../utils/ApiError.js";
import BankAccount from "../../treasury/bank-management/bank-accounts/models/bankAccount.model.js";
import AccountBalance from "../../account-balances/models/accountBalance.model.js";
import BranchCash from "../../treasury/cash-management/branch-cash/models/branchCash.model.js";
import BranchCashBalance from "../../treasury/cash-management/branch-cash/models/branchCashBalance.model.js";
import CompanyCash from "../../treasury/cash-management/company-cash/models/companyCash.model.js";
import CompanyCashBalance from "../../treasury/cash-management/company-cash/models/companyCashBalance.model.js";
import { sumDenominations } from "../../treasury/cash-management/branch-cash/utils/denomination.util.js";
import { BusinessDay } from "../../../operations/business-days/businessDay.model.js";
import { Shift } from "../../../operations/shifts/shift.model.js";
import {
  isBusinessDayForTodayIST,
  isShiftForTodayIST,
} from "../../../operations/shared/sessionDate.js";
import { getTodayISTString } from "../../../../utils/istDate.js";
import branchRepository from "../../../organization/branches/repositories/branch.repository.js";
import { EXPENSE_BANK_PAYMENT_MODES } from "../constants/expense.constant.js";

export const maskAccountNumber = (accountNumber = "") => {
  const digits = String(accountNumber || "").trim();
  if (!digits) return "";
  if (digits.length <= 4) return `•••• ${digits}`;
  return `•••• ${digits.slice(-4)}`;
};

/**
 * Safe read-only payment-sources endpoint for BOTH Business and Store levels.
 * Allows Store users to pay expenses using the store Cash Counter OR company Bank Accounts
 * (with account numbers masked to last 4 digits) without unlocking corporate Bank Accounts CRUD.
 */
const getPaymentSources = async (
  workspaceId,
  companyId,
  { branchId = null, isBusinessLevel = false, canViewBankBalance = true } = {}
) => {
  let resolvedCompanyId = companyId;
  if ((!resolvedCompanyId || !mongoose.Types.ObjectId.isValid(resolvedCompanyId)) && branchId && mongoose.Types.ObjectId.isValid(branchId)) {
    const branch = await branchRepository.findBranchById(branchId, {
      select: "workspaceId companyId",
    });
    if (branch && String(branch.workspaceId) === String(workspaceId)) {
      resolvedCompanyId = String(branch.companyId);
    }
  }

  if (!resolvedCompanyId || !mongoose.Types.ObjectId.isValid(resolvedCompanyId)) {
    throw new ApiError(400, "Select a single company to load expense payment sources.");
  }

  const bankDocs = await BankAccount.find({
    workspaceId,
    companyId: resolvedCompanyId,
    isDeleted: false,
    isActive: true,
  })
    .populate("bankMasterId", "name shortName")
    .sort({ isPrimary: -1, accountName: 1 })
    .lean();

  const ledgerIds = bankDocs.map((b) => b.ledgerAccountId).filter(Boolean);
  const balanceMap = new Map();
  if (ledgerIds.length > 0 && canViewBankBalance) {
    const balances = await AccountBalance.find({
      companyId: resolvedCompanyId,
      accountId: { $in: ledgerIds },
    })
      .select("accountId balance balanceType debitTotal creditTotal")
      .lean();
    for (const bal of balances) {
      const signed =
        bal.balanceType === "cr"
          ? -Math.abs(Number(bal.balance || 0))
          : Math.abs(Number(bal.balance || 0));
      balanceMap.set(String(bal.accountId), {
        balance: Math.round(signed * 100) / 100,
        balanceType: bal.balanceType || "dr",
      });
    }
  }

  const bankAccounts = bankDocs.map((b) => {
    const balInfo = b.ledgerAccountId ? balanceMap.get(String(b.ledgerAccountId)) : null;
    return {
      _id: b._id,
      accountName: b.accountName,
      accountHolderName: b.accountHolderName || "",
      bankName: b.bankMasterId?.name || b.accountName,
      bankShortName: b.bankMasterId?.shortName || "",
      maskedAccountNumber: maskAccountNumber(b.accountNumber),
      accountType: b.accountType,
      isPrimary: Boolean(b.isPrimary),
      ledgerAccountId: b.ledgerAccountId,
      ...(canViewBankBalance
        ? {
            balance: balInfo ? balInfo.balance : 0,
            balanceType: balInfo ? balInfo.balanceType : "dr",
          }
        : {}),
    };
  });

  // Resolve branch Cash Counter & active session health
  let cashCounter = null;
  if (branchId && mongoose.Types.ObjectId.isValid(branchId)) {
    const [branchCash, cashBalance, activeDay, activeShift] = await Promise.all([
      BranchCash.findOne({ workspaceId, companyId: resolvedCompanyId, branchId, isActive: true }).lean(),
      BranchCashBalance.findOne({ companyId: resolvedCompanyId, branchId }).lean(),
      BusinessDay.findOne({
        workspaceId,
        companyId: resolvedCompanyId,
        branchId,
        status: { $in: ["open", "closing"] },
      })
        .select("_id businessDayNo status istDate businessDate")
        .lean(),
      Shift.findOne({
        workspaceId,
        companyId: resolvedCompanyId,
        branchId,
        status: { $in: ["open", "closing"] },
      })
        .select("_id shiftNo shiftName status istDate date businessDayId")
        .lean(),
    ]);

    const todayIST = getTodayISTString();
    const dayIsToday = activeDay ? isBusinessDayForTodayIST(activeDay) : false;
    const shiftIsToday = activeShift ? isShiftForTodayIST(activeShift) : false;

    let blockCode = null;
    let blockReason = null;
    if (!branchCash) {
      blockCode = "BRANCH_CASH_NOT_INITIALIZED";
      blockReason = "Cash Counter is not initialized for this store yet.";
    } else if (!activeDay) {
      blockCode = "BUSINESS_DAY_CLOSED";
      blockReason = "No open Business Day for today. Open today's Business Day to pay from Cash Counter.";
    } else if (!dayIsToday) {
      blockCode = "BUSINESS_DAY_EXPIRED_MIDNIGHT";
      blockReason = "Open Business Day expired at 12:00 AM IST. Close it before paying from Cash Counter.";
    } else if (activeDay.status === "closing") {
      blockCode = "BUSINESS_DAY_CLOSING_IN_PROGRESS";
      blockReason = "Business Day closing is currently in progress. Pay via Bank Account instead.";
    } else if (!activeShift) {
      blockCode = "SHIFT_CLOSED";
      blockReason = "No active Shift is open. Open a Shift to pay from the Cash Counter.";
    } else if (!shiftIsToday) {
      blockCode = "SHIFT_EXPIRED_MIDNIGHT";
      blockReason = "Current Shift expired at 12:00 AM IST. Close it before paying from Cash Counter.";
    } else if (activeShift.status === "closing") {
      blockCode = "SHIFT_CLOSING_IN_PROGRESS";
      blockReason = "Shift closing is currently in progress. Pay via Bank Account instead.";
    }

    const isClosingInProgress =
      activeDay?.status === "closing" || activeShift?.status === "closing";

    const runningTotal = cashBalance ? sumDenominations(cashBalance.runningDenominations) : 0;
    const frozenTotal = cashBalance ? sumDenominations(cashBalance.frozenDenominations) : 0;

    cashCounter = {
      isInitialized: Boolean(branchCash),
      branchId,
      branchCashId: branchCash?._id || null,
      ledgerAccountId: branchCash?.ledgerAccountId || null,
      runningTotal,
      runningDenominations: (cashBalance?.runningDenominations || []).sort(
        (a, b) => b.denomination - a.denomination
      ),
      frozenTotal: isBusinessLevel ? frozenTotal : null,
      frozenDenominations: isBusinessLevel
        ? (cashBalance?.frozenDenominations || []).sort((a, b) => b.denomination - a.denomination)
        : null,
      activeSession: {
        todayIST,
        hasOpenBusinessDay: Boolean(activeDay && activeDay.status === "open" && dayIsToday),
        businessDayId: activeDay?._id || null,
        businessDayNo: activeDay?.businessDayNo || null,
        businessDayStatus: activeDay?.status || "closed",
        hasOpenShift: Boolean(activeShift && activeShift.status === "open" && shiftIsToday),
        shiftId: activeShift?._id || null,
        shiftNo: activeShift?.shiftNo || null,
        shiftName: activeShift?.shiftName || null,
        shiftStatus: activeShift?.status || "closed",
        isClosingInProgress,
        canPayFromRunningCash: !blockCode,
        canPayDirectRunningCash: Boolean(branchCash) && !isClosingInProgress,
        blockCode,
        blockReason,
      },
    };
  }

  let companyCash = null;
  if (isBusinessLevel) {
    const [ccDoc, ccBal] = await Promise.all([
      CompanyCash.findOne({ workspaceId, companyId: resolvedCompanyId, isActive: true }).lean(),
      CompanyCashBalance.findOne({ workspaceId, companyId: resolvedCompanyId }).lean(),
    ]);
    const sortedDenoms = (ccBal?.denominations || []).sort(
      (a, b) => b.denomination - a.denomination
    );
    companyCash = {
      isInitialized: Boolean(ccDoc),
      companyCashId: ccDoc?._id || null,
      ledgerAccountId: ccDoc?.ledgerAccountId || null,
      totalBalance: ccBal ? sumDenominations(sortedDenoms) : 0,
      denominations: sortedDenoms,
    };
  }

  return {
    bankAccounts,
    cashCounter,
    companyCash,
    allowedBankModes: EXPENSE_BANK_PAYMENT_MODES,
    allowFrozenVault: Boolean(isBusinessLevel),
    allowCompanyCash: Boolean(isBusinessLevel),
  };
};

export default {
  maskAccountNumber,
  getPaymentSources,
};

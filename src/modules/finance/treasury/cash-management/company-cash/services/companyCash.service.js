import mongoose from "mongoose";
import ApiError from "../../../../../../utils/ApiError.js";
import Company from "../../../../../organization/companies/models/company.model.js";
import Branch from "../../../../../organization/branches/models/branch.model.js";
import BranchCashBalance from "../../branch-cash/models/branchCashBalance.model.js";
import BankDepositSlip from "../../../bank-deposit-slips/models/bankDepositSlip.model.js";
import accountRepository from "../../../../chart-of-accounts/repositories/account.repository.js";
import journalVoucherService from "../../../../journal-vouchers/services/journalVoucher.service.js";
import { VOUCHER_TYPE } from "../../../../journal-vouchers/constants/voucherType.constant.js";
import { VOUCHER_STATUS } from "../../../../journal-vouchers/constants/voucherStatus.constant.js";
import findOrCreateSystemAccount from "../../../shared/findOrCreateSystemAccount.js";
import {
  round2,
  sumDenominations,
  validateDenominationArray,
} from "../../branch-cash/utils/denomination.util.js";
import {
  COMPANY_CASH_ACCOUNT_PREFIX,
  COMPANY_CASH_GROUP_CODE,
  COMPANY_CASH_GROUP_NAME,
  COMPANY_CASH_LEDGER_ACTION,
  COMPANY_CASH_SOURCE_TYPE,
  COMPANY_CASH_TX_DIRECTION,
  COMPANY_CASH_TX_STATUS,
} from "../constants/companyCash.constant.js";
import companyCashRepository from "../repositories/companyCash.repository.js";
import companyCashTransactionRepository from "../repositories/companyCashTransaction.repository.js";

const assertSingleCompanyId = (companyId) => {
  if (!companyId || companyId === "all" || !mongoose.Types.ObjectId.isValid(companyId)) {
    throw new ApiError(400, "Please select a single company for Company Cash operations.");
  }
  return companyId;
};

const getCompanyCashLedgerAccount = async (
  workspaceId,
  companyId,
  userId,
  companyName = null,
  session = null,
) => {
  let resolvedName = companyName;
  let companyCode = null;
  if (!resolvedName && mongoose.Types.ObjectId.isValid(companyId)) {
    let q = Company.findById(companyId).select("name companyCode");
    if (session) q = q.session(session);
    const company = await q.lean();
    if (company) {
      resolvedName = company.name;
      companyCode = company.companyCode;
    }
  }

  const accountCode = `${COMPANY_CASH_ACCOUNT_PREFIX}-${String(companyId).slice(-8).toUpperCase()}`;
  const existingByCode = await accountRepository.findAccountByCode(companyId, accountCode, {
    session,
  });
  if (existingByCode) return existingByCode;

  const suffix = resolvedName || companyCode || String(companyId).slice(-6).toUpperCase();
  let candidateName = `Company Cash - ${suffix}`;

  const existingByName = await accountRepository.findAccountByName(companyId, candidateName, {
    session,
  });
  if (existingByName && existingByName.accountCode !== accountCode) {
    candidateName = `${candidateName} (${companyCode || String(companyId).slice(-4).toUpperCase()})`;
  }

  return findOrCreateSystemAccount(
    workspaceId,
    companyId,
    userId,
    accountCode,
    candidateName,
    "ASSET",
    "CASH",
    COMPANY_CASH_GROUP_CODE,
    COMPANY_CASH_GROUP_NAME,
    session,
  );
};

/**
 * Idempotent zero-balance initializer safe inside any existing MongoDB session.
 */
const initializeCompanyCash = async (
  workspaceId,
  companyId,
  userId,
  options = {},
) => {
  const { session = null, companyName = null } = options;
  assertSingleCompanyId(companyId);

  const existing = await companyCashRepository.findByCompanyId(companyId, { session });
  if (existing) {
    const existingBal = await companyCashRepository.findBalanceByCompanyId(companyId, { session });
    if (!existingBal) {
      await companyCashRepository.createCompanyCashBalance(
        {
          workspaceId,
          companyId,
          totalBalance: 0,
          denominations: [],
          cashLedger: [],
          lastUpdatedAt: new Date(),
          lastUpdatedBy: userId,
        },
        { session },
      );
    }
    return existing;
  }

  const ledgerAccount = await getCompanyCashLedgerAccount(
    workspaceId,
    companyId,
    userId,
    companyName,
    session,
  );

  const companyCash = await companyCashRepository.createCompanyCash(
    {
      workspaceId,
      companyId,
      ledgerAccountId: ledgerAccount._id,
      isActive: true,
      createdBy: userId,
    },
    { session },
  );

  const existingBal = await companyCashRepository.findBalanceByCompanyId(companyId, { session });
  if (!existingBal) {
    await companyCashRepository.createCompanyCashBalance(
      {
        workspaceId,
        companyId,
        totalBalance: 0,
        denominations: [],
        cashLedger: [],
        lastUpdatedAt: new Date(),
        lastUpdatedBy: userId,
      },
      { session },
    );
  }

  return companyCash;
};

const initializeCompanyCashWithOpeningBalance = async (
  workspaceId,
  companyId,
  userId,
  payload = {},
) => {
  assertSingleCompanyId(companyId);

  const openingAmount = round2(payload.openingAmount ?? 0);
  if (!Number.isFinite(openingAmount) || openingAmount < 0) {
    throw new ApiError(400, "Opening amount cannot be negative.");
  }

  let processedDenoms = [];
  if (openingAmount > 0) {
    const validated = validateDenominationArray(payload.openingDenominations || [], {
      expectedAmount: openingAmount,
      requireNonEmpty: true,
      label: "opening denominations",
    });
    processedDenoms = validated.denominations;
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const existing = await companyCashRepository.findByCompanyId(companyId, { session });
    if (existing) {
      throw new ApiError(409, "Company cash is already initialized for this company.");
    }

    const ledgerAccount = await getCompanyCashLedgerAccount(
      workspaceId,
      companyId,
      userId,
      null,
      session,
    );

    const companyCash = await companyCashRepository.createCompanyCash(
      {
        workspaceId,
        companyId,
        ledgerAccountId: ledgerAccount._id,
        isActive: true,
        createdBy: userId,
      },
      { session },
    );

    const now = new Date();
    const narration = payload.narration ? String(payload.narration).trim() : "Company cash opening balance";

    await companyCashRepository.createCompanyCashBalance(
      {
        workspaceId,
        companyId,
        totalBalance: openingAmount,
        denominations: processedDenoms,
        cashLedger:
          openingAmount > 0
            ? [
                {
                  action: COMPANY_CASH_LEDGER_ACTION.OPENING_BALANCE,
                  amount: openingAmount,
                  note: narration,
                  userId,
                  date: now,
                },
              ]
            : [],
        lastUpdatedAt: now,
        lastUpdatedBy: userId,
      },
      { session },
    );

    if (openingAmount > 0) {
      const openingBalanceAccount = await findOrCreateSystemAccount(
        workspaceId,
        companyId,
        userId,
        "SYS-OPENING-BAL",
        "Opening Balances",
        "EQUITY",
        "EQUITY",
        "SYS-EQUITY",
        "Owner Equity",
        session,
      );

      const voucher = await journalVoucherService.createJournalVoucher(
        workspaceId,
        companyId,
        userId,
        {
          voucherDate: now,
          voucherType: VOUCHER_TYPE.JOURNAL,
          narration,
          status: VOUCHER_STATUS.POSTED,
          lines: [
            {
              accountId: ledgerAccount._id,
              debit: openingAmount,
              credit: 0,
              narration,
            },
            {
              accountId: openingBalanceAccount._id,
              debit: 0,
              credit: openingAmount,
              narration,
            },
          ],
        },
        { session },
      );

      const txNo = await companyCashTransactionRepository.getNextTransactionNumber(
        companyId,
        workspaceId,
        { session },
      );

      await companyCashTransactionRepository.createTransaction(
        {
          workspaceId,
          companyId,
          transactionNumber: txNo,
          transactionDate: now,
          direction: COMPANY_CASH_TX_DIRECTION.CREDIT,
          sourceType: COMPANY_CASH_SOURCE_TYPE.OPENING_BALANCE,
          sourceId: companyCash._id,
          amount: openingAmount,
          denominations: processedDenoms,
          referenceNumber: voucher.voucherNumber || null,
          narration,
          counterpartyAccountId: openingBalanceAccount._id,
          cashLedgerAccountId: ledgerAccount._id,
          journalVoucherId: voucher._id,
          status: COMPANY_CASH_TX_STATUS.POSTED,
          createdBy: userId,
        },
        { session },
      );
    }

    await session.commitTransaction();
    return getCompanyCashOverview(workspaceId, companyId);
  } catch (error) {
    if (typeof session.inTransaction === "function" ? session.inTransaction() : true) {
      await session.abortTransaction();
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

const depositToCompanyCash = async (
  workspaceId,
  companyId,
  userId,
  payload = {},
) => {
  assertSingleCompanyId(companyId);

  const amount = round2(payload.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new ApiError(400, "Deposit amount must be greater than zero.");
  }
  const { denominations: cleanDenoms } = validateDenominationArray(payload.denominations || [], {
    expectedAmount: amount,
    requireNonEmpty: true,
    label: "deposit denominations",
  });

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const companyCash = await initializeCompanyCash(workspaceId, companyId, userId, { session });
    const ledgerAccountId = companyCash.ledgerAccountId?._id || companyCash.ledgerAccountId;

    await companyCashRepository.addDenominations(companyId, cleanDenoms, userId, { session });

    const cashReceiptsAccount = await findOrCreateSystemAccount(
      workspaceId,
      companyId,
      userId,
      "SYS-CASH-RECEIPTS",
      "Cash Receipts",
      "INCOME",
      "INCOME",
      "SYS-MISC-INCOME",
      "Miscellaneous Income",
      session,
    );

    const txDate = payload.transactionDate ? new Date(payload.transactionDate) : new Date();
    const narration = payload.narration ? String(payload.narration).trim() : "Manual deposit to Company Cash";
    const referenceNumber = payload.referenceNumber ? String(payload.referenceNumber).trim() : null;

    const voucher = await journalVoucherService.createJournalVoucher(
      workspaceId,
      companyId,
      userId,
      {
        voucherDate: txDate,
        voucherType: VOUCHER_TYPE.RECEIPT,
        referenceNumber,
        narration,
        status: VOUCHER_STATUS.POSTED,
        lines: [
          { accountId: ledgerAccountId, debit: amount, credit: 0, narration },
          { accountId: cashReceiptsAccount._id, debit: 0, credit: amount, narration },
        ],
      },
      { session },
    );

    const txNo = await companyCashTransactionRepository.getNextTransactionNumber(
      companyId,
      workspaceId,
      { session },
    );

    const tx = await companyCashTransactionRepository.createTransaction(
      {
        workspaceId,
        companyId,
        transactionNumber: txNo,
        transactionDate: txDate,
        direction: COMPANY_CASH_TX_DIRECTION.CREDIT,
        sourceType: COMPANY_CASH_SOURCE_TYPE.MANUAL_DEPOSIT,
        amount,
        denominations: cleanDenoms,
        referenceNumber: referenceNumber || voucher.voucherNumber || null,
        narration,
        counterpartyAccountId: cashReceiptsAccount._id,
        cashLedgerAccountId: ledgerAccountId,
        journalVoucherId: voucher._id,
        status: COMPANY_CASH_TX_STATUS.POSTED,
        createdBy: userId,
      },
      { session },
    );

    await companyCashRepository.pushCashLedgerEntry(
      companyId,
      {
        action: COMPANY_CASH_LEDGER_ACTION.MANUAL_DEPOSIT,
        amount,
        note: narration,
        referenceNumber: tx.transactionNumber,
        userId,
        date: txDate,
      },
      { session },
    );

    await session.commitTransaction();
    return {
      transaction: tx.toSafeObject(),
      overview: await getCompanyCashOverview(workspaceId, companyId),
    };
  } catch (error) {
    if (typeof session.inTransaction === "function" ? session.inTransaction() : true) {
      await session.abortTransaction();
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

const withdrawFromCompanyCash = async (
  workspaceId,
  companyId,
  userId,
  payload = {},
) => {
  assertSingleCompanyId(companyId);

  const amount = round2(payload.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new ApiError(400, "Withdrawal amount must be greater than zero.");
  }
  const { denominations: cleanDenoms } = validateDenominationArray(payload.denominations || [], {
    expectedAmount: amount,
    requireNonEmpty: true,
    label: "withdrawal denominations",
  });

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const companyCash = await companyCashRepository.findByCompanyId(companyId, { session });
    if (!companyCash) {
      throw new ApiError(400, "Company cash is not initialized for this company.");
    }
    const ledgerAccountId = companyCash.ledgerAccountId?._id || companyCash.ledgerAccountId;

    await companyCashRepository.subtractDenominations(companyId, cleanDenoms, userId, { session });

    const cashPaymentsAccount = await findOrCreateSystemAccount(
      workspaceId,
      companyId,
      userId,
      "SYS-CASH-PAYMENTS",
      "Cash Payments",
      "EXPENSE",
      "EXPENSE",
      "SYS-MISC-EXPENSE",
      "Miscellaneous Expenses",
      session,
    );

    const txDate = payload.transactionDate ? new Date(payload.transactionDate) : new Date();
    const narration = payload.narration ? String(payload.narration).trim() : "Manual withdrawal from Company Cash";
    const referenceNumber = payload.referenceNumber ? String(payload.referenceNumber).trim() : null;

    const voucher = await journalVoucherService.createJournalVoucher(
      workspaceId,
      companyId,
      userId,
      {
        voucherDate: txDate,
        voucherType: VOUCHER_TYPE.PAYMENT,
        referenceNumber,
        narration,
        status: VOUCHER_STATUS.POSTED,
        lines: [
          { accountId: cashPaymentsAccount._id, debit: amount, credit: 0, narration },
          { accountId: ledgerAccountId, debit: 0, credit: amount, narration },
        ],
      },
      { session },
    );

    const txNo = await companyCashTransactionRepository.getNextTransactionNumber(
      companyId,
      workspaceId,
      { session },
    );

    const tx = await companyCashTransactionRepository.createTransaction(
      {
        workspaceId,
        companyId,
        transactionNumber: txNo,
        transactionDate: txDate,
        direction: COMPANY_CASH_TX_DIRECTION.DEBIT,
        sourceType: COMPANY_CASH_SOURCE_TYPE.MANUAL_WITHDRAWAL,
        amount,
        denominations: cleanDenoms,
        referenceNumber: referenceNumber || voucher.voucherNumber || null,
        narration,
        counterpartyAccountId: cashPaymentsAccount._id,
        cashLedgerAccountId: ledgerAccountId,
        journalVoucherId: voucher._id,
        status: COMPANY_CASH_TX_STATUS.POSTED,
        createdBy: userId,
      },
      { session },
    );

    await companyCashRepository.pushCashLedgerEntry(
      companyId,
      {
        action: COMPANY_CASH_LEDGER_ACTION.MANUAL_WITHDRAWAL,
        amount,
        note: narration,
        referenceNumber: tx.transactionNumber,
        userId,
        date: txDate,
      },
      { session },
    );

    await session.commitTransaction();
    return {
      transaction: tx.toSafeObject(),
      overview: await getCompanyCashOverview(workspaceId, companyId),
    };
  } catch (error) {
    if (typeof session.inTransaction === "function" ? session.inTransaction() : true) {
      await session.abortTransaction();
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

const computeCompanyLiquiditySnapshot = async (workspaceId, companyId) => {
  const wsOid = new mongoose.Types.ObjectId(workspaceId);
  const coOid = new mongoose.Types.ObjectId(companyId);

  const [companyCash, companyCashBal, branches, branchBalances, bdsPrepared] =
    await Promise.all([
      companyCashRepository.findByCompanyId(companyId),
      companyCashRepository.findBalanceByCompanyId(companyId),
      Branch.find({ workspaceId: wsOid, companyId: coOid, isDeleted: false })
        .select("_id name branchCode status")
        .sort({ name: 1 })
        .lean(),
      BranchCashBalance.find({ workspaceId: wsOid, companyId: coOid })
        .select("branchId runningDenominations frozenDenominations runningTotal frozenTotal")
        .lean(),
      BankDepositSlip.find({
        workspaceId: wsOid,
        companyId: coOid,
        status: "PREPARED",
        isDeleted: false,
      })
        .select("amount withdrawals")
        .lean(),
    ]);

  const CcsModel = mongoose.models.CompanyCashTransferSlip || null;
  const ccsPrepared = CcsModel
    ? await CcsModel.find({
        workspaceId: wsOid,
        companyId: coOid,
        status: "PREPARED",
        isDeleted: false,
      })
        .select("fromBranchId amount")
        .lean()
    : [];

  const companyCashDenoms = (companyCashBal?.denominations || []).sort(
    (a, b) => b.denomination - a.denomination,
  );
  const companyCashTotal = companyCashBal ? sumDenominations(companyCashDenoms) : 0;

  const balMap = new Map(branchBalances.map((b) => [String(b.branchId), b]));
  const ccsByBranch = new Map();
  let companyTransferInTransitTotal = 0;
  for (const s of ccsPrepared) {
    const amt = round2(s.amount || 0);
    companyTransferInTransitTotal = round2(companyTransferInTransitTotal + amt);
    const key = String(s.fromBranchId);
    const prev = ccsByBranch.get(key) || { amount: 0, count: 0 };
    ccsByBranch.set(key, { amount: round2(prev.amount + amt), count: prev.count + 1 });
  }

  let branchesRunningTotal = 0;
  let branchesFrozenTotal = 0;
  const branchBreakdown = branches.map((br) => {
    const bal = balMap.get(String(br._id));
    const runningTotal = bal
      ? bal.runningDenominations?.length
        ? sumDenominations(bal.runningDenominations)
        : round2(bal.runningTotal || 0)
      : 0;
    const frozenTotal = bal
      ? bal.frozenDenominations?.length
        ? sumDenominations(bal.frozenDenominations)
        : round2(bal.frozenTotal || 0)
      : 0;
    branchesRunningTotal = round2(branchesRunningTotal + runningTotal);
    branchesFrozenTotal = round2(branchesFrozenTotal + frozenTotal);
    const pendingToCompany = ccsByBranch.get(String(br._id)) || { amount: 0, count: 0 };
    return {
      branchId: br._id,
      branchName: br.name,
      branchCode: br.branchCode || "",
      status: br.status,
      runningTotal,
      frozenTotal,
      combinedTotal: round2(runningTotal + frozenTotal),
      pendingToCompanyAmount: pendingToCompany.amount,
      pendingToCompanyCount: pendingToCompany.count,
    };
  });

  const bankSlipInTransitTotal = round2(
    bdsPrepared.reduce((sum, s) => {
      const withdrawn = (s.withdrawals || []).reduce((ws, w) => ws + (Number(w.amount) || 0), 0);
      return sum + Math.max(0, round2((Number(s.amount) || 0) - withdrawn));
    }, 0),
  );

  const branchesCombinedTotal = round2(branchesRunningTotal + branchesFrozenTotal);
  const totalInTransit = round2(bankSlipInTransitTotal + companyTransferInTransitTotal);
  const grandTotalCash = round2(companyCashTotal + branchesCombinedTotal + totalInTransit);

  return {
    isInitialized: Boolean(companyCash),
    companyCash: companyCash
      ? {
          ...companyCash.toSafeObject(),
          totalBalance: companyCashTotal,
          denominations: companyCashDenoms,
          lastUpdatedAt: companyCashBal?.lastUpdatedAt || companyCash.updatedAt,
          lastUpdatedBy: companyCashBal?.lastUpdatedBy || null,
          recentLedger: [...(companyCashBal?.cashLedger || [])].reverse().slice(0, 20),
        }
      : null,
    liquiditySummary: {
      companyCashTotal,
      branchesRunningTotal,
      branchesFrozenTotal,
      branchesCombinedTotal,
      bankSlipInTransitTotal,
      bankSlipInTransitCount: bdsPrepared.length,
      companyTransferInTransitTotal,
      companyTransferInTransitCount: ccsPrepared.length,
      totalInTransit,
      grandTotalCash,
    },
    branchBreakdown,
  };
};

const getCompanyCashOverview = async (workspaceId, companyId) => {
  assertSingleCompanyId(companyId);
  return computeCompanyLiquiditySnapshot(workspaceId, companyId);
};

const getCompanyCashTransactions = async (workspaceId, companyId, query = {}) => {
  const effectiveCompanyId = companyId && companyId !== "all" ? companyId : null;
  const { page, limit, ...filters } = query;
  return companyCashTransactionRepository.listTransactions(
    workspaceId,
    effectiveCompanyId,
    filters,
    { page, limit },
  );
};

const getCompanyCashTransactionById = async (transactionId, workspaceId, companyId = null) => {
  const effectiveCompanyId = companyId && companyId !== "all" ? companyId : null;
  const tx = await companyCashTransactionRepository.findById(
    transactionId,
    workspaceId,
    effectiveCompanyId,
  );
  if (!tx) {
    throw new ApiError(404, "Company cash transaction not found.");
  }
  return tx.toSafeObject();
};

export default {
  getCompanyCashLedgerAccount,
  initializeCompanyCash,
  initializeCompanyCashWithOpeningBalance,
  depositToCompanyCash,
  withdrawFromCompanyCash,
  computeCompanyLiquiditySnapshot,
  getCompanyCashOverview,
  getCompanyCashTransactions,
  getCompanyCashTransactionById,
};

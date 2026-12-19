import mongoose from "mongoose";
import ApiError from "../../../../utils/ApiError.js";
import JournalVoucher from "../models/journalVoucher.model.js";
import journalVoucherRepository from "../repositories/journalVoucher.repository.js";
import journalLineRepository from "../repositories/journalLine.repository.js";
import accountBalanceRepository from "../../account-balances/repositories/accountBalance.repository.js";
import financialPeriodRepository from "../../financial-periods/repositories/financialPeriod.repository.js";
import ledgerService from "../../ledger/services/ledger.service.js";
import Ledger from "../../ledger/models/ledger.model.js";
import accountRepository from "../../chart-of-accounts/repositories/account.repository.js";
import { VOUCHER_STATUS } from "../constants/voucherStatus.constant.js";
import { VOUCHER_TYPE } from "../constants/voucherType.constant.js";

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const extractAccountId = (raw) => {
  const id = raw && typeof raw === "object" && raw._id ? raw._id : raw;
  return id ? id.toString() : "";
};

const postJournalVoucher = async (voucherId, companyId, workspaceId, userId, options = {}) => {
  const session = options.session || (await mongoose.startSession());
  const runInOuterSession = !!options.session;

  if (!runInOuterSession) {
    session.startTransaction();
  }

  try {
    const voucher =
      options.preLoadedVoucher ||
      (await journalVoucherRepository.findVoucherByIdCompanyAndWorkspace(
        voucherId,
        companyId,
        workspaceId,
        { session }
      ));

    if (!voucher) {
      throw new ApiError(404, "Journal Voucher not found");
    }

    if (voucher.status === VOUCHER_STATUS.POSTED) {
      throw new ApiError(400, "Journal Voucher is already posted");
    }

    if (voucher.status === VOUCHER_STATUS.CANCELLED) {
      throw new ApiError(400, "Cancelled Journal Vouchers cannot be posted");
    }

    if (voucher.status === VOUCHER_STATUS.REVERSED) {
      throw new ApiError(400, "Reversed Journal Vouchers cannot be re-posted");
    }

    const lines =
      options.preLoadedLines ||
      (await journalLineRepository.findLinesByVoucherId(voucherId, { session }));
    if (!lines || lines.length < 2) {
      throw new ApiError(400, "Voucher has insufficient lines to post");
    }

    const postingDate = voucher.voucherDate ? new Date(voucher.voucherDate) : new Date();

    // Enforce period lock check even when treasury/module callers bypass journalValidationService
    if (!options.skipPeriodCheck) {
      await financialPeriodRepository.assertPeriodOpen(companyId, workspaceId, postingDate, {
        session,
      });
    }

    // Validate debit === credit, finite non-negative amounts, and single-sided lines
    let totalDebit = 0;
    let totalCredit = 0;
    for (let i = 0; i < lines.length; i++) {
      const debit = round2(lines[i].debit);
      const credit = round2(lines[i].credit);
      if (!Number.isFinite(debit) || !Number.isFinite(credit) || debit < 0 || credit < 0) {
        throw new ApiError(400, `Line ${i + 1}: Invalid debit/credit amount`);
      }
      if (debit > 0 && credit > 0) {
        throw new ApiError(400, `Line ${i + 1}: A line cannot have both debit and credit`);
      }
      if (debit === 0 && credit === 0) {
        throw new ApiError(400, `Line ${i + 1}: A line must have either a debit or credit`);
      }
      if (!extractAccountId(lines[i].accountId)) {
        throw new ApiError(400, `Line ${i + 1}: Missing accountId`);
      }
      totalDebit = round2(totalDebit + debit);
      totalCredit = round2(totalCredit + credit);
    }

    if (totalDebit <= 0 || Math.abs(totalDebit - totalCredit) > 0.01) {
      throw new ApiError(
        400,
        `Journal Voucher is unbalanced (Debit: ${totalDebit}, Credit: ${totalCredit})`
      );
    }

    // Atomically claim DRAFT / PENDING_APPROVAL / APPROVED -> POSTED to prevent concurrent double-post
    const claimedVoucher = await JournalVoucher.findOneAndUpdate(
      {
        _id: voucher._id,
        companyId,
        workspaceId,
        status: {
          $in: [
            VOUCHER_STATUS.DRAFT,
            VOUCHER_STATUS.PENDING_APPROVAL,
            VOUCHER_STATUS.APPROVED,
          ],
        },
      },
      {
        $set: {
          status: VOUCHER_STATUS.POSTED,
          postedAt: new Date(),
          postedBy: userId,
        },
      },
      { session, new: true }
    );

    if (!claimedVoucher) {
      throw new ApiError(
        409,
        "Journal Voucher could not be posted (already posted, cancelled, or reversed)"
      );
    }

    const accountIds = [...new Set(lines.map((l) => extractAccountId(l.accountId)))];

    // Fetch last ledger entries and account docs sequentially on session (Mongoose 9 rule)
    const lastEntries = await Ledger.aggregate([
      {
        $match: {
          accountId: { $in: accountIds.map((id) => new mongoose.Types.ObjectId(id)) },
          companyId: new mongoose.Types.ObjectId(companyId),
          workspaceId: new mongoose.Types.ObjectId(workspaceId),
        },
      },
      { $sort: { createdAt: -1, _id: -1 } },
      {
        $group: {
          _id: "$accountId",
          lastEntry: { $first: "$$ROOT" },
        },
      },
    ]).session(session);

    const accounts = await accountRepository.getAccountsByIds(
      accountIds,
      companyId,
      workspaceId,
      { session }
    );

    const lastLedgerMap = {};
    lastEntries.forEach((g) => {
      lastLedgerMap[g._id.toString()] = g.lastEntry;
    });

    const accountMap = {};
    if (accounts) {
      accounts.forEach((a) => {
        accountMap[a._id.toString()] = a;
      });
    }

    // Fail explicitly if any referenced account is missing or inactive
    for (let i = 0; i < accountIds.length; i++) {
      const account = accountMap[accountIds[i]];
      if (!account) {
        throw new ApiError(404, `Account (${accountIds[i]}) not found under this company`);
      }
      if (account.status && account.status !== "active") {
        throw new ApiError(400, `Account '${account.accountName}' is inactive`);
      }
    }

    // Aggregate per-account balance deltas in a Map so duplicate lines result in a single atomic update
    const deltaMap = new Map();
    const ledgerInserts = [];
    const isOB =
      claimedVoucher.voucherType === VOUCHER_TYPE.OPENING_BALANCE ||
      (claimedVoucher.voucherNumber && claimedVoucher.voucherNumber.startsWith("OB-"));

    for (const line of lines) {
      const debitChange = round2(line.debit);
      const creditChange = round2(line.credit);
      const accIdStr = extractAccountId(line.accountId);
      const accountIdValue = new mongoose.Types.ObjectId(accIdStr);

      const prevDelta = deltaMap.get(accIdStr) || { debit: 0, credit: 0 };
      deltaMap.set(accIdStr, {
        debit: round2(prevDelta.debit + debitChange),
        credit: round2(prevDelta.credit + creditChange),
      });

      const account = accountMap[accIdStr];
      const isAssetOrExpense = ["ASSET", "EXPENSE"].includes(account.accountNature);

      let lastBalance = 0;
      const lastEntry = lastLedgerMap[accIdStr];
      if (lastEntry) {
        lastBalance = round2(lastEntry.runningBalance || 0);
      } else if (!isOB) {
        const opBal = round2(account.openingBalance || 0);
        if (isAssetOrExpense) {
          lastBalance = account.openingBalanceType === "dr" ? opBal : -opBal;
        } else {
          lastBalance = account.openingBalanceType === "cr" ? opBal : -opBal;
        }
      }

      const runningBalance = round2(
        isAssetOrExpense
          ? lastBalance + debitChange - creditChange
          : lastBalance + creditChange - debitChange
      );

      ledgerInserts.push({
        workspaceId,
        companyId,
        accountId: accountIdValue,
        voucherId: claimedVoucher._id,
        voucherNumber: claimedVoucher.voucherNumber,
        voucherDate: postingDate,
        debit: debitChange,
        credit: creditChange,
        runningBalance,
        narration: line.narration || claimedVoucher.narration || "Journal entry posting",
      });

      lastLedgerMap[accIdStr] = { runningBalance };
    }

    // Apply atomic aggregation-pipeline AccountBalance updates sequentially per unique account
    for (const [accIdStr, delta] of deltaMap.entries()) {
      await accountBalanceRepository.accumulateBalance(
        accIdStr,
        companyId,
        workspaceId,
        delta.debit,
        delta.credit,
        postingDate,
        { session }
      );
    }

    if (ledgerInserts.length > 0) {
      await Ledger.insertMany(ledgerInserts, { session });
    }

    if (!runInOuterSession) {
      await session.commitTransaction();
    }

    return claimedVoucher.toSafeObject();
  } catch (error) {
    if (!runInOuterSession && (typeof session.inTransaction === "function" ? session.inTransaction() : true)) {
      await session.abortTransaction();
    }
    throw error;
  } finally {
    if (!runInOuterSession) {
      session.endSession();
    }
  }
};

const reverseJournalVoucherBalances = async (voucher, lines, companyId, workspaceId, options = {}) => {
  const session = options.session;

  // 1. Delete associated ledger entries (legacy hard-delete path when requested directly)
  await ledgerService.deleteLedgerEntriesByVoucherId(session, voucher._id);

  // 2. Deduplicate deltas per accountId so recalculateLedger runs once per account
  const deltaMap = new Map();
  for (const line of lines) {
    const accIdStr = extractAccountId(line.accountId);
    if (!accIdStr) continue;
    const prev = deltaMap.get(accIdStr) || { debit: 0, credit: 0 };
    deltaMap.set(accIdStr, {
      debit: round2(prev.debit - (Number(line.debit) || 0)),
      credit: round2(prev.credit - (Number(line.credit) || 0)),
    });
  }

  for (const [accIdStr, delta] of deltaMap.entries()) {
    await accountBalanceRepository.accumulateBalance(
      accIdStr,
      companyId,
      workspaceId,
      delta.debit,
      delta.credit,
      null, // Never regress lastTransactionAt to cancelled voucher's date
      { session }
    );

    await ledgerService.recalculateLedger(accIdStr, companyId, workspaceId, {
      session,
    });
  }
};

export default {
  postJournalVoucher,
  reverseJournalVoucherBalances,
};

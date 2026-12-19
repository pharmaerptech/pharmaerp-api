import ApiError from "../../../../utils/ApiError.js";
import accountRepository from "../../chart-of-accounts/repositories/account.repository.js";
import financialPeriodRepository from "../../financial-periods/repositories/financialPeriod.repository.js";
import { calculateJournalTotals } from "../helpers/calculateJournalTotals.js";
import { validateDebitCreditBalance } from "../helpers/validateDebitCreditBalance.js";

const extractAccountId = (raw) => {
  const id = raw && typeof raw === "object" && raw._id ? raw._id : raw;
  return id ? id.toString() : "";
};

const validateJournalLines = async (
  companyId,
  workspaceId,
  lines = [],
  voucherDate = new Date(),
  options = {}
) => {
  // Enforce OPEN YEAR period and no overlapping CLOSED/LOCKED MONTH/QUARTER/ADJUSTMENT period
  await financialPeriodRepository.assertPeriodOpen(
    companyId,
    workspaceId,
    voucherDate,
    options
  );

  if (!Array.isArray(lines) || lines.length < 2) {
    throw new ApiError(400, "A journal voucher must have at least 2 lines");
  }

  let hasDebit = false;
  let hasCredit = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] || {};
    const debitRaw = line.debit === undefined || line.debit === null || line.debit === "" ? 0 : Number(line.debit);
    const creditRaw = line.credit === undefined || line.credit === null || line.credit === "" ? 0 : Number(line.credit);

    if (!Number.isFinite(debitRaw) || !Number.isFinite(creditRaw)) {
      throw new ApiError(
        400,
        `Line ${i + 1}: Debit and credit amounts must be finite numbers`
      );
    }

    if (debitRaw < 0 || creditRaw < 0) {
      throw new ApiError(
        400,
        `Line ${i + 1}: Debit and credit amounts cannot be negative`
      );
    }

    if (debitRaw > 0 && creditRaw > 0) {
      throw new ApiError(
        400,
        `Line ${i + 1}: A line cannot have both debit and credit amounts`
      );
    }

    if (debitRaw === 0 && creditRaw === 0) {
      throw new ApiError(
        400,
        `Line ${i + 1}: A line must have either a debit or credit amount`
      );
    }

    const accountIdStr = extractAccountId(line.accountId);
    if (!accountIdStr) {
      throw new ApiError(400, `Line ${i + 1}: Account ID is required`);
    }

    if (debitRaw > 0) hasDebit = true;
    if (creditRaw > 0) hasCredit = true;
  }

  const { totalDebit, totalCredit } = calculateJournalTotals(lines);
  validateDebitCreditBalance(totalDebit, totalCredit);

  const accountIds = [...new Set(lines.map((l) => extractAccountId(l.accountId)))];
  const accounts = await accountRepository.getAccountsByIds(
    accountIds,
    companyId,
    workspaceId,
    options
  );
  const accountMap = {};
  if (accounts) {
    accounts.forEach((a) => {
      accountMap[a._id.toString()] = a;
    });
  }

  for (let i = 0; i < lines.length; i++) {
    const accountIdStr = extractAccountId(lines[i].accountId);
    const account = accountMap[accountIdStr];

    if (!account) {
      throw new ApiError(
        404,
        `Line ${i + 1}: Account not found under this company`
      );
    }

    if (account.status !== "active") {
      throw new ApiError(
        400,
        `Line ${i + 1}: Account '${account.accountName}' is inactive`
      );
    }
  }

  if (!hasDebit || !hasCredit) {
    throw new ApiError(
      400,
      "Voucher must contain at least one debit and one credit line"
    );
  }

  return true;
};

export default {
  validateJournalLines,
};

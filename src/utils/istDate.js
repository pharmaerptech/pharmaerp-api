/**
 * Canonical Indian Standard Time (IST, Asia/Kolkata, UTC+05:30) Utilities
 *
 * Uses explicit UTC+05:30 offset math so behavior is 100% deterministic
 * across Windows, Linux, Docker, and UTC cloud servers regardless of OS TZ.
 */

export const IST_TIMEZONE = "Asia/Kolkata";
export const IST_OFFSET_MINUTES = 330;
export const IST_OFFSET_MS = IST_OFFSET_MINUTES * 60 * 1000;

const DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const MIDNIGHT_UTC_ISO_REGEX = /^(\d{4})-(\d{2})-(\d{2})T00:00:00(?:\.000)?Z?$/;

/**
 * Parses a date input into a valid Date instant, treating date-only strings
 * ("YYYY-MM-DD") as 00:00:00.000+05:30 (midnight IST) rather than UTC midnight.
 *
 * @param {Date|string|number} [dateInput]
 * @returns {Date}
 */
export const toValidISTInstant = (dateInput) => {
  if (dateInput === undefined || dateInput === null || dateInput === "") {
    return new Date();
  }
  if (dateInput instanceof Date) {
    return Number.isNaN(dateInput.getTime()) ? new Date() : dateInput;
  }
  if (typeof dateInput === "string") {
    const trimmed = dateInput.trim();
    const dateOnlyMatch = trimmed.match(DATE_ONLY_REGEX);
    if (dateOnlyMatch) {
      return new Date(`${dateOnlyMatch[1]}-${dateOnlyMatch[2]}-${dateOnlyMatch[3]}T00:00:00.000+05:30`);
    }
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  }
  const parsed = new Date(dateInput);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
};

/**
 * Returns calendar & clock components in IST for any instant or YYYY-MM-DD string.
 *
 * @param {Date|string|number} [dateInput]
 */
export const getISTParts = (dateInput = new Date()) => {
  if (typeof dateInput === "string") {
    const dateOnlyMatch = dateInput.trim().match(DATE_ONLY_REGEX);
    if (dateOnlyMatch) {
      return {
        year: Number(dateOnlyMatch[1]),
        month: Number(dateOnlyMatch[2]),
        day: Number(dateOnlyMatch[3]),
        hour: 0,
        minute: 0,
        second: 0,
        millisecond: 0,
      };
    }
  }

  const instant = toValidISTInstant(dateInput);
  const shifted = new Date(instant.getTime() + IST_OFFSET_MS);

  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1, // 1..12
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    millisecond: shifted.getUTCMilliseconds(),
  };
};

/**
 * Formats any date input as YYYY-MM-DD in IST.
 *
 * @param {Date|string|number} [dateInput]
 * @returns {string}
 */
export const getISTDateString = (dateInput = new Date()) => {
  if (dateInput === null || dateInput === undefined || dateInput === "") {
    return "";
  }
  if (typeof dateInput === "string") {
    const dateOnlyMatch = dateInput.trim().match(DATE_ONLY_REGEX);
    if (dateOnlyMatch) {
      return `${dateOnlyMatch[1]}-${dateOnlyMatch[2]}-${dateOnlyMatch[3]}`;
    }
  }
  const { year, month, day } = getISTParts(dateInput);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
};

/**
 * Returns today's current YYYY-MM-DD string in IST.
 *
 * @returns {string}
 */
export const getTodayISTString = () => getISTDateString(new Date());

/**
 * Returns start/end UTC Date instants and MongoDB filter covering the full IST
 * calendar day (00:00:00.000 IST to 23:59:59.999 IST) for the given date.
 *
 * @param {Date|string|number} [dateInput]
 */
export const getISTDayBounds = (dateInput = new Date()) => {
  const { year, month, day } = getISTParts(dateInput || new Date());
  const startOfDay = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0) - IST_OFFSET_MS);
  const endOfDay = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999) - IST_OFFSET_MS);
  const dateStr = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

  return {
    year,
    month,
    day,
    dateStr,
    canonicalDate: new Date(startOfDay.getTime()),
    startOfDay,
    endOfDay,
    dateFilter: { $gte: startOfDay, $lte: endOfDay },
  };
};

/**
 * Resolves start and end Date boundaries in IST.
 * - Date-only strings ("YYYY-MM-DD") expand to 00:00:00.000 IST .. 23:59:59.999 IST.
 * - Full ISO strings with "T" preserve their exact instant (no OS-local setHours drift).
 *
 * @param {Date|string} [startDate]
 * @param {Date|string} [endDate]
 */
export const getISTRange = (startDate, endDate) => {
  let start;
  let end;

  if (startDate) {
    const raw = String(startDate).trim();
    if (typeof startDate === "string" && DATE_ONLY_REGEX.test(raw)) {
      start = getISTDayBounds(raw).startOfDay;
    } else if (startDate instanceof Date) {
      start = startDate;
    } else {
      const parsed = new Date(raw);
      start = Number.isNaN(parsed.getTime()) ? getISTDayBounds().startOfDay : parsed;
    }
  } else {
    start = getISTDayBounds().startOfDay;
  }

  if (endDate) {
    const raw = String(endDate).trim();
    if (typeof endDate === "string" && DATE_ONLY_REGEX.test(raw)) {
      end = getISTDayBounds(raw).endOfDay;
    } else if (endDate instanceof Date) {
      end = endDate;
    } else {
      const parsed = new Date(raw);
      end = Number.isNaN(parsed.getTime()) ? getISTDayBounds(start).endOfDay : parsed;
    }
  } else {
    end = getISTDayBounds(start).endOfDay;
  }

  return { start, end };
};

/**
 * Computes the 4-digit Indian Financial Year code (e.g. "2627" for Apr 2026 - Mar 2027)
 * based on the IST calendar month and year.
 *
 * @param {Date|string|number} [dateInput]
 * @returns {string}
 */
export const getISTFinancialYearCode = (dateInput = new Date()) => {
  const { year, month } = getISTParts(dateInput);
  // month is 1-indexed (4 = April)
  const startYear = month >= 4 ? year : year - 1;
  const endYear = startYear + 1;
  return `${String(startYear).slice(-2)}${String(endYear).slice(-2)}`;
};

/**
 * Returns the start and end Date boundaries (00:00:00.000 IST .. 23:59:59.999 IST)
 * for the IST month containing dateInput.
 *
 * @param {Date|string|number} [dateInput]
 */
export const getISTMonthBounds = (dateInput = new Date()) => {
  const { year, month } = getISTParts(dateInput);
  const startOfMonth = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0) - IST_OFFSET_MS);
  const endOfMonth = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999) - IST_OFFSET_MS);
  return { year, month, startOfMonth, endOfMonth };
};

/**
 * Returns true if two date inputs fall on the same IST calendar date.
 */
export const isSameISTDay = (dateA, dateB) => {
  if (!dateA || !dateB) return false;
  return getISTDateString(dateA) === getISTDateString(dateB);
};

/**
 * Returns true if dateInput falls on today's IST calendar date.
 */
export const isTodayIST = (dateInput) => {
  if (!dateInput) return false;
  return getISTDateString(dateInput) === getTodayISTString();
};

/**
 * Resolves a transaction timestamp in IST.
 * Prevents "YYYY-MM-DD" or "YYYY-MM-DDT00:00:00.000Z" from landing at 05:30 AM IST.
 */
export const resolveISTTransactionTimestamp = (dateInput) => {
  if (!dateInput) return new Date();

  if (dateInput instanceof Date && !Number.isNaN(dateInput.getTime())) {
    const isUtcMidnight =
      dateInput.getUTCHours() === 0 &&
      dateInput.getUTCMinutes() === 0 &&
      dateInput.getUTCSeconds() === 0 &&
      dateInput.getUTCMilliseconds() === 0;

    if (isUtcMidnight) {
      const dateStr = getISTDateString(dateInput);
      const todayIST = getTodayISTString();
      if (dateStr === todayIST) return new Date();

      const { hour, minute, second, millisecond } = getISTParts(new Date());
      return new Date(
        `${dateStr}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.${String(millisecond).padStart(3, "0")}+05:30`
      );
    }
    return dateInput;
  }

  if (typeof dateInput === "string") {
    const trimmed = dateInput.trim();
    if (DATE_ONLY_REGEX.test(trimmed) || MIDNIGHT_UTC_ISO_REGEX.test(trimmed)) {
      const cleanDate = trimmed.split("T")[0];
      const todayIST = getTodayISTString();
      if (cleanDate === todayIST) return new Date();

      const { hour, minute, second, millisecond } = getISTParts(new Date());
      return new Date(
        `${cleanDate}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.${String(millisecond).padStart(3, "0")}+05:30`
      );
    }
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }

  return new Date();
};

/**
 * Formats a date using en-IN locale explicitly in Asia/Kolkata.
 */
export const formatISTDisplayDate = (dateInput, options = {}) => {
  if (!dateInput) return "";
  const instant = toValidISTInstant(dateInput);
  return instant.toLocaleDateString("en-IN", {
    timeZone: IST_TIMEZONE,
    day: "2-digit",
    month: "short",
    year: "numeric",
    ...options,
  });
};

/**
 * Milliseconds remaining until the next 00:00:00.000 IST midnight boundary.
 */
export const getMsUntilNextISTMidnight = (now = new Date()) => {
  const { endOfDay } = getISTDayBounds(now);
  return Math.max(0, endOfDay.getTime() + 1 - now.getTime());
};

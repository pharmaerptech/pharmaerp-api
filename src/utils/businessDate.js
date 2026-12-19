/**
 * Business Date Utilities for Pharmacy ERP
 *
 * Delegates directly to canonical IST (Asia/Kolkata, UTC+05:30) helpers in istDate.js
 * so that business calendar dates and real IST dates are always identical.
 */

import {
  getISTDayBounds,
  getISTDateString,
  resolveISTTransactionTimestamp,
} from "./istDate.js";

export const getBusinessDateRange = (dateInput) => getISTDayBounds(dateInput);

export const formatBusinessDate = (date) => getISTDateString(date);

export const parseISTTransactionDate = (dateInput) => resolveISTTransactionTimestamp(dateInput);

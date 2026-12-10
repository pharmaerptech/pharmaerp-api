export const CUSTOMER_STATUS = {
  ACTIVE: "active",
  INACTIVE: "inactive",
  BLOCKED: "blocked",
};

export const CUSTOMER_TYPE = {
  B2C: "B2C",
  B2B: "B2B",
};

export const CUSTOMER_CATEGORY = {
  RETAIL: "retail",
  WHOLESALE: "wholesale",
  HOSPITAL: "hospital",
  CLINIC: "clinic",
  CORPORATE: "corporate",
  WALK_IN: "walk_in",
  OTHER: "other",
};

export const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

export const isValidGstNumber = (val) =>
  Boolean(val && GSTIN_REGEX.test(String(val).trim().toUpperCase()));

export const WALK_IN_CUSTOMER_DEFAULTS = {
  name: "Walk-in Customer",
  customerCode: "WALK-IN",
  customerType: "B2C",
  customerCategory: "walk_in",
  isWalkIn: true,
  isSystemCustomer: true,
  creditLimit: 0,
  creditDays: 0,
  openingBalance: 0,
  advanceBalance: 0,
  creditOutstanding: 0,
  creditNoteBalance: 0,
};

export const CUSTOMER_OPENING_BALANCE_TYPE = {
  DR: "dr",
  CR: "cr",
};

export const CUSTOMER_CODE_PREFIX = "CUS";

export const CUSTOMER_TRANSACTION_TYPE = {
  ADVANCE_RECEIVED: "ADVANCE_RECEIVED",
  ADVANCE_SETTLED: "ADVANCE_SETTLED",
  CREDIT_SETTLED: "CREDIT_SETTLED",
};

export const CREDIT_STATUS = {
  NA: "NA",
  PENDING: "PENDING",
  PARTIAL: "PARTIAL",
  SETTLED: "SETTLED",
  CANCELLED: "CANCELLED",
};

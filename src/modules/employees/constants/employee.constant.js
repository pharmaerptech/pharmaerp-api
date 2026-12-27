export const EMPLOYEE_STATUS = {
  ACTIVE: "active",
  INACTIVE: "inactive",
};

export const EMPLOYMENT_TYPE = {
  FULL_TIME: "full_time",
  PART_TIME: "part_time",
  CONTRACT: "contract",
  DAILY_WAGE: "daily_wage",
};

export const EMPLOYEE_DESIGNATION = {
  PHARMACIST: "pharmacist",
  ASSISTANT_PHARMACIST: "assistant_pharmacist",
  CASHIER: "cashier",
  SALESMAN: "salesman",
  STORE_MANAGER: "store_manager",
  DELIVERY_RIDER: "delivery_rider",
  HELPER: "helper",
  CLEANER: "cleaner",
  SECURITY: "security",
  ACCOUNTANT: "accountant",
  OTHER: "other",
};

export const SALARY_CYCLE = {
  MONTHLY: "MONTHLY",
  WEEKLY: "WEEKLY",
  DAILY: "DAILY",
};

export const SALARY_PAYMENT_PREFERENCE = {
  CASH: "CASH",
  BANK_TRANSFER: "BANK_TRANSFER",
  UPI: "UPI",
  CHEQUE: "CHEQUE",
  SPLIT: "SPLIT",
};

export const EMPLOYEE_CODE_PREFIX = "EMP";

export const ROLE_TO_SUGGESTED_DESIGNATION = {
  admin: EMPLOYEE_DESIGNATION.STORE_MANAGER,
  manager: EMPLOYEE_DESIGNATION.STORE_MANAGER,
  pharmacist: EMPLOYEE_DESIGNATION.PHARMACIST,
  cashier: EMPLOYEE_DESIGNATION.CASHIER,
  accountant: EMPLOYEE_DESIGNATION.ACCOUNTANT,
  delivery: EMPLOYEE_DESIGNATION.DELIVERY_RIDER,
  staff: EMPLOYEE_DESIGNATION.SALESMAN,
};

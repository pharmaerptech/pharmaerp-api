export const DEFAULT_GROUPS = [
  {
    groupCode: "BANK_ACCOUNTS",
    groupName: "Bank Accounts",
    nature: "ASSET",
  },
  {
    groupCode: "SUNDRY_DEBTORS",
    groupName: "Sundry Debtors",
    nature: "ASSET",
  },
  {
    groupCode: "SUNDRY_DEBTORS_B2C",
    groupName: "Sundry Debtors - B2C",
    nature: "ASSET",
    parentGroupCode: "SUNDRY_DEBTORS",
  },
  {
    groupCode: "SUNDRY_DEBTORS_B2B",
    groupName: "Sundry Debtors - B2B",
    nature: "ASSET",
    parentGroupCode: "SUNDRY_DEBTORS",
  },
  { groupCode: "CURRENT_ASSETS", groupName: "Current Assets", nature: "ASSET" },
  { groupCode: "FIXED_ASSETS", groupName: "Fixed Assets", nature: "ASSET" },
  {
    groupCode: "CURRENT_LIABILITIES",
    groupName: "Current Liabilities",
    nature: "LIABILITY",
  },
  {
    groupCode: "EMPLOYEE_LEDGERS",
    groupName: "Employee Ledgers",
    nature: "LIABILITY",
    parentGroupCode: "CURRENT_LIABILITIES",
  },
  { groupCode: "EQUITY_GROUP", groupName: "Equity", nature: "EQUITY" },
  {
    groupCode: "OPERATING_REVENUE",
    groupName: "Operating Revenue",
    nature: "INCOME",
  },
  {
    groupCode: "NON_OPERATING_INCOME",
    groupName: "Non-Operating Income",
    nature: "INCOME",
  },
  {
    groupCode: "COGS_GROUP",
    groupName: "Cost of Goods Sold",
    nature: "EXPENSE",
  },
  {
    groupCode: "OPERATING_EXPENSES",
    groupName: "Operating Expenses",
    nature: "EXPENSE",
  },
];

export const DEFAULT_ACCOUNTS = [
  // Current Assets
  {
    accountCode: "ACCOUNTS-RECEIVABLE",
    accountName: "Accounts Receivable (Debtors)",
    groupCode: "CURRENT_ASSETS",
    category: "CUSTOMER",
    openingBalanceType: "dr",
  },
  {
    accountCode: "INVENTORY-STOCK",
    accountName: "Medicine Stock",
    groupCode: "CURRENT_ASSETS",
    category: "INVENTORY",
    openingBalanceType: "dr",
  },
  {
    accountCode: "PREPAID-EXPENSES",
    accountName: "Prepaid Expenses",
    groupCode: "CURRENT_ASSETS",
    category: "EXPENSE",
    openingBalanceType: "dr",
  },

  // Fixed Assets
  {
    accountCode: "SHOP-FITTINGS",
    accountName: "Shop Fittings & Equipment",
    groupCode: "FIXED_ASSETS",
    category: "FIXED_ASSET",
    openingBalanceType: "dr",
  },
  {
    accountCode: "POS-HARDWARE",
    accountName: "Computers & POS Hardware",
    groupCode: "FIXED_ASSETS",
    category: "FIXED_ASSET",
    openingBalanceType: "dr",
  },

  // Current Liabilities
  {
    accountCode: "ACCOUNTS-PAYABLE",
    accountName: "Accounts Payable (Creditors)",
    groupCode: "CURRENT_LIABILITIES",
    category: "SUPPLIER",
    openingBalanceType: "cr",
  },
  {
    accountCode: "TAX-PAYABLE",
    accountName: "Sales Tax / GST Payable",
    groupCode: "CURRENT_LIABILITIES",
    category: "GST",
    openingBalanceType: "cr",
  },
  {
    accountCode: "SALARY-PAYABLE",
    accountName: "Salary Payable",
    groupCode: "CURRENT_LIABILITIES",
    category: "LIABILITY",
    openingBalanceType: "cr",
  },

  // Equity
  {
    accountCode: "SHARE-CAPITAL",
    accountName: "Share Capital",
    groupCode: "EQUITY_GROUP",
    category: "EQUITY",
    openingBalanceType: "cr",
  },
  {
    accountCode: "RETAINED-EARNINGS",
    accountName: "Retained Earnings",
    groupCode: "EQUITY_GROUP",
    category: "EQUITY",
    openingBalanceType: "cr",
  },
  {
    accountCode: "OB-EQUITY",
    accountName: "Opening Balance Equity",
    groupCode: "EQUITY_GROUP",
    category: "EQUITY",
    openingBalanceType: "cr",
  },

  // Revenue
  {
    accountCode: "SALES-REVENUE",
    accountName: "Sales Revenue",
    groupCode: "OPERATING_REVENUE",
    category: "SALES",
    openingBalanceType: "cr",
  },
  {
    accountCode: "SALES-RETURNS",
    accountName: "Sales Returns",
    groupCode: "OPERATING_REVENUE",
    category: "SALES",
    openingBalanceType: "dr",
  },
  {
    accountCode: "SALES-DISCOUNT",
    accountName: "Sales Discount",
    groupCode: "OPERATING_REVENUE",
    category: "SALES",
    openingBalanceType: "dr",
  },
  {
    accountCode: "INTEREST-INCOME",
    accountName: "Interest Income",
    groupCode: "NON_OPERATING_INCOME",
    category: "INCOME",
    openingBalanceType: "cr",
  },

  // Cost of Goods Sold
  {
    accountCode: "COGS",
    accountName: "Cost of Goods Sold",
    groupCode: "COGS_GROUP",
    category: "PURCHASE",
    openingBalanceType: "dr",
  },
  {
    accountCode: "PURCHASE-DISCOUNT",
    accountName: "Purchase Discount",
    groupCode: "COGS_GROUP",
    category: "PURCHASE",
    openingBalanceType: "cr",
  },

  // Operating Expenses
  {
    accountCode: "RENT-EXPENSE",
    accountName: "Rent Expense",
    groupCode: "OPERATING_EXPENSES",
    category: "EXPENSE",
    openingBalanceType: "dr",
  },
  {
    accountCode: "UTILITY-EXPENSE",
    accountName: "Electricity & Utilities",
    groupCode: "OPERATING_EXPENSES",
    category: "EXPENSE",
    openingBalanceType: "dr",
  },
  {
    accountCode: "SALARY-EXPENSE",
    accountName: "Salaries & Wages",
    groupCode: "OPERATING_EXPENSES",
    category: "EXPENSE",
    openingBalanceType: "dr",
  },
  {
    accountCode: "BANK-CHARGES",
    accountName: "Bank Charges",
    groupCode: "OPERATING_EXPENSES",
    category: "EXPENSE",
    openingBalanceType: "dr",
  },
  {
    accountCode: "EXPIRED-STOCK-LOSS",
    accountName: "Expired & Damaged Stock Write-off",
    groupCode: "OPERATING_EXPENSES",
    category: "EXPENSE",
    openingBalanceType: "dr",
  },
];

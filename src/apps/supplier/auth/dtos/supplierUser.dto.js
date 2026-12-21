export const toSupplierUserDto = (user) => {
  if (!user) return null;
  return {
    id: String(user._id),
    username: user.username,
    businessName: user.businessName,
    contactPerson: user.contactPerson || null,
    email: user.email || null,
    mobile: user.mobile || null,
    gstNumber: user.gstNumber || null,
    drugLicenseNumber: user.drugLicenseNumber || null,
    mustChangePassword: Boolean(user.mustChangePassword),
    status: user.status,
    isUsingPharmaErp: Boolean(user.isUsingPharmaErp),
    lastLoginAt: user.lastLoginAt || null,
  };
};

export const toSupplierConnectionDto = (conn) => {
  if (!conn) return null;
  const company = conn.buyerCompanyId;
  return {
    id: String(conn._id),
    supplierUserId: String(conn.supplierUserId),
    supplierId: String(conn.supplierId?._id || conn.supplierId),
    buyerWorkspaceId: String(conn.buyerWorkspaceId),
    buyerCompanyId: String(company?._id || company),
    buyerName: company?.name || company?.legalName || null,
    buyerCode: company?.code || null,
    status: conn.status,
    note: conn.note || "",
    aliasName: conn.aliasName || "",
    contactPerson: conn.contactPerson || "",
    contactPhone: conn.contactPhone || "",
    creditLimit: Number(conn.creditLimit) || 0,
    creditDays: Number(conn.creditDays ?? 30),
    defaultDiscountPct: Number(conn.defaultDiscountPct) || 0,
    respondedAt: conn.respondedAt || null,
    createdAt: conn.createdAt || null,
  };
};


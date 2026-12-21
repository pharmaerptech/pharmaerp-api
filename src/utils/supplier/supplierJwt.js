import jwt from "jsonwebtoken";
import env from "../../config/env.js";

export const SUPPLIER_APP_SCOPE = "supplier";

export const generateSupplierAccessToken = (payload = {}) => {
  return jwt.sign(
    {
      ...payload,
      appScope: SUPPLIER_APP_SCOPE,
    },
    env.SUPPLIER_JWT_SECRET,
    {
      expiresIn: env.SUPPLIER_JWT_EXPIRES_IN,
      audience: SUPPLIER_APP_SCOPE,
    },
  );
};

export const verifySupplierAccessToken = (token) => {
  const decoded = jwt.verify(token, env.SUPPLIER_JWT_SECRET, {
    audience: SUPPLIER_APP_SCOPE,
  });

  if (decoded?.appScope !== SUPPLIER_APP_SCOPE) {
    throw new Error("Invalid token scope");
  }

  return decoded;
};

export const buildSupplierAuthPayload = ({ supplierUserId, username } = {}) => ({
  supplierUserId: String(supplierUserId),
  username,
  appScope: SUPPLIER_APP_SCOPE,
});

export default {
  SUPPLIER_APP_SCOPE,
  generateSupplierAccessToken,
  verifySupplierAccessToken,
  buildSupplierAuthPayload,
};


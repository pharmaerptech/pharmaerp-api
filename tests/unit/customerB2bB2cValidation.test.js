import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";
import Customer from "../../src/modules/parties/customers/models/customer.model.js";
import Ledger from "../../src/modules/finance/ledger/models/ledger.model.js";
import customerRepository from "../../src/modules/parties/customers/repositories/customer.repository.js";
import {
  CUSTOMER_TYPE,
  CUSTOMER_CATEGORY,
  WALK_IN_CUSTOMER_DEFAULTS,
  isValidGstNumber,
} from "../../src/modules/parties/customers/constants/customer.constant.js";
import {
  createCustomerSchema,
  updateCustomerSchema,
  getCustomersQuerySchema,
} from "../../src/modules/parties/customers/validations/customer.validation.js";

describe("Customer Type (B2C/B2B), Category & Mandatory GST Validation", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("should export strictly B2C and B2B in CUSTOMER_TYPE and detailed sub-types in CUSTOMER_CATEGORY", () => {
    expect(Object.keys(CUSTOMER_TYPE).sort()).toEqual(["B2B", "B2C"]);
    expect(Object.values(CUSTOMER_TYPE).sort()).toEqual(["B2B", "B2C"]);
    expect(Object.values(CUSTOMER_CATEGORY)).toEqual(
      expect.arrayContaining([
        "retail",
        "wholesale",
        "hospital",
        "clinic",
        "corporate",
        "walk_in",
        "other",
      ])
    );
    expect(WALK_IN_CUSTOMER_DEFAULTS.customerType).toBe("B2C");
    expect(WALK_IN_CUSTOMER_DEFAULTS.customerCategory).toBe("walk_in");
  });

  it("should validate 15-character GSTIN format accurately", () => {
    expect(isValidGstNumber("27ABCDE1234F1Z5")).toBe(true);
    expect(isValidGstNumber(" 27abcde1234f1z5 ")).toBe(true);
    expect(isValidGstNumber("")).toBe(false);
    expect(isValidGstNumber(null)).toBe(false);
    expect(isValidGstNumber("27ABCDE1234")).toBe(false);
  });

  it("createCustomerSchema should accept B2C without GSTIN and default type/category", () => {
    const { error, value } = createCustomerSchema.validate({
      name: "Aditi Sharma",
      mobile: "9876543210",
    });
    expect(error).toBeUndefined();
    expect(value.customerType).toBe("B2C");
    expect(value.customerCategory).toBe("retail");

    const explicitB2c = createCustomerSchema.validate({
      name: "City Clinic",
      customerType: "B2C",
      customerCategory: "clinic",
    });
    expect(explicitB2c.error).toBeUndefined();
    expect(explicitB2c.value.customerCategory).toBe("clinic");
  });

  it("createCustomerSchema should reject legacy customerType values like 'retail' or 'wholesale'", () => {
    const legacyRetail = createCustomerSchema.validate({
      name: "Old Style Customer",
      customerType: "retail",
    });
    expect(legacyRetail.error).toBeDefined();

    const legacyWholesale = createCustomerSchema.validate({
      name: "Old Style Wholesale",
      customerType: "wholesale",
    });
    expect(legacyWholesale.error).toBeDefined();
  });

  it("createCustomerSchema should require a valid 15-char GSTIN for B2B customers", () => {
    const missingGst = createCustomerSchema.validate({
      name: "Apex Pharma Distributors",
      customerType: "B2B",
      customerCategory: "wholesale",
    });
    expect(missingGst.error).toBeDefined();
    expect(missingGst.error.message).toMatch(/gst/i);

    const invalidGst = createCustomerSchema.validate({
      name: "Apex Pharma Distributors",
      customerType: "B2B",
      customerCategory: "wholesale",
      gstNumber: "INVALID123",
    });
    expect(invalidGst.error).toBeDefined();

    const validB2b = createCustomerSchema.validate({
      name: "Apex Pharma Distributors",
      customerType: "B2B",
      customerCategory: "wholesale",
      gstNumber: "27abcde1234f1z5",
    });
    expect(validB2b.error).toBeUndefined();
    expect(validB2b.value.gstNumber).toBe("27ABCDE1234F1Z5");
  });

  it("updateCustomerSchema should allow partial updates and validate GSTIN when provided", () => {
    const partial = updateCustomerSchema.validate({ mobile: "9876543211" });
    expect(partial.error).toBeUndefined();

    const b2bClearGst = updateCustomerSchema.validate({
      customerType: "B2B",
      gstNumber: "",
    });
    expect(b2bClearGst.error).toBeDefined();

    const validUpdate = updateCustomerSchema.validate({
      customerType: "B2B",
      customerCategory: "wholesale",
      gstNumber: "27ABCDE1234F1Z5",
    });
    expect(validUpdate.error).toBeUndefined();
  });

  it("getCustomersQuerySchema and repository filter should support customerType and comma-separated customerCategory", async () => {
    const validated = getCustomersQuerySchema.validate({
      customerType: "B2B",
      customerCategory: "wholesale,retail",
    });
    expect(validated.error).toBeUndefined();
    expect(validated.value.customerType).toBe("B2B");
    expect(validated.value.customerCategory).toBe("wholesale,retail");

    const wsId = new mongoose.Types.ObjectId().toString();
    const compId = new mongoose.Types.ObjectId().toString();

    const findChain = {
      populate: jest.fn().mockReturnThis(),
      sort: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([]),
      then: (resolve, reject) => Promise.resolve([]).then(resolve, reject),
    };
    const findSpy = jest.spyOn(Customer, "find").mockReturnValue(findChain);
    jest.spyOn(Customer, "countDocuments").mockResolvedValue(0);
    jest.spyOn(Ledger, "aggregate").mockResolvedValue([]);
    jest.spyOn(Customer, "aggregate").mockResolvedValue([]);

    await customerRepository.getCustomers(wsId, compId, {
      customerType: "B2B",
      customerCategory: "wholesale,retail",
    });

    const passedQuery = findSpy.mock.calls[0][0];
    expect(passedQuery.customerType).toBe("B2B");
    expect(passedQuery.customerCategory).toEqual({ $in: ["wholesale", "retail"] });
  });
});

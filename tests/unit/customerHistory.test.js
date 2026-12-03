import mongoose from "mongoose";
import { jest, describe, it, expect, afterEach } from "@jest/globals";
import SalesInvoice from "../../src/modules/sales/invoices/models/invoice.model.js";
import SalesReturn from "../../src/modules/sales/returns/models/salesReturn.model.js";
import Customer from "../../src/modules/parties/customers/models/customer.model.js";
import SharedContactGroup from "../../src/modules/parties/customers/models/sharedContactGroup.model.js";
import CustomerRelationship from "../../src/modules/parties/customers/models/customerRelationship.model.js";
import customerRepository from "../../src/modules/parties/customers/repositories/customer.repository.js";
import invoiceRepository from "../../src/modules/sales/invoices/repositories/invoice.repository.js";
import salesReturnRepository from "../../src/modules/sales/returns/repositories/salesReturn.repository.js";
import invoiceService from "../../src/modules/sales/invoices/services/invoice.service.js";
import returnService from "../../src/modules/sales/returns/services/return.service.js";
import * as customerController from "../../src/modules/parties/customers/controllers/customer.controller.js";
import * as customerValidation from "../../src/modules/parties/customers/validations/customer.validation.js";

const buildChainableFindMock = (rows = []) => {
  const chain = {
    select: jest.fn().mockReturnThis(),
    populate: jest.fn().mockReturnThis(),
    sort: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue(rows),
  };
  return chain;
};

describe("Customer History API - Validation & Repositories (Task 1)", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const branchId = new mongoose.Types.ObjectId().toString();
  const customerId = new mongoose.Types.ObjectId().toString();
  const memberId = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("customer.validation.js -> getCustomerHistoryQuerySchema", () => {
    it("should export getCustomerHistoryQuerySchema", () => {
      expect(customerValidation.getCustomerHistoryQuerySchema).toBeDefined();
    });

    it("should validate and coerce defaults and boolean strings", () => {
      const { error, value } = customerValidation.getCustomerHistoryQuerySchema.validate({
        page: "2",
        limit: "15",
        search: " INV-101 ",
        includeFamily: "false",
        branchId,
        memberId,
      });

      expect(error).toBeUndefined();
      expect(value.page).toBe(2);
      expect(value.limit).toBe(15);
      expect(value.search).toBe("INV-101");
      expect(value.includeFamily).toBe(false);
      expect(value.branchId).toBe(branchId);
      expect(value.memberId).toBe(memberId);
    });

    it("should reject limit > 100 and invalid ObjectIds", () => {
      const badLimit = customerValidation.getCustomerHistoryQuerySchema.validate({ limit: 500 });
      expect(badLimit.error).toBeDefined();

      const badBranch = customerValidation.getCustomerHistoryQuerySchema.validate({ branchId: "not-an-id" });
      expect(badBranch.error).toBeDefined();
    });
  });

  describe("invoiceRepository.getInvoicesByCustomerId", () => {
    it("should exclude return invoices, support null companyId, filter by search, and project payments/credit fields", async () => {
      const chain = buildChainableFindMock([
        { _id: "inv1", invoiceNo: "INV-2026-001", grandTotal: 450, payments: [] },
      ]);

      const findSpy = jest.spyOn(SalesInvoice, "find").mockReturnValue(chain);
      jest.spyOn(SalesInvoice, "countDocuments").mockResolvedValue(1);
      jest.spyOn(SalesInvoice, "aggregate").mockResolvedValue([{ _id: null, totalAmount: 450 }]);

      const res = await invoiceRepository.getInvoicesByCustomerId(
        customerId,
        null,
        workspaceId,
        { branchId, search: "INV-2026" },
        { page: 1, limit: 15 }
      );

      expect(findSpy).toHaveBeenCalledTimes(1);
      const queryArg = findSpy.mock.calls[0][0];
      expect(queryArg.companyId).toBeUndefined();
      expect(queryArg.workspaceId.toString()).toBe(workspaceId);
      expect(queryArg.branchId.toString()).toBe(branchId);
      expect(queryArg.isDeleted).toBe(false);
      expect(queryArg.isReturn).toEqual({ $ne: true });
      expect(queryArg.invoiceNo).toBeInstanceOf(RegExp);

      const selectArg = chain.select.mock.calls[0][0];
      expect(selectArg).toContain("payments");
      expect(selectArg).toContain("creditStatus");
      expect(selectArg).toContain("creditPaidAmount");
      expect(selectArg).toContain("creditDueDate");

      expect(res.total).toBe(1);
      expect(res.totalSalesAmount).toBe(450);
    });
  });

  describe("salesReturnRepository.getReturnsByCustomerId", () => {
    it("should expose getReturnsByCustomerId", () => {
      expect(typeof salesReturnRepository.getReturnsByCustomerId).toBe("function");
    });

    it("should query returns by customerIds, support optional companyId & search, select items/payments, and compute totalReturnAmount", async () => {
      const chain = buildChainableFindMock([
        {
          _id: "ret1",
          returnNo: "RET-001",
          originalInvoiceNo: "INV-001",
          grandTotal: 120,
          items: [{ name: "Dolo 650", qty: 2 }],
        },
      ]);

      const findSpy = jest.spyOn(SalesReturn, "find").mockReturnValue(chain);
      jest.spyOn(SalesReturn, "countDocuments").mockResolvedValue(1);
      jest.spyOn(SalesReturn, "aggregate").mockResolvedValue([{ _id: null, totalAmount: 120 }]);

      const res = await salesReturnRepository.getReturnsByCustomerId(
        [customerId, memberId],
        companyId,
        workspaceId,
        { search: "RET-001" },
        { page: 1, limit: 15 }
      );

      expect(findSpy).toHaveBeenCalledTimes(1);
      const queryArg = findSpy.mock.calls[0][0];
      expect(queryArg.companyId.toString()).toBe(companyId);
      expect(queryArg.workspaceId.toString()).toBe(workspaceId);
      expect(queryArg.isDeleted).toBe(false);
      expect(Array.isArray(queryArg.customerId.$in)).toBe(true);
      expect(queryArg.customerId.$in).toHaveLength(2);
      expect(Array.isArray(queryArg.$or)).toBe(true);

      const selectArg = chain.select.mock.calls[0][0];
      expect(selectArg).toContain("items");
      expect(selectArg).toContain("payments");
      expect(selectArg).toContain("returnNo");
      expect(selectArg).toContain("originalInvoiceNo");

      expect(res.returns).toHaveLength(1);
      expect(res.total).toBe(1);
      expect(res.totalReturnAmount).toBe(120);
      expect(res.page).toBe(1);
      expect(res.limit).toBe(15);
    });
  });

  describe("Customer History Services & Controller (Task 2)", () => {
    it("invoiceService.getCustomerSales should enforce workspace ownership and parse includeFamily='false' strictly", async () => {
      const otherWorkspaceId = new mongoose.Types.ObjectId().toString();
      const groupId = new mongoose.Types.ObjectId();

      jest.spyOn(customerRepository, "findCustomerById").mockResolvedValue({
        _id: new mongoose.Types.ObjectId(customerId),
        workspaceId: new mongoose.Types.ObjectId(workspaceId),
        companyId: new mongoose.Types.ObjectId(companyId),
        name: "Rohan Mehta",
        customerCode: "CUST-001",
        mobile: "9876543210",
        sharedContactGroupId: groupId,
      });

      jest.spyOn(SharedContactGroup, "findOne").mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          _id: groupId,
          members: [
            { customerId: new mongoose.Types.ObjectId(customerId), sequence: 1 },
            { customerId: new mongoose.Types.ObjectId(memberId), sequence: 2 },
          ],
        }),
      });
      jest.spyOn(Customer, "find").mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([
            { _id: new mongoose.Types.ObjectId(memberId), name: "Priya Mehta", customerCode: "CUST-002", mobile: "9876543210" },
          ]),
        }),
      });
      jest.spyOn(CustomerRelationship, "find").mockReturnValue({
        lean: jest.fn().mockResolvedValue([
          { targetCustomerId: new mongoose.Types.ObjectId(memberId), relationship: "Spouse" },
        ]),
      });

      const repoSpy = jest.spyOn(invoiceRepository, "getInvoicesByCustomerId").mockResolvedValue({
        sales: [
          {
            _id: "inv1",
            invoiceNo: "INV-001",
            date: new Date("2026-11-30T10:00:00Z"),
            grandTotal: 300,
            paymentMethod: "UPI",
            payments: [{ paymentType: "UPI", amount: 300 }],
            status: "Paid",
            items: [{ name: "Paracetamol", qty: 2, rate: 150, expiry: "12/28" }],
            customerId: { _id: new mongoose.Types.ObjectId(customerId), name: "Rohan Mehta" },
          },
        ],
        total: 1,
        page: 1,
        limit: 15,
        totalSalesAmount: 300,
      });

      // 1. Mismatched workspace should reject with 404
      await expect(
        invoiceService.getCustomerSales(customerId, null, otherWorkspaceId, null, {})
      ).rejects.toThrow("Customer not found");

      // 2. Unrelated memberId outside group should reject with 404 (IDOR protection)
      const unrelatedMemberId = new mongoose.Types.ObjectId().toString();
      await expect(
        invoiceService.getCustomerSales(customerId, null, workspaceId, null, {
          memberId: unrelatedMemberId,
        })
      ).rejects.toThrow("Selected family member does not belong to this customer group");

      // 3. includeFamily: "false" string must query ONLY self customerId, not family memberId, and resolve companyId
      const result = await invoiceService.getCustomerSales(customerId, null, workspaceId, null, {
        page: 1,
        limit: 15,
        includeFamily: "false",
        search: "INV-001",
      });

      expect(repoSpy).toHaveBeenCalledTimes(1);
      const [targetIdsArg, effectiveCompanyArg, , repoFiltersArg] = repoSpy.mock.calls[0];
      expect(targetIdsArg.map((id) => id.toString())).toEqual([customerId]);
      expect(effectiveCompanyArg.toString()).toBe(companyId);
      expect(repoFiltersArg.search).toBe("INV-001");
      expect(result.familyMembers).toHaveLength(2);
      expect(result.data[0].payments).toEqual([{ paymentType: "UPI", amount: 300 }]);
    });

    it("returnService.getCustomerReturns should exist, enforce workspace ownership, default includeFamily=false, and return normalized return history", async () => {
      expect(typeof returnService.getCustomerReturns).toBe("function");

      jest.spyOn(customerRepository, "findCustomerById").mockResolvedValue({
        _id: new mongoose.Types.ObjectId(customerId),
        workspaceId: new mongoose.Types.ObjectId(workspaceId),
        companyId: new mongoose.Types.ObjectId(companyId),
        name: "Rohan Mehta",
        customerCode: "CUST-001",
        mobile: "9876543210",
      });

      const repoSpy = jest.spyOn(salesReturnRepository, "getReturnsByCustomerId").mockResolvedValue({
        returns: [
          {
            _id: "ret1",
            returnNo: "RET-2026-001",
            originalInvoiceNo: "INV-2026-001",
            date: new Date("2026-11-30T12:00:00Z"),
            grandTotal: 150,
            returnAmount: 150,
            returnType: "credit_note",
            refundMethod: "Credit Note",
            status: "Completed",
            creditNoteNo: "CN-001",
            items: [{ name: "Dolo 650", qty: 1, rate: 150 }],
            customerId: { _id: new mongoose.Types.ObjectId(customerId), name: "Rohan Mehta" },
          },
        ],
        total: 1,
        page: 1,
        limit: 15,
        totalReturnAmount: 150,
      });

      const result = await returnService.getCustomerReturns(customerId, null, workspaceId, {
        page: 1,
        limit: 15,
        search: "RET",
      });

      expect(repoSpy).toHaveBeenCalledTimes(1);
      expect(result.data).toHaveLength(1);
      expect(result.data[0].returnNo).toBe("RET-2026-001");
      expect(result.data[0].originalInvoiceNo).toBe("INV-2026-001");
      expect(result.meta.total).toBe(1);
      expect(result.meta.totalReturnAmount).toBe(150);
    });

    it("customerController.getCustomerReturns should exist and return 200 ApiResponse", async () => {
      expect(typeof customerController.getCustomerReturns).toBe("function");

      const mockPayload = { data: [], familyMembers: [], meta: { total: 0, page: 1, limit: 15, totalReturnAmount: 0 } };
      const serviceSpy = jest.spyOn(returnService, "getCustomerReturns").mockResolvedValue(mockPayload);

      const req = {
        params: { customerId },
        companyId,
        workspaceId,
        query: { page: 1, limit: 15 },
      };
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };

      await customerController.getCustomerReturns(req, res, jest.fn());

      expect(serviceSpy).toHaveBeenCalledWith(customerId, companyId, workspaceId, req.query);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 200, data: mockPayload })
      );
    });
  });

  describe("Detail Lookup Workspace Safety (Phase 34 - Task 1)", () => {
    it("invoiceRepository.getInvoiceById should omit companyId filter when companyId is null and populate branchId", async () => {
      const invoiceId = new mongoose.Types.ObjectId().toString();
      const chain = buildChainableFindMock();
      chain.lean.mockReturnThis();
      chain.exec = jest.fn().mockResolvedValue({
        _id: invoiceId,
        invoiceNo: "INV-2026-999",
        workspaceId: new mongoose.Types.ObjectId(workspaceId),
        companyId: new mongoose.Types.ObjectId(companyId),
        returnInvoices: [{ returnId: "r1" }],
      });

      const findOneSpy = jest.spyOn(SalesInvoice, "findOne").mockReturnValue(chain);

      const inv = await invoiceRepository.getInvoiceById(invoiceId, null, workspaceId);

      expect(findOneSpy).toHaveBeenCalledTimes(1);
      const queryArg = findOneSpy.mock.calls[0][0];
      expect(queryArg.companyId).toBeUndefined();
      expect(queryArg.workspaceId.toString()).toBe(workspaceId);
      expect(chain.populate).toHaveBeenCalledWith("branchId", "name branchCode");
      expect(inv.invoiceNo).toBe("INV-2026-999");
    });

    it("salesReturnRepository.findSalesReturnById should omit companyId filter when companyId is null and populate branchId", async () => {
      const returnId = new mongoose.Types.ObjectId().toString();
      const chain = buildChainableFindMock();
      chain.lean.mockReturnThis();
      chain.exec = jest.fn().mockResolvedValue({
        _id: returnId,
        returnNo: "RET-2026-999",
      });

      const findOneSpy = jest.spyOn(SalesReturn, "findOne").mockReturnValue(chain);

      const ret = await salesReturnRepository.findSalesReturnById(returnId, null, workspaceId);

      expect(findOneSpy).toHaveBeenCalledTimes(1);
      const queryArg = findOneSpy.mock.calls[0][0];
      expect(queryArg.companyId).toBeUndefined();
      expect(queryArg.workspaceId.toString()).toBe(workspaceId);
      expect(chain.populate).toHaveBeenCalledWith("branchId", "name branchCode");
      expect(ret.returnNo).toBe("RET-2026-999");
    });
  });
});

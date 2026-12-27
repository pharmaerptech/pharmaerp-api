import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";

import {
  PERMISSIONS,
  DEFAULT_ROLE_PERMISSIONS,
} from "../../src/modules/core/access-control/constants/permission.constant.js";
import { SYSTEM_ROLES } from "../../src/modules/core/access-control/constants/role.constant.js";
import Employee from "../../src/modules/employees/models/employee.model.js";
import employeeRepository from "../../src/modules/employees/repositories/employee.repository.js";
import employeeService from "../../src/modules/employees/services/employee.service.js";
import employeeLedgerService from "../../src/modules/employees/services/employeeLedger.service.js";
import {
  createEmployeeSchema,
  updateEmployeeSchema,
  listEmployeesQuerySchema,
} from "../../src/modules/employees/validations/employee.validation.js";
import branchRepository from "../../src/modules/organization/branches/repositories/branch.repository.js";
import sequenceCounterService from "../../src/modules/finance/shared/sequenceCounter.service.js";
import WorkspaceMember from "../../src/modules/organization/workspaces/models/workspaceMember.model.js";
import User from "../../src/modules/core/users/models/user.model.js";
import MemberAccess from "../../src/modules/core/access-control/models/memberAccess.model.js";
import Expense from "../../src/modules/finance/expenses/models/expense.model.js";

describe("Employee Module — Permissions, Branch Isolation, Non-ERP Workers & Payout Masking", () => {
  const workspaceId = new mongoose.Types.ObjectId().toString();
  const companyId = new mongoose.Types.ObjectId().toString();
  const branchA = new mongoose.Types.ObjectId().toString();
  const branchB = new mongoose.Types.ObjectId().toString();
  const actorUserId = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // 1. Permission constants check
  it("registers EMPLOYEE_* and SALARY_* permissions on default roles", () => {
    expect(PERMISSIONS.EMPLOYEE_VIEW).toBe("employee:view");
    expect(PERMISSIONS.EMPLOYEE_CREATE).toBe("employee:create");
    expect(PERMISSIONS.SALARY_VIEW).toBe("salary:view");
    expect(PERMISSIONS.SALARY_CREATE).toBe("salary:create");

    expect(DEFAULT_ROLE_PERMISSIONS[SYSTEM_ROLES.ADMIN]).toEqual(
      expect.arrayContaining([
        PERMISSIONS.EMPLOYEE_VIEW,
        PERMISSIONS.EMPLOYEE_CREATE,
        PERMISSIONS.EMPLOYEE_DELETE,
        PERMISSIONS.SALARY_VIEW,
        PERMISSIONS.SALARY_DELETE,
      ])
    );
    expect(DEFAULT_ROLE_PERMISSIONS[SYSTEM_ROLES.MANAGER]).toEqual(
      expect.arrayContaining([PERMISSIONS.EMPLOYEE_CREATE, PERMISSIONS.SALARY_CREATE])
    );
    expect(DEFAULT_ROLE_PERMISSIONS[SYSTEM_ROLES.ACCOUNTANT]).toEqual(
      expect.arrayContaining([PERMISSIONS.EMPLOYEE_VIEW, PERMISSIONS.SALARY_CREATE])
    );
  });

  // 2. Joi validation rules
  it("validates non-ERP worker payload cleanly while rejecting unsafe Aadhaar/PAN", async () => {
    const validHelper = await createEmployeeSchema.validateAsync({
      fullName: "Ramesh Kumar",
      designation: "pharmacist",
      employmentType: "full_time",
      gender: "male",
      dateOfBirth: "1995-05-12",
      phone: "9876543210",
      alternatePhone: "9876543211",
      email: "ramesh@pharma.in",
      aadhaarLast4: "4821",
      panNumber: "ABCDE1234F",
      address: { addressLine1: "MG Road", city: "Pune", state: "MH", pincode: "411001" },
      salaryConfig: {
        salaryCycle: "MONTHLY",
        baseSalary: 18000,
        defaultPaymentPreference: "SPLIT",
        upiId: "ramesh@upi",
        bankDetails: {
          accountHolderName: "Ramesh Kumar",
          bankName: "SBI",
          accountNumber: "12345678901",
          ifscCode: "SBIN0001234",
          branchName: "Pune Main",
        },
      },
    });
    expect(validHelper.fullName).toBe("Ramesh Kumar");
    expect(validHelper.aadhaarLast4).toBe("4821");
    expect(validHelper.salaryConfig.defaultPaymentPreference).toBe("SPLIT");
    expect(validHelper.salaryConfig.bankDetails.ifscCode).toBe("SBIN0001234");

    await expect(
      createEmployeeSchema.validateAsync({
        fullName: "Removed Joining Date",
        joiningDate: "2026-01-01",
      })
    ).rejects.toThrow();

    await expect(
      createEmployeeSchema.validateAsync({
        fullName: "Bad Aadhaar",
        aadhaarLast4: "123456789012",
      })
    ).rejects.toThrow(/4 numeric digits/);

    await expect(
      createEmployeeSchema.validateAsync({
        fullName: "Bad PAN",
        panNumber: "12345",
      })
    ).rejects.toThrow(/PAN/);

    const listQuery = await listEmployeesQuerySchema.validateAsync({
      branchId: "all",
      companyId: "all",
      search: "Ramesh",
      page: 2,
      limit: 25,
    });
    expect(listQuery.branchId).toBe("all");

    await expect(updateEmployeeSchema.validateAsync({})).rejects.toThrow();
  });

  // 3. Branch requirement check
  it("requires branch assignment on employee creation", async () => {
    await expect(
      employeeService.createEmployee(
        workspaceId,
        companyId,
        actorUserId,
        { fullName: "No Branch Worker" },
        { isBusinessLevel: true, isStoreLevel: false, branchId: null }
      )
    ).rejects.toThrow(/Branch is required/i);

    await expect(
      employeeService.createEmployee(
        workspaceId,
        companyId,
        actorUserId,
        { fullName: "Missing Store Context" },
        { isStoreLevel: true, branchId: null }
      )
    ).rejects.toThrow(/Active store branch context is required/i);
  });

  // 4. Non-ERP worker creation (no email/password/user required) + EMP sequence generation
  it("creates a non-ERP branch employee without email or ERP user link and issues EMP code", async () => {
    jest.spyOn(mongoose, "startSession").mockResolvedValue({
      startTransaction: jest.fn(),
      commitTransaction: jest.fn().mockResolvedValue(undefined),
      abortTransaction: jest.fn().mockResolvedValue(undefined),
      endSession: jest.fn(),
    });
    jest.spyOn(branchRepository, "findBranchById").mockResolvedValue({
      _id: branchA,
      workspaceId,
      companyId,
      name: "Main Counter",
    });
    jest
      .spyOn(sequenceCounterService, "generateFormattedNumber")
      .mockResolvedValue("EMP-2026-00001");

    let capturedCreate = null;
    jest.spyOn(employeeRepository, "createEmployee").mockImplementation(async (doc) => {
      capturedCreate = { _id: new mongoose.Types.ObjectId(), ...doc };
      return capturedCreate;
    });
    jest
      .spyOn(employeeLedgerService, "ensureEmployeeLedgerAccount")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), accountCode: "EMP-2026-00001" });
    jest
      .spyOn(employeeLedgerService, "computeEmployeeLedgerStanding")
      .mockResolvedValue({
        totalDebit: 0,
        totalCredit: 0,
        outstandingAmount: 0,
        balanceType: "settled",
        payableBalance: 0,
        advanceBalance: 0,
      });
    jest
      .spyOn(employeeRepository, "findById")
      .mockImplementation(async () => ({ ...capturedCreate }));

    const result = await employeeService.createEmployee(
      workspaceId,
      null, // Business HQ "All Companies" mode resolves companyId from Branch
      actorUserId,
      {
        branchId: branchA,
        fullName: "Sunil Cleaner",
        designation: "cleaner",
        employmentType: "full_time",
        salaryConfig: { salaryCycle: "MONTHLY", baseSalary: 11000 },
      },
      { isBusinessLevel: true, isStoreLevel: false, canViewSensitivePayout: true }
    );

    expect(sequenceCounterService.generateFormattedNumber).toHaveBeenCalledWith(
      companyId,
      "EMPLOYEE",
      "EMP",
      { padLength: 5 }
    );
    expect(result.employeeCode).toBe("EMP-2026-00001");
    expect(result.companyId).toBe(companyId);
    expect(result.branchId).toBe(branchA);
    expect(result.hasErpAccess).toBe(false);
    expect(result.userId).toBeNull();
    expect(result.email).toBeNull();
  });

  // 5. Optional ERP user link + duplicate link conflict guard
  it("links an optional WorkspaceMember and rejects duplicate ERP user links across employees", async () => {
    const memberId = new mongoose.Types.ObjectId().toString();
    const linkedUserId = new mongoose.Types.ObjectId().toString();

    jest.spyOn(branchRepository, "findBranchById").mockResolvedValue({
      _id: branchA,
      workspaceId,
      companyId,
    });
    jest.spyOn(WorkspaceMember, "findOne").mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: memberId,
        workspaceId,
        userId: linkedUserId,
        status: "active",
      }),
    });
    jest.spyOn(User, "findOne").mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          _id: linkedUserId,
          fullName: "Amit Pharmacist",
          email: "amit@pharma.in",
          phone: "9876543210",
          isDeleted: false,
        }),
      }),
    });

    // First conflict check returns existing linked employee
    jest.spyOn(employeeRepository, "findByUserInWorkspace").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      fullName: "Existing Amit",
      employeeCode: "EMP-2026-00002",
    });

    await expect(
      employeeService.createEmployee(
        workspaceId,
        companyId,
        actorUserId,
        {
          branchId: branchA,
          fullName: "Amit Pharmacist",
          designation: "pharmacist",
          workspaceMemberId: memberId,
        },
        { isBusinessLevel: true, isStoreLevel: false }
      )
    ).rejects.toThrow(/already linked to employee/i);

    // Succeeds when unlinked
    jest.spyOn(mongoose, "startSession").mockResolvedValue({
      startTransaction: jest.fn(),
      commitTransaction: jest.fn().mockResolvedValue(undefined),
      abortTransaction: jest.fn().mockResolvedValue(undefined),
      endSession: jest.fn(),
    });
    jest.spyOn(employeeRepository, "findByUserInWorkspace").mockResolvedValueOnce(null);
    jest
      .spyOn(sequenceCounterService, "generateFormattedNumber")
      .mockResolvedValue("EMP-2026-00003");
    jest.spyOn(employeeRepository, "createEmployee").mockImplementation(async (doc) => ({
      _id: new mongoose.Types.ObjectId(),
      ...doc,
    }));
    jest
      .spyOn(employeeLedgerService, "ensureEmployeeLedgerAccount")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), accountCode: "EMP-2026-00003" });
    jest
      .spyOn(employeeLedgerService, "computeEmployeeLedgerStanding")
      .mockResolvedValue({
        totalDebit: 0,
        totalCredit: 0,
        outstandingAmount: 0,
        balanceType: "settled",
        payableBalance: 0,
        advanceBalance: 0,
      });
    jest.spyOn(employeeRepository, "findById").mockImplementation(async () => ({
      employeeCode: "EMP-2026-00003",
      hasErpAccess: true,
      userId: linkedUserId,
      workspaceMemberId: memberId,
      phone: "9876543210",
      email: "amit@pharma.in",
    }));

    const linked = await employeeService.createEmployee(
      workspaceId,
      companyId,
      actorUserId,
      {
        branchId: branchA,
        fullName: "Amit Pharmacist",
        designation: "pharmacist",
        workspaceMemberId: memberId,
      },
      { isBusinessLevel: true, isStoreLevel: false }
    );

    expect(linked.hasErpAccess).toBe(true);
    expect(linked.userId).toBe(linkedUserId);
    expect(linked.phone).toBe("9876543210");
  });

  // 6. Store-level cross-branch IDOR & deletion blocks
  it("blocks Store users from cross-branch creation, reads, edits, or deletions", async () => {
    const storeCtx = { isStoreLevel: true, isBusinessLevel: false, branchId: branchA };

    await expect(
      employeeService.createEmployee(
        workspaceId,
        companyId,
        actorUserId,
        { branchId: branchB, fullName: "Other Store Staff" },
        storeCtx
      )
    ).rejects.toThrow(/active branch/i);

    jest.spyOn(employeeRepository, "findById").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      workspaceId,
      companyId,
      branchId: { _id: branchB, name: "Branch B" },
    });
    jest.spyOn(employeeRepository, "getEmployeeSalaryStats").mockResolvedValue({});

    await expect(
      employeeService.getEmployeeById(
        new mongoose.Types.ObjectId().toString(),
        workspaceId,
        companyId,
        storeCtx
      )
    ).rejects.toThrow(/another branch/i);

    await expect(
      employeeService.updateEmployee(
        new mongoose.Types.ObjectId().toString(),
        workspaceId,
        companyId,
        actorUserId,
        { fullName: "Tamper Name" },
        storeCtx
      )
    ).rejects.toThrow(/another branch/i);

    await expect(
      employeeService.deleteEmployee(
        new mongoose.Types.ObjectId().toString(),
        workspaceId,
        companyId,
        actorUserId,
        storeCtx
      )
    ).rejects.toThrow(/Only Business-level users/i);
  });

  // 7. Store sensitive bank masking & non-overwrite safety on update
  it("masks bank account & PAN for store viewers without corrupting saved bank account on update", async () => {
    const empId = new mongoose.Types.ObjectId().toString();
    const storedDoc = {
      _id: empId,
      workspaceId,
      companyId,
      branchId: branchA,
      fullName: "Neha Cashier",
      panNumber: "ABCDE1234F",
      salaryConfig: {
        salaryCycle: "MONTHLY",
        baseSalary: 16000,
        defaultPaymentPreference: "BANK_TRANSFER",
        bankDetails: {
          accountHolderName: "Neha",
          bankName: "HDFC",
          accountNumber: "50100012348765",
          ifscCode: "HDFC0001234",
        },
      },
    };

    jest.spyOn(employeeRepository, "findById").mockResolvedValue(storedDoc);
    jest.spyOn(employeeRepository, "getEmployeeSalaryStats").mockResolvedValue({
      totalPaidAllTime: 0,
      totalPaidYtd: 0,
      pendingDueAmount: 0,
      voucherCount: 0,
    });

    const storeMaskedView = await employeeService.getEmployeeById(empId, workspaceId, companyId, {
      isStoreLevel: true,
      branchId: branchA,
      canViewSensitivePayout: false,
    });
    expect(storeMaskedView.salaryConfig.bankDetails.accountNumber).toBe("•••• 8765");
    expect(storeMaskedView.panNumber).toBe("••••• 234F");

    let savedAcct = null;
    jest.spyOn(employeeRepository, "saveEmployee").mockImplementation(async (doc) => {
      savedAcct = doc.salaryConfig.bankDetails.accountNumber;
      return doc;
    });

    await employeeService.updateEmployee(
      empId,
      workspaceId,
      companyId,
      actorUserId,
      {
        salaryConfig: {
          salaryCycle: "MONTHLY",
          baseSalary: 17000,
          bankDetails: {
            accountNumber: "•••• 8765",
          },
        },
      },
      { isStoreLevel: true, branchId: branchA, canViewSensitivePayout: false }
    );

    expect(savedAcct).toBe("50100012348765");
  });

  // 8. Delete guards on advanceBalance and unpaid salary expenses
  it("blocks soft delete when employee holds unrecovered advance or unpaid salary dues", async () => {
    const empId = new mongoose.Types.ObjectId().toString();
    jest.spyOn(employeeRepository, "findById").mockResolvedValueOnce({
      _id: empId,
      fullName: "Raju Helper",
      advanceBalance: 1500,
    });

    await expect(
      employeeService.deleteEmployee(empId, workspaceId, companyId, actorUserId, {
        isBusinessLevel: true,
        isStoreLevel: false,
      })
    ).rejects.toThrow(/unrecovered salary advance/i);

    jest.spyOn(employeeRepository, "findById").mockResolvedValueOnce({
      _id: empId,
      fullName: "Raju Helper",
      advanceBalance: 0,
    });
    jest.spyOn(employeeRepository, "findUnpaidSalaryExpenseCount").mockResolvedValueOnce(1);

    await expect(
      employeeService.deleteEmployee(empId, workspaceId, companyId, actorUserId, {
        isBusinessLevel: true,
        isStoreLevel: false,
      })
    ).rejects.toThrow(/unpaid salary voucher/i);

    const mockEmp = {
      _id: empId,
      employeeCode: "EMP-2026-00010",
      fullName: "Raju Helper",
      advanceBalance: 0,
      isDeleted: false,
    };
    jest.spyOn(employeeRepository, "findById").mockResolvedValueOnce(mockEmp);
    jest.spyOn(employeeRepository, "findUnpaidSalaryExpenseCount").mockResolvedValueOnce(0);
    jest.spyOn(employeeRepository, "saveEmployee").mockResolvedValue(mockEmp);

    await employeeService.deleteEmployee(empId, workspaceId, companyId, actorUserId, {
      isBusinessLevel: true,
      isStoreLevel: false,
    });
    expect(mockEmp.isDeleted).toBe(true);
    expect(mockEmp.deletedBy).toBe(actorUserId);
  });

  // 9. Repository $facet KPI summary & escaped regex search
  it("computes branch KPI summary via $facet and escapes regex special characters in search", async () => {
    let capturedPipeline = null;
    jest.spyOn(Employee, "aggregate").mockImplementation(async (pipeline) => {
      capturedPipeline = pipeline;
      return [
        {
          summary: [
            {
              totalEmployees: 3,
              activeCount: 2,
              onLeaveCount: 1,
              inactiveCount: 0,
              erpLinkedCount: 1,
              nonErpCount: 2,
              estimatedMonthlyPayroll: 32000,
              totalAdvanceHeld: 2000,
            },
          ],
          rows: [
            { _id: "1", fullName: "Asha (Helper)" },
            { _id: "2", fullName: "Ravi" },
            { _id: "3", fullName: "Meena" },
          ],
        },
      ];
    });

    const res = await employeeRepository.listEmployees(workspaceId, companyId, {
      branchId: branchA,
      search: "Asha (Helper)",
      page: 1,
      limit: 25,
    });

    expect(res.summary.totalEmployees).toBe(3);
    expect(res.summary.nonErpCount).toBe(2);
    expect(res.summary.estimatedMonthlyPayroll).toBe(32000);
    expect(res.hasMore).toBe(false);

    const matchStage = capturedPipeline[0].$match;
    expect(String(matchStage.branchId)).toBe(branchA);
    expect(matchStage.$or[0].fullName.source).toContain("Asha \\(Helper\\)");
  });

  // 10. Linkable ERP users excludes already-linked members and respects branch access
  it("returns unlinked ERP users eligible for the requested branch", async () => {
    const linkedUser = new mongoose.Types.ObjectId().toString();
    const eligibleUser = new mongoose.Types.ObjectId().toString();
    const otherBranchUser = new mongoose.Types.ObjectId().toString();
    const eligibleMemberId = new mongoose.Types.ObjectId().toString();
    const otherMemberId = new mongoose.Types.ObjectId().toString();

    const makeMemberChain = (rows) => ({
      populate: () => ({
        populate: () => ({
          lean: jest.fn().mockResolvedValue(rows),
        }),
      }),
    });

    jest.spyOn(WorkspaceMember, "find").mockReturnValue(
      makeMemberChain([
        {
          _id: new mongoose.Types.ObjectId(),
          isOwner: false,
          userId: { _id: linkedUser, fullName: "Already Linked", isActive: true, isDeleted: false },
          roleId: { name: "Cashier", code: "cashier" },
        },
        {
          _id: eligibleMemberId,
          isOwner: false,
          userId: {
            _id: eligibleUser,
            fullName: "Priya Pharmacist",
            phone: "9898989898",
            email: "priya@pharma.in",
            isActive: true,
            isDeleted: false,
          },
          roleId: { name: "Pharmacist", code: "pharmacist" },
        },
        {
          _id: otherMemberId,
          isOwner: false,
          userId: {
            _id: otherBranchUser,
            fullName: "Vikram Branch B",
            isActive: true,
            isDeleted: false,
          },
          roleId: { name: "Cashier", code: "cashier" },
        },
      ])
    );

    jest.spyOn(MemberAccess, "find").mockReturnValue({
      lean: jest.fn().mockResolvedValue([
        {
          workspaceMemberId: eligibleMemberId,
          accessAllCompanies: true,
          accessAllBranches: false,
          branchIds: [branchA],
        },
        {
          workspaceMemberId: otherMemberId,
          accessAllCompanies: true,
          accessAllBranches: false,
          branchIds: [branchB],
        },
      ]),
    });

    jest
      .spyOn(employeeRepository, "findLinkedUserIdsInWorkspace")
      .mockResolvedValue([linkedUser]);

    const users = await employeeService.getLinkableUsers(
      workspaceId,
      companyId,
      { branchId: branchA },
      { isBusinessLevel: true, isStoreLevel: false }
    );

    expect(users).toHaveLength(1);
    expect(users[0].fullName).toBe("Priya Pharmacist");
    expect(users[0].suggestedDesignation).toBe("pharmacist");
  });
});

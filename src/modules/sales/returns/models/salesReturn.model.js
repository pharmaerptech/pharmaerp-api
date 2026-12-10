import mongoose from "mongoose";

const salesReturnSchema = new mongoose.Schema(
  {
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Workspace",
      required: true,
      index: true,
    },
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
      index: true,
    },
    branchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      default: null,
      index: true,
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
      index: true,
    },
    financialPeriodId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "FinancialPeriod",
      default: null,
    },
    shiftId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Shift",
      default: null,
      index: true,
    },
    businessDayId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "BusinessDay",
      default: null,
      index: true,
    },
    returnNo: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    // Mirror invoiceNo for backward compatibility and uniform printing templates
    invoiceNo: {
      type: String,
      trim: true,
    },
    isReturn: {
      type: Boolean,
      default: true,
      index: true,
    },
    date: {
      type: Date,
      default: Date.now,
      index: true,
    },
    billingMode: {
      type: String,
      enum: ["B2C", "B2B"],
      default: "B2C",
    },
    subtotal: {
      type: Number,
      default: 0,
    },
    discount: {
      type: Number,
      default: 0,
    },
    tax: {
      type: Number,
      default: 0,
    },
    roundOff: {
      type: Number,
      default: 0,
    },
    grandTotal: {
      type: Number,
      default: 0,
    },
    returnAmount: {
      type: Number,
      default: 0,
    },
    returnType: {
      type: String,
      enum: [
        "cash_refund",
        "advance_credit",
        "credit_note",
        "split_refund",
        "CASH",
        "ADVANCE",
        "CREDIT_NOTE",
        "SPLIT",
        "OTHER",
        null,
      ],
      default: "cash_refund",
    },
    paymentMethod: {
      type: String,
      default: "Cash",
    },
    refundMethod: {
      type: String,
      default: "Cash",
    },
    refundDenominations: {
      type: Array,
      default: [],
    },
    payments: {
      type: Array,
      default: [],
    },
    originalInvoiceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SalesInvoice",
      default: null,
      index: true,
    },
    originalInvoiceNo: {
      type: String,
      default: null,
      index: true,
    },
    items: {
      type: Array,
      default: [],
    },
    doctor: {
      type: String,
      default: null,
    },
    doctorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Doctor",
      default: null,
      index: true,
    },
    notes: {
      type: String,
      default: null,
    },
    returnMotive: {
      type: String,
      enum: ["general", "expired", "broken", "mixed", null],
      default: "general",
    },
    transferOrderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TransferOrder",
      default: null,
      index: true,
    },
    transferOrderNo: {
      type: String,
      default: null,
      index: true,
    },
    status: {
      type: String,
      enum: ["Completed", "Draft", "Cancelled", "Approved"],
      default: "Completed",
      index: true,
    },
    isApproved: {
      type: Boolean,
      default: false,
      index: true,
    },
    approvedAt: {
      type: Date,
      default: null,
    },
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    approvedByName: {
      type: String,
      default: null,
      trim: true,
    },
    approvalNote: {
      type: String,
      default: null,
      trim: true,
    },
    advanceTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CustomerAdvanceTransaction",
      default: null,
    },
    creditTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CustomerCreditTransaction",
      default: null,
    },
    creditNoteId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CreditNote",
      default: null,
      index: true,
    },
    creditNoteNo: {
      type: String,
      default: null,
      trim: true,
      index: true,
    },
    gstLedgerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "GstLedgerEntry",
      default: null,
    },
    ingestionDetails: {
      ingestedToStore: {
        type: Boolean,
        default: false,
        index: true,
      },
      ingestedAt: {
        type: Date,
        default: null,
      },
      ingestedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },
      ingestedBranchId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Branch",
        default: null,
      },
    },
    scrapDetails: {
      quarantined: {
        type: Boolean,
        default: false,
        index: true,
      },
      quarantinedAt: {
        type: Date,
        default: null,
      },
      quarantinedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },
      quarantinedBranchId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Branch",
        default: null,
      },
    },
    isSalesClearing: {
      type: Boolean,
      default: false,
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    createdByName: {
      type: String,
      default: null,
    },
    createdByEmail: {
      type: String,
      default: null,
    },
    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
  },
  {
    timestamps: true,
  }
);

salesReturnSchema.pre("save", function () {
  if (this.isReturn === undefined) {
    this.isReturn = true;
  }
  if (!this.invoiceNo && this.returnNo) {
    this.invoiceNo = this.returnNo;
  }
  if (!this.returnAmount && this.grandTotal) {
    this.returnAmount = this.grandTotal;
  }
});

salesReturnSchema.index({ workspaceId: 1, returnNo: 1 }, { unique: true });
salesReturnSchema.index({ workspaceId: 1, companyId: 1, branchId: 1, createdAt: -1 });
salesReturnSchema.index({ workspaceId: 1, createdAt: -1 });
salesReturnSchema.index({ workspaceId: 1, companyId: 1, branchId: 1, date: -1 });
salesReturnSchema.index({ workspaceId: 1, customerId: 1, date: -1 });

const SalesReturn =
  mongoose.models.SalesReturn || mongoose.model("SalesReturn", salesReturnSchema, "sales_returns");

export default SalesReturn;

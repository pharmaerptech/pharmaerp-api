import asyncHandler from "../../../../utils/asyncHandler.js";
import ApiResponse from "../../../../utils/ApiResponse.js";
import supplierWorkspaceService from "../services/supplierWorkspace.service.js";

export const getBootstrap = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.getBootstrap(req);
  return res.status(200).json(new ApiResponse(200, "Supplier workspace loaded", data));
});

export const getInventoryPage = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.getInventoryPage(req.supplierUser._id, req.query);
  return res.status(200).json(new ApiResponse(200, "Inventory fetched", data));
});

export const updateProfile = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.updateProfile(req.supplierUserId, req.body);
  return res.status(200).json(new ApiResponse(200, "Profile updated", data));
});

export const importInventory = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.importInventory(req.supplierUserId, req.body);
  return res.status(201).json(new ApiResponse(201, "Inventory imported", data));
});

export const updateInventoryBatch = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.updateInventoryBatch(req.supplierUserId, req.params.id, req.body);
  return res.status(200).json(new ApiResponse(200, "Batch updated", data));
});

export const clearRecentInventoryFlags = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.clearRecentInventoryFlags(req.supplierUserId);
  return res.status(200).json(new ApiResponse(200, "Recent tags cleared", data));
});

export const updateOrderStatus = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.updateOrderStatus(req.supplierUserId, req.params.id, req.body.status);
  return res.status(200).json(new ApiResponse(200, "Order status updated", data));
});

export const createSaleBill = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.createSaleBill(req, req.body);
  return res.status(201).json(new ApiResponse(201, "Sale bill created", data));
});

export const updateSaleBill = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.updateSaleBill(req, req.params.id, req.body);
  return res.status(200).json(new ApiResponse(200, "Sale bill updated", data));
});

export const uploadSaleBill = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.uploadSaleBill(req, req.body);
  return res.status(201).json(new ApiResponse(201, "Sale bill uploaded", data));
});

export const dispatchSaleBill = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.dispatchSaleBill(req, req.params.id, req.body);
  return res.status(200).json(new ApiResponse(200, "Sale bill dispatched as purchase bill", data));
});

export const addLedgerEntry = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.addLedgerEntry(req, req.body);
  return res.status(201).json(new ApiResponse(201, "Ledger entry recorded", data));
});

export const deleteLedgerEntry = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.deleteLedgerEntry(req.supplierUserId, req.params.id);
  return res.status(200).json(new ApiResponse(200, "Ledger entry deleted", data));
});

export const approveCreditNote = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.respondCreditNote(req, req.params.id, "APPROVE", req.body);
  return res.status(200).json(new ApiResponse(200, "Credit note approved", data));
});

export const rejectCreditNote = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.respondCreditNote(req, req.params.id, "REJECT", req.body);
  return res.status(200).json(new ApiResponse(200, "Credit note rejected", data));
});

export const fillInventoryFromCreditNote = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.fillInventoryFromCreditNote(req, req.params.id);
  return res.status(200).json(new ApiResponse(200, "Inventory filled from credit note", data));
});

export const uploadDebitNote = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.uploadDebitNote(req, req.body);
  return res.status(201).json(new ApiResponse(201, "Debit note uploaded", data));
});

export const createSaleReturn = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.createSaleReturn(req, req.body);
  return res.status(201).json(new ApiResponse(201, "Sale return recorded", data));
});

export const approveBuyerPurchaseReturn = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.respondBuyerPurchaseReturn(req, req.params.id, "APPROVE", req.body);
  return res.status(200).json(new ApiResponse(200, "Sale return accepted", data));
});

export const rejectBuyerPurchaseReturn = asyncHandler(async (req, res) => {
  const data = await supplierWorkspaceService.respondBuyerPurchaseReturn(req, req.params.id, "REJECT", req.body);
  return res.status(200).json(new ApiResponse(200, "Buyer return rejected", data));
});


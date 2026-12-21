import { Router } from "express";
import supplierAuthMiddleware from "../../../../middlewares/supplierAuth.middleware.js";
import {
  getBootstrap,
  getInventoryPage,
  updateProfile,
  importInventory,
  updateInventoryBatch,
  clearRecentInventoryFlags,
  updateOrderStatus,
  createSaleBill,
  updateSaleBill,
  uploadSaleBill,
  dispatchSaleBill,
  addLedgerEntry,
  deleteLedgerEntry,
  approveCreditNote,
  rejectCreditNote,
  fillInventoryFromCreditNote,
  uploadDebitNote,
  createSaleReturn,
  approveBuyerPurchaseReturn,
  rejectBuyerPurchaseReturn,
} from "../controllers/supplierWorkspace.controller.js";

const router = Router();

router.use(supplierAuthMiddleware);

router.get("/bootstrap", getBootstrap);
router.patch("/profile", updateProfile);

router.get("/inventory", getInventoryPage);
router.post("/inventory/import", importInventory);
router.post("/inventory/clear-recent", clearRecentInventoryFlags);
router.patch("/inventory/:id", updateInventoryBatch);

router.patch("/orders/:id/status", updateOrderStatus);

router.post("/sale-bills", createSaleBill);
router.patch("/sale-bills/:id", updateSaleBill);
router.post("/sale-bills/upload", uploadSaleBill);
router.post("/sale-bills/:id/dispatch", dispatchSaleBill);

router.post("/ledgers", addLedgerEntry);
router.delete("/ledgers/:id", deleteLedgerEntry);

router.post("/credit-notes/:id/approve", approveCreditNote);
router.post("/credit-notes/:id/reject", rejectCreditNote);
router.post("/credit-notes/:id/fill-inventory", fillInventoryFromCreditNote);

router.post("/debit-notes", uploadDebitNote);

router.post("/sale-returns", createSaleReturn);
router.post("/sale-returns/:id/approve", approveBuyerPurchaseReturn);
router.post("/sale-returns/:id/reject", rejectBuyerPurchaseReturn);

export default router;


import { Router } from "express";
import {
  openBusinessDay,
  listBusinessDays,
  getOpenBusinessDay,
  getSuggestedBusinessDate,
  getBusinessDayById,
  getBusinessDaySummary,
  closeBusinessDay,
  cancelBusinessDay,
  initiateBusinessDayClose,
  abortBusinessDayClose,
} from "./businessDay.controller.js";

import authMiddleware from "../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../middlewares/companyContext.middleware.js";
import { requireMethodPermission } from "../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../core/access-control/constants/permission.constant.js";

const router = Router();

router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);
router.use(
  requireMethodPermission({
    minLevel: "store",
    view: PERMISSIONS.BUSINESS_DAY_VIEW,
    create: [PERMISSIONS.BUSINESS_DAY_CREATE, PERMISSIONS.BUSINESS_DAY_UPDATE],
    update: PERMISSIONS.BUSINESS_DAY_UPDATE,
  }),
);

// ── Business Day lifecycle routes ─────────────────────────────────────────────
router.post("/", openBusinessDay);                          // Open a new Business Day
router.get("/", listBusinessDays);                          // List all Business Days
router.get("/open", getOpenBusinessDay);                    // Get currently open Business Day
router.get("/suggested-date", getSuggestedBusinessDate);    // Get suggested date for next open

// ── Business Day detail routes ────────────────────────────────────────────────
router.get("/:id/summary", getBusinessDaySummary);          // Full financial summary
router.get("/:id", getBusinessDayById);                     // Get by ID

// ── Business Day action routes ────────────────────────────────────────────────
router.patch("/:id/initiate-close", initiateBusinessDayClose);   // Initiate closing of Business Day
router.patch("/:id/abort-close", abortBusinessDayClose);         // Abort closing of Business Day
router.post("/:id/abort-close", abortBusinessDayClose);          // Abort closing alias (Beacon/unload fallback)
router.patch("/:id/close", closeBusinessDay);                   // Close the Business Day
router.patch("/:id/cancel", cancelBusinessDay);                 // Cancel the Business Day

export default router;

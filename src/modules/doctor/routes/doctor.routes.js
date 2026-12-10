import { Router } from "express";

import authMiddleware from "../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../middlewares/companyContext.middleware.js";
import { requireMethodPermission } from "../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../core/access-control/constants/permission.constant.js";
import validate from "../../../middlewares/validate.middleware.js";

import {
  createDoctor,
  getDoctors,
  getDoctorById,
  updateDoctor,
  deleteDoctor,
} from "../controllers/doctor.controller.js";

import {
  createDoctorSchema,
  updateDoctorSchema,
  doctorIdParamSchema,
  getDoctorsQuerySchema,
} from "../validations/doctor.validation.js";

const router = Router();

// Middleware chain for all doctor endpoints
router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);
router.use(
  requireMethodPermission({
    resolveMinLevel: (req) => (req.method === "DELETE" ? "business" : "store"),
    view: PERMISSIONS.DOCTOR_VIEW,
    create: PERMISSIONS.DOCTOR_CREATE,
    update: PERMISSIONS.DOCTOR_UPDATE,
    delete: PERMISSIONS.DOCTOR_DELETE,
  }),
);

// CRUD routes
router.post("/", validate(createDoctorSchema), createDoctor);
router.get("/", validate(getDoctorsQuerySchema, "query"), getDoctors);
router.get("/:doctorId", validate(doctorIdParamSchema, "params"), getDoctorById);
router.patch(
  "/:doctorId",
  validate(doctorIdParamSchema, "params"),
  validate(updateDoctorSchema),
  updateDoctor
);
router.delete("/:doctorId", validate(doctorIdParamSchema, "params"), deleteDoctor);

export default router;

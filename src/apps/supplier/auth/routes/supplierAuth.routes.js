import { Router } from "express";
import validate from "../../../../middlewares/validate.middleware.js";
import supplierAuthMiddleware from "../../../../middlewares/supplierAuth.middleware.js";
import {
  login,
  getMe,
  changePassword,
  getConnections,
  respondToConnection,
  updateConnection,
} from "../controllers/supplierAuth.controller.js";
import {
  supplierLoginSchema,
  changePasswordSchema,
  connectionIdParamSchema,
  respondConnectionSchema,
  updateConnectionSchema,
} from "../validations/supplierAuth.validation.js";

const router = Router();

router.post("/login", validate(supplierLoginSchema), login);

router.use(supplierAuthMiddleware);

router.get("/me", getMe);
router.post("/change-password", validate(changePasswordSchema), changePassword);
router.get("/connections", getConnections);
router.post(
  "/connections/:connectionId/respond",
  validate(connectionIdParamSchema, "params"),
  validate(respondConnectionSchema),
  respondToConnection,
);
router.patch(
  "/connections/:connectionId",
  validate(connectionIdParamSchema, "params"),
  validate(updateConnectionSchema),
  updateConnection,
);

export default router;


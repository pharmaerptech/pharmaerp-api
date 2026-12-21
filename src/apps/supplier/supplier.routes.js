import { Router } from "express";
import supplierAuthRoutes from "./auth/routes/supplierAuth.routes.js";
import supplierWorkspaceRoutes from "./workspace/routes/supplierWorkspace.routes.js";

const router = Router();

router.use("/auth", supplierAuthRoutes);
router.use("/", supplierWorkspaceRoutes);

export default router;

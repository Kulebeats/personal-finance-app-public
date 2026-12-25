/** The transaction list as CSV. Mounted by transactions.routes.ts, after its household guard. */
import { Router } from "express";
import { requireCapability } from "../../core/authz/requireCapability";
import { analyticsLimiter } from "../../middleware/rateLimit";
import { validateEntity } from "../../middleware/validateEntity";
import { asyncHandler } from "../../utils/errorHandler";
import { exportList } from "./transactions.export.controller";

const router = Router();

router.get("/export", requireCapability("financial.export"), analyticsLimiter,
  validateEntity({ accountId: true, categoryId: true }), asyncHandler(exportList));

export default router;

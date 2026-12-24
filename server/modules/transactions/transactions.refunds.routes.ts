/** FIN-06 refund links. Mounted by transactions.routes.ts, after its household guard. */
import { Router } from "express";
import { requireRole } from "../../middleware/validateEntity";
import { asyncHandler } from "../../utils/errorHandler";
import { link, list, unlink } from "./transactions.refunds.controller";

const router = Router();

router.get("/:id/refunds", asyncHandler(list));
router.put("/:id/refund-of", requireRole("member"), asyncHandler(link));
router.delete("/:id/refund-of/:originalId", requireRole("member"), asyncHandler(unlink));

export default router;

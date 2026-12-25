/**
 * Transactions Routes — Express router glue only (Rule 15).
 * Handlers live in the controllers; the attachment upload config and the
 * upload error handler live in transactions.route-middleware.ts.
 * Route order matters: literal paths (/export, /summary, /transfer, /bulk-*) are
 * registered before the /:id routes they would otherwise match.
 *
 * @module modules/transactions/transactions.routes
 */

import { Router } from "express";
import { householdGuard } from "../../middleware/householdGuard";
import { requireRole, validateEntity } from "../../middleware/validateEntity";
import { asyncHandler } from "../../utils/errorHandler";
import { transactionsController as tx } from "./transactions.controller";
import { transactionsBulkController as bulk } from "./transactions.bulk.controller";
import exportRoutes from "./transactions.export.routes";
import refundRoutes from "./transactions.refunds.routes";
import { requireStepUp } from "../../middleware/requireStepUp";
import { attachmentUpload, handleUploadErrors } from "./transactions.route-middleware";

const router = Router();

// All transaction routes require authentication and household membership
router.use(householdGuard);

// --- Core transaction endpoints ---------------------------------------------
router.get(
  "/",
  validateEntity({ accountId: true, categoryId: true }),
  asyncHandler(tx.list),
);
router.use(exportRoutes);
router.get("/summary", asyncHandler(tx.getSummary));
router.get("/:id", asyncHandler(tx.getById));
router.get("/:id/goals", asyncHandler(tx.getGoalLinks));
router.post(
  "/",
  requireRole("member"),
  validateEntity({ accountId: true, categoryId: true, merchantId: true, checkPrivacy: true }),
  asyncHandler(tx.create),
);
router.post(
  "/transfer",
  requireRole("member"),
  requireStepUp("FINANCIAL"),
  validateEntity({ accountId: true, toAccountId: true, checkPrivacy: true }),
  asyncHandler(tx.createTransfer),
);
router.put(
  "/transfer/:id",
  requireRole("member"),
  requireStepUp("FINANCIAL"),
  validateEntity({ accountId: true, toAccountId: true, checkPrivacy: true }),
  asyncHandler(tx.updateTransfer),
);

// --- Bulk endpoints ---------------------------------------------------------
router.put("/bulk-owner", requireRole("member"), asyncHandler(bulk.bulkUpdateOwner));
router.put("/bulk-category", requireRole("member"), asyncHandler(bulk.bulkUpdateCategory));
router.put("/bulk-tags", requireRole("member"), asyncHandler(bulk.bulkAddTags));
router.put("/bulk-review", requireRole("member"), asyncHandler(bulk.bulkReview));
router.delete("/bulk", requireRole("member"), asyncHandler(bulk.bulkDelete));

// --- Single-transaction writes ----------------------------------------------
router.put(
  "/:id",
  requireRole("member"),
  validateEntity({ categoryId: true, merchantId: true }),
  asyncHandler(tx.update),
);
router.delete("/:id", requireRole("member"), asyncHandler(tx.remove));
router.put("/:id/owner", requireRole("member"), asyncHandler(tx.updateOwner));
router.put("/:id/review", requireRole("member"), asyncHandler(tx.markReviewed));
router.use(refundRoutes);

// --- Attachment endpoints ---------------------------------------------------
router.post(
  "/:id/attachments",
  requireRole("member"),
  attachmentUpload,
  asyncHandler(tx.uploadAttachment),
);
router.get("/:id/attachments", asyncHandler(tx.listAttachments));
router.get(
  "/:id/attachments/:attachmentId/download",
  asyncHandler(tx.downloadAttachment),
);
router.delete(
  "/:id/attachments/:attachmentId",
  requireRole("member"),
  asyncHandler(tx.deleteAttachment),
);

// Multer error handler (must stay last)
router.use(handleUploadErrors);

export default router;

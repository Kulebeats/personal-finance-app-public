/**
 * Personal-data export HTTP handlers (R07.1, AH-08). User-level: identity comes
 * from the signed session only; the household, when there is one, is the
 * request's authoritative implicit context and is re-checked in the service.
 */
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { success } from "../../core/http";
import { ValidationError } from "../../core/errors";
import { resolveRequestImplicitHouseholdContext } from "../../core/authz/session-preconditions";
import { businessAuditService } from "../../services/BusinessAuditService";
import { listPersonalExports, releasePersonalExport, requestPersonalExport } from "./settings.privacy-export.service";
import { startPersonalExportWorker } from "./settings.privacy-export.jobs";

const exportIdSchema = z.string().uuid();

export const privacyExportController = {
  async create(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.session.userId!;
      const context = await resolveRequestImplicitHouseholdContext(req, userId);
      const item = await requestPersonalExport({
        userId, householdId: context?.householdId, ipAddress: businessAuditService.getIpAddress(req),
      });
      // 202: the file is built by the worker; poll the list for queued -> running -> ready or failed.
      success(res, item, 202);
      startPersonalExportWorker();
    } catch (error) {
      next(error);
    }
  },

  async list(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      success(res, await listPersonalExports(req.session.userId!));
    } catch (error) {
      next(error);
    }
  },

  async download(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const parsed = exportIdSchema.safeParse(req.params.id);
      if (!parsed.success) throw new ValidationError("Invalid export id");
      const { bytes, fileName, contentType } = await releasePersonalExport(
        req.session.userId!, parsed.data, businessAuditService.getIpAddress(req),
      );
      res.setHeader("Content-Type", contentType);
      res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.status(200).send(bytes);
    } catch (error) {
      next(error);
    }
  },
};

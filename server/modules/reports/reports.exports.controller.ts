import { Request, Response, NextFunction } from "express";
import {
  reportsExportsQuerySchema,
  exportReportSchema,
  reportsExportParamsSchema,
} from "./reports.validation";
import {
  resolveReportQuery,
  handleReportError,
  reportSuccess,
} from "./reports.utils";
import { businessAuditService } from "../../services/BusinessAuditService";
import { generateAuthorizedReportCsv } from "./reportCsvPublication";
import { HttpError, NotFoundError, UnauthorizedError } from "../../core/errors";
import { createAuthorizedReportExport } from "./reportExportCreation";
import { listAuthorizedExportMetadata, readAuthorizedExportMetadata } from "./reportExportMetadata";
import { ReportExportVisibilityConflict } from "./reportExportVisibility";
import { TransactionReportDenominationUnavailable } from "../../repositories/reports/TransactionReportRepository";
import { AccountFinancialDataUnavailable } from "../../repositories/AccountReadAudience";

const exportSession = (req: Request) => {
  if (!req.user || req.session?.userId !== req.user.id) throw new UnauthorizedError("Authentication required");
  return { snapshot: structuredClone(req.user), sessionId: req.sessionID, generation: req.session.securityGeneration };
};
const exportError = (res: Response, error: unknown, context: string) => {
  if (error instanceof UnauthorizedError || error instanceof ReportExportVisibilityConflict
    || error instanceof TransactionReportDenominationUnavailable || error instanceof AccountFinancialDataUnavailable) {
    return res.status(error.statusCode).json(error.toJSON());
  }
  if (error instanceof HttpError && (error instanceof NotFoundError || error.code === "INVALID_EXPORT" || error.code === "UNSUPPORTED_FORMAT")) {
    return res.status(error.statusCode).json({ success: false, error: { code: error.code, message: error.message } });
  }
  return handleReportError(res, error, context);
};

/** Every export type (list, create, metadata, download) runs under the
 * member's current `financial.export` grant via withReportExportAuthority.
 */
export const reportsExportsController = {
  async listExports(req: Request, res: Response, next: NextFunction) {
    try {
      const session = exportSession(req);
      const query = reportsExportsQuerySchema.parse(req.query);
      const result = await listAuthorizedExportMetadata(req.householdContext!, session, query);
      return reportSuccess(res, result);
    } catch (error) {
      return exportError(res, error, "GET /reports/exports");
    }
  },

  async createExport(req: Request, res: Response, next: NextFunction) {
    try {
      const body = exportReportSchema.parse(req.body);
      const session = exportSession(req);
      if (body.format !== "csv") {
        return res.status(400).json({
          success: false,
          error: { code: "UNSUPPORTED_FORMAT", message: "CSV only for now" },
        });
      }
      const resolvedBody = await resolveReportQuery(req, res, body);
      if (!resolvedBody) return res;

      const { scope, ...input } = resolvedBody;
      const result = await createAuthorizedReportExport(req.householdContext!, session, scope, input, businessAuditService.getIpAddress(req));
      return reportSuccess(res, result);
    } catch (error) {
      return exportError(res, error, "POST /reports/exports");
    }
  },

  async getExport(req: Request, res: Response) {
    const download = req.query.download === "true";
    try {
      const actor = req.householdContext!;
      const session = exportSession(req);
      const { id } = reportsExportParamsSchema.parse(req.params);
      if (!download) {
        const result = await readAuthorizedExportMetadata(actor, session, id);
        return reportSuccess(res, result);
      }

      // Current authority, regeneration of stored intent and the PROCESS audit
      // must succeed before any bytes are sent.
      const result = await generateAuthorizedReportCsv(actor, id, session, businessAuditService.getIpAddress(req));
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", `attachment; filename="${result.fileName}"`);
      return res.send(result.content);
    } catch (error) {
      return exportError(res, error, download ? "GET /reports/exports/:id?download=true" : "GET /reports/exports/:id");
    }
  },
};

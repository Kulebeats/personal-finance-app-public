/**
 * Investment Transactions Controller
 * Handles buy/sell/dividend transaction recording
 */
import { Request, Response, NextFunction } from "express";
import { z } from "zod";
import { investmentService } from "./investments.service";
import { businessAuditService } from "../../services/BusinessAuditService";
import { logger } from "../../utils/logger";
import { success } from "../../core/http";
import { UnauthorizedError, ValidationError } from "../../core/errors";
import { ManualTradeValidationError } from "./manualTradeReceipt";
import {
  listInvestmentTransactionsQuerySchema,
  listTaxLotsQuerySchema,
  createInvestmentTransactionSchema,
} from "./investments.validation";

const manualTradeWireIdentity = z.object({ type: z.enum(["buy", "sell"]), idempotencyKey: z.string().uuid() });

async function listTransactions(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const actor = req.householdContext!;
    const parsed = listInvestmentTransactionsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new ValidationError("Invalid request data", parsed.error.errors);
    }

    const transactions = await investmentService.getTransactions(
      actor,
      parsed.data,
    );

    return success(res, transactions);
  } catch (error) {
    next(error);
  }
}

async function createTransaction(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const actor = req.householdContext!;
    const parsed = createInvestmentTransactionSchema.safeParse(req.body);
    const identity = manualTradeWireIdentity.safeParse(req.body);
    if (!parsed.success) {
      if (identity.success) throw new ManualTradeValidationError(identity.data.idempotencyKey, parsed.error.errors);
      throw new ValidationError("Invalid request data", parsed.error.errors);
    }

    const ipAddress = businessAuditService.getIpAddress(req);
    if (identity.success) {
      if (!req.user || req.session?.userId !== req.user.id || !req.sessionID) {
        throw new UnauthorizedError("Authentication required");
      }
      const session = { snapshot: structuredClone(req.user), sessionId: req.sessionID, generation: req.session.securityGeneration };
      const result = await investmentService.createKeyedTransaction({ ...parsed.data, idempotencyKey: identity.data.idempotencyKey },
        actor, session, ipAddress);
      return success(res, result.transaction, result.replayed ? 200 : 201);
    }

    const transaction = await investmentService.createTransaction(
      parsed.data,
      actor,
      ipAddress,
    );
    logger.info("Created investment transaction", { householdId: actor.householdId });
    success(res, transaction, 201);
    return;
  } catch (error) {
    next(error);
  }
}

async function listTaxLots(req: Request, res: Response, next: NextFunction) {
  try {
    const actor = req.householdContext!;
    const parsed = listTaxLotsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid tax lot query",
          fields: parsed.error.errors.map((e) => ({
            field: e.path.join("."),
            message: e.message,
          })),
        },
      });
    }

    const data = await investmentService.getTaxLots(actor, parsed.data);
    return success(res, data);
  } catch (error) {
    next(error);
  }
}

export const investmentsTransactionsController = {
  listTransactions,
  createTransaction,
  listTaxLots,
};

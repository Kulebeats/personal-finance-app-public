import type { Request, Response } from "express";
import { ValidationError } from "../../core/errors";
import { success } from "../../core/http";
import { amountInUnit } from "../../core/money";
import { businessAuditService } from "../../services/BusinessAuditService";
import { getRefundLinks, linkRefund, unlinkRefund, type RefundLinks, type VisiblePeer } from "./transactions.refunds.service";
import { linkRefundSchema, transactionIdSchema } from "./transactions.refunds.validation";

function readId(req: Request, param: "id" | "originalId" = "id"): string {
  const parsed = transactionIdSchema.safeParse(req.params[param]);
  if (!parsed.success) throw new ValidationError("Invalid transaction ID", parsed.error.errors);
  return parsed.data;
}

const mapPeer = ({ id, name, date, amount, currency }: VisiblePeer) => ({ id, name, date, amount: amountInUnit(amount, currency) });
const mapLinks = ({ original, refunds }: RefundLinks) => ({ original: original && mapPeer(original), refunds: refunds.map(mapPeer) });

/** GET /api/transactions/:id/refunds: the linked rows this member can see. Never a remaining amount. */
export async function list(req: Request, res: Response): Promise<void> {
  success(res, mapLinks(await getRefundLinks(req.householdContext!, readId(req))));
}

/** PUT /api/transactions/:id/refund-of */
export async function link(req: Request, res: Response): Promise<void> {
  const id = readId(req);
  const parsed = linkRefundSchema.safeParse(req.body);
  if (!parsed.success) throw new ValidationError("Invalid refund link", parsed.error.errors);
  success(res, mapLinks(await linkRefund(
    req.householdContext!, id, parsed.data.originalTransactionId, businessAuditService.getIpAddress(req))));
}

/** DELETE /api/transactions/:id/refund-of/:originalId, naming the original the member was shown. */
export async function unlink(req: Request, res: Response): Promise<void> {
  success(res, mapLinks(await unlinkRefund(
    req.householdContext!, readId(req), readId(req, "originalId"), businessAuditService.getIpAddress(req))));
}

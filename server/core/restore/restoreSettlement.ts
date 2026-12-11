/**
 * How an operator release settles one held authority log entry (restoreRelease.ts writes these into
 * its ACCOUNT_UNLOCKED audit row; restoreReplay.ts reads them). Each kind of hold needs its own
 * decision: a mailbox check settles an address change, never an uncertain erasure.
 */
import { z } from "zod";
import type { AuthorityHold } from "./authorityLog";

export const settlementSchema = z.object({
  recordId: z.string().min(1),
  reason: z.enum(["email_changed", "unconfirmed_erasure"]),
  decision: z.enum(["mailbox_verified", "erasure_not_committed"]),
  evidence: z.string().min(1),
});
export type Settlement = z.infer<typeof settlementSchema>;

export const DECISION_FOR: Record<AuthorityHold["reason"], Settlement["decision"]> = {
  email_changed: "mailbox_verified",
  unconfirmed_erasure: "erasure_not_committed",
};

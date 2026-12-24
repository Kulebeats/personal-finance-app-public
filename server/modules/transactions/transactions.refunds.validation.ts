import { z } from "zod";

/** Lower case, so an id compares equal to the one the database returns. */
export const transactionIdSchema = z.string().uuid().transform(id => id.toLowerCase());

export const linkRefundSchema = z.object({ originalTransactionId: transactionIdSchema });

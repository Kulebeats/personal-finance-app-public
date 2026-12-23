import { HttpError } from "./HttpError";

/** FIN-06: the change would break a refund link, so the refund must be unlinked first. */
export class RefundLinkedError extends HttpError {
  readonly statusCode = 409;
  readonly code = "REFUND_LINKED";

  constructor() {
    super("This transaction is part of a linked refund. Unlink the refund first.");
  }
}

/** FIN-06: refunds of one expense cannot add up to more than the expense. */
export class RefundExceedsOriginalError extends HttpError {
  readonly statusCode = 409;
  readonly code = "REFUND_EXCEEDS_ORIGINAL";

  constructor() {
    super("Linked refunds cannot be more than the original expense");
  }
}

/** FIN-06: a link between rows with different audiences would reveal the private one. */
export class RefundPrivacyMismatchError extends HttpError {
  readonly statusCode = 400;
  readonly code = "REFUND_PRIVACY_MISMATCH";

  constructor() {
    super("The refund and the original expense must be visible to the same members");
  }
}

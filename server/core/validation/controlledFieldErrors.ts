/**
 * Field errors for a 400 whose text the server controls.
 *
 * Zod's default message for an enum, literal or discriminator miss repeats the
 * value the caller sent, and an unknown-key issue lists the caller's keys, so a
 * route that forwards Zod's text reflects request input back in the response.
 * Those issues get fixed text here; every other issue keeps the message its
 * schema defines (or Zod's default, which names only types and limits).
 *
 * @module core/validation/controlledFieldErrors
 */
import type { ZodError, ZodIssue } from "zod";
import { ValidationError, type FieldError } from "../errors";

function controlledMessage(issue: ZodIssue): string {
  switch (issue.code) {
    case "invalid_enum_value":
      return `Expected one of: ${issue.options.join(", ")}`;
    case "invalid_union_discriminator":
      return `Expected one of: ${issue.options.map(String).join(", ")}`;
    case "invalid_literal":
      return "Invalid value";
    case "unrecognized_keys":
      return "Unknown fields are not accepted";
    default:
      return issue.message;
  }
}

export function controlledFieldErrors(issues: readonly ZodIssue[]): FieldError[] {
  return issues.map((issue) => ({
    field: issue.path.join(".") || "body",
    message: controlledMessage(issue),
    code: issue.code,
  }));
}

/** The V7 400 for a failed parse: VALIDATION_ERROR with controlled `fields`. */
export function controlledValidationError(message: string, error: ZodError): ValidationError {
  return new ValidationError(message, controlledFieldErrors(error.issues));
}

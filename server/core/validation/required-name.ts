import { z } from "zod";
import { isNotOnlySpaces } from "@shared/profile-policy";

/** A name with at least one visible character. It is kept as typed: spaces at the ends stay. */
export function requiredName(max: number, tooLong?: string, required = "Name is required") {
  return z.string().min(1, required).max(max, tooLong)
    .refine(isNotOnlySpaces, required);
}

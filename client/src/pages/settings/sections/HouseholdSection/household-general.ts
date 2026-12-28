import { z } from "zod";
import { isCurrencyCode } from "@shared/denomination";
import {
  captureOperationLifetime,
  StaleOperationError,
  type OperationLifetime,
} from "@/lib/operation-lifetime";
import { protectedFetch } from "@/lib/protected-fetch";
import type { HouseholdData } from "./types";

const envelope = z.object({
  success: z.literal(true),
  data: z.object({
    household: z.object({
      id: z.string().uuid(),
      name: z.string().min(1).max(255),
      currency: z.string().length(3).refine(isCurrencyCode),
      fiscalYearStartMonth: z.number().int().min(1).max(12).nullable(),
    }),
    preferences: z.unknown().optional(),
  }),
});
const errorEnvelope = z.object({
  success: z.literal(false),
  error: z.object({ code: z.string().optional(), message: z.string().min(1).optional() }),
});

type ReadFailure = Error & {
  authorityWithheld?: boolean;
  householdMissing?: boolean;
  status?: number;
};

export function readHouseholdGeneral(value: unknown, expectedId?: string): HouseholdData {
  const result = envelope.safeParse(value);
  if (!result.success || (expectedId !== undefined && result.data.data.household.id !== expectedId)) {
    throw Object.assign(new Error("The household settings response is invalid."), { authorityWithheld: true });
  }
  return result.data.data;
}

export function householdGeneralAuthorityWithheld(error: Error | null | undefined): boolean {
  const failure = error as ReadFailure | null | undefined;
  return failure?.authorityWithheld === true ||
    failure?.status === 401 || failure?.status === 403 || failure?.status === 404;
}

export function isHouseholdMissing(error: Error | null): boolean {
  return (error as ReadFailure | null)?.householdMissing === true;
}

export async function fetchHouseholdGeneral(
  signal: AbortSignal,
  operation: OperationLifetime | null,
  previousError: Error | null | undefined,
): Promise<HouseholdData> {
  if (captureOperationLifetime() !== operation) throw new StaleOperationError();
  try {
    const response = await protectedFetch("/api/household/general", { signal }, operation);
    const body: unknown = await response.json().catch(() => undefined);
    if (captureOperationLifetime() !== operation) throw new StaleOperationError();
    if (response.ok) return readHouseholdGeneral(body, operation?.expectations?.household);

    const parsed = errorEnvelope.safeParse(body);
    const error = parsed.success ? parsed.data.error : undefined;
    // Older versions used the same JSON error envelope without the household code.
    const householdMissing = response.status === 404 && !!error &&
      (error.code === "HOUSEHOLD_NOT_FOUND" || (error.code === undefined && !!error.message));
    throw Object.assign(new Error("Household settings could not be loaded."), {
      status: response.status,
      code: error?.code,
      householdMissing,
    });
  } catch (error) {
    if (householdGeneralAuthorityWithheld(previousError) && error instanceof Error &&
        !(error instanceof StaleOperationError) && !householdGeneralAuthorityWithheld(error)) {
      // A transient failure cannot restore a household that a prior read withdrew.
      throw Object.assign(new Error("Household settings could not be loaded.", { cause: error }), {
        authorityWithheld: true,
        status: (error as ReadFailure).status,
      });
    }
    throw error;
  }
}

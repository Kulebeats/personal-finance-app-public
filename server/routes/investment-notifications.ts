import { Router, type Request } from "express";
import { db } from "../db";
import {
  userNotificationPreferences,
} from "@shared/schema";
import { eq, and, inArray } from "drizzle-orm";
import { z } from "zod";
import { businessAuditService } from "../services/BusinessAuditService";
import { resolveRequestHousehold } from "../core/authz/session-preconditions";
import { requireAuth } from "../auth";
import { INVESTMENT_NOTIFICATION_PREFERENCE_TYPES } from "@shared/notificationTypes";
import { saveInvestmentNotificationPreference } from "../modules/settings/settings.investment-preferences.service";
import { notificationThresholdSchema } from "../modules/settings/settings.validation";
import { ValidationError } from "../core/errors";
import { success } from "../core/http";
import { topLevelJsonNumberSource } from "../core/http/jsonNumberSource";
import { controlledValidationError } from "../core/validation/controlledFieldErrors";

const router = Router();

// SEC-AUTH-001: Apply authentication and rate limiting to all routes
router.use(requireAuth);

const INVESTMENT_NOTIFICATION_TYPES = [...INVESTMENT_NOTIFICATION_PREFERENCE_TYPES];
const INVALID_PREFERENCE = "Invalid notification preference";

// GET /api/investments/notifications/preferences
router.get("/preferences", async (req, res, next) => {
  // Auth already enforced by requireAuth middleware
  try {
    const preferences = await db
      .select()
      .from(userNotificationPreferences)
      .where(
        and(
          eq(userNotificationPreferences.userId, req.user!.id),
          inArray(
            userNotificationPreferences.notificationType,
            INVESTMENT_NOTIFICATION_TYPES
          )
        )
      );

    // Every type is present; a type with no stored row reads as its defaults.
    const response = INVESTMENT_NOTIFICATION_TYPES.map((type) => {
      const existing = preferences.find((p) => p.notificationType === type);
      return {
        notificationType: type,
        inAppEnabled: existing?.inAppEnabled ?? true,
        emailEnabled: existing?.emailEnabled ?? true,
        pushEnabled: existing?.pushEnabled ?? false,
        thresholdAmount: existing?.thresholdAmount ?? null,
      };
    });

    success(res, response);
  } catch (error) {
    next(error);
  }
});

const updatePreferenceSchema = z.object({
  notificationType: z.enum(INVESTMENT_NOTIFICATION_PREFERENCE_TYPES),
  inAppEnabled: z.boolean().optional(),
  emailEnabled: z.boolean().optional(),
  pushEnabled: z.boolean().optional(),
  // NEW-26: the same exact decimal(15,2) rule as the general notification writer; never a float.
  thresholdAmount: notificationThresholdSchema.optional().nullable(),
});

/**
 * The body with a JSON-number threshold replaced by the digits the client sent
 * (JSON.parse would have rounded it), so notificationThresholdSchema checks
 * exactly what was written. A number whose text cannot be read is refused.
 */
function bodyWithExactThreshold(req: Request): unknown {
  const body: unknown = req.body;
  if (typeof body !== "object" || body === null || !("thresholdAmount" in body)
    || typeof body.thresholdAmount !== "number") return body;
  const digits = topLevelJsonNumberSource(req.rawBody, "thresholdAmount", body.thresholdAmount);
  if (digits === undefined) {
    throw new ValidationError(INVALID_PREFERENCE, [{
      field: "thresholdAmount", message: "Send the threshold as a decimal string", code: "custom",
    }]);
  }
  return { ...body, thresholdAmount: digits };
}

// PUT /api/investments/notifications/preferences
router.put("/preferences", async (req, res, next) => {
  // Auth already enforced by requireAuth middleware
  try {
    const parsed = updatePreferenceSchema.safeParse(bodyWithExactThreshold(req));
    if (!parsed.success) throw controlledValidationError(INVALID_PREFERENCE, parsed.error);
    const household = await resolveRequestHousehold(req, req.user!.id);
    // NEW-26: the write and its audit row commit in one transaction; an audit failure rolls back and 500s.
    const { updated } = await saveInvestmentNotificationPreference({
      userId: req.user!.id,
      householdId: household?.id ?? null,
      ipAddress: businessAuditService.getIpAddress(req),
    }, parsed.data);

    success(res, updated);
  } catch (error) {
    // apiErrorMiddleware: a deliberate refusal (400, 404, 409 session context changed) keeps its
    // status; anything else is logged and answered with the generic V7 500.
    next(error);
  }
});

export default router;

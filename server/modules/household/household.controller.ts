/**
 * Household Module - Controller
 *
 * HTTP handlers for household settings.
 * Member and invitation management extracted to separate controllers.
 *
 * @module modules/household/controller
 */

import { Request, Response, NextFunction } from "express";
import { resolveRequestHousehold } from "../../core/authz/session-preconditions";
import { householdRepository } from "../../repositories/HouseholdRepository";
import { userRepository } from "../../repositories/UserRepository";
import { logger } from "../../utils/logger";
import { z } from "zod";
import { success, created } from "../../core/http";
import {
  ValidationError,
  NotFoundError,
  HouseholdNotFoundError,
} from "../../core/errors";
import { isCurrencyCode } from "@shared/denomination";
import { businessAuditService } from "../../services/BusinessAuditService";
import { updateHouseholdGeneral } from "./household.general.service";

// Re-export member and invitation controllers
import { membersController } from "./members.controller";
import { invitationsController } from "./invitations.controller";

// Re-export member and invitation controllers
export { membersController, invitationsController };

// Schemas
const householdNameSchema = z.string().min(1).max(255)
  .refine(name => name.trim().length > 0, "Enter a household name");
const householdCurrencySchema = z.string().refine(isCurrencyCode, "Use a three-letter currency code, such as ZMW");

const createHouseholdSchema = z.object({
  name: householdNameSchema,
  currency: householdCurrencySchema.default("ZMW"),
});

const updateHouseholdSchema = z.object({
  name: householdNameSchema.optional(),
  currency: householdCurrencySchema.optional(),
  fiscalYearStartMonth: z.number().int().min(1).max(12).optional(),
});

export const householdController = {
  ...membersController,
  ...invitationsController,
  async getGeneral(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.session.userId!;
      const household = await resolveRequestHousehold(req, userId);
      if (!household) {
        // This is the "brand-new user, no household yet" case the client's
        // onboarding gate keys off. Use the distinguishable HOUSEHOLD_NOT_FOUND
        // code (not the generic NotFoundError code shared by every resource
        // type) so the client can branch structurally instead of on message
        // prose. Message text is unchanged for backward compatibility.
        throw new HouseholdNotFoundError();
      }

      const preferences = await userRepository.getUserPreferences(userId);
      success(res, { household, preferences });
    } catch (error) {
      next(error);
    }
  },

  async create(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.session.userId!;
      const parseResult = createHouseholdSchema.safeParse(req.body);
      if (!parseResult.success) {
        throw new ValidationError(
          "Invalid request data",
          parseResult.error.errors,
        );
      }

      // Create the household, its owner membership, and default tags (CODE-003)
      // as one atomic unit. createWithOwner is the authoritative single-household
      // guard: it serializes concurrent creates per user with an advisory lock
      // and re-checks membership inside its transaction, throwing ConflictError
      // if the user already belongs to a household. A bare findByUserId pre-check
      // here would reintroduce a TOCTOU race (two concurrent creates both
      // passing it), so it is intentionally not duplicated.
      const household = await householdRepository.createWithOwner({
        name: parseResult.data.name,
        currency: parseResult.data.currency,
        userId,
        ipAddress: businessAuditService.getIpAddress(req),
      });

      const preferences = await userRepository.getUserPreferences(userId);

      logger.info("Created household", { householdId: household.id });
      created(res, { household, preferences });
    } catch (error) {
      next(error);
    }
  },

  async updateGeneral(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.session.userId!;
      const parseResult = updateHouseholdSchema.safeParse(req.body);
      if (!parseResult.success) {
        throw new ValidationError(
          "Invalid request data",
          parseResult.error.errors,
        );
      }

      const household = await resolveRequestHousehold(req, userId);
      if (!household) {
        throw new NotFoundError("No household found");
      }

      // SCP-333 role check, SET-05 ledger guard and the audit row run in one
      // transaction under the household lock (household.general.service).
      const updatedHousehold = await updateHouseholdGeneral(
        household.id,
        userId,
        parseResult.data,
        businessAuditService.getIpAddress(req),
      );

      success(res, { household: updatedHousehold });
    } catch (error) {
      next(error);
    }
  },
};

import { Router } from "express";
import { marketDataService } from "../services/MarketDataService";
import { requireAuth } from "../middleware/auth";
import { requireSuperAdmin } from "../middleware/systemRoleGuard";
import { analyticsLimiter } from "../middleware/rateLimit";
import { logger } from "../utils/logger";

const router = Router();

// SEC-RATE-003: Apply rate limiting to market refresh endpoints
router.use(analyticsLimiter);

/**
 * POST /api/investments/market/refresh
 * Refresh the global FX rate as a system operator.
 * NEW-13: provider share prices are held pending quote validation. The
 * operator needs no household for the global FX refresh.
 */
router.post(
  "/refresh",
  requireAuth,
  requireSuperAdmin(),
  async (req, res) => {
    try {
      const actor = { userId: req.session.userId! };
      const fxResult = await marketDataService.updateFXRates(actor);

      res.json({
        success: true,
        fx: fxResult,
        prices: {
          status: "held",
          reason: "PROVIDER_QUOTE_VALIDATION_PENDING",
          updated: 0,
          failed: 0,
          message: "Share price refresh is on hold pending provider quote validation.",
        },
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      logger.error("Market refresh error", {}, err as Error);
      res.status(500).json({
        success: false,
        message: "Failed to refresh market data",
      });
    }
  }
);

export default router;

import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { calculateTBillYield } from "../../services/grz-service";
import { apiErrorMiddleware } from "../../utils/errorHandler";
import auctions from "../grz-auctions";
import calculators from "../grz-calculators";

const { select } = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock("../../db", () => ({ db: { select } }));
vi.mock("../../auth", () => ({
  requireAuth: (_req: Request, _res: Response, next: NextFunction) => next(),
}));
vi.mock("../../middleware/householdGuard", () => ({
  householdGuard: (req: Request, _res: Response, next: NextFunction) => {
    req.householdContext = { householdId: "fixture-household", userId: "fixture-user", role: "admin" };
    next();
  },
}));
vi.mock("../../services/BusinessAuditService", () => ({ businessAuditService: {} }));
vi.mock("../../services/grz-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../services/grz-service")>()),
  calculateTBillYield: vi.fn(),
}));

const app = express()
  .use(express.json())
  .use("/api/investments/grz/calculate", calculators)
  .use("/api/investments/grz", auctions)
  .use(apiErrorMiddleware);
const resultsPath = "/api/investments/grz/auctions/results";
const yieldPath = "/api/investments/grz/calculate/tbill-yield";
const validTBill = { faceValue: 1000, discountRate: 0.12, tenorDays: 91 };
const internalError = {
  success: false,
  error: { code: "INTERNAL_ERROR", message: "An internal error occurred. Please try again." },
};

describe("GRZ route error responses", () => {
  it("returns the generic 500 body when reading auction results fails", async () => {
    select.mockReturnValueOnce({
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      limit: vi.fn().mockRejectedValueOnce(new Error("synthetic internal GRZ fixture")),
    });

    const response = await request(app).get(resultsPath).expect(500);
    expect(response.body).toEqual(internalError);
  });

  it("returns the generic 500 body when the T-bill calculation fails", async () => {
    vi.mocked(calculateTBillYield).mockImplementationOnce(() => {
      throw new Error("synthetic internal GRZ fixture");
    });

    const response = await request(app).post(yieldPath).send(validTBill).expect(500);
    expect(response.body).toEqual(internalError);
  });

  it("returns a 400 when a valid discount rate and tenor give a non-positive T-bill price", async () => {
    const actual = await vi.importActual<typeof import("../../services/grz-service")>("../../services/grz-service");
    vi.mocked(calculateTBillYield).mockImplementationOnce(actual.calculateTBillYield);

    const response = await request(app).post(yieldPath)
      .send({ faceValue: 1000, discountRate: 0.99, tenorDays: 364 }).expect(400);
    expect(response.body).toMatchObject({
      success: false,
      error: { code: "VALIDATION_ERROR", message: "Discount rate results in a non-positive price" },
    });
  });

  it("answers a bad auction query and calculator body with the V7 validation envelope", async () => {
    const auctionsResponse = await request(app).get(resultsPath).query({ limit: 0 }).expect(400);
    expect(auctionsResponse.body).toEqual({
      success: false,
      error: expect.objectContaining({
        code: "VALIDATION_ERROR",
        fields: [expect.objectContaining({ field: "limit", code: "too_small" })],
      }),
    });

    const calculatorResponse = await request(app).post(yieldPath)
      .send({ ...validTBill, faceValue: 0 }).expect(400);
    expect(calculatorResponse.body).toEqual({
      success: false,
      error: expect.objectContaining({
        code: "VALIDATION_ERROR",
        fields: [expect.objectContaining({ field: "faceValue", code: "too_small" })],
      }),
    });
  });

  it("keeps the caller's text out of enum and unknown-field messages", async () => {
    const enumResponse = await request(app).get(resultsPath).query({ securityType: "SYNTHETIC_SECURITY" }).expect(400);
    expect(enumResponse.body.error.fields).toEqual([
      { field: "securityType", code: "invalid_enum_value", message: "Expected one of: BOND, TBILL" },
    ]);
    expect(JSON.stringify(enumResponse.body)).not.toContain("SYNTHETIC_SECURITY");

    const strictResponse = await request(app).post("/api/investments/grz/calculate/bond-price")
      .send({ faceValue: 1000, couponRate: 0.1, yearsToMaturity: 2, requiredYield: 0.12, SYNTHETIC_KEY: 1 }).expect(400);
    expect(strictResponse.body.error).toMatchObject({ code: "VALIDATION_ERROR",
      fields: [expect.objectContaining({ code: "unrecognized_keys" })] });
    expect(JSON.stringify(strictResponse.body)).not.toContain("SYNTHETIC_KEY");
  });
});

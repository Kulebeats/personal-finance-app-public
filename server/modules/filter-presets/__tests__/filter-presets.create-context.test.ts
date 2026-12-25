import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockFilterPresetsService = vi.hoisted(() => ({ createPreset: vi.fn() }));

vi.mock("../filter-presets.service", () => ({
  filterPresetsService: mockFilterPresetsService,
}));

import { filterPresetsController } from "../filter-presets.controller";
import { apiErrorMiddleware } from "../../../utils/errorHandler";

const householdId = randomUUID();
const userId = randomUUID();
const createFields = {
  name: "Food Filters",
  filters: { categoryIds: ["private-category"], search: "salary" },
  isDefault: true,
};

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    req.householdContext = {
      householdId,
      userId,
      role: "member",
    };
    next();
  });
  app.post("/api/filter-presets", filterPresetsController.create);
  app.use(apiErrorMiddleware);
  return app;
}

describe("filter preset create context", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects a missing create context before creating a preset", async () => {
    const response = await request(buildApp()).post("/api/filter-presets").send(createFields);

    expect(mockFilterPresetsService.createPreset).not.toHaveBeenCalled();
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      success: false,
      error: { code: "VALIDATION_ERROR", fields: [{ field: "context", message: expect.stringMatching(/\S/) }] },
    });
  });

  it("rejects an unsupported create context without echoing the submitted value", async () => {
    const unsupportedContext = "synthetic-unsupported-context";
    const response = await request(buildApp()).post("/api/filter-presets")
      .send({ ...createFields, context: unsupportedContext });

    expect(mockFilterPresetsService.createPreset).not.toHaveBeenCalled();
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      success: false,
      error: { code: "VALIDATION_ERROR", fields: [{ field: "context", message: expect.stringMatching(/\S/) }] },
    });
    expect(response.text).not.toContain(unsupportedContext);
  });
});

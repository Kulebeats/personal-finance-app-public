import { drizzle } from "drizzle-orm/node-postgres";
import type { Client } from "pg";
import { expect, it } from "vitest";
import * as schema from "@shared/schema";
import { readLatestFxRates } from "../latest-rates-query";

it("orders each currency's latest shared rate by descending date and then ascending UUID", async () => {
  const statements: string[] = [];
  const client = {
    async query({ text }: { text: string }) {
      statements.push(text);
      return { rows: [] };
    },
  };
  // Compile and execute the real Drizzle selects up to the driver boundary, without a connection.
  const database = drizzle({ client: client as unknown as Client, schema });
  await readLatestFxRates(
    database, schema.fxRates, ["USD", "EUR"], "ZMW", "11111111-1111-4111-8111-111111111111",
    { ownDate: "2026-12-29", utcDate: "2026-12-28" },
  );

  expect(statements).toHaveLength(2);
  const shared = statements[1].replaceAll('"fx_rates".', "");
  expect(shared).toMatch(/^select distinct on \("from_currency"\)/i);
  expect(shared).toContain(' from "fx_rates" ');
  expect(shared).toMatch(/order by "from_currency", "date" desc, "id" asc$/i);
});

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { grzBondPayments, grzBonds } from "@shared/schema";
import { db } from "../../../db";
import { a, actors, app, ids } from "../../tags/__tests__/completion-r04.tags.fixture";

const bondId = randomUUID();
const paymentId = randomUUID();
const paymentDate = "2026-02-12";
// Match the stored merchant-cleaned casing without relying on its punctuation.
export const secret = `Finonecustody${randomUUID().slice(0, 8)}`;

function signed(test: request.Test) {
  const owner = actors.get("owner")!;
  return test.set({ Cookie: owner.cookie, "X-Capital-Subject": owner.id, "X-Capital-Household": a });
}

async function setCustodyPrivacy(isPrivate: boolean) {
  await signed(request(app).put(`/api/accounts/${ids.privateAccount}`)).send({ isPrivate }).expect(200);
}

export async function postSharedCoupon(): Promise<string> {
  await setCustodyPrivacy(false);
  await db.insert(grzBonds).values({
    id: bondId, householdId: a, accountId: ids.privateAccount, bondName: `Synthetic ${secret}`,
    tenorYears: 5, faceValue: "1000", purchasePrice: "950", purchaseDate: "2025-01-01",
    maturityDate: "2030-01-01", couponRate: "0.20",
  });
  await db.insert(grzBondPayments).values({
    id: paymentId, bondId, paymentDate, paymentType: "coupon", grossAmount: "100", withholdingTax: "15", netAmount: "85",
  });
  const booked = await signed(request(app).post(`/api/grz/payments/${paymentId}/pay`))
    .send({ accountId: ids.sharedAccount, date: paymentDate }).expect(200);
  const id: unknown = booked.body.data?.incomeTransactionId;
  if (booked.body.success !== true || booked.body.data?.id !== paymentId || typeof id !== "string" || !id) {
    throw new Error("The signed coupon payment did not identify its booked cash transaction");
  }
  return id;
}

export async function privatizeCustody(): Promise<void> {
  await setCustodyPrivacy(true);
}

export async function cleanCoupon(): Promise<void> {
  await db.delete(grzBondPayments).where(eq(grzBondPayments.id, paymentId));
  await db.delete(grzBonds).where(eq(grzBonds.id, bondId));
}

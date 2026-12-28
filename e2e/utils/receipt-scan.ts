/** Steps shared by the receipt-scan specs: the picture, its upload, and the browser's quirk with attached files. */
import { randomUUID } from "node:crypto";
import type { Page, Route } from "@playwright/test";
import { expect } from "../protected-test";

/** A receipt in large plain print, drawn by the browser so the test needs no image file. */
export async function drawReceipt(
  page: Page,
  printLines: readonly string[] = ["RAVEN MARKET", "25/11/2026", "Bread 45.50", "TOTAL 45.50"],
): Promise<Buffer> {
  const dataUrl = await page.evaluate((lines) => {
    const canvas = document.createElement("canvas");
    canvas.width = 900;
    canvas.height = Math.max(700, (lines.length + 1) * 140);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("the browser cannot draw the receipt");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "#000000";
    context.font = "64px Arial, Helvetica, sans-serif";
    lines.forEach((line, index) => context.fillText(line, 80, 130 + index * 140));
    return canvas.toDataURL("image/png");
  }, printLines);
  return Buffer.from(dataUrl.split(",")[1], "base64");
}

/**
 * Chromium does not give request interception the bytes of an attached file,
 * and every request here passes through the protected route, so the upload
 * would arrive empty. This puts the same image back into the page's own POST to `path`.
 */
export async function carryUploadedFile(
  page: Page, image: Buffer, path = "/api/receipts/upload", filename = "receipt.png",
): Promise<void> {
  const boundary = `----synthetic-${randomUUID()}`;
  const postData = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`),
    image,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  await page.context().route((url) => url.pathname === path, (route: Route) => (route.request().method() === "POST"
    ? route.fallback({
      postData, headers: { ...route.request().headers(), "content-type": `multipart/form-data; boundary=${boundary}` },
    })
    : route.fallback()));
}

/** Uploads `image` through the Receipts page's own dialog and returns the new receipt's id. */
export async function uploadReceipt(page: Page, image: Buffer): Promise<string> {
  await page.getByRole("button", { name: "Scan Receipt", exact: true }).first().click();
  const scan = page.getByRole("dialog", { name: "Scan Receipt", exact: true });
  await scan.locator('input[type="file"]').setInputFiles({ name: "receipt.png", mimeType: "image/png", buffer: image });
  const uploaded = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/receipts/upload");
  await scan.getByRole("button", { name: "Upload & Scan", exact: true }).click();
  const upload = await uploaded;
  expect(upload.status()).toBe(201);
  return ((await upload.json()).data as { receiptId: string }).receiptId;
}

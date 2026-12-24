import { afterEach, expect, it, vi } from "vitest";
import { apiCall } from "../api";

afterEach(() => vi.unstubAllGlobals());

it.each([
  { status: 401, body: null },
  { status: 403, body: null },
  { status: 403, body: "null" },
  { status: 404, body: "<html>synthetic proxy error</html>" },
  { status: 503, body: "<html>synthetic maintenance page</html>" },
])("preserves HTTP $status with an unusable error body ($body)", async ({ status, body }) => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body, {
    status, headers: { "Retry-After": "12" },
  })));

  await expect(apiCall("/things")).rejects.toMatchObject({
    status, message: "API request failed", retryAfterSeconds: 12,
  });
});

it("still rejects malformed successful JSON", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>synthetic sign-in page</html>")));

  await expect(apiCall("/things")).rejects.toBeInstanceOf(SyntaxError);
});

it("preserves an abort while reading a failed response", async () => {
  const controller = new AbortController();
  const aborted = new DOMException("Synthetic abort", "AbortError");
  const response = new Response(null, { status: 503 });
  vi.spyOn(response, "json").mockImplementation(async () => {
    controller.abort();
    throw aborted;
  });
  vi.stubGlobal("fetch", vi.fn(async () => response));

  await expect(apiCall("/things", { signal: controller.signal })).rejects.toBe(aborted);
});

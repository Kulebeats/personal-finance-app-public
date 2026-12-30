import { expect, it, vi } from "vitest";
import { inOrder } from "../in-order";

it("sends the next request for the same key only after the first has answered", async () => {
  const first = Promise.withResolvers<string>();
  const second = vi.fn(() => Promise.resolve("second"));
  const other = vi.fn(() => Promise.resolve("other"));

  const one = inOrder("tx-1", () => first.promise);
  const two = inOrder("tx-1", second);
  await expect(inOrder("tx-2", other)).resolves.toBe("other");
  expect(second).not.toHaveBeenCalled();

  first.resolve("first");
  await expect(Promise.all([one, two])).resolves.toEqual(["first", "second"]);
});

it("still sends the next request after a refusal", async () => {
  const refused = inOrder("tx-1", () => Promise.reject(new Error("synthetic refusal")));
  const next = inOrder("tx-1", () => Promise.resolve("saved"));
  await expect(refused).rejects.toThrow("synthetic refusal");
  await expect(next).resolves.toBe("saved");
});

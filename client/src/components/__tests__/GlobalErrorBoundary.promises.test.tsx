import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { GlobalErrorBoundary } from "../GlobalErrorBoundary";

/**
 * AH-13 remainder: the last-resort error screen only logs to the browser
 * console (componentDidCatch). No client error is sent anywhere and no person
 * is told, so the screen must not say "notified our team" or promise a
 * follow-up it does not make.
 */
function Boom(): never {
  throw new Error("synthetic render failure");
}

describe("GlobalErrorBoundary copy (AH-13)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("promises no report or team notification, and still offers recovery", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { container } = render(<GlobalErrorBoundary><Boom /></GlobalErrorBoundary>);

    const text = container.textContent ?? "";
    for (const promise of [/notified/i, /our team/i, /we.ve logged/i, /\breported\b/i, /support/i]) {
      expect(text, String(promise)).not.toMatch(promise);
    }
    expect(screen.getByText("Something went wrong")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /reload page/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /go home/i })).toBeInTheDocument();
  });
});

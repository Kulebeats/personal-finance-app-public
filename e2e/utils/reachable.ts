import type { Locator } from "@playwright/test";
import { expect } from "../protected-test";

/**
 * Fails unless a person can bring `control` into view inside its dialog.
 * Playwright scrolls boxes a person cannot (`overflow: hidden`), so a click
 * succeeds on a button that is cut off for good. This refuses any such box
 * between the control and its dialog whose content is larger than it is, and a
 * control past the side of the screen.
 */
export async function expectReachable(control: Locator): Promise<void> {
  await control.scrollIntoViewIfNeeded();
  await expect.poll(() => control.evaluate((element) => {
    const cutOff: string[] = [];
    for (let box = element.parentElement; box; box = box.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(box);
      const isFixed = (overflow: string) => overflow === "hidden" || overflow === "clip";
      if (isFixed(overflowY) && box.scrollHeight > box.clientHeight + 1) cutOff.push(`height: ${box.className}`);
      if (isFixed(overflowX) && box.scrollWidth > box.clientWidth + 1) cutOff.push(`width: ${box.className}`);
      if (box.getAttribute("role") === "dialog") break;
    }
    const { left, right } = element.getBoundingClientRect();
    if (left < 0 || right > window.innerWidth) cutOff.push("past the side of the screen");
    return cutOff;
  }), { message: "the control is cut off where a person cannot scroll to it" }).toEqual([]);
}

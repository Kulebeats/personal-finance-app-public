/**
 * Control inventory (R18 / NEW-37): enumerate the controls a page really
 * shows inside its primary-control regions, and compare them with the
 * inventory the spec declares. A control on the page that the inventory
 * neither checks nor excludes (with a reason) is a failure, so a new or dead
 * control cannot slip in unseen; a required control the page no longer shows
 * is a failure too.
 */
import { expect, type Locator, type Page } from "@playwright/test";

export type Role = Parameters<Page["getByRole"]>[0];
type Matcher = string | RegExp;

/** A control the page shows, by its ARIA role and accessible name. */
export interface Found { role: string; name: string }

export interface Control {
  role: Role;
  name: Matcher;
  /** Shown only in some data states; checked when present, never required. */
  optional?: boolean;
  /** The check navigates away and back, so the page's ready step runs again after it. */
  leavesPage?: boolean;
  /** The check ends the session (Logout), so the page cannot be re-read after it; it must be the last control. */
  endsSession?: boolean;
  /**
   * Finds the control inside the scope when its role and name are not enough
   * (Playwright gives a combobox no name from its content).
   */
  locate?: (scope: Locator) => Locator;
  /** Clicks `control` (one element) and asserts its observable result. */
  check: (page: Page, control: Locator, scope: Locator) => Promise<void>;
}

export interface Excluded { role: Role; name: Matcher; reason: string }

export interface Inventory {
  /** CSS selector for the regions to enumerate (a union is fine). */
  scope: string;
  controls: Control[];
  excluded?: Excluded[];
}

const CONTROL_SELECTOR = [
  "button", "a[href]", "select", "textarea", "input:not([type=hidden])",
  "[role=button]", "[role=link]", "[role=tab]", "[role=combobox]", "[role=radio]",
  "[role=checkbox]", "[role=switch]", "[role=menuitem]", "[role=textbox]", "[role=searchbox]",
].join(", ");

/** Every visible control inside `scope`, with its role and accessible name, in document order. */
export async function enumerateControls(page: Page, scope: string): Promise<Found[]> {
  return page.evaluate(({ scopeSelector, controlSelector }) => {
    const text = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
    const implicitRole = (el: Element): string => {
      const explicit = el.getAttribute("role");
      if (explicit) return explicit;
      const tag = el.tagName.toLowerCase();
      if (tag === "a") return "link";
      if (tag === "select") return "combobox";
      if (tag === "textarea") return "textbox";
      if (tag === "input") {
        const type = (el.getAttribute("type") ?? "text").toLowerCase();
        if (["button", "submit", "reset"].includes(type)) return "button";
        if (type === "checkbox" || type === "radio") return type;
        return type === "search" ? "searchbox" : "textbox";
      }
      return tag;
    };
    const nameOf = (el: Element): string => {
      const label = text(el.getAttribute("aria-label"));
      if (label) return label;
      const labelledBy = el.getAttribute("aria-labelledby");
      if (labelledBy) {
        const joined = text(labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" "));
        if (joined) return joined;
      }
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
        const fromLabel = text(el.labels?.[0]?.textContent);
        if (fromLabel) return fromLabel;
        if ("placeholder" in el && el.placeholder) return text(el.placeholder);
      }
      return text(el.textContent) || text(el.getAttribute("title"));
    };
    const isShown = (el: Element): boolean => {
      if (el.closest("[aria-hidden='true'], [inert]")) return false;
      const box = el.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) return false;
      return el.checkVisibility({ visibilityProperty: true });
    };
    const seen = new Set<Element>();
    const found: { role: string; name: string }[] = [];
    for (const root of Array.from(document.querySelectorAll(scopeSelector))) {
      for (const el of Array.from(root.querySelectorAll(controlSelector))) {
        if (seen.has(el) || !isShown(el)) continue;
        seen.add(el);
        found.push({ role: implicitRole(el), name: nameOf(el) });
      }
    }
    return found;
  }, { scopeSelector: scope, controlSelector: CONTROL_SELECTOR });
}

const matches = (matcher: Matcher, value: string) =>
  typeof matcher === "string" ? matcher === value : matcher.test(value);
const describe = (role: string, name: Matcher) => `${role} ${typeof name === "string" ? JSON.stringify(name) : String(name)}`;
const isPresent = (entry: { role: Role; name: Matcher }, found: Found[]) =>
  found.some((control) => control.role === entry.role && matches(entry.name, control.name));

/** What the page shows that the inventory does not know, and what it requires that the page lacks. */
export function compareInventory(found: Found[], inventory: Inventory) {
  const known = [...inventory.controls, ...(inventory.excluded ?? [])];
  const unexpected = found
    .filter((control) => !known.some((entry) => entry.role === control.role && matches(entry.name, control.name)))
    .map((control) => describe(control.role, control.name));
  const missing = inventory.controls
    .filter((control) => !control.optional && !isPresent(control, found))
    .map((control) => describe(control.role, control.name));
  return { unexpected: [...new Set(unexpected)].sort(), missing };
}

/** Polls until the page shows exactly the declared inventory (data may still be loading). */
export async function expectInventory(page: Page, inventory: Inventory, timeout: number): Promise<Found[]> {
  let found: Found[] = [];
  await expect.poll(async () => {
    found = await enumerateControls(page, inventory.scope);
    return compareInventory(found, inventory);
  }, { message: `controls in ${inventory.scope} match the inventory`, timeout }).toEqual({ unexpected: [], missing: [] });
  return found;
}

/** Runs each present control's check, once per matching element, then re-reads the inventory. */
export async function checkInventory(
  page: Page, inventory: Inventory, options: { timeout: number; ready: () => Promise<void>; step: (title: string, body: () => Promise<void>) => Promise<void> },
): Promise<void> {
  const found = await expectInventory(page, inventory, options.timeout);
  const scope = page.locator(inventory.scope);
  for (const control of inventory.controls) {
    if (!isPresent(control, found)) continue;
    const locator = control.locate?.(scope)
      ?? scope.getByRole(control.role, { name: control.name, exact: typeof control.name === "string" });
    const count = await locator.count();
    expect(count, `${describe(control.role, control.name)} was enumerated, so its locator finds it`).toBeGreaterThan(0);
    for (let index = 0; index < count; index++) {
      await options.step(`${describe(control.role, control.name)}${count > 1 ? ` #${index + 1}` : ""}`, async () => {
        await control.check(page, locator.nth(index), scope);
        if (control.leavesPage) await options.ready();
      });
    }
  }
  // After every check the page is back at rest: its controls are still there
  // and nothing unknown has appeared. A session-ending check leaves nothing to read.
  if (inventory.controls.some((entry) => entry.endsSession)) return;
  const reread = await enumerateControls(page, inventory.scope);
  expect(reread.length, `the controls in ${inventory.scope} are still shown after the checks`).toBeGreaterThan(0);
  const after = compareInventory(reread, { ...inventory, controls: inventory.controls.map((entry) => ({ ...entry, optional: true })) });
  expect(after.unexpected, "no unknown control appeared after the checks").toEqual([]);
}

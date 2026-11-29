/**
 * Control inventory (R18 / NEW-37): enumerate every control a page really
 * shows in its scope (the whole page content, less the regions and elements
 * the inventory excludes by selector with a reason), and compare them with
 * the inventory the spec declares. A control on the page that the inventory
 * neither checks nor excludes (with a reason) is a failure, so a new or dead
 * control cannot slip in unseen; a required control the page no longer shows
 * is a failure too, before the checks and after them.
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
/** Part of the page left out of the enumeration, by CSS selector, with the reason. */
export interface ExcludedPart { selector: string; reason: string }

export interface Inventory {
  /** CSS selector for the regions to enumerate (a union is fine). */
  scope: string;
  controls: Control[];
  excluded?: Excluded[];
  /** Regions inside the scope whose controls are not enumerated (another inventory or spec owns them). */
  excludedRegions?: ExcludedPart[];
  /** Elements that match the control selector but are not controls of their own (their children still count). */
  excludedElements?: ExcludedPart[];
  /** Controls that must not exist anywhere on the page (a removed dead control), with the reason. */
  absent?: Excluded[];
}

const CONTROL_SELECTOR = [
  "button", "a[href]", "select", "textarea", "input:not([type=hidden])",
  "[role=button]", "[role=link]", "[role=tab]", "[role=combobox]", "[role=radio]",
  "[role=checkbox]", "[role=switch]", "[role=menuitem]", "[role=textbox]", "[role=searchbox]",
].join(", ");

/** Every visible control inside `scope`, with its role and accessible name, in document order. */
export async function enumerateControls(
  page: Page, inventory: Pick<Inventory, "scope" | "excludedRegions" | "excludedElements">,
): Promise<Found[]> {
  const regions = (inventory.excludedRegions ?? []).map((part) => part.selector);
  const elements = (inventory.excludedElements ?? []).map((part) => part.selector);
  return page.evaluate(({ scopeSelector, controlSelector, regions, elements }) => {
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
        if (regions.some((selector) => el.closest(selector)) || elements.some((selector) => el.matches(selector))) continue;
        seen.add(el);
        found.push({ role: implicitRole(el), name: nameOf(el) });
      }
    }
    return found;
  }, { scopeSelector: inventory.scope, controlSelector: CONTROL_SELECTOR, regions, elements });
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
    found = await enumerateControls(page, inventory);
    return compareInventory(found, inventory);
  }, { message: `controls in ${inventory.scope} match the inventory`, timeout }).toEqual({ unexpected: [], missing: [] });
  return found;
}

const PIN_ATTRIBUTE = "data-inventory-target";
let pinCount = 0;

/**
 * The element `found` resolves to now, by an attribute set on it. A check's
 * target must stay addressable while its own menu or dialog is open: a modal
 * Radix menu marks the rest of the page aria-hidden, which a role query skips.
 */
async function pin(page: Page, found: Locator): Promise<Locator> {
  pinCount += 1;
  const key = `t${pinCount}`;
  await found.evaluate((element, [attribute, value]) => element.setAttribute(attribute, value), [PIN_ATTRIBUTE, key] as const);
  return page.locator(`[${PIN_ATTRIBUTE}="${key}"]`);
}

/**
 * Runs each present control's check, once per matching element, then re-reads
 * the inventory: in the state the checks leave, the page must again show every
 * required control and nothing unknown. A session-ending check (Logout) must
 * be the last control, and the re-read runs just before it.
 */
export async function checkInventory(
  page: Page, inventory: Inventory, options: { timeout: number; ready: () => Promise<void>; step: (title: string, body: () => Promise<void>) => Promise<void> },
): Promise<void> {
  const found = await expectInventory(page, inventory, options.timeout);
  for (const gone of inventory.absent ?? []) {
    const anywhere = page.getByRole(gone.role, { name: gone.name, exact: typeof gone.name === "string" });
    await expect(anywhere, `${describe(gone.role, gone.name)} is not on the page: ${gone.reason}`).toHaveCount(0);
  }
  const enders = inventory.controls.filter((entry) => entry.endsSession);
  expect(enders.every((entry) => entry === inventory.controls.at(-1)), "only the last control may end the session").toBe(true);
  const reread = () => options.step("re-read the inventory", async () => { await expectInventory(page, inventory, options.timeout); });
  const scope = page.locator(inventory.scope);
  for (const control of inventory.controls) {
    if (control.endsSession) await reread();
    if (!isPresent(control, found)) continue;
    const locator = control.locate?.(scope)
      ?? scope.getByRole(control.role, { name: control.name, exact: typeof control.name === "string" });
    // A closing dialog's aria-hidden on its siblings can outlive the dialog for
    // a moment, and a role query skips aria-hidden elements: wait it out.
    await expect.poll(() => locator.count(), {
      message: `${describe(control.role, control.name)} was enumerated, so its locator finds it`, timeout: options.timeout,
    }).toBeGreaterThan(0);
    const count = await locator.count();
    for (let index = 0; index < count; index++) {
      await options.step(`${describe(control.role, control.name)}${count > 1 ? ` #${index + 1}` : ""}`, async () => {
        await control.check(page, await pin(page, locator.nth(index)), scope);
        if (control.leavesPage) await options.ready();
      });
    }
  }
  if (enders.length === 0) await reread();
}

import type { Locator, Page } from "@playwright/test";

/**
 * Opens a Radix/shadcn `<Select>` via its trigger and clicks the option with
 * the given accessible name. The app has no native `<select>` elements, so
 * `page.selectOption()` never applies here: the trigger renders with
 * `role="combobox"` and, once opened, Radix portals a listbox of
 * `role="option"` items to the end of `<body>`.
 */
export async function selectRadixOption(
  page: Page,
  trigger: Locator,
  optionName: string | RegExp,
): Promise<void> {
  await trigger.click();
  await page.getByRole("option", { name: optionName }).click();
}

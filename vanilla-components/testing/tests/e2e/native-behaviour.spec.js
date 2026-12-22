// The behaviour the components take from the platform rather than from their own JS:
// implicit anchors, focusgroup arrow keys, <progress> and <button> semantics, and the
// stylesheet wait in lib/component.js. Each needs a real browser to prove.
// Where an engine lacks a feature, the test asserts the fallback compat.md promises.
import { test, expect } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.goto("/preview.html");
  await page.evaluate(() => {
    const host = document.createElement("div");
    host.id = "host";
    Object.assign(host.style, { position: "fixed", left: "400px", top: "300px" });
    document.body.append(host);
  });
});

/** True where the engine has focusgroup. Without it each item is its own tab stop.
 * @param {import("@playwright/test").Page} page */
const hasFocusgroup = (page) => page.evaluate(() => "focusGroup" in HTMLElement.prototype);

/** Append a <button id="trigger"> that carries both a tooltip and a menu.
 * @param {import("@playwright/test").Page} page */
const mountTrigger = (page) => page.evaluate(async () => {
  const { createTooltip } = await import("/components/tooltip/tooltip.js");
  const { createMenu } = await import("/components/menu/menu.js");
  const trigger = document.createElement("button");
  trigger.id = "trigger";
  trigger.textContent = "Actions";
  document.getElementById("host")?.append(trigger);
  const controller = new AbortController();
  await createTooltip(trigger, { content: "More actions" }, controller.signal);
  await createMenu(trigger, {
    items: [{ id: "open", label: "Open", disabled: true }, { id: "edit", label: "Edit" }, { id: "share", label: "Share" }],
  }, controller.signal);
  Object.assign(window, { __abort: () => controller.abort() });
});

test("a tooltip and a menu on one trigger both sit against it", async ({ page }) => {
  await mountTrigger(page);
  const trigger = page.locator("#trigger");
  const anchor = await trigger.boundingBox();

  await trigger.hover();
  const tip = page.getByRole("tooltip");
  await expect(tip).toBeVisible();
  expect((await tip.boundingBox())?.y, "tip below the trigger").toBeGreaterThanOrEqual(anchor.y + anchor.height);

  await trigger.click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  const box = await menu.boundingBox();
  expect(box?.y, "menu below the trigger").toBeGreaterThanOrEqual(anchor.y + anchor.height);
  expect(box?.x, "menu starts at the trigger").toBeCloseTo(anchor.x, 0);
});

/** The description the browser computes. Playwright's own matcher reads only the
 * aria-describedby attribute, and the tooltip sets the element reflection. Only
 * Chromium shows its accessibility tree, so the other engines read the reflection.
 * @param {import("@playwright/test").Page} page */
async function triggerDescription(page) {
  if (page.context().browser()?.browserType().name() !== "chromium") {
    return page.locator("#trigger").evaluate((el) => el.ariaDescribedByElements?.map((d) => d.textContent).join(" ") ?? "");
  }
  const client = await page.context().newCDPSession(page);
  const { nodes } = await client.send("Accessibility.getFullAXTree");
  return nodes.find((n) => n.role?.value === "button" && n.name?.value === "Actions")?.description?.value ?? "";
}

test("a tooltip describes its trigger until it is disposed", async ({ page }) => {
  await mountTrigger(page);
  expect(await triggerDescription(page)).toBe("More actions");
  await page.evaluate(() => (/** @type {any} */ (window)).__abort());
  expect(await triggerDescription(page)).toBe("");
});

test("a menu that hands focus back to a trigger with a tooltip throws nothing", async ({ page }) => {
  /** @type {string[]} */ const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await mountTrigger(page);
  await page.locator("#trigger").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Edit" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip"), "keyboard focus is back, so the tip shows").toBeVisible();
  await page.locator("#trigger").click();
  await page.getByRole("menuitem", { name: "Share" }).click();
  await expect(page.locator("#trigger")).toBeFocused();
  expect(errors).toEqual([]);
});

test("an open menu takes focus on its first enabled item, and the keyboard walks it", async ({ page }) => {
  await mountTrigger(page);
  const arrows = await hasFocusgroup(page);
  await page.locator("#trigger").click();
  await expect(page.getByRole("menuitem", { name: "Edit" })).toBeFocused();
  await page.keyboard.press(arrows ? "ArrowDown" : "Tab");
  await expect(page.getByRole("menuitem", { name: "Share" })).toBeFocused();
  if (arrows) {
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menuitem", { name: "Edit" }), "wraps past the disabled item").toBeFocused();
  }
  await page.keyboard.press("Escape");
  await expect(page.locator("#trigger"), "Esc hands focus back").toBeFocused();
});

test("a segmented control is one tab stop, entered at the active option", async ({ page }) => {
  const arrows = await hasFocusgroup(page);
  await page.evaluate(async () => {
    const { createSegmentedControl } = await import("/components/segmented-control/segmented-control.js");
    const before = document.createElement("button");
    before.textContent = "before";
    const after = document.createElement("button");
    after.textContent = "after";
    const { el } = await createSegmentedControl({
      options: [{ id: "a", label: "All" }, { id: "b", label: "Passing" }, { id: "c", label: "Failing" }],
      current: "b",
    });
    document.getElementById("host")?.append(before, el, after);
    before.focus();
  });
  await page.keyboard.press("Tab");
  if (!arrows) {
    await expect(page.getByRole("tab", { name: "All" }), "each option is a tab stop").toBeFocused();
    await page.keyboard.press("Tab");
  }
  await expect(page.getByRole("tab", { name: "Passing" })).toBeFocused();
  await page.keyboard.press(arrows ? "ArrowRight" : "Tab");
  await expect(page.getByRole("tab", { name: "Failing" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "after" })).toBeFocused();
});

test("a selectable stat-card works from the keyboard", async ({ page }) => {
  await page.evaluate(async () => {
    const { createStatCard } = await import("/components/stat-card/stat-card.js");
    const { el } = await createStatCard({ label: "Runs", value: 3, onSelect: () => { document.title = "selected"; } });
    document.getElementById("host")?.append(el);
  });
  const card = page.getByRole("button", { name: "Runs 3" });
  await card.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveTitle("selected");
});

test("progress exposes a named progressbar, and holds its range on a bad value", async ({ page }) => {
  const positions = await page.evaluate(async () => {
    const { createProgress } = await import("/components/progress/progress.js");
    const { el, setValue } = await createProgress({ value: 40, label: "Uploading" });
    document.getElementById("host")?.append(el);
    const bar = /** @type {HTMLProgressElement} */ (el.querySelector("progress"));
    return [40, 400, -5, NaN].map((v) => { setValue(v); return bar.position; });
  });
  expect(positions).toEqual([0.4, 1, 0, 0]);
  await expect(page.getByRole("progressbar", { name: "Uploading" })).toBeVisible();
});

test("a component is styled by the time create resolves", async ({ page }) => {
  // Hold the sheet back so the template always wins the race.
  await page.route("**/side-nav.css", async (route) => {
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    await route.continue();
  });
  const display = await page.evaluate(async () => {
    const { createSideNav } = await import("/components/side-nav/side-nav.js");
    const { el } = await createSideNav({ groups: [] });
    document.getElementById("host")?.append(el);
    return getComputedStyle(el).display;
  });
  expect(display, "side-nav.css sets flex, the UA default is block").toBe("flex");
});

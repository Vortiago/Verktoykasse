// #51 — shell.js routes on real URLs: a view link swaps the view in the same
// document, a deep link boots through serve.mjs's index.html answer, and every
// other navigation stays with the browser.
import { test, expect } from "@playwright/test";

const msg = (page) => page.getByTestId("msg");
const link = (page, name) => page.getByRole("link", { name, exact: true });
// A mark on `window` survives a swap and not a page load.
const markDocument = (page) => page.evaluate(() => { window.__sameDocument = true; });
const sameDocument = (page) => page.evaluate(() => window.__sameDocument === true);

test("a view link swaps in the same document, and back and forward follow", async ({ page }) => {
  await page.goto("/");
  await expect(msg(page)).toHaveText("Home OK");
  await markDocument(page);

  await link(page, "Tall").click();
  await expect(msg(page)).toHaveText("Tall OK");
  await expect(page).toHaveURL("/tall");
  await expect(link(page, "Tall")).toHaveAttribute("aria-current", "page");
  await expect(link(page, "Home")).not.toHaveAttribute("aria-current");

  await page.goBack();
  await expect(msg(page)).toHaveText("Home OK");
  await page.goForward();
  await expect(msg(page)).toHaveText("Tall OK");
  expect(await sameDocument(page)).toBe(true);
});

for (const path of ["/tall", "/tall/", "/#/tall"]) {
  test(`${path} opens its view directly`, async ({ page }) => {
    await page.goto(path);
    await expect(msg(page)).toHaveText("Tall OK");
    await expect(link(page, "Tall")).toHaveAttribute("aria-current", "page");
  });
}

test("a fragment and a query keep the view mounted", async ({ page }) => {
  await page.goto("/tall");
  await expect(msg(page)).toHaveText("Tall OK");
  await msg(page).evaluate((el) => { el.textContent = "still mounted"; });

  await link(page, "To the end").click();
  await expect(page.locator("#end")).toBeInViewport();
  await link(page, "Page 2").click();
  await expect(page).toHaveURL("/tall?page=2");
  await expect(msg(page)).toHaveText("still mounted");
});

test("a new view starts at the top, and back restores the scroll position", async ({ page }) => {
  await page.goto("/tall");
  await expect(msg(page)).toHaveText("Tall OK");
  await page.locator("#end").scrollIntoViewIfNeeded();
  const before = await page.evaluate(() => scrollY);
  expect(before).toBeGreaterThan(1000);

  await page.locator("#end").click();
  await expect(msg(page)).toHaveText("Home OK");
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
  await page.goBack();
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(before);
});

test("a file link and a reload stay with the browser", async ({ page }) => {
  await page.goto("/tall");
  await expect(msg(page)).toHaveText("Tall OK");
  await markDocument(page);
  await page.evaluate(() => location.reload());
  await expect.poll(() => sameDocument(page).catch(() => true)).toBe(false);
  await expect(msg(page)).toHaveText("Tall OK");

  await link(page, "A file").click();
  await expect(page).toHaveURL("/preview.html");
  await expect(page.locator("#rail")).toBeAttached();
});

test("a view that loads late does not replace the one opened after it", async ({ page }) => {
  let release = () => {};
  const held = new Promise((resolve) => { release = () => resolve(undefined); });
  await page.route("**/views/tall.js", async (route) => { await held; await route.continue(); });
  await page.goto("/home");
  await expect(msg(page)).toHaveText("Home OK");

  await link(page, "Tall").click();
  await expect(page).toHaveURL("/tall");
  await link(page, "Home").click();
  const loaded = page.waitForResponse("**/views/tall.js");
  release();
  await (await loaded).finished();
  // The import resolves in a task after the response, so let the page run on.
  await page.evaluate(() => new Promise((resolve) => { setTimeout(resolve, 200); }));
  await expect(msg(page)).toHaveText("Home OK");
});

test("a view whose module fails to load reaches the errbar", async ({ page }) => {
  await page.route("**/views/tall.js", (route) => route.abort());
  await page.goto("/home");
  await link(page, "Tall").click();
  await expect(page.locator("#errbar")).toBeVisible();
});

test("without the Navigation API, a view link is a page load that still works", async ({ page }) => {
  await page.addInitScript(() => { Object.defineProperty(window, "navigation", { value: undefined }); });
  await page.goto("/home");
  await expect(msg(page)).toHaveText("Home OK");
  await markDocument(page);
  await link(page, "Tall").click();
  await expect(msg(page)).toHaveText("Tall OK");
  expect(await sameDocument(page)).toBe(false);
});

test("serve.mjs answers a view path with the app, and a missing file with a 404", async ({ request }) => {
  const view = await request.get("/any/view");
  expect(view.status()).toBe(200);
  expect(view.headers()["content-type"]).toContain("text/html");
  expect((await request.get("/missing.js")).status()).toBe(404);
  expect((await request.get("/api/missing")).status()).toBe(404);
  // Only /api itself is the API: a view id may start with the same letters.
  expect((await request.get("/api-keys")).status()).toBe(200);
});

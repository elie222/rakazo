import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

const product = (title: string, price: string, store: string) => ({
  title,
  price,
  store,
  href: `https://${store.toLowerCase().replace(/ /g, "")}.example.test/${title.split(" ")[0]?.toLowerCase()}`,
  images: ["https://images.example.test/item.png"],
});
const items = [
  product("Trail tumbler", "$24.00", "Trail Supply"),
  product("Metro travel mug", "$30.00", "Metro Goods"),
];

for (const theme of ["light", "dark"] as const) {
  test(`adds products from two stores to the cart and checks out in ${theme}`, async ({
    page,
  }, testInfo) => {
    await page.emulateMedia({ colorScheme: theme });
    await signup(page, `cart-${theme}-${Date.now()}@rakazo.test`, "password12", "Cart");
    await completeOnboarding(page);
    await page.goto("/app");
    await page.waitForURL(/\/app\/[^/]+$/);

    // A bot product card, read the way the open chat reads its messages.
    await page.route(/\/rpc\/(bootstrap|threads\/get)$/, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      const thread = body.json?.thread ?? body.json;
      if (thread?.threadId) {
        thread.messages.push({
          id: "msg-cart-products",
          threadId: thread.threadId,
          seq: Number(thread.cursor ?? 0) + 1,
          role: "bot",
          botId: thread.botId,
          blocks: [{ kind: "products", items }],
          createdAt: new Date().toISOString(),
        });
      }
      await route.fulfill({ response, json: body });
    });
    // The server keeps the cart on that message; this keeps it for the card the test made up.
    let cart: Array<{ index: number; entryId: string }> = [];
    let nextId = 0;
    await page.route(/\/rpc\/threads\/(cart|addCartItem|clearCart)$/, async (route) => {
      const procedure = new URL(route.request().url()).pathname.split("/").at(-1);
      const input = route.request().postDataJSON()?.json ?? {};
      expect(input.expectedThreadId).toBeTruthy();
      if (procedure === "addCartItem") {
        if (!cart.some(({ index }) => index === input.index))
          cart.push({ index: input.index, entryId: `entry-${++nextId}` });
      }
      if (procedure === "clearCart")
        cart = cart.filter(({ entryId }) => !input.only.includes(entryId));
      await route.fulfill({
        json: {
          json:
            procedure === "cart"
              ? cart.map((entry) => ({
                  messageId: "msg-cart-products",
                  ...entry,
                  item: items[entry.index],
                }))
              : { ok: true },
        },
      });
    });
    await page.evaluate((theme) => localStorage.setItem("rakazo.uiAppearance", theme), theme);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

    const cartButton = page.getByTestId("chat-cart-button");
    await expect(cartButton).toBeHidden();
    await page.getByRole("button", { name: "Add Trail tumbler to cart" }).click();
    await page.getByRole("button", { name: "Add Metro travel mug to cart" }).click();
    await expect(cartButton).toHaveAccessibleName("Cart (2)");
    await expect(page.getByRole("button", { name: "Remove Trail tumbler from cart" })).toHaveText(
      "In cart",
    );
    await captureScreenshot(page, testInfo, `cart-cards-${theme}`);

    await cartButton.click();
    const sheet = page.getByTestId("chat-cart-sheet");
    await expect(sheet.getByText("Metro Goods")).toBeVisible();
    await expect(sheet.getByText("$30.00")).toBeVisible();
    await captureScreenshot(page, testInfo, `cart-sheet-${theme}`);

    await sheet.getByTestId("chat-cart-checkout").click();
    await expect(sheet).toBeHidden();
    await expect(cartButton).toBeHidden();
    const draft = page.getByRole("combobox", { name: /^Message/ });
    const [listings] = (await draft.inputValue()).split("\n\n");
    expect(
      listings
        ?.split("\n")
        .slice(1, -1)
        .map((line) => JSON.parse(line)),
    ).toEqual(items.map(({ title, price, href: url }) => ({ title, price, url })));
    await captureScreenshot(page, testInfo, `cart-checkout-${theme}`);

    await page.getByRole("button", { name: "Add Trail tumbler to cart" }).click();
    await expect(cartButton).toHaveAccessibleName("Cart (1)");
    await expect(sheet).toBeHidden();
    await cartButton.click();
    // Another member replaces the same product before the sheet receives the update.
    const replacement = { index: 0, entryId: `entry-${++nextId}` };
    cart = [replacement, { index: 1, entryId: `entry-${++nextId}` }];
    const removed = page.waitForResponse(/\/rpc\/threads\/clearCart$/);
    await sheet.getByRole("button", { name: "Remove Trail tumbler from cart" }).click();
    await removed;
    expect(cart).toContainEqual(replacement);
    // The open sheet hides the button behind it from assistive technology, so read its label.
    await expect(cartButton).toHaveAttribute("aria-label", "Cart (2)");
    await expect(sheet.getByRole("button", { name: "Clear", exact: true })).toBeEnabled();
    await sheet.getByRole("button", { name: "Clear", exact: true }).click();
    await expect(cartButton).toBeHidden();
    await page.getByRole("button", { name: "Add Metro travel mug to cart" }).click();
    await expect(cartButton).toHaveAccessibleName("Cart (1)");
    await expect(sheet).toBeHidden();
  });
}

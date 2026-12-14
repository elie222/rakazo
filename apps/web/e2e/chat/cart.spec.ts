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
    let cart: number[] = [];
    await page.route(/\/rpc\/threads\/(cart|setCartItem|clearCart)$/, async (route) => {
      const procedure = new URL(route.request().url()).pathname.split("/").at(-1);
      const input = route.request().postDataJSON()?.json ?? {};
      if (procedure === "setCartItem")
        cart = input.inCart
          ? [...new Set([...cart, input.index])]
          : cart.filter((index) => index !== input.index);
      if (procedure === "clearCart") cart = [];
      await route.fulfill({
        json: {
          json:
            procedure === "cart"
              ? cart.map((index) => ({ messageId: "msg-cart-products", index, item: items[index] }))
              : { ok: true },
        },
      });
    });
    await page.reload();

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
    await expect(page.getByRole("combobox", { name: /^Message/ })).toHaveValue(
      /Buy "Trail tumbler" for \$24\.00: .+\nBuy "Metro travel mug" for \$30\.00: /,
    );
    await captureScreenshot(page, testInfo, `cart-checkout-${theme}`);
  });
}

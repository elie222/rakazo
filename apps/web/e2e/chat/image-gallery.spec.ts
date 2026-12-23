import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

const images = [
  {
    name: "first.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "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",
      "base64",
    ),
  },
  {
    name: "second.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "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",
      "base64",
    ),
  },
];

const pictures = [
  images[0]!,
  images[1]!,
  {
    name: "third.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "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",
      "base64",
    ),
  },
  {
    name: "fourth.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAPAAAAFACAMAAAC1NgFhAAAAElBMVEWGOBqiVy+8c0K/glvinWDDe0hwJYslAAAJpklEQVR42u1cjdLjKghV0fd/5Z02UQ+gielPvh3KmTtNVEQOINru7g3B4XA4HA6Hw+FwOBwOh8PhcDgcDofD4XA4HA6Hw+FwOBwOh8PhcDgcDofD4fgLxOdHbK+smzf311jlWe9M/lC/1CPlzsZfsX/SsffEqASA8JL8kf4qLqfFyVOOv2L/QEGMt/X3LuaA1j4Zv7auEolSbUsV2R8uyh/rf/25ar+a1eIv98ykP1yU1/0j149prLTP1gVHbA2e8NsujSDC+qMoOavyA/3SruvtNft7q75rZ0e5jXr/R+XfS+yX7FEbtPXHSf/H5PvQFqfr7XV7mhw+o2h/u78ZxaWX26vr8ifoEE1mmNwPuv9MPsrp7xNetL8/IbnarYb7r2sdEQqC18X5mHXtQsMS/Xi8p/CqvYNU0OGPnKCSf30+sA57hMDq83EgrLSP7RVnVuTKodJVr0Ulj4quz+dOeq3dljpdT91KZJzQjWyJwan22vx3CUMOL6wHNVwbwU89vivk1eKd+boihBjAcavjUfXp9WRadq8NCk+9EMoC8N58MCnydozXxmUZHa2HqSdiozmJVB0Vp+vz+UWBpWML0dF4rxV4Lk/XCyAv6xpEr1WDiArajLfmy8NxclYejA9iPV0voB6lEl8kN7Hq6/MxYiJloMbOx/nGOVuPeU50QGkXK4jR9+a/B7F6K1Wz9fDGo29oyrAQ9FNU6svzYQwDItqz8avrBbjMiPKjnNi3/UT+9fnitjAsOEfj6+t9JK0+iDN73rY3DPVM/HXQG96c/x7hC+v9bxH+OpywdThh63DC1uGErcMJW4cTtg4nbB1O2DqcsHU4YetwwtbhhK3DCVuHE7YOJ2wdTtg6nLB1OGHrcMLW8aOEU0qPj9qZRPub49t7l9mbKcrBLs7mXZUPz8fW6DOx/eXxyGwU5g3sjsxBwm0L8gHiUBcV7RvGU0pERDmnxIl0Kn1Kdxh8LsuHxIbQnnva1cgHXU04PTvkPkwoc1E+yMX/ph1T3vju0enxApEomaT2WJcPPdN4UbmzHeMzvBth2JM6/1mi7nXumnyLMNS6W9ulEMWy8c1zj6h6oGvBmnxoR0RCL93XLkSUdr7Us7Qz4D09XUejC/JBpFq8u11S2fP5EWC0ckvvTqS+JZC6Li8J/8FervmsCEdGSTLhncvyoXbhNvtmG4lvaHxzoWZbu3WN7mN9i2LsRHmayIc96HFq8HfG44BvJkqpz227nV8k2QUjqZEz+ZrSbIEUccHvjG+mlpIxwFT6fRpNxvKDGdrOYJ4zR/IBzGgplGISoh8eb3sL+eZEVAq7b+J3Cr0b2g4RhA/lQ2QRYJogvb4yHlN6FuhapVO7K/J7MbuERuDTt2n971w+pBFiOsab482csu1cIIyOgU0x1hIHMmfyAXYV849of3S8gfGlxG4IsAmSTtqmD0fxijGTH0f4plg/abZ7x7rSdxBEFkFWRdH+7Djtke0HExFUM1l32VEW4dnldWLHgbyo0ngMdNFvjO98S6/URNI9WHLYCGfMScKeSAP5s5T+Gna+pb71a8d38WeE9/gWyGibhMuT5EYTqD+CXYpFwqk0vpTwcnkP379K6cY3walkmDCcu61GJ6MRJqKCRUpfO4wRLvuNg36FcOVbaEvhHyC871jq5do04SLotZpllTCJcNZT2Cxhmb43Z/TthGU0765ZdxPml0hqv3ZkuulmeTPh/caxcyuMMBm8adUbRyn0+OIPhInI4NfDAtyKCLAtwo/9CewaRWg9gk5mvg8/f8jhfMewQ5hohfAdOX0P4TW+txzG9xWthQDfcRjfRnglo+mGs/g2wvVHSdqBv0jXXX7HD5f3RVgRLo3wg+jzHDZFmPB944y5fJcdT8I1lR6P+ob92CPlV+c/CNcf4YmeAWX3LBldudLMHlh7+JT2BZj+7Ob7aOuRClB+dT6V3t5SmN+6UvuZdm742J6zJ7cvFIZdUZFIZdKfVueT6KUsCO8MRuud2dOeKQ3baF8okJf4xM8tGUEhk3t5fuXL57ck3ORn+johvhF0m9s1JFzaH3oBKQjoGeHF+Y1wGe05IDzTxxwI4Ry2kfAfIcOpdBv+kDD9GmH8MvxbhG8N8Z8RxnPYCZskLL4H/wzhx5X6NwjT/mPlz6T0/q34EeHfIHzz+fsfEL61Vv094UI/RJj2LfwzhP8SgXm6/6JYrva/O/9Tz7P1AppcD4oCx8ZZ/yfmv0fw2nqBfgxO2DqcsHU4YetwwtbhhK3DCVuHE7YOJ2wd/zvh/FOEc/u78nORDxM+XfBmecn0bL4eD/CHeHnwvnfw5yfl9b8M6H93S/5DAT6X6BV7QvVBFxy198+BBL5Ux1fl6OO5fm6ljpEaZ+ud6UfbH50BPfXorsO9nXE2ce+OEyfv/0chGaWJfqUxg8bheMa1jvU3O3apgAGn5hNJpvYCIW7Uo5VrjDnVY/28NGGK63WBXltvRT9+fpAwKBaJvWKQSmKQHqQ5SZecORQI97EmjO26N8EIEBD7Si1FZ/rl4cN2tYpwa/Gidaif54wgnIW35G7iEcmHhPv+PNIPhDr9MeF8Tniov/bthJkfdOIqcsNUQtP5cbSgHzKHxaTXSRUnLNvH+nnOUQ7cWXL9QaaxvYonBqMwCf5Ifx5lR+bOY0rFesf6B4QH9PT07k3Vj5zmnp3pZ/EarKPHmQ9P9fOTO3PCOqIE5X90FmY0g6T3R/pGbUxNuc5gXKx3aj8LT1BzVLtmUe8fFIgsXVGrzJl+Vg9IryPH5Xqn9oPDct6Ppa4Al80CyhGwRD8ZmSRU1WP9ihCr13x8uN5cvwhd4D6WNVidLNXj7MTT9yFM13P9wjk0ipm82YutNdUvT7DtpgVJo9uMct+dyBfSWx1XK/qnW4RFCc5gcdM60N9ToKe08I1qs0t+5nrYVYClX+akZvoVFbWN+Lheb0E/vIXM9qI6b+Gr0oBxHs3Usof683yi6NNH8YL+LPItZFEQhgViaMsqjvWjMV/Sz5SHevvru563Ge1R2E7fj/WjRXfoD9wJs2eNA8GX7LX3/01/yBx00n4lEP+V/sB75VlEeMignkmhGPcf6R/X6A/rh686MsLm4YStwwlbhxO2DidsHU7YOpywdThh63DC1uGErcMJW4cTtg4nbB1O2DqcsHU4YetwwtbhhK3DCVuHE7YOJ2wdTtg6nLB1OGHrcMLW4YStwwlbhxO2DidsHU7YOpywdThh63DC1uGErcMJW4cTtg4nbB1O2DqcsHU4YetwwtbhhK3DCVuHE7YOJ2wdTtg6/gH6P705TQhVPAAAAABJRU5ErkJggg==",
      "base64",
    ),
  },
];

test("a chat's pictures open in one lightbox that moves between them", async ({
  page,
}, testInfo) => {
  await signup(page, `image-gallery-${Date.now()}@rakazo.test`, "password12", "Image Viewer");
  await completeOnboarding(page);
  const composer = page.getByRole("combobox", { name: /Message/ });
  await expect(composer).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles(pictures);
  for (const picture of pictures) {
    await expect(
      page.getByRole("button", { name: `Remove ${picture.name}`, exact: true }),
    ).toBeVisible();
  }
  await composer.fill("Four pictures");
  await composer.press("Enter");

  const transcript = page.getByTestId("transcript");
  await expect(transcript.getByRole("button", { name: "Show first.png" })).toBeVisible();
  await expect(transcript.getByRole("button", { name: "Show second.png" })).toBeVisible();
  const counter = transcript.getByRole("button", { name: "Show all 4 pictures" });
  await expect(counter).toHaveText("+2");
  // The tiles start empty and fill in once their picture arrives.
  await expect(transcript.getByRole("img", { name: "first.png" })).toBeVisible();
  await expect(transcript.getByRole("img", { name: "second.png" })).toBeVisible();
  await captureScreenshot(page, testInfo, "chat-image-row");

  await counter.click();
  const lightbox = page.getByRole("dialog", { name: "third.png" });
  await expect(lightbox).toBeVisible();
  await expect(lightbox.getByText("3 / 4")).toBeVisible();
  await expect(lightbox.getByRole("button", { name: "Show first.png" })).toBeVisible();
  await captureScreenshot(page, testInfo, "chat-image-lightbox");

  const picture = lightbox.getByRole("img", { name: "third.png" });
  const compact = (await picture.boundingBox())!;
  await lightbox.getByRole("button", { name: "Maximize" }).click();
  await expect
    .poll(async () => (await picture.boundingBox())!.height)
    .toBeGreaterThan(compact.height);
  await expect(picture).toHaveCSS("object-fit", "contain");
  await expect(lightbox.getByRole("button", { name: "Next image" })).toBeInViewport({ ratio: 1 });
  await captureScreenshot(page, testInfo, "chat-image-lightbox-maximized");
  await lightbox.getByRole("button", { name: "Restore" }).click();
  await expect.poll(async () => (await picture.boundingBox())!.height).toBe(compact.height);

  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("dialog", { name: "second.png" }).getByText("2 / 4")).toBeVisible();
  await page.getByRole("button", { name: "Previous image" }).click();
  await expect(page.getByRole("dialog", { name: "first.png" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("the sender can skip one image and still open it in the thread", async ({
  page,
}, testInfo) => {
  await signup(page, `image-skip-${Date.now()}@rakazo.test`, "password12", "Image Sender");
  await completeOnboarding(page);
  const composer = page.getByRole("combobox", { name: /Message/ });
  await page.locator('input[type="file"]').setInputFiles(images);
  for (const image of images) {
    await expect(page.getByRole("button", { name: `Remove ${image.name}` })).toBeVisible();
  }
  await composer.fill("Pictures to compare");
  await composer.press("Enter");

  const row = page
    .getByTestId("transcript")
    .locator("[data-message-id]")
    .filter({
      has: page
        .getByTestId("message-user-bubble")
        .getByText("Pictures to compare", { exact: true }),
    });
  await expect(row.getByRole("img", { name: "first.png" })).toBeVisible();
  await row.getByTestId("message-user-bubble").hover();
  await row.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Skip first.png for the model" }).click();

  const skipped = row.getByText("first.png will be skipped in future turns");
  await expect(skipped).toBeVisible();
  await expect(row.getByText("second.png will be skipped in future turns")).toHaveCount(0);
  await page.reload();
  await expect(skipped).toBeVisible();
  await skipped.evaluate((label) => label.scrollIntoView({ block: "center" }));
  await expect(skipped).toBeInViewport({ ratio: 1 });
  await captureScreenshot(page, testInfo, "chat-skipped-image");
  await row.getByRole("button", { name: "Show first.png" }).click();
  await expect(page.getByRole("dialog", { name: "first.png" })).toBeVisible();
});

import { test, expect } from "@playwright/test";
import { deskReady, openBook, openShelf } from "./room.mjs";

test.beforeEach(async ({ page }) => {
  page.setDefaultTimeout(10_000);
  await page.context().route("**/*", route => {
    const url = new URL(route.request().url());
    return ["localhost", "127.0.0.1"].includes(url.hostname) ? route.continue() : route.abort();
  });
});

const weeklyPolicy = page => page.getByText(/^Nguồn học h[ằà]ng tuần$/);
const newsletter = page => page.locator("summary").filter({ hasText: /^Bản tin OpenAI Agents SDK đã đăng ký$/ });
const sdkBookTitle = project => project === "iphone-13" ? "Sổ SDK Safari" : "Sổ SDK Chrome";

test("the permitted shared shelf omits weekly source information on language and knowledge notebooks", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Quản trị thử" }).click();
  await deskReady(page);
  await openShelf(page);
  await page.getByLabel("Chọn sổ của người học").selectOption("demo-ech");
  for (const title of ["Deutsch", "Toán 7"]) {
    const shared = page.waitForResponse(response => {
      const { pathname, searchParams } = new URL(response.url());
      return /^\/api\/subjects\/sub_[a-f0-9]{20}$/.test(pathname) &&
        searchParams.get("view") === "book" && searchParams.get("learner") === "demo-ech";
    });
    await openBook(page, title);
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    expect((await (await shared).json()).book.weeklyAiReferences).toBeNull();
    await expect(weeklyPolicy(page)).toHaveCount(0);
    await expect(newsletter(page)).toHaveCount(0);
    await page.locator("a.lh-editorial-back").click();
  }
});

test("the owner's notebooks omit weekly source information and still allow stopping the existing SDK subscription", async ({ page }, info) => {
  test.setTimeout(60_000);
  const commands = [];
  page.on("request", req => {
    if (req.method() === "PUT" && new URL(req.url()).pathname.endsWith("/weekly-ai-references")) {
      commands.push(req.postDataJSON());
    }
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Người học thử" }).click();
  await deskReady(page);

  const open = async title => {
    await openBook(page, title);
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    await expect(page.getByText("Chọn riêng sổ này", { exact: false })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Chọn sổ này để thử|Đồng ý bật cho sổ này/, includeHidden: true })).toHaveCount(0);
    await expect(weeklyPolicy(page)).toHaveCount(0);
  };
  const book = async () => {
    const id = new URL(page.url()).searchParams.get("sach");
    const result = await page.request.get("/api/subjects/" + id + "?view=book", { headers: { "X-LH-Profile": "demo-adult" } });
    expect(result.ok()).toBe(true);
    return (await result.json()).book;
  };

  await open("Sổ kiến thức chưa chọn");
  await expect(newsletter(page)).toHaveCount(0);
  expect((await book()).weeklyAiReferences).toMatchObject({ canDesignate: true, optedIn: false, version: 0 });

  await page.locator("a.lh-editorial-back").click();
  await open("Sổ đóng nguồn công khai");
  await expect(newsletter(page)).toHaveCount(0);
  expect((await book()).weeklyAiReferences).toBeNull();

  await page.locator("a.lh-editorial-back").click();
  const title = sdkBookTitle(info.project.name);
  await open(title);
  const optedIn = await book();
  expect(optedIn.weeklyAiReferences).toMatchObject({ optedIn: true, version: 1 });
  expect(commands).toEqual([]);
  await newsletter(page).click();
  await expect(page.getByText(/^Bản tin lấy thông tin phát hành công khai từ GitHub và không gửi dữ liệu học tập\.$/)).toBeVisible();
  await expect(page.getByRole("link", { name: /OpenAI Agents SDK for Python v0.12.0/ }))
    .toHaveAttribute("href", "https://github.com/openai/openai-agents-python/releases/tag/v0.12.0");
  await page.getByRole("button", { name: "Dừng nhận bản tin SDK" }).click();
  await expect(newsletter(page)).toHaveCount(0);
  const stopped = await book();
  expect(stopped.weeklyAiReferences).toMatchObject({ optedIn: false, version: 2 });
  expect(stopped.lessons).toEqual(optedIn.lessons);
  expect(commands).toEqual([{ action: "consent", enabled: false, version: 1 }]);

  await page.reload();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await expect(newsletter(page)).toHaveCount(0);
  await expect(weeklyPolicy(page)).toHaveCount(0);
});

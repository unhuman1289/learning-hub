import { expect, test } from "@playwright/test";
import { deskReady, openBook, openShelf } from "./room.mjs";

const bookId = "sub_88888888888888888888";
const readerId = "les_88888888888888888888";
const archivedId = "les_88888888888888888889";
const bookTitle = "Sổ Đức thử";
const lessonTitle = "Đọc thông báo thư viện";
const bookUrl = "/?sach=" + bookId;
const bookApi = "/api/subjects/" + bookId + "?view=book";
const active = page => page.locator('[data-notebook-primary="true"]');
const tabs = page => page.getByRole("navigation", {name:"Trang trong sổ"});

async function enter(page) {
  await page.route("**/api/ambient", route => route.fulfill({json:{weather:null, moon:null}}));
  await page.goto("/");
  await page.getByRole("button", {name:"Người học thử"}).click();
  await deskReady(page);
}

async function noOverflow(page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
}

test("one primary, lazy archive and keyboard navigation at 320, 390, 1366 and doubled text", async ({page}) => {
  const reads = [];
  page.on("request", req => { if (req.url().includes("view=completed")) reads.push(req.url()); });
  await enter(page);
  await openBook(page, bookTitle);
  await expect(active(page)).toHaveCount(1);
  await expect(active(page)).toHaveAccessibleName("Bắt đầu · " + lessonTitle);
  await expect(active(page)).toHaveAttribute("href", "/?bai2=" + readerId);
  await expect(tabs(page).getByRole("link", {name:"Bài học"})).toHaveAttribute("aria-current", "page");
  expect(reads).toEqual([]);

  for (const width of [320, 390, 1366]) {
    await page.setViewportSize({width, height:844});
    await noOverflow(page);
    expect((await active(page).boundingBox()).height).toBeGreaterThanOrEqual(44);
  }
  await page.setViewportSize({width:320, height:844});
  const zoom = await page.addStyleTag({content:"html {font-size:200% !important}"});
  await noOverflow(page);
  await zoom.evaluate(node => node.remove());

  const other = page.locator("summary").filter({hasText:"Bài khác trong sổ"});
  await other.focus();
  await other.press("Enter");
  await expect(other).toBeFocused();
  await expect(page.getByRole("link", {name:/Đổi giờ hẹn/})).toHaveAttribute("href", /\/\?noi=/);
  expect(reads).toEqual([]);

  const archive = page.locator("summary").filter({hasText:/^Bài cũ$/});
  await archive.focus();
  await archive.press("Enter");
  const month = page.locator("summary").filter({hasText:"Tháng 12/2025"});
  await month.press("Enter");
  const old = page.getByRole("link", {name:"Viết email đã xong"});
  await expect(old).toHaveAttribute("href", "/?bai2=" + archivedId);
  await old.focus();
  await old.press("Enter");
  await expect(page.getByRole("heading", {name:"Tổng kết bài"})).toBeVisible();
  await expect(page.locator("button[data-notebook-next]")).toHaveText("Bắt đầu · " + lessonTitle);
  await page.goBack();
  await expect(old).toBeFocused();
  await expect(page.getByRole("link", {name:"Tải Markdown"})).toBeVisible();
  await expect(page.getByRole("link", {name:"Tải CSV"})).toBeVisible();

  const path = tabs(page).getByRole("link", {name:"Đường học"});
  await path.focus();
  await path.press("Enter");
  await expect(page).toHaveURL(/trang=tien-do/);
  await expect(path).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("region", {name:"Đường học"})).toBeVisible();
  await expect(page.getByText("Tiến độ chi tiết")).toBeVisible();
  await expect(page.getByRole("dialog", {name:"Đường học"})).toHaveCount(0);
  await page.getByRole("link", {name:"Cài đặt sổ"}).press("Enter");
  await expect(page).toHaveURL(/trang=cai-dat/);
  const settings = page.getByRole("dialog", {name:"Cài đặt sổ"});
  await expect(settings).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await expect(page).toHaveURL(/trang=tien-do/);
  await expect(page.getByRole("link", {name:"Cài đặt sổ"})).toBeFocused();
  await tabs(page).getByRole("link", {name:"Bài học"}).press("Enter");
  await expect(active(page)).toBeVisible();

  await page.goto(bookUrl + "&trang=muc-luc");
  await expect(page.getByRole("link", {name:"Tải CSV"})).toBeVisible();
});

test("a stale primary is refreshed without opening a different lesson or issuing a write", async ({page}) => {
  await enter(page);
  await page.goto(bookUrl);
  await expect(active(page)).toHaveAccessibleName("Bắt đầu · " + lessonTitle);
  const writes = [];
  page.on("request", req => { if (req.method() !== "GET") writes.push(req.url()); });
  await page.route(bookApi, async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.today = data.today.filter(item => item.lessonId !== readerId);
    await route.fulfill({response, json:data});
  });
  await active(page).press("Enter");
  await expect(page.getByRole("alert")).toHaveText("Danh sách bài đã thay đổi. Hãy chọn lại.");
  await expect(page).toHaveURL(/sach=/);
  await expect(active(page)).toHaveCount(0);
  expect(writes).toEqual([]);
});

test("summary asks again when the next lesson changes after its label was shown", async ({page}) => {
  await enter(page);
  await page.goto("/?bai2=" + archivedId);
  const next = page.locator("button[data-notebook-next]");
  await expect(next).toHaveText("Bắt đầu · " + lessonTitle);
  await page.route(bookApi, async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.today = [];
    await route.fulfill({response, json:data});
  });
  await next.click();
  await expect(next).toHaveText("Về sổ");
  await expect(page.getByRole("alert")).toHaveText("Việc tiếp theo đã được cập nhật. Hãy chọn lại.");
  await expect(page).toHaveURL(new RegExp("bai2=" + archivedId));
  await next.click();
  await expect(page).toHaveURL(new RegExp("sach=" + bookId));
});

test("confirmed book signals distinguish due, not due, drafts and partial submissions", async ({page}) => {
  await enter(page);
  const response = await page.request.get(bookApi);
  expect(response.ok()).toBe(true);
  const real = await response.json();
  const item = real.today.find(item => item.lessonId === readerId);
  const row = real.book.lessons.find(row => row.id === readerId);
  let live;
  await page.route(bookApi, route => route.fulfill({response, json:live}));
  const change = async patch => {
    live = {...real, book:{...real.book, nightly:null}, languagePlan:null, assignmentPlan:null, ...patch};
    await page.goto(bookUrl);
  };
  await change({today:[], canRequestDaily:true, dailyRequestBlocked:false});
  await expect(active(page)).toHaveAccessibleName("Xin bài hôm nay");
  await change({today:[], canRequestDaily:false, dailyRequestBlocked:true});
  await expect(active(page)).toHaveCount(0);
  await expect(page.getByText("Chưa đến lượt giao bài chính mới.", {exact:true})).toBeVisible();
  await change({today:[{...item, hasDraft:true}]});
  await expect(active(page)).toHaveAccessibleName("Học tiếp · " + lessonTitle);
  await expect(page.getByText("Có bản nháp đã lưu.", {exact:true})).toBeVisible();
  await change({today:[{...item, hasWork:true}], book:{...real.book, nightly:null,
    lessons:[{...row, firstSubmittedAt:"2026-12-15T08:00:00Z", attempted:1, total:8}]}});
  await expect(active(page)).toHaveAccessibleName("Học tiếp · " + lessonTitle);
  await expect(page.getByText("Đã nộp một phần.", {exact:true})).toBeVisible();
  await change({today:[{...item, hasWork:true}], book:{...real.book, nightly:null,
    lessons:[{...row, firstSubmittedAt:"2026-12-15T08:00:00Z", attempted:8, total:8}]}});
  await expect(active(page)).toHaveAccessibleName("Xem bài đã nộp · " + lessonTitle);
  await expect(page.getByText(/Câu [\d/]+|\d+ câu chờ/)).toHaveCount(0);
  await change({today:[{...item, id:"jour_33333333333333333333", reason:"Đã nộp · đang chờ lời phê",
    journey:{status:"submitted", situation:"Ở thư viện", goal:"Xác nhận giờ hẹn", label:"Đọc thông báo", ordinal:0, count:2}}]});
  await expect(active(page)).toHaveAccessibleName("Xem tình huống · " + lessonTitle);
  await expect(page.getByText("Đã nộp · đang chờ lời phê", {exact:true})).toBeVisible();

  const choices = Array.from({length:10}, (_, index) => {
    const id = "les_" + String(100 + index).padStart(20, "0");
    return {...item, id, lessonId:id, title:"Bài thử " + (index + 1)};
  });
  await change({today:[{...item, hasDraft:true}, ...choices]});
  await expect(active(page)).toHaveCount(1);
  await expect(page.getByRole("list", {name:"Bài khác trong sổ"})).toBeHidden();
  await page.locator("summary").filter({hasText:"Bài khác trong sổ"}).press("Enter");
  await expect(page.getByRole("list", {name:"Bài khác trong sổ"}).getByRole("link")).toHaveCount(10);
});

test("guardian can view a lesson without using owner drafts or receiving learner actions", async ({page}) => {
  await page.route("**/api/ambient", route => route.fulfill({json:{weather:null, moon:null}}));
  await page.goto("/");
  await page.getByRole("button", {name:"Quản trị thử"}).click();
  await deskReady(page);
  await page.getByLabel("Chọn sổ của người học").selectOption("demo-adult");
  await openBook(page, bookTitle);
  await expect(active(page)).toHaveAccessibleName("Xem bài · " + lessonTitle);
  await expect(page.getByRole("button", {name:/Để mai|Xin bài|Luyện nói/})).toHaveCount(0);
  await active(page).click();
  await expect(page).toHaveURL(/bai2=/);
  await expect(page.getByRole("heading", {name:lessonTitle})).toBeVisible();
  await expect(page.getByRole("button", {name:"Nộp bài", exact:true})).toHaveCount(0);
});

test("frozen desk and shelf match the approved base with the same demo data", async ({browser, baseURL}) => {
  const baseline = process.env.NOTEBOOK_BASELINE_URL;
  test.skip(!baseline, "Requires a separately seeded approved-base local Worker");
  async function capture(url) {
    const context = await browser.newContext({baseURL:url, viewport:{width:1366, height:940}, reducedMotion:"reduce", serviceWorkers:"block"});
    try {
      const page = await context.newPage();
      await page.clock.setFixedTime(new Date("2026-12-15T10:00:00+01:00"));
      await enter(page);
      const snapshot = () => page.getByRole("main").evaluate(main => {
        const copy = main.cloneNode(true);
        // The live study clock can increment between the two independent sessions.
        copy.querySelector(".lh-ring-value")?.remove();
        return copy.innerHTML;
      });
      const desk = await snapshot();
      await openShelf(page);
      await expect(page.getByRole("link", {name:"Mở sổ " + bookTitle})).toBeVisible();
      const shelf = await snapshot();
      await page.getByRole("link", {name:"Mở sổ " + bookTitle}).click();
      await expect(page).toHaveURL(/sach=/);
      await page.getByRole("link", {name:"Tủ sách", exact:true}).last().click();
      await expect(page).toHaveURL(/trang=tu-sach/);
      return {desk, shelf};
    } finally { await context.close(); }
  }
  expect(await capture(baseURL)).toEqual(await capture(baseline));
});

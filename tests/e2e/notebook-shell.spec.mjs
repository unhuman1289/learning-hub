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
  await expect(page.getByRole("region", {name:"Tổng kết bài"})).toBeVisible();
  await expect(page.locator("button[data-notebook-next]")).toHaveText("Bắt đầu · " + lessonTitle);
  await page.goBack();
  await expect(old).toBeFocused();
  await expect(page.getByText(/^(Lịch sử làm bài|Tải Markdown|Tải CSV)$/)).toHaveCount(0);
  await expect(page.locator('a[href*="/api/history"]')).toHaveCount(0);

  const path = tabs(page).getByRole("link", {name:"Giáo án"});
  await path.focus();
  await path.press("Enter");
  await expect(page).toHaveURL(/trang=tien-do/);
  await expect(path).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("region", {name:"Giáo án"})).toBeVisible();
  await page.getByText("Tiến độ chi tiết").click();
  await expect(page.getByRole("heading",{name:"Kỹ năng",exact:true})).toBeVisible();
  await expect(page.locator(".lh-folio").getByText(/^(Nguồn học|Chương trình|Lời dặn|Ngày đã học|Đúng ngay)/)).toHaveCount(0);
  await noOverflow(page);
  await expect(page.getByRole("dialog", {name:"Giáo án"})).toHaveCount(0);
  await page.getByRole("button", {name:"Hồ sơ học",exact:true}).click();
  const settings = page.getByRole("dialog", {name:"Hồ sơ học"});
  await expect(settings).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await expect(page).toHaveURL(/trang=tien-do/);
  await expect(page.getByRole("button", {name:"Hồ sơ học",exact:true})).toBeFocused();
  await tabs(page).getByRole("link", {name:"Bài học"}).press("Enter");
  await expect(active(page)).toBeVisible();

  await page.goto(bookUrl + "&trang=muc-luc");
  await expect(month).toBeVisible();
});

test("notebook bottom dock and profile actions remain reachable", async ({page}, testInfo) => {
  await enter(page);
  const avatar = page.getByRole("button", {name:"Đổi người", exact:true});
  await avatar.press("Enter");
  await expect(page.getByRole("button", {name:"Chọn người học", exact:true})).toBeVisible();
  await page.getByRole("button", {name:"Đổi biểu tượng hồ sơ", exact:true}).click();
  await expect(page.getByRole("textbox", {name:"Biểu tượng", exact:true})).toBeFocused();
  await page.keyboard.press("Escape");
  await page.getByRole("button", {name:"Hồ sơ", exact:true}).click();
  const profile = page.getByRole("dialog", {name:"Hồ sơ", exact:true});
  await expect(profile).toBeVisible();
  await profile.getByRole("button", {name:"Đóng", exact:true}).click();
  await expect(avatar).toBeFocused();

  await openBook(page, bookTitle);
  const tabBar = tabs(page);
  const lessons = tabBar.getByRole("link", {name:"Bài học", exact:true});
  const syllabus = tabBar.getByRole("link", {name:"Giáo án", exact:true});
  const paper = page.locator(".lh-notebook-page");
  await expect(tabBar.getByRole("link")).toHaveText(["Bài học", "Giáo án"]);
  await expect(page.locator(".lh-editorial-cover").getByRole("navigation")).toHaveCount(0);
  await expect(lessons).toHaveAttribute("href", bookUrl);
  await expect(syllabus).toHaveAttribute("href", bookUrl + "&trang=tien-do");
  for (const [label, viewport] of [
    ["mobile", {width:390,height:844}], ["desktop", {width:1366,height:900}],
  ]) {
    await page.setViewportSize(viewport);
    await expect(lessons).toHaveAttribute("aria-current", "page");
    await expect(active(page)).toBeVisible();
    for (const link of [lessons, syllabus]) {
      const bounds = await link.boundingBox();
      expect(bounds.width).toBeGreaterThanOrEqual(44);
      expect(bounds.height).toBeGreaterThanOrEqual(44);
    }
    const above = await paper.boundingBox();
    const below = await tabBar.boundingBox();
    expect(below.y).toBeGreaterThanOrEqual(above.y + above.height - 1);
    await page.screenshot({path:testInfo.outputPath(label + "-bai-hoc.png"), fullPage:true});

    await syllabus.press("Enter");
    await expect(syllabus).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("heading", {name:bookTitle, exact:true})).toBeFocused();
    await expect(page.getByRole("region", {name:"Giáo án", exact:true})).toBeVisible();
    await expect(page.getByRole("button", {name:"Hồ sơ học", exact:true})).toBeVisible();
    const syllabusPaper = await paper.boundingBox();
    expect((await tabBar.boundingBox()).y).toBeGreaterThanOrEqual(syllabusPaper.y + syllabusPaper.height - 1);
    await noOverflow(page);
    await page.screenshot({path:testInfo.outputPath(label + "-giao-an.png"), fullPage:true});
    await lessons.press("Enter");
  }
  await page.goto(bookUrl + "&trang=tien-do");
  await expect(syllabus).toHaveAttribute("aria-current", "page");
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
    await expect(page.getByRole("region",{name:"Bài cần học"})).toBeVisible();
  };
  await change({today:[], canRequestDaily:true, dailyRequestBlocked:false});
  await expect(active(page)).toHaveAccessibleName("Xin bài hôm nay");
  await change({today:[], canRequestDaily:false, dailyRequestBlocked:true});
  await expect(active(page)).toHaveCount(0);
  await expect(page.getByText("Chưa đến lượt giao bài chính mới.", {exact:true})).toHaveCount(0);
  await change({today:[{...item, hasDraft:true}]});
  await expect(active(page)).toHaveAccessibleName("Học tiếp · " + lessonTitle);
  await expect(page.getByText("Có bản nháp đã lưu.", {exact:true})).toHaveCount(0);
  await expect(page.getByText("Đang học", {exact:true})).toHaveCount(0);
  await expect(active(page)).toHaveAttribute("href", "/?bai2=" + readerId);
  await expect(page.getByRole("button",{name:"Để mai",exact:true})).toBeVisible();
  await change({today:[{...item, hasWork:true}], book:{...real.book, nightly:null,
    lessons:[{...row, firstSubmittedAt:"2026-12-15T08:00:00Z", attempted:1, total:8}]}});
  await expect(active(page)).toHaveAccessibleName("Học tiếp · " + lessonTitle);
  await expect(page.getByText("Đã nộp một phần.", {exact:true})).toHaveCount(0);
  await change({today:[{...item, hasWork:true}], book:{...real.book, nightly:null,
    lessons:[{...row, firstSubmittedAt:"2026-12-15T08:00:00Z", attempted:8, total:8}]}});
  await expect(active(page)).toHaveAccessibleName("Xem bài đã nộp · " + lessonTitle);
  await expect(page.getByText(/Câu [\d/]+|\d+ câu chờ/)).toHaveCount(0);
  await change({today:[{...item, id:"jour_33333333333333333333", reason:"Đã nộp · đang chờ lời phê",
    journey:{status:"submitted", situation:"Ở thư viện", goal:"Xác nhận giờ hẹn", label:"Đọc thông báo", ordinal:0, count:2}}]});
  await expect(active(page)).toHaveAccessibleName("Xem tình huống · " + lessonTitle);
  await expect(page.getByText("Đã nộp · đang chờ lời phê", {exact:true})).toHaveCount(0);

  const choices = Array.from({length:10}, (_, index) => {
    const id = "les_" + String(100 + index).padStart(20, "0");
    return {...item, id, lessonId:id, title:"Bài thử " + (index + 1), reason:"Mô tả phụ của bài khác", hasDraft:index===0};
  });
  await change({today:[{...item, hasDraft:true}, ...choices]});
  await expect(active(page)).toHaveCount(1);
  await expect(page.getByRole("list", {name:"Bài khác trong sổ"})).toBeHidden();
  await page.locator("summary").filter({hasText:"Bài khác trong sổ"}).press("Enter");
  const otherLessons=page.getByRole("list", {name:"Bài khác trong sổ"});
  await expect(otherLessons.getByRole("link")).toHaveCount(10);
  await expect(otherLessons.getByText("Mô tả phụ của bài khác",{exact:true})).toHaveCount(0);
  await expect(otherLessons.getByText("Có bản nháp đã lưu.",{exact:true})).toHaveCount(0);
  await expect(otherLessons.getByRole("link",{name:"Học tiếp · Bài thử 1",exact:true})).toBeVisible();
});

test("guardian can view a lesson without using owner drafts or receiving learner actions", async ({page}) => {
  await page.route("**/api/ambient", route => route.fulfill({json:{weather:null, moon:null}}));
  await page.goto("/");
  await page.getByRole("button", {name:"Quản trị thử"}).click();
  await deskReady(page);
  await page.getByLabel("Chọn sổ của người học").selectOption("demo-adult");
  await openBook(page, bookTitle);
  await expect(active(page)).toHaveAccessibleName("Xem bài · " + lessonTitle);
  const memoryReads=[];
  page.on("request",request=>{if(new URL(request.url()).pathname.endsWith("/memory")) memoryReads.push(request.url());});
  await tabs(page).getByRole("link",{name:"Giáo án"}).click();
  const entry=page.getByRole("button",{name:"Hồ sơ học",exact:true});
  await expect(entry).toHaveCount(1);
  await entry.click();
  const profile=page.getByRole("dialog",{name:"Hồ sơ học",exact:true});
  await expect(profile.getByRole("textbox")).toHaveCount(0);
  await expect(profile.getByRole("button",{name:/Xoá sổ/})).toHaveCount(0);
  await expect(profile).toBeVisible();
  expect(memoryReads).toEqual([]);
  await page.keyboard.press("Escape");
  await tabs(page).getByRole("link",{name:"Bài học"}).click();
  await expect(page.getByRole("button", {name:/Để mai|Xin bài|Luyện nói/})).toHaveCount(0);
  await active(page).click();
  await expect(page).toHaveURL(/bai2=/);
  await expect(page.getByRole("heading", {name:lessonTitle})).toBeVisible();
  await expect(page.getByRole("button", {name:"Nộp bài", exact:true})).toHaveCount(0);
});

test("frozen desk and shelf match the approved base with the same demo data", async ({browser, baseURL}) => {
  const baseline = process.env.NOTEBOOK_BASELINE_URL;
  test.skip(!baseline, "Requires a separately seeded approved-base local Worker");
  const now = new Date();
  async function capture(url) {
    const context = await browser.newContext({baseURL:url, viewport:{width:1366, height:940}, reducedMotion:"reduce", serviceWorkers:"block"});
    try {
      const page = await context.newPage();
      await page.clock.setFixedTime(now);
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

test("former archive URLs never return a download, even for the signed-in owner", async ({page}) => {
  for (const signedIn of [false,true]) {
    if (signedIn) {
      await enter(page);
      expect((await page.request.get(bookApi)).status()).toBe(200);
    }
    for (const format of ["md","csv"]) {
      const response = await page.request.get("/api/history?subject="+bookId+"&days=3660&format="+format);
      expect([401,404,410]).toContain(response.status());
      expect(response.headers()["content-disposition"]).toBeUndefined();
      expect(response.headers()["content-type"]).not.toMatch(/text\/(csv|markdown)/);
    }
  }
});

test("other lessons retain real review work without the skill-count shortcut",async ({page})=>{
  await enter(page);
  await page.route(bookApi,async route=>{
    const response=await route.fetch();
    const data=await response.json();
    const item=data.today.find(row=>row.lessonId===readerId);
    data.today.push({...item,id:"due:"+bookId,lessonId:null,category:"review",title:"Ôn lại 3 kỹ năng"},
      {...item,id:archivedId,lessonId:archivedId,category:"review",title:"Ôn câu hỏi"});
    await route.fulfill({response,json:data});
  });
  await page.goto(bookUrl);
  await page.getByText("Bài khác trong sổ",{exact:true}).click();
  await expect(page.getByRole("link",{name:/Ôn câu hỏi/})).toHaveAttribute("href","/?bai2="+archivedId);
  await expect(page.getByText("Ôn lại 3 kỹ năng")).toHaveCount(0);
  await expect(tabs(page).getByRole("link",{name:"Giáo án"})).toHaveAttribute("href",/trang=tien-do/);
});

test("study minute reports start at editable lesson work and stop on leaving", async ({page}) => {
  const reported=new Map();
  await page.route("**/api/study",async route=>{
    if (route.request().method()==="POST") {
      const body=route.request().postDataJSON();
      reported.set(body.batchId,body);
    }
    await route.fulfill({json:{day:"2026-12-16",targetMinutes:45,
      seconds:{[bookId]:[...reported.values()].reduce((total,body)=>total+body.seconds,0)}}});
  });
  const seconds=()=>[...reported.values()].reduce((total,body)=>total+body.seconds,0);
  const studyMeter=page.getByRole("button",{name:/Đã học hôm nay.*Đổi mục tiêu/});
  await page.clock.install();
  await enter(page);
  await page.clock.fastForward(35000);
  await openBook(page,bookTitle);
  await page.clock.fastForward(35000);
  await page.getByRole("button",{name:"Hồ sơ học",exact:true}).click();
  await page.clock.fastForward(35000);
  await page.keyboard.press("Escape");
  expect(seconds()).toBe(0);
  await page.goto("/?bai2="+archivedId);
  await expect(page.getByRole("region",{name:"Tổng kết bài"})).toBeVisible();
  await page.clock.fastForward(35000);
  expect(seconds()).toBe(0);
  await page.goto("/?bai2="+readerId);
  await expect(page.getByRole("heading",{name:lessonTitle,exact:true})).toBeVisible();
  await page.clock.fastForward(35000);
  expect(seconds()).toBe(0);
  await expect(studyMeter).toHaveCount(0);
  await page.getByRole("button",{name:"Bắt đầu bài"}).first().click();
  const answer = page.locator(".lesson-flow-window-page[data-active]")
    .getByRole("textbox", {name:"Bài làm của bạn"});
  await expect(answer).toBeVisible();
  await expect(studyMeter).toHaveCount(0);
  await page.clock.runFor(7200);
  await page.evaluate(()=>{
    Object.defineProperty(document,"visibilityState",{configurable:true,value:"hidden"});
    Object.defineProperty(document,"hidden",{configurable:true,value:true});
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(seconds).toBeGreaterThanOrEqual(7);
  const initial=seconds();
  await page.clock.runFor(35000);
  expect(seconds()).toBe(initial);
  await page.evaluate(()=>{
    Object.defineProperty(document,"visibilityState",{configurable:true,value:"visible"});
    Object.defineProperty(document,"hidden",{configurable:true,value:false});
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(studyMeter).toHaveCount(0);
  await expect(answer).toBeVisible();
  await page.clock.runFor(3400);
  await page.getByRole("link",{name:"Nhà Học · Bàn học"}).click();
  await expect.poll(seconds).toBeGreaterThanOrEqual(initial+3);
  const final=seconds();
  expect(final).toBeLessThan(14);
  await page.clock.fastForward(35000);
  expect(seconds()).toBe(final);
  expect([...reported.values()].every(item=>item.track===bookId && item.learnerId==="demo-adult")).toBe(true);
});

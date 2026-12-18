import { expect, test } from "@playwright/test";
import { deskReady } from "./room.mjs";

const german = "sub_88888888888888888888";
const speakingId = "la_99999999999999999999";
const url = "/?sach=" + german;
const German = "Sổ Đức thử";

async function enter(page) {
  await page.goto("/");
  await page.getByRole("button", {name:"Người học thử"}).click();
  await deskReady(page);
}

test("paper, ribbon and existing controls fit both tabs at 320–1366 and 200 percent", async ({page}) => {
  await enter(page);
  const longStep = "Viết lời hẹn và trao đổi về kế hoạch dài hạn bằng tiếng Đức khi lịch của cả nhóm thay đổi.";
  await page.route("**/api/subjects/" + german + "?view=overview", async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.report.progress = null;
    data.report.next = [longStep];
    await route.fulfill({response, json:data});
  });
  await page.route("**/api/subjects/" + german + "?view=book", async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.subject.title = "Sổ tiếng Đức cho cuộc hẹn và lịch làm việc của cả nhóm";
    data.subject.goal = longStep;
    for (const item of data.today) {
      item.title += " trong cuộc họp kế hoạch học tiếng Đức của nhóm cộng tác";
      if (item.lessonId) {item.hasDraft = true;item.category = "review";}
    }
    await route.fulfill({response, json:data});
  });
  const primary = page.locator("[data-notebook-primary]");
  const ribbon = page.locator(".lh-folio-ribbon");
  const paper = page.locator(".lh-notebook-page");
  for (const width of [320,390,832,850,880,905,1366]) {
    await page.setViewportSize({width,height:900});
    await page.goto(url);
    await expect(ribbon).toHaveAttribute("aria-hidden","true");
    await expect(primary).toHaveAccessibleName(/^Học tiếp · /);
    await expect(primary).not.toHaveText(/Câu [\d/]/);
    expect(await ribbon.evaluate(node => ({tab:node.tabIndex, pointer:getComputedStyle(node).pointerEvents}))).toEqual({tab:-1,pointer:"none"});
    const ribbonBox = await ribbon.boundingBox();
    const kicker = await page.locator(".lh-folio-primary .lh-task-label").boundingBox();
    expect(kicker.x + kicker.width).toBeLessThanOrEqual(ribbonBox.x - 7);
    if (width === 390 || width === 1366) {
      const paperBox = await paper.boundingBox();
      expect(paperBox.width).toBe(width === 390 ? 372 : 996);
      expect(paperBox.x).toBe(width === 390 ? 9 : 185);
    }
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (width === 320) {
      await page.addStyleTag({content:"html {font-size:200% !important}"});
      const extra = page.getByText(/^Luyện thêm$/);
      await expect(extra).toHaveAccessibleName("Luyện thêm");
      await extra.press("Enter");
      await expect(page.getByRole("textbox",{name:/Hôm nay bạn muốn luyện gì/})).toBeVisible();
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
    await page.getByRole("link",{name:"Giáo án",exact:true}).click();
    const step = page.getByText(longStep, {exact:true});
    await expect(step).toBeVisible();
    await expect(ribbon).toBeVisible();
    const pathRibbon = await ribbon.boundingBox();
    const goal = await step.boundingBox();
    expect(goal.y).toBeGreaterThanOrEqual(pathRibbon.y + pathRibbon.height);
    await expect(paper.getByText("Lübeck",{exact:true})).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
});

test("keyed legacy request keeps its original fields and paper contrast in OS light and dark", async ({page, browserName}) => {
  const subject = "sub_9200000000000000000" + (browserName === "webkit" ? "6" : "5");
  await enter(page);
  await page.goto("/?sach=" + subject);
  await page.locator(".lh-extra-toggle").click();
  const note = page.getByRole("textbox",{name:/Ghi chú cho bài mới/});
  await note.fill("Ôn cách đặt lịch");
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({colorScheme});
    const contrast = await note.evaluate(field => {
      const light = value => value.match(/[\d.]+/g).slice(0,3).map(Number)
        .map(n => n/255 <= .04045 ? n/255/12.92 : ((n/255+.055)/1.055)**2.4)
        .reduce((sum,n,i) => sum + n*[.2126,.7152,.0722][i],0);
      const paper = light(getComputedStyle(field.closest(".lh-notebook-page")).backgroundColor);
      const ratio = value => {
        const color = light(value);
        return (Math.max(paper,color)+.05)/(Math.min(paper,color)+.05);
      };
      const style = getComputedStyle(field);
      return [ratio(style.color),ratio(getComputedStyle(field.closest("label")).color),ratio(style.borderBottomColor)];
    });
    expect(contrast[0]).toBeGreaterThanOrEqual(4.5);
    expect(contrast[1]).toBeGreaterThanOrEqual(4.5);
    expect(contrast[2]).toBeGreaterThanOrEqual(3);
  }
  const posted = page.waitForResponse(response => response.url().endsWith("/api/requests") && response.request().method() === "POST");
  await page.getByRole("button",{name:"Xin bài mới",exact:true}).click();
  const response = await posted;
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON()).toEqual({subjectId:subject, kind:"extra_practice", urgency:"now", text:"Ôn cách đặt lịch",clientRequestId:expect.stringMatching(/^[a-f0-9-]{36}$/)});
  const {request} = await response.json();
  await expect(page.locator(".lh-folio-requests").getByRole("status")).toHaveText(
    request.deferred ? /sáng mai/ : /Đang soạn|chờ xếp lượt/,
  );
});

test("a saved ordinary Bài Nói keeps its route and is offered when available", async ({page}) => {
  await enter(page);
  await page.goto(url);
  await expect(page.getByRole("heading",{name:German})).toBeVisible();
  await page.locator("summary").filter({hasText:"Bài khác trong sổ"}).click();
  const speak = page.getByRole("link",{name:/Đổi giờ hẹn/});
  await expect(speak).toHaveAttribute("href","/?noi=" + speakingId);
  await speak.click();
  await expect(page.getByRole("heading",{name:"Đổi giờ hẹn"})).toBeVisible();
  await expect(page.getByRole("button",{name:"Bắt đầu gọi"})).toHaveCount(0);

  await page.route("**/api/subjects/" + german + "?view=book", async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.today = data.today.filter(item => item.speakingId === speakingId).map(item => ({...item,speakingSuspended:false}));
    await route.fulfill({response,json:data});
  });
  await page.goto(url);
  await expect(page.locator("[data-notebook-primary]")).toHaveAttribute("href","/?noi=" + speakingId);
});

test("one request button sends a personal note or the existing blank daily plan",async ({page,browserName})=>{
  const id="sub_9200000000000000000"+(browserName==="webkit"?"2":"1");
  await enter(page);
  await page.goto("/?sach="+id);
  const form=page.locator(".lh-folio-daily form");
  const button=form.getByRole("button");
  const note=form.getByRole("textbox");
  await expect(button).toHaveCount(1);
  await expect(button).toHaveAccessibleName(/Xin bài/);
  const sent=[];
  let lost=true;
  await page.route("**/api/requests",async route=>{
    if(route.request().method()!=="POST")return route.continue();
    sent.push(route.request().postDataJSON());
    if(lost){
      lost=false;
      const response=await route.fetch();
      expect(response.status()).toBe(201);
      return route.abort();
    }
    await route.continue();
  });
  await note.fill("Chỉ tóm tắt hai tài liệu của tôi.");
  await expect(form.getByRole("checkbox")).toBeChecked();
  await button.click();
  await expect(form.getByRole("alert")).toContainText("Chưa xác nhận");
  await expect(note).toHaveValue("Chỉ tóm tắt hai tài liệu của tôi.");
  await button.click();
  await expect(note).toHaveValue("");
  expect(sent).toEqual([{mode:"personal",subjectId:id,note:"Chỉ tóm tắt hai tài liệu của tôi.",sourceScope:"notebook",clientRequestId:expect.any(String)}]);
  const receipts=await (await page.request.get("/api/requests?subjectId="+id)).json();
  expect(receipts.requests).toHaveLength(1);
  await note.fill("   ");
  const daily=page.waitForResponse(r=>r.url().endsWith("/"+id+"/daily-plan")&&r.request().method()==="POST");
  await button.click();
  const response=await daily;
  expect(response.status()).toBe(200);
  expect(response.request().postData()).toBeNull();
  const {plan}=await response.json();
  expect(plan.id).toBeTruthy();
  const replay=await page.request.post("/api/subjects/"+id+"/daily-plan",{headers:{origin:new URL(page.url()).origin}});
  expect((await replay.json()).plan.id).toBe(plan.id);
  expect(sent).toHaveLength(1);
});

test("speaking keywords do not divert unavailable, scoped or detailed requests",async ({page})=>{
  await enter(page);
  let available=false;
  await page.route("**/api/subjects/"+german+"?view=book",async route=>{
    const response=await route.fetch();
    const data=await response.json();
    data.book.speakingAvailable=available;
    data.goalWriter=true;
    data.canRequestDaily=false;
    await route.fulfill({response,json:data});
  });
  const sent=[];
  await page.route("**/api/requests",async route=>{
    sent.push(route.request().postDataJSON());
    await route.fulfill({status:400,json:{error:"Yêu cầu thử"}});
  });
  for (const [ready,note,scoped] of [[false,"Bài Nói",false],[true,"Bài Nói",true],[true,"Viết bài nói về gia đình",false]]) {
    available=ready;
    await page.goto(url);
    const panel=page.locator(".lh-extra-practice");
    await expect(panel).toBeVisible();
    if(await panel.getAttribute("open")===null) await panel.locator("summary").click();
    await expect(panel.getByText("Luyện nói với Bột",{exact:true})).toHaveCount(0);
    const form=panel.locator("form");
    await form.getByRole("textbox").fill(note);
    if(scoped) await form.getByRole("checkbox").check();
    await form.getByRole("button",{name:"Xin bài mới"}).click();
    await expect(form.getByRole("alert")).toBeVisible();
    expect(sent.at(-1)).toMatchObject({subjectId:german,mode:"personal",note,...(scoped?{sourceScope:"notebook"}:{})});
    await expect(page).toHaveURL(url);
  }
  expect(sent).toHaveLength(3);
});

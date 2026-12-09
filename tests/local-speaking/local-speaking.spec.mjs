import { expect, test } from "@playwright/test";

const record = (page) => page.getByRole("button", { name: "Ghi âm", exact: true });
const stop = (page) => page.getByRole("button", { name: "Dừng ghi âm" });
const replay = (page) => page.getByRole("button", { name: "Nghe lại" });
const discard = (page) => page.getByRole("button", { name: "Xóa bản ghi" });
const status = (page) => page.locator("#recording-status");

async function installFake(page, mode = "granted") {
  await page.addInitScript((mode) => {
    const trace = window.localPracticeTrace = { requests: [], tracks: [], play: [], revocations: [], violations: [] };
    document.addEventListener("securitypolicyviolation", (event) => trace.violations.push(event.violatedDirective));
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url) => { trace.revocations.push(url); revoke(url); };
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () { trace.play.push(this.src); return play.call(this); };
    const currentTrack = () => {
      const track = { readyState: "live", stop() { this.readyState = "ended"; } };
      trace.tracks.push(track);
      return { getTracks: () => [track] };
    };
    Object.defineProperty(navigator, "mediaDevices", {
      value: {
        getUserMedia(constraints) {
          trace.requests.push(constraints);
          if (mode === "denied") return Promise.reject(new DOMException("Test denied", "NotAllowedError"));
          if (mode === "no-device") return Promise.reject(new DOMException("Test missing", "NotFoundError"));
          if (mode === "pending") return new Promise((resolve) => { window.completeMic = () => resolve(currentTrack()); });
          return Promise.resolve(currentTrack());
        },
      },
    });
    function sample() {
      const bytes = new Uint8Array(844);
      const view = new DataView(bytes.buffer);
      for (const [offset, word] of [[0, "RIFF"], [8, "WAVEfmt "], [36, "data"]]) {
        bytes.set(new TextEncoder().encode(word), offset);
      }
      for (const [offset, size] of [[4, 836], [16, 16], [24, 8000], [28, 8000], [40, 800]]) view.setUint32(offset, size, true);
      for (const [offset, size] of [[20, 1], [22, 1], [32, 1], [34, 8]]) view.setUint16(offset, size, true);
      bytes.fill(128, 44);
      return new Blob([bytes], { type: "audio/wav" });
    }
    window.MediaRecorder = mode === "unsupported" ? undefined : class {
      state = "inactive";
      mimeType = "audio/wav";
      start() { this.state = "recording"; }
      stop() {
        this.state = "inactive";
        queueMicrotask(() => {
          const data = window.emptyMic ? new Blob() : window.largeMic ? new Blob([new Uint8Array(2_097_153)]) : sample();
          this.ondataavailable?.({ data });
          this.onstop?.();
        });
      }
    };
  }, mode);
}

for (const mode of ["unsupported", "denied", "no-device"]) {
  test("speak-aloud works with " + mode, async ({ page }) => {
    await installFake(page, mode);
    await page.goto("/luyen-noi-may#zh");
    await expect(page.getByRole("heading", { name: "Luyện nói trên máy" })).toBeVisible();
    await expect(page.locator("#cue")).toHaveAttribute("lang", "zh-Hans");
    await expect(page.locator("#cue")).toContainText("您好！");
    if (mode === "unsupported") {
      await expect(record(page)).toBeHidden();
    } else {
      await record(page).click();
      await expect(status(page)).toContainText("Không dùng được mic");
    }
    await page.getByText("Xem câu trả lời mẫu").click();
    await expect(page.locator("#answer")).toBeVisible();
    await expect(page.locator("#answer")).toContainText("可以吗");
  });
}

test("record, replay, replace, preserve valid on empty/oversize and discard; no HTTP egress/storage", async ({ page, context, baseURL }) => {
  await installFake(page);
  const traffic = [];
  page.on("request", (request) => {
    if (!request.url().startsWith("blob:")) traffic.push([request.method(), request.url()]);
  });
  const result = await page.goto("/luyen-noi-may#de");
  expect(result.headers()["cache-control"]).toContain("no-store");
  expect(result.headers()["content-security-policy"]).toContain("connect-src 'none'");
  expect(result.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(result.headers()["permissions-policy"]).toContain("microphone=(self)");
  expect(result.headers()["referrer-policy"]).toBe("no-referrer");
  expect(result.headers()["x-content-type-options"]).toBe("nosniff");
  await expect(page.locator("#cue")).toHaveAttribute("lang", "de");
  await expect(page.locator("#cue")).toContainText("Wie kann ich Ihnen helfen?");
  await expect(record(page)).toBeVisible();
  expect(await page.evaluate(() => window.localPracticeTrace.requests)).toEqual([]);
  expect(traffic.every(([method, url]) => method === "GET" && (url === baseURL + "/luyen-noi-may" || url.startsWith(baseURL + "/luyen-noi/")))).toBe(true);
  traffic.length = 0;
  async function take() {
    await record(page).click();
    await expect(status(page)).toContainText("Đang ghi âm");
    await stop(page).click();
  }
  await take();
  await expect(status(page)).toContainText("Đã ghi xong");
  const original = await page.locator("#audio").getAttribute("src");
  expect(original).toMatch(/^blob:/);
  await replay(page).click();
  await expect.poll(() => page.evaluate(() => window.localPracticeTrace.play)).toEqual([original]);
  await expect.poll(() => page.locator("#audio").evaluate((audio) => audio.duration)).toBeGreaterThan(0);
  await take();
  await expect(status(page)).toContainText("Đã ghi xong");
  const replacement = await page.locator("#audio").getAttribute("src");
  expect(replacement).not.toEqual(original);
  await page.evaluate(() => { window.emptyMic = true; });
  await take();
  await expect(status(page)).toContainText("Chưa có âm thanh");
  await expect(page.locator("#audio")).toHaveAttribute("src", replacement);
  await page.evaluate(() => { window.emptyMic = false; window.largeMic = true; });
  await take();
  await expect(status(page)).toContainText("Bản ghi quá lớn");
  await expect(page.locator("#audio")).toHaveAttribute("src", replacement);
  await discard(page).click();
  await expect(page.locator("#replay")).toBeDisabled();
  await expect(page.locator("#audio")).not.toHaveAttribute("src");
  expect(traffic).toEqual([]);
  expect(await page.evaluate(() => ({
    cookie: document.cookie,
    local: localStorage.length,
    session: sessionStorage.length,
    tracks: window.localPracticeTrace.tracks.map((track) => track.readyState),
    revocations: window.localPracticeTrace.revocations,
    violations: window.localPracticeTrace.violations,
  }))).toEqual({
    cookie: "", local: 0, session: 0, tracks: ["ended", "ended", "ended", "ended"],
    revocations: [original, replacement], violations: [],
  });
  expect(await context.cookies()).toEqual([]);
});

for (const interruption of ["pagehide", "hidden", "cancel"]) {
  test("late permission after " + interruption + " ends the stream", async ({ page }) => {
    await installFake(page, "pending");
    await page.goto("/luyen-noi-may#de");
    await record(page).click();
    await expect(status(page)).toContainText("Đang chờ");
    if (interruption === "cancel") {
      await page.getByRole("button", { name: "Hủy yêu cầu mic" }).click();
    } else {
      await interrupt(page, interruption);
    }
    await page.evaluate(() => window.completeMic());
    await expect.poll(() => page.evaluate(() => window.localPracticeTrace.tracks.map((track) => track.readyState))).toEqual(["ended"]);
    if (interruption === "pagehide") await expect(page.getByRole("heading", { name: "Cần mở lại trang" })).toBeVisible();
    else await expect(record(page)).toBeEnabled();
    await expect(page.locator("#replay")).toBeDisabled();
  });
}

async function interrupt(page, event) {
  await page.evaluate((event) => {
    if (event === "hidden") {
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    } else {
      window.dispatchEvent(new PageTransitionEvent(event, { persisted: true }));
    }
  }, event);
}

for (const interruption of ["pagehide", "hidden"]) {
  test(interruption + " ends tracks and discards current and previous audio", async ({ page }) => {
    await installFake(page);
    await page.goto("/luyen-noi-may#de");
    await record(page).click();
    await stop(page).click();
    await expect(status(page)).toContainText("Đã ghi xong");
    const previous = await page.locator("#audio").getAttribute("src");
    await record(page).click();
    await expect(status(page)).toContainText("Đang ghi âm");
    await interrupt(page, interruption);
    if (interruption === "pagehide") await expect(page.getByRole("heading", { name: "Cần mở lại trang" })).toBeVisible();
    else await expect(record(page)).toBeEnabled();
    await expect(page.locator("#replay")).toBeDisabled();
    await expect(page.locator("#audio")).not.toHaveAttribute("src");
    expect(await page.evaluate(() => window.localPracticeTrace.revocations)).toEqual([previous]);
    expect(await page.evaluate(() => window.localPracticeTrace.tracks.map((track) => track.readyState))).toEqual(["ended", "ended"]);
  });
}

test("capture automatically stops after 60 seconds", async ({ page }) => {
  await installFake(page);
  await page.clock.install();
  await page.goto("/luyen-noi-may#de");
  await record(page).click();
  await expect(status(page)).toContainText("Đang ghi âm");
  await page.clock.fastForward(60_000);
  await expect(status(page)).toContainText("Đã ghi xong");
  expect(await page.evaluate(() => window.localPracticeTrace.tracks.map((track) => track.readyState))).toEqual(["ended"]);
});

test("unsupported fragment does not open an exercise", async ({ page }) => {
  await installFake(page);
  await page.goto("/luyen-noi-may#unexpected");
  await expect(record(page)).toBeHidden();
  await expect(page.locator("#prompt")).toBeHidden();
  await page.getByRole("link", { name: "Tiếng Trung" }).click();
  await expect(page.locator("#cue")).toHaveAttribute("lang", "zh-Hans");
  expect(await page.evaluate(() => window.localPracticeTrace.requests)).toEqual([]);
});

test("profile change locks without a request, stops mic and ignores payload", async ({ page }) => {
  await installFake(page);
  await page.goto("/luyen-noi-may#de");
  await record(page).click();
  await expect(status(page)).toContainText("Đang ghi âm");
  const requests = [];
  page.on("request", (request) => requests.push(request.url()));
  await page.evaluate(() => {
    const channel = new BroadcastChannel("lh-profile");
    channel.postMessage("synthetic-profile");
    channel.close();
  });
  await expect(page.getByRole("heading", { name: "Cần mở lại trang" })).toBeVisible();
  expect(await page.evaluate(() => window.localPracticeTrace.tracks.map((track) => track.readyState))).toEqual(["ended"]);
  expect(requests).toEqual([]);
  await expect(page.locator("body")).not.toContainText("synthetic-profile");
});

test("BFCache restoration revalidates the private document by fresh navigation", async ({ page, context }) => {
  await installFake(page);
  await page.goto("/luyen-noi-may#de");
  await context.addCookies([{ name: "synthetic-denial", value: "1", url: "http://127.0.0.1:4783" }]);
  const denied = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/luyen-noi-may" && response.status() === 404);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await denied;
  await expect(page.locator("body")).toHaveText("Not found");
});

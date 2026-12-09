import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { localSpeakingAllowed, localSpeakingLocale } from "../lib/local-speaking/policy.ts";
import { localSpeakingDocument } from "../lib/local-speaking/document.ts";

const user = { id: "fake-one", status: "active" };
const config = " fake-one, fake-two, fake-three ";
const subject = { status: "active", sensitivity: "normal", systemKind: null, legacyTrack: null,
  learningPurpose: "language", targetLanguage: "de-DE" };

test("local speaking allowlist requires exactly three distinct valid ids and an active member", () => {
  for (const id of ["fake-one", "fake-two", "fake-three"]) {
    assert.equal(localSpeakingAllowed(config, { ...user, id }), true);
  }
  for (const invalid of [undefined, 1, "", "fake-one", "fake-one,fake-two", "fake-one,fake-two,fake-three,fake-four",
    "fake-one,fake-one,fake-three", "fake-one,,fake-three", "fake-one,@fake-two,fake-three", "fake-one,fake-two,fake-three,"]) {
    assert.equal(localSpeakingAllowed(invalid, user), false, String(invalid));
  }
  for (const denied of [null, { ...user, id: "fake-four" }, { ...user, status: "paused" }]) {
    assert.equal(localSpeakingAllowed(config, denied), false);
  }
});

test("notebook eligibility checks actual language and canonical owned status, not live gates", () => {
  const match = (fields) => localSpeakingLocale(config, user, user.id, { ...subject, ...fields });
  assert.equal(match({}), "de");
  assert.equal(match({ targetLanguage: "zh-Hans" }), "zh");
  assert.equal(match({ learningPurpose: null, targetLanguage: null, legacyTrack: "Deutsch" }), "de");
  for (const fields of [
    { status: "paused" }, { status: "setup" }, { status: "archived" }, { sensitivity: "clinical" }, { sensitivity: "child_dev" },
    { systemKind: "explore" }, { targetLanguage: "en" }, { targetLanguage: "zh_CN" }, { targetLanguage: null },
    { learningPurpose: "knowledge", legacyTrack: "Deutsch" }, { learningPurpose: null, legacyTrack: null },
  ]) assert.equal(match(fields), null, JSON.stringify(fields));
  assert.equal(localSpeakingLocale(config, user, "fake-two", subject), null, "delegated notebook");
  assert.equal(localSpeakingLocale(undefined, user, user.id, subject), null, "disabled");
});

test("GET and HEAD are equally authorized; denials are indistinguishable and private", async () => {
  const securityHeaders = (result) => {
    assert.equal(result.headers.get("cache-control"), "private, no-store");
    assert.equal(result.headers.get("vary"), "Cookie");
    assert.match(result.headers.get("content-security-policy"), /connect-src 'none'.+frame-ancestors 'none'/);
    assert.equal(result.headers.get("permissions-policy"), "microphone=(self), camera=()");
    assert.equal(result.headers.get("referrer-policy"), "no-referrer");
    assert.equal(result.headers.get("x-content-type-options"), "nosniff");
  };
  const good = localSpeakingDocument("GET", config, user);
  const html = await good.text();
  assert.equal(good.status, 200);
  assert.match(html, /Luyện nói trên máy/);
  assert.match(html, /href="\/\?trang=tu-sach" rel="noreferrer">Về Tủ sách/);
  assert.match(html, /http-equiv="Content-Security-Policy"[^>]+connect-src 'none'/);
  assert.doesNotMatch(html, /fake-one|fake-two|fake-three/);
  securityHeaders(good);
  const head = localSpeakingDocument("HEAD", config, user);
  assert.equal(head.status, 200);
  assert.deepEqual([...head.headers], [...good.headers]);
  assert.equal(head.body, null);
  for (const [ids, principal] of [[undefined, user], ["fake-one", user], [config, null], [config, { ...user, id: "unknown" }]]) {
    for (const method of ["GET", "HEAD"]) {
      const bad = localSpeakingDocument(method, ids, principal);
      assert.equal(bad.status, 404);
      securityHeaders(bad);
      assert.equal(await bad.text(), method === "HEAD" ? "" : "Not found");
    }
  }
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    const bad = localSpeakingDocument(method, config, user);
    assert.equal(bad.status, 405);
    assert.equal(bad.headers.get("allow"), "GET, HEAD");
    securityHeaders(bad);
    assert.equal(await bad.text(), "Method not allowed");
  }
});

test("only generic files are public and script sources have no network, persistence, speech or live call APIs", () => {
  const publicDir = new URL("../public/", import.meta.url);
  const assets = new URL("luyen-noi/", publicDir);
  assert.equal(readdirSync(publicDir).some((entry) => entry.startsWith("luyen-noi-may")), false);
  assert.deepEqual(readdirSync(assets).sort(), ["app.js", "prompts.js", "style.css"]);
  const banned = /\b(fetch|XMLHttpRequest|sendBeacon|WebSocket|EventSource|RTCPeerConnection|SpeechRecognition|webkitSpeechRecognition|speechSynthesis|localStorage|sessionStorage|indexedDB|showSaveFilePicker|download|serviceWorker|caches)\b/;
  for (const file of ["app.js", "prompts.js"]) {
    const script = readFileSync(new URL(file, assets), "utf8");
    assert.doesNotMatch(script, banned);
  }
});

import { localSpeakingAllowed } from "./policy.ts";

// This document must be served from the authenticated Worker route, not from public assets.
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; media-src blob:; connect-src 'none'; form-action 'none'; base-uri 'none'";
const headers = {
  "Cache-Control": "private, no-store",
  Vary: "Cookie",
  "Content-Security-Policy": csp + "; frame-ancestors 'none'",
  "Permissions-Policy": "microphone=(self), camera=()",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

const document = `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>Luyện nói trên máy</title>
  <link rel="stylesheet" href="/luyen-noi/style.css">
  <script type="module" src="/luyen-noi/app.js"></script>
</head>
<body>
  <main>
    <header>
      <a href="/?trang=tu-sach" rel="noreferrer">Về Tủ sách</a>
      <p class="tag">Thực hành với tình huống giả định</p>
      <h1>Luyện nói trên máy</h1>
      <p>Đây không phải cuộc gọi. Không tải âm thanh lên, không lưu vào sổ và không chấm điểm.</p>
    </header>
    <noscript><p class="panel">Bạn cần bật JavaScript để mở tình huống và câu mẫu.</p></noscript>
    <section class="panel" id="choose-language" aria-label="Chọn ngôn ngữ" hidden>
      <p>Chọn tình huống bạn muốn tập:</p>
      <a href="#de" rel="noreferrer">Tiếng Đức</a> · <a href="#zh" rel="noreferrer">Tiếng Trung</a>
    </section>
    <section class="panel" id="prompt" aria-labelledby="scenario-title" hidden>
      <p class="tag" id="language"></p>
      <h2 id="scenario-title"></h2>
      <p id="situation"></p>
      <blockquote class="cue" id="cue"></blockquote>
      <p><strong>Nói thành tiếng</strong> để trả lời. Không cần bật mic.</p>
      <details>
        <summary>Xem câu trả lời mẫu</summary>
        <p id="answer"></p>
      </details>
    </section>
    <section class="panel" id="recorder" aria-labelledby="recorder-title" hidden>
      <h2 id="recorder-title">Thử ghi âm để tự nghe</h2>
      <p>Tùy chọn, tối đa 60 giây. Bản ghi chỉ ở trong trang này và bị xóa khi rời hoặc ẩn trang. Đừng nói thông tin riêng tư.</p>
      <div class="controls">
        <button id="start" type="button">Ghi âm</button>
        <button id="stop" type="button" class="secondary" hidden>Dừng ghi âm</button>
        <button id="replay" type="button" class="secondary" disabled>Nghe lại</button>
        <button id="discard" type="button" class="secondary" disabled>Xóa bản ghi</button>
      </div>
      <audio id="audio" preload="none"></audio>
      <p id="recording-status" role="status"></p>
    </section>
    <section class="panel" id="locked" aria-labelledby="locked-title" hidden>
      <h2 id="locked-title">Cần mở lại trang</h2>
      <p>Phiên luyện đã đóng và bản ghi đã bị xóa.</p>
      <button id="reload" type="button">Mở lại</button>
    </section>
  </main>
</body>
</html>`;

export function localSpeakingDocument(method: string, config: string | undefined, user: Parameters<typeof localSpeakingAllowed>[1]): Response {
  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { ...headers, Allow: "GET, HEAD" } });
  }
  if (!localSpeakingAllowed(config, user)) {
    return new Response(method === "HEAD" ? null : "Not found", { status: 404, headers });
  }
  return new Response(method === "HEAD" ? null : document, {
    headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
  });
}

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { localSpeakingDocument } from "../../lib/local-speaking/document.ts";

// Local fake session, only for exercising the exact shipped document and recorder.
const assets = new Map([
  ["/luyen-noi/app.js", "text/javascript"],
  ["/luyen-noi/prompts.js", "text/javascript"],
  ["/luyen-noi/style.css", "text/css"],
]);
createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  if (path === "/ready") return res.end();
  if (path === "/luyen-noi-may") {
    const denied = req.headers.cookie?.includes("synthetic-denial=1");
    const result = localSpeakingDocument(req.method, "synthetic-one,synthetic-two,synthetic-three",
      denied ? null : { id: "synthetic-one", status: "active" });
    res.writeHead(result.status, Object.fromEntries(result.headers));
    return res.end(result.body ? await result.text() : undefined);
  }
  if (assets.has(path)) {
    res.writeHead(200, { "Content-Type": assets.get(path) });
    return res.end(await readFile(new URL("../../public" + path, import.meta.url)));
  }
  res.writeHead(404);
  res.end();
}).listen(4783, "127.0.0.1");

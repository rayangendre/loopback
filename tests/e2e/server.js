// Static server for the e2e tests. Serves the repo root under /loopback/ with HTTP Range support,
// so PMTiles byte-range reads behave as they do on GitHub Pages.
import { createServer } from "node:http";
import { createReadStream, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const PREFIX = "/loopback/";
const BLOCKED = [".git", "node_modules", "pipeline"];
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".pbf": "application/x-protobuf",
  ".pmtiles": "application/octet-stream",
  ".gz": "application/octet-stream",
  ".bin": "application/octet-stream",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

/** @param {string} rel path under the repo root */
function resolveFile(rel) {
  const file = resolve(ROOT, rel);
  if (file !== ROOT && !file.startsWith(ROOT + sep)) return null;
  const parts = rel.split("/");
  if (parts.some((p) => p.startsWith(".") || BLOCKED.includes(p))) return null;
  return file;
}

export function createAppServer() {
  return createServer((req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    if (url.pathname === "/loopback") {
      res.writeHead(301, { Location: PREFIX });
      res.end();
      return;
    }
    if (!url.pathname.startsWith(PREFIX)) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }
    let rel = decodeURIComponent(url.pathname.slice(PREFIX.length));
    if (rel === "" || rel.endsWith("/")) rel += "index.html";
    const file = resolveFile(rel);
    let st = null;
    try {
      st = file && statSync(file);
    } catch {
      st = null;
    }
    if (!file || !st || !st.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }
    const type = TYPES[extname(file).toLowerCase()] || "application/octet-stream";
    const size = st.size;
    const range = req.headers.range;
    const common = { "Content-Type": type, "Accept-Ranges": "bytes", "Cache-Control": "no-cache" };
    if (range && /^bytes=\d*-\d*$/.test(range)) {
      const [a, b] = range.slice(6).split("-");
      let start = a === "" ? Math.max(0, size - Number(b)) : Number(a);
      let end = b === "" || a === "" ? size - 1 : Math.min(Number(b), size - 1);
      if (start > end || start >= size) {
        res.writeHead(416, { "Content-Range": "bytes */" + size });
        res.end();
        return;
      }
      res.writeHead(206, Object.assign({}, common, { "Content-Range": "bytes " + start + "-" + end + "/" + size, "Content-Length": end - start + 1 }));
      createReadStream(file, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, Object.assign({}, common, { "Content-Length": size }));
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(file).pipe(res);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 4173);
  createAppServer().listen(port, "127.0.0.1", () => {
    console.log("Serving " + ROOT + " at http://127.0.0.1:" + port + PREFIX);
  });
}

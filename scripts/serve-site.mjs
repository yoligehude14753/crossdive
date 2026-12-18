#!/usr/bin/env node
// 干什么：把 site/ 目录作为官网静态站点发到 127.0.0.1:8790，交给 cloudflared 隧道对外。
// 怎么跑：node scripts/serve-site.mjs   （PORT / ROOT 环境变量可改）
// 需要什么：Node 20+，无需依赖。支持 Range（视频可拖动）、ETag、目录默认 index.html。
import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(process.env.ROOT ?? new URL("../site", import.meta.url).pathname);
const PORT = Number(process.env.PORT ?? 8790);
const HOST = process.env.HOST ?? "127.0.0.1";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".zip": "application/zip",
  ".txt": "text/plain; charset=utf-8",
  ".ico": "image/x-icon",
};

function fail(res, code, message) {
  res.writeHead(code, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(`${code} ${message}\n`);
}

const server = createServer(async (req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") return fail(res, 405, "method not allowed");
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  } catch {
    return fail(res, 400, "bad request");
  }
  if (pathname.includes("\0")) return fail(res, 400, "bad request");

  let file = path.join(ROOT, path.normalize(pathname));
  if (!file.startsWith(ROOT + path.sep) && file !== ROOT) return fail(res, 403, "forbidden");
  if (path.basename(file).startsWith(".")) return fail(res, 404, "not found");

  let info = await stat(file).catch(() => null);
  if (info?.isDirectory()) {
    file = path.join(file, "index.html");
    info = await stat(file).catch(() => null);
  }
  if (!info?.isFile()) return fail(res, 404, "not found");

  const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
  const headers = {
    "content-type": TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream",
    // 页面本身很短，60 秒足够新；其余静态资源给一天，让 Cloudflare 边缘直接出。
    "cache-control": /\.html?$/.test(file) ? "public, max-age=60" : "public, max-age=86400",
    "last-modified": info.mtime.toUTCString(),
    "etag": etag,
    "accept-ranges": "bytes",
  };
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }

  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  if (range) {
    let start = range[1] === "" ? null : Number(range[1]);
    let end = range[2] === "" ? null : Number(range[2]);
    if (start === null && end !== null) {
      start = Math.max(0, info.size - end);
      end = info.size - 1;
    } else {
      start ??= 0;
      end = end === null ? info.size - 1 : Math.min(end, info.size - 1);
    }
    if (start > end || start >= info.size) {
      res.writeHead(416, { ...headers, "content-range": `bytes */${info.size}` });
      return res.end();
    }
    res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${info.size}`, "content-length": end - start + 1 });
    if (req.method === "HEAD") return res.end();
    return createReadStream(file, { start, end }).pipe(res);
  }

  res.writeHead(200, { ...headers, "content-length": info.size });
  if (req.method === "HEAD") return res.end();
  createReadStream(file).pipe(res);
});

// cloudflared 会复用 origin 长连接；Node 默认 5 秒空闲就关，隧道里容易读到半截。
server.keepAliveTimeout = 75_000;
server.headersTimeout = 80_000;
server.requestTimeout = 0;

server.listen(PORT, HOST, () => {
  console.log(`crossdive site on http://127.0.0.1:${PORT} root=${ROOT}`);
});

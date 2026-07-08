const http = require("http");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const { Transform } = require("stream");
const { pipeline } = require("stream/promises");
const { URL } = require("url");
let sharp = null;
try {
  sharp = require("sharp");
} catch {}

const ROOT = path.resolve(__dirname, "..");
const DATA = path.resolve(process.env.DATA_DIR || path.join(ROOT, "data"));
const FILES = path.resolve(process.env.FILES_DIR || path.join(DATA, "files"));
const CHUNKS = path.resolve(process.env.CHUNKS_DIR || path.join(DATA, "chunks"));
const THUMBS = path.resolve(process.env.THUMBS_DIR || path.join(DATA, "thumbs"));
const TEMP = path.resolve(process.env.TEMP_DIR || path.join(DATA, "temp"));
const SHARE_DIR = path.resolve(process.env.SHARE_DIR || path.join(DATA, "share"));
const SHARE_FILE = path.join(SHARE_DIR, "shares.json");
const WEB = path.join(ROOT, "web");

const PORT = Number(process.env.PORT || 3000);
const PASSWORD = process.env.PASSWORD || "change-me";
const JWT_SECRET = process.env.JWT_SECRET || "dev-secret-change-me";
const MAX_FILE_SIZE = Number(process.env.MAX_FILE_SIZE || 10 * 1024 * 1024 * 1024);
const TOKEN_TTL = 7 * 24 * 60 * 60;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".pdf": "application/pdf",
  ".zip": "application/zip"
};

function b64url(input) {
  return Buffer.from(input).toString("base64url");
}

function unb64url(input) {
  return Buffer.from(input, "base64url").toString("utf8");
}

function sign(data) {
  return crypto.createHmac("sha256", JWT_SECRET).update(data).digest("base64url");
}

function createToken() {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + TOKEN_TTL }));
  const body = `${header}.${payload}`;
  return `${body}.${sign(body)}`;
}

function cookieValue(req, name) {
  const cookie = req.headers.cookie || "";
  const part = cookie.split(";").map(item => item.trim()).find(item => item.startsWith(`${name}=`));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : "";
}

function verifyToken(req) {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : cookieValue(req, "webdisk_token");
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const body = `${parts[0]}.${parts[1]}`;
  const expected = sign(body);
  const actualBuffer = Buffer.from(parts[2]);
  const expectedBuffer = Buffer.from(expected);
  if (actualBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(actualBuffer, expectedBuffer)) return false;
  try {
    const payload = JSON.parse(unb64url(parts[1]));
    return payload.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

function send(res, status, data, headers = {}) {
  const body = typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": typeof data === "object" && !Buffer.isBuffer(data) ? MIME[".json"] : "text/plain; charset=utf-8",
    ...headers
  });
  res.end(body);
}

function json(res, status, data, headers = {}) {
  send(res, status, data, { "Content-Type": MIME[".json"], ...headers });
}

function readBody(req, limit = MAX_FILE_SIZE) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("请求体过大"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const body = await readBody(req, 2 * 1024 * 1024);
  return body.length ? JSON.parse(body.toString("utf8")) : {};
}

function safeRel(value = "") {
  const rel = String(value).replace(/\\/g, "/").replace(/^\/+/, "");
  const clean = path.posix.normalize(rel);
  if (clean === "." || clean === "") return "";
  if (clean.startsWith("../") || clean === ".." || path.isAbsolute(clean)) {
    throw Object.assign(new Error("非法路径"), { status: 400 });
  }
  return clean;
}

function safePath(root, rel = "") {
  const target = path.resolve(root, safeRel(rel));
  const rootResolved = path.resolve(root);
  if (target !== rootResolved && !target.startsWith(rootResolved + path.sep)) {
    throw Object.assign(new Error("非法路径"), { status: 400 });
  }
  return target;
}

function fileId(rel) {
  return b64url(safeRel(rel));
}

function relFromId(id) {
  return safeRel(unb64url(id));
}

function guessMime(filePath) {
  return MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream";
}

function isImage(name) {
  return [".jpg", ".jpeg", ".png", ".webp", ".gif"].includes(path.extname(name).toLowerCase());
}

function isVideo(name) {
  return [".mp4", ".webm", ".mov", ".m4v"].includes(path.extname(name).toLowerCase());
}

async function ensureDirs() {
  await Promise.all([FILES, CHUNKS, THUMBS, TEMP, SHARE_DIR].map(dir => fsp.mkdir(dir, { recursive: true })));
  try {
    await fsp.access(SHARE_FILE);
  } catch {
    await fsp.writeFile(SHARE_FILE, "[]");
  }
}

const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function crc32Update(crc, chunk) {
  let value = crc ^ -1;
  for (let i = 0; i < chunk.length; i += 1) value = CRC_TABLE[(value ^ chunk[i]) & 0xff] ^ (value >>> 8);
  return (value ^ -1) >>> 0;
}

function dosTime(date = new Date()) {
  return ((date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)) & 0xffff;
}

function dosDate(date = new Date()) {
  return (((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()) & 0xffff;
}

async function fileCrcAndSize(fullPath) {
  let crc = 0;
  let size = 0;
  for await (const chunk of fs.createReadStream(fullPath)) {
    crc = crc32Update(crc, chunk);
    size += chunk.length;
  }
  return { crc, size };
}

function writeBuffer(stream, buffer) {
  return new Promise(resolve => {
    if (stream.write(buffer)) resolve();
    else stream.once("drain", resolve);
  });
}

async function collectZipEntries(rel, zipName) {
  const full = safePath(FILES, rel);
  const stat = await fsp.stat(full);
  if (stat.isFile()) return [{ rel, full, zipName, stat, dir: false }];

  const entries = [{ rel, full, zipName: `${zipName.replace(/\/+$/, "")}/`, stat, dir: true }];
  const children = (await fsp.readdir(full, { withFileTypes: true })).filter(entry => entry.name !== ".gitkeep");
  for (const child of children) {
    const childRel = safeRel(path.posix.join(rel, child.name));
    const childZipName = `${zipName.replace(/\/+$/, "")}/${child.name}`;
    entries.push(...await collectZipEntries(childRel, childZipName));
  }
  return entries;
}

function zipLocalHeader(name, entry, crc = 0, size = 0, method = 0, useDescriptor = false) {
  const nameBuffer = Buffer.from(name, "utf8");
  const buffer = Buffer.alloc(30 + nameBuffer.length);
  buffer.writeUInt32LE(0x04034b50, 0);
  buffer.writeUInt16LE(20, 4);
  buffer.writeUInt16LE((useDescriptor ? 0x08 : 0) | 0x0800, 6);
  buffer.writeUInt16LE(method, 8);
  buffer.writeUInt16LE(dosTime(entry.stat.mtime), 10);
  buffer.writeUInt16LE(dosDate(entry.stat.mtime), 12);
  buffer.writeUInt32LE(useDescriptor ? 0 : crc, 14);
  buffer.writeUInt32LE(useDescriptor ? 0 : size, 18);
  buffer.writeUInt32LE(useDescriptor ? 0 : size, 22);
  buffer.writeUInt16LE(nameBuffer.length, 26);
  buffer.writeUInt16LE(0, 28);
  nameBuffer.copy(buffer, 30);
  return buffer;
}

function zipCentralHeader(record) {
  const nameBuffer = Buffer.from(record.name, "utf8");
  const buffer = Buffer.alloc(46 + nameBuffer.length);
  buffer.writeUInt32LE(0x02014b50, 0);
  buffer.writeUInt16LE(20, 4);
  buffer.writeUInt16LE(20, 6);
  buffer.writeUInt16LE((record.useDescriptor ? 0x08 : 0) | 0x0800, 8);
  buffer.writeUInt16LE(record.method, 10);
  buffer.writeUInt16LE(dosTime(record.mtime), 12);
  buffer.writeUInt16LE(dosDate(record.mtime), 14);
  buffer.writeUInt32LE(record.crc, 16);
  buffer.writeUInt32LE(record.compressedSize, 20);
  buffer.writeUInt32LE(record.size, 24);
  buffer.writeUInt16LE(nameBuffer.length, 28);
  buffer.writeUInt16LE(0, 30);
  buffer.writeUInt16LE(0, 32);
  buffer.writeUInt16LE(0, 34);
  buffer.writeUInt16LE(0, 36);
  buffer.writeUInt32LE(record.dir ? 0x10 : 0, 38);
  buffer.writeUInt32LE(record.offset, 42);
  nameBuffer.copy(buffer, 46);
  return buffer;
}

function zipEnd(count, centralSize, centralOffset) {
  const buffer = Buffer.alloc(22);
  buffer.writeUInt32LE(0x06054b50, 0);
  buffer.writeUInt16LE(0, 4);
  buffer.writeUInt16LE(0, 6);
  buffer.writeUInt16LE(count, 8);
  buffer.writeUInt16LE(count, 10);
  buffer.writeUInt32LE(centralSize, 12);
  buffer.writeUInt32LE(centralOffset, 16);
  buffer.writeUInt16LE(0, 20);
  return buffer;
}

async function createZip(rel) {
  const safe = safeRel(rel);
  const full = safePath(FILES, safe);
  const stat = await fsp.stat(full);
  if (!stat.isDirectory()) throw Object.assign(new Error("只能打包文件夹"), { status: 400 });

  const baseName = path.basename(safe) || "files";
  const zipFile = path.join(TEMP, `${crypto.randomBytes(8).toString("hex")}-${baseName}.zip`);
  const out = fs.createWriteStream(zipFile);
  const records = [];
  let offset = 0;

  const entries = await collectZipEntries(safe, baseName);
  for (const entry of entries) {
    const name = entry.zipName.replace(/\\/g, "/");
    const localOffset = offset;
    if (entry.dir) {
      const header = zipLocalHeader(name, entry, 0, 0, 0, false);
      await writeBuffer(out, header);
      offset += header.length;
      records.push({ name, crc: 0, size: 0, compressedSize: 0, method: 0, offset: localOffset, mtime: entry.stat.mtime, dir: true, useDescriptor: false });
      continue;
    }

    const { crc, size } = await fileCrcAndSize(entry.full);
    const header = zipLocalHeader(name, entry, crc, size, 8, true);
    await writeBuffer(out, header);
    offset += header.length;
    let compressedSize = 0;
    const counter = new Transform({
      transform(chunk, encoding, callback) {
        compressedSize += chunk.length;
        callback(null, chunk);
      }
    });
    await pipeline(fs.createReadStream(entry.full), zlib.createDeflateRaw({ level: 6 }), counter, out, { end: false });
    offset += compressedSize;
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc, 4);
    descriptor.writeUInt32LE(compressedSize, 8);
    descriptor.writeUInt32LE(size, 12);
    await writeBuffer(out, descriptor);
    offset += descriptor.length;
    records.push({ name, crc, size, compressedSize, method: 8, offset: localOffset, mtime: entry.stat.mtime, dir: false, useDescriptor: true });
  }

  const centralOffset = offset;
  for (const record of records) {
    const header = zipCentralHeader(record);
    await writeBuffer(out, header);
    offset += header.length;
  }
  await writeBuffer(out, zipEnd(records.length, offset - centralOffset, centralOffset));
  await new Promise(resolve => out.end(resolve));
  return { zipFile, name: `${baseName}.zip` };
}

async function loadShares() {
  try {
    return JSON.parse(await fsp.readFile(SHARE_FILE, "utf8"));
  } catch {
    return [];
  }
}

async function saveShares(shares) {
  await fsp.writeFile(SHARE_FILE, JSON.stringify(shares, null, 2));
}

function shareExpired(share) {
  if (!share.expire) return false;
  return new Date(share.expire).getTime() < Date.now();
}

async function listFiles(rel = "") {
  const dir = safePath(FILES, rel);
  await fsp.mkdir(dir, { recursive: true });
  const entries = (await fsp.readdir(dir, { withFileTypes: true })).filter(entry => entry.name !== ".gitkeep");
  const rows = await Promise.all(entries.map(async entry => {
    const childRel = safeRel(path.posix.join(safeRel(rel), entry.name));
    const full = safePath(FILES, childRel);
    const stat = await fsp.stat(full);
    const type = entry.isDirectory() ? "folder" : "file";
    return {
      id: fileId(childRel),
      name: entry.name,
      path: childRel,
      type,
      size: type === "file" ? stat.size : 0,
      mtime: stat.mtime.toISOString(),
      image: type === "file" && isImage(entry.name),
      video: type === "file" && isVideo(entry.name),
      thumb: type === "file" && isImage(entry.name) ? `/api/thumb/${encodeURIComponent(fileId(childRel))}` : ""
    };
  }));
  rows.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, "zh-CN") : a.type === "folder" ? -1 : 1));
  return rows;
}

async function uniqueTarget(dirRel, name) {
  const parsed = path.parse(name);
  let candidate = name;
  let count = 1;
  while (true) {
    const rel = safeRel(path.posix.join(dirRel, candidate));
    try {
      await fsp.access(safePath(FILES, rel));
      candidate = `${parsed.name} (${count++})${parsed.ext}`;
    } catch {
      return rel;
    }
  }
}

function thumbPath(rel) {
  return path.join(THUMBS, `${fileId(rel)}.webp`);
}

async function generateThumbnail(rel) {
  if (!sharp || !isImage(rel)) return;
  const target = thumbPath(rel);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await sharp(safePath(FILES, rel)).resize(200, 200, { fit: "cover" }).webp({ quality: 78 }).toFile(target);
}

async function streamFile(req, res, fullPath, downloadName, forceDownload = false) {
  const stat = await fsp.stat(fullPath);
  const range = req.headers.range;
  const mime = guessMime(fullPath);
  const baseHeaders = {
    "Accept-Ranges": "bytes",
    "Content-Type": mime,
    "Content-Disposition": `${forceDownload ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(downloadName)}`
  };

  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    if (!match) return send(res, 416, "Range 不合法");
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Number(match[2]) : stat.size - 1;
    if (start >= stat.size || end >= stat.size || start > end) return send(res, 416, "Range 超出范围");
    res.writeHead(206, {
      ...baseHeaders,
      "Content-Range": `bytes ${start}-${end}/${stat.size}`,
      "Content-Length": end - start + 1
    });
    fs.createReadStream(fullPath, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, { ...baseHeaders, "Content-Length": stat.size });
  fs.createReadStream(fullPath).pipe(res);
}

async function serveStatic(req, res, pathname) {
  let file = pathname === "/" || pathname.startsWith("/share/") ? "index.html" : pathname.slice(1);
  const full = safePath(WEB, file);
  try {
    const stat = await fsp.stat(full);
    if (!stat.isFile()) return send(res, 404, "Not found");
    res.writeHead(200, { "Content-Type": guessMime(full), "Content-Length": stat.size });
    fs.createReadStream(full).pipe(res);
  } catch {
    send(res, 404, "Not found");
  }
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;

  if (req.method === "POST" && pathname === "/api/login") {
    const body = await readJson(req);
    if (body.password !== PASSWORD) return json(res, 401, { error: "密码错误" });
    const token = createToken();
    return json(res, 200, { token }, { "Set-Cookie": `webdisk_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${TOKEN_TTL}` });
  }

  if (req.method === "POST" && pathname === "/api/logout") {
    return json(res, 200, { ok: true }, { "Set-Cookie": "webdisk_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0" });
  }

  if (pathname.startsWith("/api/share/") && req.method === "GET") {
    return handlePublicShare(req, res, url);
  }

  if (!verifyToken(req)) return json(res, 401, { error: "未登录或登录已过期" });

  if (req.method === "GET" && pathname === "/api/me") return json(res, 200, { ok: true });

  if (req.method === "GET" && pathname === "/api/files") {
    return json(res, 200, { path: safeRel(url.searchParams.get("path") || ""), files: await listFiles(url.searchParams.get("path") || "") });
  }

  if (req.method === "POST" && pathname === "/api/folder") {
    const body = await readJson(req);
    const rel = safeRel(path.posix.join(safeRel(body.path || ""), body.name || ""));
    await fsp.mkdir(safePath(FILES, rel), { recursive: true });
    return json(res, 200, { ok: true });
  }

  if (req.method === "POST" && pathname === "/api/file/rename") {
    const body = await readJson(req);
    const fromRel = relFromId(body.id);
    const parent = path.posix.dirname(fromRel) === "." ? "" : path.posix.dirname(fromRel);
    const toRel = safeRel(path.posix.join(parent, body.name || ""));
    await fsp.rename(safePath(FILES, fromRel), safePath(FILES, toRel));
    return json(res, 200, { ok: true, id: fileId(toRel) });
  }

  if (req.method === "DELETE" && pathname.startsWith("/api/file/")) {
    const body = await readJson(req).catch(() => ({}));
    if (body.password !== PASSWORD) return json(res, 403, { error: "删除密码错误" });
    const rel = relFromId(decodeURIComponent(pathname.slice("/api/file/".length)));
    await fsp.rm(safePath(FILES, rel), { recursive: true, force: true });
    return json(res, 200, { ok: true });
  }

  if (req.method === "GET" && pathname.startsWith("/api/download/")) {
    const rel = relFromId(decodeURIComponent(pathname.slice("/api/download/".length)));
    return streamFile(req, res, safePath(FILES, rel), path.basename(rel), url.searchParams.get("download") === "1");
  }

  if (req.method === "GET" && pathname.startsWith("/api/download-zip/")) {
    const rel = relFromId(decodeURIComponent(pathname.slice("/api/download-zip/".length)));
    const { zipFile, name } = await createZip(rel);
    const cleanup = () => fsp.rm(zipFile, { force: true }).catch(() => {});
    res.on("finish", cleanup);
    res.on("close", cleanup);
    return streamFile(req, res, zipFile, name, true);
  }

  if (req.method === "GET" && pathname.startsWith("/api/thumb/")) {
    const rel = relFromId(decodeURIComponent(pathname.slice("/api/thumb/".length)));
    if (!isImage(rel)) return json(res, 400, { error: "不是图片文件" });
    const thumb = thumbPath(rel);
    try {
      await fsp.access(thumb);
      return streamFile(req, res, thumb, `${path.basename(rel)}.webp`, false);
    } catch {
      await generateThumbnail(rel).catch(() => {});
      try {
        await fsp.access(thumb);
        return streamFile(req, res, thumb, `${path.basename(rel)}.webp`, false);
      } catch {
        return streamFile(req, res, safePath(FILES, rel), path.basename(rel), false);
      }
    }
  }

  if (req.method === "GET" && pathname === "/api/upload/status") {
    const hash = safeRel(url.searchParams.get("hash") || "");
    const dir = safePath(CHUNKS, hash);
    let uploaded = [];
    try {
      uploaded = (await fsp.readdir(dir)).filter(name => /^\d+$/.test(name)).map(Number);
    } catch {}
    return json(res, 200, { uploaded });
  }

  if (req.method === "POST" && pathname === "/api/upload/chunk") {
    const hash = safeRel(url.searchParams.get("hash") || "");
    const index = Number(url.searchParams.get("index"));
    if (!hash || !Number.isInteger(index) || index < 0) return json(res, 400, { error: "分片参数错误" });
    const dir = safePath(CHUNKS, hash);
    await fsp.mkdir(dir, { recursive: true });
    const body = await readBody(req);
    await fsp.writeFile(path.join(dir, String(index)), body);
    return json(res, 200, { ok: true });
  }

  if (req.method === "POST" && pathname === "/api/upload/merge") {
    const body = await readJson(req);
    const hash = safeRel(body.hash || "");
    const total = Number(body.total);
    const dirRel = safeRel(body.path || "");
    const name = path.basename(body.name || "upload.bin");
    if (!hash || !Number.isInteger(total) || total < 1) return json(res, 400, { error: "合并参数错误" });
    const targetRel = await uniqueTarget(dirRel, name);
    const target = safePath(FILES, targetRel);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const out = fs.createWriteStream(target);
    for (let i = 0; i < total; i += 1) {
      const chunk = path.join(safePath(CHUNKS, hash), String(i));
      await new Promise((resolve, reject) => {
        const input = fs.createReadStream(chunk);
        input.on("error", reject);
        input.on("end", resolve);
        input.pipe(out, { end: false });
      });
    }
    await new Promise(resolve => out.end(resolve));
    await fsp.rm(safePath(CHUNKS, hash), { recursive: true, force: true });
    await generateThumbnail(targetRel).catch(error => console.warn("thumbnail failed:", error.message));
    return json(res, 200, { ok: true, file: { id: fileId(targetRel), path: targetRel } });
  }

  if (req.method === "POST" && pathname === "/api/share") {
    const body = await readJson(req);
    const rel = relFromId(body.id);
    await fsp.access(safePath(FILES, rel));
    const shares = await loadShares();
    const item = {
      id: crypto.randomBytes(6).toString("base64url"),
      file: rel,
      password: body.password || "",
      expire: body.expire || ""
    };
    shares.push(item);
    await saveShares(shares);
    return json(res, 200, { ...item, url: `/share/${item.id}` });
  }

  return json(res, 404, { error: "接口不存在" });
}

async function handlePublicShare(req, res, url) {
  const suffix = url.pathname.slice("/api/share/".length);
  const [id, action] = suffix.split("/");
  const shares = await loadShares();
  const share = shares.find(item => item.id === id);
  if (!share || shareExpired(share)) return json(res, 404, { error: "分享不存在或已过期" });
  const password = url.searchParams.get("password") || req.headers["x-share-password"] || "";
  if (share.password && password !== share.password) return json(res, 403, { needPassword: true, error: "需要分享密码" });
  const full = safePath(FILES, share.file);
  const stat = await fsp.stat(full);
  if (action === "download") return streamFile(req, res, full, path.basename(share.file), true);
  return json(res, 200, {
    id: share.id,
    name: path.basename(share.file),
    size: stat.size,
    mtime: stat.mtime.toISOString(),
    image: isImage(share.file),
    video: isVideo(share.file),
    expire: share.expire
  });
}

async function route(req, res) {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);
    return await serveStatic(req, res, url.pathname);
  } catch (error) {
    const status = error.status || 500;
    json(res, status, { error: status === 500 ? "服务器错误" : error.message });
    if (status === 500) console.error(error);
  }
}

ensureDirs().then(() => {
  http.createServer(route).listen(PORT, () => {
    console.log(`WebDisk running at http://localhost:${PORT}`);
  });
});

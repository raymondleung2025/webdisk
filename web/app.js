const DEFAULT_CHUNK_SIZE = 5 * 1024 * 1024;
const IOS_CHUNK_SIZE = 1024 * 1024;
const CHUNK_TIMEOUT = 45000;
const CHUNK_RETRIES = 3;
const tokenKey = "webdisk_token";
const savedPasswordKey = "webdisk_saved_password";
const state = {
  token: localStorage.getItem(tokenKey) || "",
  path: "",
  sharePassword: ""
};

const $ = selector => document.querySelector(selector);

function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (options.body && !(options.body instanceof Blob) && !(options.body instanceof ArrayBuffer)) {
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(options.body);
  }
  return fetch(path, { ...options, headers }).then(async res => {
    const type = res.headers.get("content-type") || "";
    const data = type.includes("application/json") ? await res.json() : await res.text();
    if (!res.ok) throw data;
    return data;
  });
}

function isIOS() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function chunkSizeFor() {
  return isIOS() ? IOS_CHUNK_SIZE : DEFAULT_CHUNK_SIZE;
}

function uploadChunk(hash, index, chunk, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/upload/chunk?hash=${encodeURIComponent(hash)}&index=${index}`);
    xhr.timeout = CHUNK_TIMEOUT;
    if (state.token) xhr.setRequestHeader("Authorization", `Bearer ${state.token}`);
    xhr.upload.onprogress = event => {
      if (event.lengthComputable && onProgress) onProgress(event.loaded / event.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
        return;
      }
      let message = `分片上传失败 (${xhr.status})`;
      try {
        message = JSON.parse(xhr.responseText).error || message;
      } catch {}
      reject(new Error(message));
    };
    xhr.onerror = () => reject(new Error("网络异常，分片上传失败"));
    xhr.ontimeout = () => reject(new Error("网络超时，分片上传失败"));
    xhr.send(chunk);
  });
}

async function uploadChunkWithRetry(hash, index, chunk, onProgress, note) {
  let lastError = null;
  for (let attempt = 1; attempt <= CHUNK_RETRIES; attempt += 1) {
    try {
      if (attempt > 1) note.textContent = `分片 ${index + 1} 重试 ${attempt - 1}/${CHUNK_RETRIES - 1}`;
      await uploadChunk(hash, index, chunk, onProgress);
      return;
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 800 * attempt));
    }
  }
  throw lastError || new Error("分片上传失败");
}

function formatSize(size) {
  if (!size) return "-";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = size;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value.toFixed(value >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatDate(value) {
  return new Date(value).toLocaleString("zh-CN", { hour12: false });
}

function encodePath(path) {
  return encodeURIComponent(path || "");
}

function stableHash(value) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function uploadId(file) {
  return stableHash([state.path, file.name, file.size, file.lastModified].join("|"));
}

function cleanRelativePath(value = "") {
  return String(value)
    .replace(/\\/g, "/")
    .split("/")
    .filter(part => part && part !== "." && part !== "..")
    .join("/");
}

function uploadEntry(file, relativePath = "") {
  return { file, relativePath: cleanRelativePath(relativePath || file.webkitRelativePath || file.name) };
}

function pastedFileName(file, index) {
  if (file.name && file.name !== "image.png") return file.name;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");
  const ext = file.type === "image/jpeg" ? "jpg" : file.type === "image/webp" ? "webp" : file.type === "image/gif" ? "gif" : "png";
  return `paste-${stamp}${index ? `-${index + 1}` : ""}.${ext}`;
}

function fileWithName(file, name) {
  if (file.name === name) return file;
  return new File([file], name, { type: file.type, lastModified: file.lastModified || Date.now() });
}

function show(view) {
  $("#loginView").classList.toggle("hidden", view !== "login");
  $("#diskView").classList.toggle("hidden", view !== "disk");
  $("#shareView").classList.toggle("hidden", view !== "share");
  if (view === "login") fillSavedPassword();
}

function fillSavedPassword() {
  const saved = localStorage.getItem(savedPasswordKey) || "";
  $("#passwordInput").value = saved;
  $("#rememberPassword").checked = Boolean(saved);
}

function currentShareId() {
  const match = location.pathname.match(/^\/share\/([^/]+)/);
  return match ? match[1] : "";
}

async function boot() {
  const shareId = currentShareId();
  if (shareId) {
    show("share");
    loadShare(shareId).catch(handleShareError);
    return;
  }
  if (!state.token) return show("login");
  try {
    await api("/api/me");
    show("disk");
    await loadFiles();
  } catch {
    localStorage.removeItem(tokenKey);
    state.token = "";
    show("login");
  }
}

async function loadFiles() {
  const data = await api(`/api/files?path=${encodePath(state.path)}`);
  state.path = data.path;
  $("#pathText").textContent = state.path ? `/${state.path}` : "/";
  renderBreadcrumb();
  renderFiles(data.files);
}

function renderBreadcrumb() {
  const parts = state.path ? state.path.split("/") : [];
  $("#breadcrumb").textContent = ["/", ...parts].join(" ");
}

function iconFor(file) {
  if (file.thumb) return `<img src="${file.thumb}" alt="" />`;
  if (file.type === "folder") return "📁";
  if (file.image) return "🖼";
  if (file.video) return "▶";
  return "📄";
}

function renderFiles(files) {
  const list = $("#fileList");
  list.innerHTML = "";
  if (!files.length) {
    list.innerHTML = '<div class="file-row"><div></div><div class="file-meta">当前文件夹为空</div></div>';
    return;
  }
  for (const file of files) {
    const row = document.createElement("div");
    row.className = "file-row";
    row.innerHTML = `
      <div class="file-icon">${iconFor(file)}</div>
      <div class="file-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</div>
      <div class="file-meta">${file.type === "folder" ? "文件夹" : formatSize(file.size)}</div>
      <div class="file-meta">${formatDate(file.mtime)}</div>
      <div class="actions"></div>
    `;
    row.querySelector(".file-name").addEventListener("click", () => openItem(file));
    row.querySelector(".file-icon").addEventListener("click", () => openItem(file));
    const actions = row.querySelector(".actions");
    if (file.type === "file") {
      actions.append(button("下载", () => downloadFile(file)));
      if (file.image || file.video) actions.append(button("预览", () => previewFile(file)));
      actions.append(button("分享", () => createShare(file)));
    } else {
      actions.append(button("打包下载", () => downloadFolderZip(file)));
    }
    actions.append(button("重命名", () => renameFile(file)));
    actions.append(button("删除", () => deleteFile(file), "danger"));
    list.append(row);
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
}

function button(text, onClick, className = "") {
  const el = document.createElement("button");
  el.textContent = text;
  el.className = className;
  el.addEventListener("click", onClick);
  return el;
}

async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return true;
  }
  const input = document.createElement("textarea");
  input.value = text;
  input.setAttribute("readonly", "");
  input.style.position = "fixed";
  input.style.left = "-9999px";
  input.style.top = "0";
  document.body.append(input);
  input.focus();
  input.select();
  input.setSelectionRange(0, input.value.length);
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } finally {
    input.remove();
  }
  return ok;
}

function openItem(file) {
  if (file.type === "folder") {
    state.path = file.path;
    loadFiles();
  } else if (file.image || file.video) {
    previewFile(file);
  }
}

function downloadFile(file) {
  location.href = `/api/download/${encodeURIComponent(file.id)}?download=1`;
}

function downloadFolderZip(file) {
  location.href = `/api/download-zip/${encodeURIComponent(file.id)}`;
}

function previewFile(file) {
  const src = `/api/download/${encodeURIComponent(file.id)}`;
  $("#previewBody").innerHTML = file.video
    ? `<video src="${src}" controls autoplay playsinline></video>`
    : `<img src="${src}" alt="${escapeHtml(file.name)}" />`;
  $("#previewDialog").showModal();
}

function stopPreviewMedia() {
  $("#previewBody").querySelectorAll("video, audio").forEach(media => {
    media.pause();
    media.removeAttribute("src");
    media.load();
  });
  $("#previewBody").innerHTML = "";
}

function closePreview() {
  stopPreviewMedia();
  if ($("#previewDialog").open) $("#previewDialog").close();
}

async function createShare(file) {
  const password = prompt("分享密码，可留空");
  if (password === null) return;
  const days = prompt("有效天数，留空表示永久");
  if (days === null) return;
  const expire = days ? new Date(Date.now() + Number(days) * 86400000).toISOString().slice(0, 10) : "";
  const share = await api("/api/share", { method: "POST", body: { id: file.id, password, expire } });
  const url = `${location.origin}${share.url}`;
  const copied = await copyText(url).catch(() => false);
  alert(`分享链接： ${url}${copied ? "\n\n已复制到剪贴板" : "\n\n复制失败，请手动复制"}`);
}

async function renameFile(file) {
  const name = prompt("新名称", file.name);
  if (!name || name === file.name) return;
  await api("/api/file/rename", { method: "POST", body: { id: file.id, name } });
  await loadFiles();
}

async function deleteFile(file) {
  const password = prompt(`请输入访问密码以删除「${file.name}」`);
  if (password === null) return;
  await api(`/api/file/${encodeURIComponent(file.id)}`, { method: "DELETE", body: { password } });
  await loadFiles();
}

async function uploadFiles(entries) {
  for (const entry of entries.map(item => item.file ? item : uploadEntry(item))) {
    try {
      await uploadFile(entry);
    } catch (error) {
      console.error(error);
      addUploadError(entry.relativePath || entry.file.name, error.error || error.message || "上传失败");
    }
  }
  await loadFiles();
}

async function uploadFile(entry) {
  const { file, relativePath } = entry;
  const displayName = relativePath || file.name;
  const parts = cleanRelativePath(relativePath).split("/").filter(Boolean);
  const name = parts.pop() || file.name;
  const targetPath = [...(state.path ? state.path.split("/") : []), ...parts].join("/");
  const item = document.createElement("div");
  item.className = "queue-item";
  item.innerHTML = `<div>${escapeHtml(displayName)}</div><div class="progress"><span></span></div><small>准备上传...</small>`;
  $("#uploadQueue").prepend(item);
  const bar = item.querySelector("span");
  const note = item.querySelector("small");
  const hash = uploadId(file);
  const chunkSize = chunkSizeFor(file);
  const total = Math.ceil(file.size / chunkSize);
  if (total === 0) throw new Error("暂不支持上传空文件");
  const status = await api(`/api/upload/status?hash=${encodeURIComponent(hash)}`);
  const uploaded = new Set(status.uploaded || []);
  for (let index = 0; index < total; index += 1) {
    const completedBeforeChunk = index / total;
    if (!uploaded.has(index)) {
      const start = index * chunkSize;
      const chunk = file.slice(start, Math.min(file.size, start + chunkSize));
      note.textContent = `上传分片 ${index + 1}/${total}`;
      await uploadChunkWithRetry(hash, index, chunk, ratio => {
        bar.style.width = `${Math.round((completedBeforeChunk + ratio / total) * 100)}%`;
      }, note);
    }
    bar.style.width = `${Math.round(((index + 1) / total) * 100)}%`;
  }
  note.textContent = "正在合并...";
  await api("/api/upload/merge", { method: "POST", body: { hash, total, name, path: targetPath, size: file.size } });
  note.textContent = "上传完成";
}

function addUploadError(name, message) {
  const item = document.createElement("div");
  item.className = "queue-item failed";
  item.innerHTML = `<div>${escapeHtml(name)}</div><small>${escapeHtml(message)}</small>`;
  $("#uploadQueue").prepend(item);
}

function readDirectoryEntries(reader) {
  return new Promise((resolve, reject) => {
    const entries = [];
    const readBatch = () => {
      reader.readEntries(batch => {
        if (!batch.length) return resolve(entries);
        entries.push(...batch);
        readBatch();
      }, reject);
    };
    readBatch();
  });
}

function fileFromEntry(entry) {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

async function entriesFromDataTransferEntry(entry, basePath = "") {
  if (entry.isFile) {
    const file = await fileFromEntry(entry);
    return [uploadEntry(file, `${basePath}${file.name}`)];
  }
  if (entry.isDirectory) {
    const children = await readDirectoryEntries(entry.createReader());
    const nested = await Promise.all(children.map(child => entriesFromDataTransferEntry(child, `${basePath}${entry.name}/`)));
    return nested.flat();
  }
  return [];
}

async function filesFromDrop(event) {
  const items = [...(event.dataTransfer?.items || [])];
  const entries = items.map(item => item.webkitGetAsEntry?.()).filter(Boolean);
  if (entries.length) {
    const nested = await Promise.all(entries.map(entry => entriesFromDataTransferEntry(entry)));
    return nested.flat();
  }
  return [...(event.dataTransfer?.files || [])].filter(file => file && file.size >= 0).map(file => uploadEntry(file));
}

async function loadShare(id) {
  const query = state.sharePassword ? `?password=${encodeURIComponent(state.sharePassword)}` : "";
  const data = await api(`/api/share/${encodeURIComponent(id)}${query}`);
  $("#sharePasswordBox").classList.add("hidden");
  $("#shareTitle").textContent = data.name;
  const download = `/api/share/${encodeURIComponent(id)}/download${query}`;
  $("#shareInfo").innerHTML = `
    <p>${formatSize(data.size)} · ${formatDate(data.mtime)}</p>
    ${data.video ? `<video src="${download}" controls playsinline></video>` : ""}
    ${data.image ? `<img src="${download}" alt="${escapeHtml(data.name)}" />` : ""}
    <a class="share-download" href="${download}">下载文件</a>
  `;
}

function handleShareError(error) {
  if (error.needPassword) {
    $("#sharePasswordBox").classList.remove("hidden");
    $("#shareInfo").textContent = "";
    return;
  }
  $("#shareInfo").textContent = error.error || "分享无法打开";
}

$("#loginForm").addEventListener("submit", async event => {
  event.preventDefault();
  $("#loginError").textContent = "";
  try {
    const password = $("#passwordInput").value;
    const data = await api("/api/login", { method: "POST", body: { password } });
    state.token = data.token;
    localStorage.setItem(tokenKey, data.token);
    if ($("#rememberPassword").checked) {
      localStorage.setItem(savedPasswordKey, password);
    } else {
      localStorage.removeItem(savedPasswordKey);
    }
    show("disk");
    await loadFiles();
  } catch (error) {
    $("#loginError").textContent = error.error || "登录失败";
  }
});

$("#logoutBtn").addEventListener("click", () => {
  api("/api/logout", { method: "POST" }).catch(() => {});
  localStorage.removeItem(tokenKey);
  state.token = "";
  show("login");
});

$("#refreshBtn").addEventListener("click", loadFiles);
$("#backBtn").addEventListener("click", () => {
  if (!state.path) return;
  const parts = state.path.split("/");
  parts.pop();
  state.path = parts.join("/");
  loadFiles();
});

$("#newFolderBtn").addEventListener("click", async () => {
  const name = prompt("文件夹名称");
  if (!name) return;
  await api("/api/folder", { method: "POST", body: { path: state.path, name } });
  await loadFiles();
});

$("#fileInput").addEventListener("change", event => {
  const files = [...event.target.files].map(file => uploadEntry(file));
  event.target.value = "";
  uploadFiles(files);
});

document.addEventListener("paste", event => {
  if ($("#diskView").classList.contains("hidden")) return;
  const target = event.target;
  if (target && ["INPUT", "TEXTAREA"].includes(target.tagName)) return;
  const files = [...(event.clipboardData?.files || [])];
  if (!files.length) return;
  event.preventDefault();
  uploadFiles(files.map((file, index) => uploadEntry(fileWithName(file, pastedFileName(file, index)))));
});

const uploadDrop = $(".upload-drop");
["dragenter", "dragover"].forEach(type => {
  uploadDrop.addEventListener(type, event => {
    event.preventDefault();
    uploadDrop.classList.add("dragging");
  });
});

["dragleave", "drop"].forEach(type => {
  uploadDrop.addEventListener(type, event => {
    event.preventDefault();
    uploadDrop.classList.remove("dragging");
  });
});

uploadDrop.addEventListener("drop", async event => {
  const files = await filesFromDrop(event);
  if (files.length) uploadFiles(files);
});

["dragover", "drop"].forEach(type => {
  document.addEventListener(type, event => event.preventDefault());
});
$("#closePreview").addEventListener("click", closePreview);
$("#previewDialog").addEventListener("cancel", event => {
  event.preventDefault();
  closePreview();
});
$("#previewDialog").addEventListener("close", stopPreviewMedia);
$("#sharePasswordBtn").addEventListener("click", () => {
  state.sharePassword = $("#sharePasswordInput").value;
  loadShare(currentShareId()).catch(handleShareError);
});

boot();

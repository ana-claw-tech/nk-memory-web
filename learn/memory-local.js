// Browser-local twin of memory-api.js for the static (pages.dev) build: the
// same interface, backed by IndexedDB instead of the Studio server. No
// account, no network — the memory lives in this browser, like the phone.
//
// Store layout (database "nk-memory"):
//   meta   "memory" → { version, updatedAt, snapshot }
//   media  filename → { filename, sizeBytes, blob }
//   audit  "YYYY-MM" → { month, text }   (JSON lines, append-only)
//
// The version check runs inside one readwrite transaction, so two tabs keep
// the same 409-style "version_conflict" protection the server gives.
import { listZipEntries, readZipEntry } from "./zip-reader.js";

const DB_NAME = "nk-memory";
const DB_VERSION = 1;
const MEDIA_NAME = /^(?![.\s])[^/\\\x00-\x1f]{1,119}\.(?:mp3|m4a)$/i; // same rule as nk.js
const MEDIA_MAX_BYTES = 10 * 1024 * 1024;

function requestValue(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("transaction aborted"));
  });
}

function openDatabase() {
  const request = indexedDB.open(DB_NAME, DB_VERSION);
  request.onupgradeneeded = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta");
    if (!db.objectStoreNames.contains("media")) db.createObjectStore("media", { keyPath: "filename" });
    if (!db.objectStoreNames.contains("audit")) db.createObjectStore("audit", { keyPath: "month" });
  };
  return requestValue(request);
}

function failure(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function mediaType(name) {
  return name.toLowerCase().endsWith(".mp3") ? "audio/mpeg" : "audio/mp4";
}

export function createLocalMemoryApi() {
  let dbPromise = null;
  const db = () => (dbPromise ??= openDatabase());
  // Object URLs are created on listing so mediaUrl()/auditUrl() stay
  // synchronous, as the UI expects from the HTTP client.
  const mediaUrls = new Map();
  const auditUrls = new Map();

  function setUrl(cache, key, blob) {
    const old = cache.get(key);
    if (old) URL.revokeObjectURL(old);
    cache.set(key, URL.createObjectURL(blob));
  }

  async function putMedia(name, bytes) {
    if (!MEDIA_NAME.test(name)) throw failure(`音频文件名不合法：${name}`, "invalid_media_name");
    if (bytes.byteLength > MEDIA_MAX_BYTES) throw failure(`音频超过 10 MB：${name}`, "media_too_large");
    const blob = new Blob([bytes], { type: mediaType(name) });
    const tx = (await db()).transaction("media", "readwrite");
    tx.objectStore("media").put({ filename: name, sizeBytes: blob.size, blob });
    await transactionDone(tx);
    setUrl(mediaUrls, name, blob);
  }

  return {
    kind: "browser",

    async loadMemory() {
      const tx = (await db()).transaction("meta", "readonly");
      const record = await requestValue(tx.objectStore("meta").get("memory"));
      return record ?? { version: 0, updatedAt: null, snapshot: null };
    },

    async saveMemory(snapshot, expectedVersion) {
      const tx = (await db()).transaction("meta", "readwrite");
      const store = tx.objectStore("meta");
      const current = (await requestValue(store.get("memory")))?.version ?? 0;
      if (current !== expectedVersion) {
        tx.abort();
        throw failure("记忆库在另一个标签页被修改了", "version_conflict");
      }
      const record = { version: current + 1, updatedAt: new Date().toISOString(), snapshot };
      store.put(record, "memory");
      await transactionDone(tx);
      return { version: record.version, updatedAt: record.updatedAt };
    },

    async listMedia() {
      const tx = (await db()).transaction("media", "readonly");
      const rows = await requestValue(tx.objectStore("media").getAll());
      for (const row of rows) {
        if (!mediaUrls.has(row.filename)) setUrl(mediaUrls, row.filename, row.blob);
      }
      return rows.map((row) => ({ filename: row.filename, sizeBytes: row.sizeBytes }));
    },

    mediaUrl: (name) => mediaUrls.get(name) ?? "",

    async fetchMedia(name) {
      const tx = (await db()).transaction("media", "readonly");
      const row = await requestValue(tx.objectStore("media").get(name));
      if (!row) throw failure(`音频不存在：${name}`, "media_not_found");
      return new Uint8Array(await row.blob.arrayBuffer());
    },

    uploadMedia: (name, bytes) => putMedia(name, bytes),

    async appendAudit(entries) {
      const byMonth = new Map();
      for (const entry of entries) {
        const month = String(entry.createdAt || "").slice(0, 7) || "unknown";
        byMonth.set(month, (byMonth.get(month) ?? "") + `${JSON.stringify(entry)}\n`);
      }
      const tx = (await db()).transaction("audit", "readwrite");
      const store = tx.objectStore("audit");
      for (const [month, text] of byMonth) {
        const existing = await requestValue(store.get(month));
        store.put({ month, text: (existing?.text ?? "") + text });
      }
      await transactionDone(tx);
      return { appended: entries.length };
    },

    async listAudit() {
      const tx = (await db()).transaction("audit", "readonly");
      const rows = await requestValue(tx.objectStore("audit").getAll());
      return rows
        .sort((a, b) => a.month.localeCompare(b.month))
        .map((row) => {
          const blob = new Blob([row.text], { type: "application/x-ndjson" });
          setUrl(auditUrls, row.month, blob);
          return { month: row.month, bytes: blob.size };
        });
    },

    auditUrl: (month) => auditUrls.get(month) ?? "",

    // Same contract as the server route (_import_memory_pack_media): lift the
    // audio files out of a pack the core has already vetted with
    // scanZipEntries/planPackImport, by basename, skipping mac junk.
    async uploadPackMedia(zipBytes) {
      const result = { imported: [], skipped: [] };
      for (const entry of listZipEntries(zipBytes)) {
        if (entry.isDirectory) continue;
        const parts = entry.name.split("/");
        const base = parts.at(-1);
        if (parts.includes("__MACOSX") || base.startsWith(".") || !/\.(mp3|m4a)$/i.test(base)) continue;
        if (!MEDIA_NAME.test(base) || entry.uncompressedSize > MEDIA_MAX_BYTES || ![0, 8].includes(entry.method)) {
          result.skipped.push(base);
          continue;
        }
        await putMedia(base, await readZipEntry(zipBytes, entry));
        result.imported.push(base);
      }
      return result;
    },
  };
}

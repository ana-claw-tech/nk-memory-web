// HTTP client for the account's learning memory: one versioned snapshot plus
// flat audio, served by the Studio server (/api/memory...). The CSRF token is
// read lazily so a re-login keeps working without re-creating the client.
export function createMemoryApi({ csrfToken }) {
  async function call(path, { method = "GET", json, rawBody, contentType, expectJson = true } = {}) {
    const headers = new Headers();
    const request = { method, headers, credentials: "same-origin" };
    if (json !== undefined) {
      headers.set("Content-Type", "application/json");
      request.body = JSON.stringify(json);
    } else if (rawBody !== undefined) {
      headers.set("Content-Type", contentType ?? "application/octet-stream");
      request.body = rawBody;
    }
    if (!["GET", "HEAD"].includes(method)) {
      headers.set("X-NK-CSRF", csrfToken());
    }
    const response = await fetch(path, request);
    const type = response.headers.get("Content-Type") || "";
    const payload = type.includes("application/json") ? await response.json() : null;
    if (!response.ok) {
      const error = new Error(payload?.error || `请求失败 (${response.status})`);
      error.status = response.status;
      error.code = payload?.code || "request_failed";
      throw error;
    }
    return expectJson ? payload : response;
  }

  return {
    // { snapshot: object|null, version: number }
    loadMemory: () => call("/api/memory"),
    // Throws with code "version_conflict" (409) when another session saved first.
    saveMemory: (snapshot, expectedVersion) =>
      call("/api/memory", { method: "PUT", json: { expectedVersion, snapshot } }),
    listMedia: async () => (await call("/api/memory/media")).media,
    mediaUrl: (name) => `/api/memory/media/${encodeURIComponent(name)}`,
    fetchMedia: async (name) => {
      const response = await call(`/api/memory/media/${encodeURIComponent(name)}`, { expectJson: false });
      return new Uint8Array(await response.arrayBuffer());
    },
    uploadMedia: (name, bytes) =>
      call(`/api/memory/media/${encodeURIComponent(name)}`, {
        method: "PUT",
        rawBody: bytes,
        contentType: name.toLowerCase().endsWith(".mp3") ? "audio/mpeg" : "audio/mp4",
      }),
    // Audit archive: rows older than a week are appended per month on the server.
    appendAudit: (entries) => call("/api/memory/audit", { method: "POST", json: { entries } }),
    listAudit: async () => (await call("/api/memory/audit")).months,
    auditUrl: (month) => `/api/memory/audit/${encodeURIComponent(month)}`,
    // Server lifts media/*.mp3|m4a out of a pack zip; returns { imported, skipped }.
    uploadPackMedia: (zipBytes) =>
      call("/api/memory/media/pack", { method: "POST", rawBody: zipBytes, contentType: "application/zip" }),
  };
}

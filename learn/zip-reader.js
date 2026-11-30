// Minimal zip reader for card packs in the browser. The shared core already
// validates a pack from its central directory (scanZipEntries / planPackImport);
// this module adds what the browser lacks compared to the phone's native unzip:
// locating each entry's bytes and inflating deflate entries with the built-in
// DecompressionStream. Pure module, no DOM — node-testable (Node 18+).

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const MAX_COMMENT = 0xffff;

function toBytes(buffer) {
  return buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
}

function findEndRecord(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const stop = Math.max(0, bytes.length - 22 - MAX_COMMENT);
  for (let p = bytes.length - 22; p >= stop; p -= 1) {
    if (view.getUint32(p, true) === EOCD_SIGNATURE) {
      return {
        entryCount: view.getUint16(p + 10, true),
        centralSize: view.getUint32(p + 12, true),
        centralOffset: view.getUint32(p + 16, true),
      };
    }
  }
  throw new Error("not a zip file (end record missing)");
}

// Returns [{ name, isDirectory, method, compressedSize, uncompressedSize, localHeaderOffset }].
export function listZipEntries(buffer) {
  const bytes = toBytes(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = findEndRecord(bytes);
  const decoder = new TextDecoder("utf-8");
  const entries = [];
  let p = end.centralOffset;
  for (let i = 0; i < end.entryCount; i += 1) {
    if (p + 46 > bytes.length || view.getUint32(p, true) !== CENTRAL_SIGNATURE) {
      throw new Error("corrupt zip central directory");
    }
    const method = view.getUint16(p + 10, true);
    const compressedSize = view.getUint32(p + 20, true);
    const uncompressedSize = view.getUint32(p + 24, true);
    const nameLength = view.getUint16(p + 28, true);
    const extraLength = view.getUint16(p + 30, true);
    const commentLength = view.getUint16(p + 32, true);
    const localHeaderOffset = view.getUint32(p + 42, true);
    const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLength));
    entries.push({
      name,
      isDirectory: name.endsWith("/"),
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    p += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

export function findZipEntry(entries, name) {
  return entries.find((entry) => entry.name === name);
}

async function inflateRaw(bytes) {
  if (typeof DecompressionStream !== "function") {
    throw new Error("this browser cannot decompress zip entries (DecompressionStream missing)");
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Bytes of one entry (stored or deflate). Sizes come from the central
// directory, which the core has already checked against forged headers.
export async function readZipEntry(buffer, entry) {
  const bytes = toBytes(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const p = entry.localHeaderOffset;
  if (p + 30 > bytes.length || view.getUint32(p, true) !== LOCAL_SIGNATURE) {
    throw new Error(`corrupt zip entry: ${entry.name}`);
  }
  const nameLength = view.getUint16(p + 26, true);
  const extraLength = view.getUint16(p + 28, true);
  const start = p + 30 + nameLength + extraLength;
  const data = bytes.subarray(start, start + entry.compressedSize);
  if (data.length !== entry.compressedSize) {
    throw new Error(`truncated zip entry: ${entry.name}`);
  }
  if (entry.method === 0) {
    return data.slice();
  }
  if (entry.method === 8) {
    const inflated = await inflateRaw(data);
    if (inflated.length !== entry.uncompressedSize) {
      throw new Error(`zip entry size mismatch: ${entry.name}`);
    }
    return inflated;
  }
  throw new Error(`unsupported zip compression method (${entry.method})`);
}

export async function readZipEntryText(buffer, entry) {
  return new TextDecoder("utf-8").decode(await readZipEntry(buffer, entry));
}

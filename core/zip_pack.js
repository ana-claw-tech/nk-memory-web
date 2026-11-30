// Card-pack (zip) scanning. The platform unzip API extracts blindly, so
// hostile entry names (../foo, absolute paths — which could overwrite
// nk-store.json and bypass the confirmation protocol) and forged sizes
// (zip bombs) must be rejected while the archive is still just bytes.
// Only the central directory metadata is parsed here; decompression stays
// with the platform (wx FileSystemManager.unzip). Zero dependencies.

export const PACK_LIMITS = {
  maxZipBytes: 50 * 1024 * 1024,
  // Up to 2000 audio files plus notes.tsv, project.json and progress.json.
  // Entry count is not the bomb guard (the byte limits are); it only bounds
  // the per-file work. 2026-11-30: raised from 501 so a 261-word deck with
  // word + example audio (522 files) fits one pack. Packs over 501 entries
  // need a Mini Program build that carries this value.
  maxEntries: 2003,
  maxTotalBytes: 200 * 1024 * 1024,
};

export const PACK_NOTES_EXTENSIONS = ["tsv", "csv", "txt"];
export const PACK_AUDIO_EXTENSIONS = ["mp3", "m4a"];
export const PACK_METADATA_FILENAME = "project.json";
// Optional learning progress written by the Mini Program's own pack export
// (see pack_progress.js). Importers before it landed dropped unknown names,
// so a pack carrying it still imports there — just without progress.
export const PACK_PROGRESS_FILENAME = "progress.json";

const EOCD_SIG = 0x06054b50;
const CDIR_SIG = 0x02014b50;
const EOCD_MIN_BYTES = 22;
const MAX_COMMENT_BYTES = 0xffff;

// Names may be written without the UTF-8 flag by some tools (e.g. Windows
// Explorer uses the local codepage), so decoding can genuinely fail — that
// must surface as a clear error, not as garbled file names that no longer
// match what unzip writes to disk.
function decodeUtf8(bytes) {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i];
    if (b < 0x80) {
      out += String.fromCharCode(b);
      i += 1;
      continue;
    }
    let extra;
    let code;
    if ((b & 0xe0) === 0xc0) {
      extra = 1;
      code = b & 0x1f;
    } else if ((b & 0xf0) === 0xe0) {
      extra = 2;
      code = b & 0x0f;
    } else if ((b & 0xf8) === 0xf0) {
      extra = 3;
      code = b & 0x07;
    } else {
      return null;
    }
    if (i + extra >= bytes.length) {
      return null;
    }
    for (let k = 1; k <= extra; k += 1) {
      const c = bytes[i + k];
      if ((c & 0xc0) !== 0x80) {
        return null;
      }
      code = (code << 6) | (c & 0x3f);
    }
    if ((code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff) {
      return null;
    }
    out += String.fromCodePoint(code);
    i += extra + 1;
  }
  return out;
}

// Reads the central directory of a zip held in an ArrayBuffer/Uint8Array.
// Returns [{ name, isDirectory, compressedSize, uncompressedSize }].
// Throws on anything the pack importer must not feed to the platform unzip:
// zip64, multi-disk, encrypted entries, exotic compression, bad encodings.
export function scanZipEntries(buffer, limits = {}) {
  const cfg = { ...PACK_LIMITS, ...limits };
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength > cfg.maxZipBytes) {
    throw new Error(`zip file exceeds ${Math.floor(cfg.maxZipBytes / (1024 * 1024))}MB limit`);
  }
  if (bytes.byteLength < EOCD_MIN_BYTES) {
    throw new Error("not a zip file");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let eocd = -1;
  const stop = Math.max(0, bytes.byteLength - EOCD_MIN_BYTES - MAX_COMMENT_BYTES);
  for (let i = bytes.byteLength - EOCD_MIN_BYTES; i >= stop; i -= 1) {
    if (view.getUint32(i, true) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new Error("not a zip file (end record missing)");
  }

  const diskNumber = view.getUint16(eocd + 4, true);
  const entryCount = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (diskNumber !== 0) {
    throw new Error("multi-disk zip is not supported");
  }
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("zip64 archives are not supported");
  }
  if (entryCount > cfg.maxEntries) {
    throw new Error(`zip has too many entries (${entryCount} > ${cfg.maxEntries})`);
  }
  if (cdOffset + cdSize > bytes.byteLength) {
    throw new Error("corrupt zip (central directory out of range)");
  }

  const entries = [];
  let p = cdOffset;
  for (let n = 0; n < entryCount; n += 1) {
    if (p + 46 > bytes.byteLength || view.getUint32(p, true) !== CDIR_SIG) {
      throw new Error("corrupt zip (bad central directory entry)");
    }
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const compressedSize = view.getUint32(p + 20, true);
    const uncompressedSize = view.getUint32(p + 24, true);
    const nameLength = view.getUint16(p + 28, true);
    const extraLength = view.getUint16(p + 30, true);
    const commentLength = view.getUint16(p + 32, true);
    if ((flags & 0x1) !== 0) {
      throw new Error("encrypted zip entries are not supported");
    }
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw new Error("zip64 archives are not supported");
    }
    const name = decodeUtf8(bytes.subarray(p + 46, p + 46 + nameLength));
    if (name === null) {
      throw new Error("zip entry name is not valid UTF-8 (re-zip with UTF-8 file names)");
    }
    const isDirectory = name.endsWith("/");
    if (!isDirectory && method !== 0 && method !== 8) {
      throw new Error(`unsupported zip compression method (${method})`);
    }
    entries.push({ name, isDirectory, compressedSize, uncompressedSize });
    p += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function assertSafeEntryName(name) {
  if (!name || name.length > 512) {
    throw new Error("unsafe file name in zip (empty or too long)");
  }
  for (let i = 0; i < name.length; i += 1) {
    const c = name.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) {
      throw new Error("unsafe file name in zip (control characters)");
    }
  }
  if (name.includes("\\") || name.includes(":") || name.startsWith("/")) {
    throw new Error(`unsafe file name in zip: ${name}`);
  }
  for (const segment of name.split("/")) {
    if (!segment || segment === "." || segment === "..") {
      throw new Error(`unsafe file name in zip: ${name}`);
    }
  }
}

// Classifies scanned entries into the pack convention: exactly one notes
// file (tsv/csv/txt) plus flat audio — nesting is tolerated (Finder zips a
// folder as "folder/..."), mac junk (__MACOSX/, dotfiles) is skipped, and
// everything is flattened to basenames because media/ is flat.
export function planPackImport(entries, limits = {}) {
  const cfg = { ...PACK_LIMITS, ...limits };
  const notes = [];
  const audioEntries = [];
  let metadataEntry = null;
  let progressEntry = null;
  const ignored = [];
  const seenAudioNames = new Set();
  let totalBytes = 0;

  for (const entry of entries) {
    const name = entry.isDirectory ? entry.name.slice(0, -1) : entry.name;
    assertSafeEntryName(name);
    if (entry.isDirectory) {
      continue;
    }
    // The bomb guard counts every file, junk included — unzip extracts it all.
    totalBytes += entry.uncompressedSize;
    const segments = entry.name.split("/");
    const baseName = segments[segments.length - 1];
    if (segments[0] === "__MACOSX" || baseName.startsWith(".")) {
      continue;
    }
    const dot = baseName.lastIndexOf(".");
    const ext = dot >= 0 ? baseName.slice(dot + 1).toLowerCase() : "";
    if (baseName.toLowerCase() === PACK_METADATA_FILENAME) {
      if (metadataEntry) {
        throw new Error(`pack has more than one ${PACK_METADATA_FILENAME}`);
      }
      metadataEntry = { entryName: entry.name, baseName };
    } else if (baseName.toLowerCase() === PACK_PROGRESS_FILENAME) {
      if (progressEntry) {
        throw new Error(`pack has more than one ${PACK_PROGRESS_FILENAME}`);
      }
      progressEntry = { entryName: entry.name, baseName };
    } else if (PACK_NOTES_EXTENSIONS.includes(ext)) {
      notes.push({ entryName: entry.name, baseName });
    } else if (PACK_AUDIO_EXTENSIONS.includes(ext)) {
      const key = baseName.toLowerCase();
      if (seenAudioNames.has(key)) {
        throw new Error(`duplicate audio file name in pack: ${baseName}`);
      }
      seenAudioNames.add(key);
      audioEntries.push({ entryName: entry.name, baseName });
    } else {
      ignored.push(baseName);
    }
  }

  if (totalBytes > cfg.maxTotalBytes) {
    throw new Error(
      `zip contents exceed ${Math.floor(cfg.maxTotalBytes / (1024 * 1024))}MB when extracted`,
    );
  }
  if (notes.length === 0) {
    throw new Error("pack has no notes file (expected one .tsv/.csv/.txt)");
  }
  if (notes.length > 1) {
    throw new Error(`pack has more than one notes file (${notes.map((n) => n.baseName).join(", ")})`);
  }
  return { notesEntry: notes[0], metadataEntry, progressEntry, audioEntries, ignored, totalBytes };
}

// ---- Writing (stored, uncompressed) zips ----
// The Mini Program has no zip API of its own, only unzip, so its pack export
// assembles the archive byte by byte. Entries are stored (method 0) with the
// UTF-8 name flag; every header is emitted with its final CRC and sizes, so
// no data descriptors are needed and scanZipEntries above accepts the result.
// Splitting header/central/end builders lets the storage layer stream large
// media files one at a time instead of holding the whole archive in memory.

const LOCAL_SIG = 0x04034b50;
const ZIP_VERSION = 20;
const UTF8_NAME_FLAG = 0x0800;
let crcTable = null;

// Hand-rolled UTF-8 encoder: TextEncoder is not guaranteed in the Mini
// Program runtime (the decoder above is hand-written for the same reason).
export function encodeUtf8(text) {
  const str = String(text ?? "");
  const out = [];
  for (let i = 0; i < str.length; i += 1) {
    let code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const low = str.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      }
    }
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(out);
}

function buildCrcTable() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}

// Standard CRC-32 (IEEE 802.3), incremental via `seed` for chunked input.
export function crc32(bytes, seed = 0) {
  crcTable ??= buildCrcTable();
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let crc = (seed ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.length; i += 1) {
    crc = crcTable[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const d = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date(0);
  const year = Math.min(Math.max(d.getFullYear(), 1980), 2107);
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const day = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time: time & 0xffff, date: day & 0xffff };
}

function writer(length) {
  const out = new Uint8Array(length);
  const view = new DataView(out.buffer);
  let p = 0;
  return {
    out,
    u16(v) {
      view.setUint16(p, v & 0xffff, true);
      p += 2;
    },
    u32(v) {
      view.setUint32(p, v >>> 0, true);
      p += 4;
    },
    bytes(b) {
      out.set(b, p);
      p += b.length;
    },
  };
}

function assertWritableName(name) {
  if (typeof name !== "string" || !name || name.length > 512 || name.startsWith("/") || name.includes("\\")) {
    throw new Error(`invalid zip entry name: ${String(name)}`);
  }
  for (const segment of name.split("/")) {
    if (!segment || segment === "." || segment === "..") {
      throw new Error(`invalid zip entry name: ${name}`);
    }
  }
}

// Local file header for one stored entry. `size` and `crc` describe the data
// that must follow the header verbatim.
export function zipLocalHeader({ name, size, crc, modifiedAt }) {
  assertWritableName(name);
  const nameBytes = encodeUtf8(name);
  const { time, date } = dosDateTime(modifiedAt);
  const w = writer(30 + nameBytes.length);
  w.u32(LOCAL_SIG);
  w.u16(ZIP_VERSION);
  w.u16(UTF8_NAME_FLAG);
  w.u16(0);
  w.u16(time);
  w.u16(date);
  w.u32(crc);
  w.u32(size);
  w.u32(size);
  w.u16(nameBytes.length);
  w.u16(0);
  w.bytes(nameBytes);
  return w.out;
}

// Central directory record for one stored entry whose local header starts at
// `offset` bytes from the beginning of the archive.
export function zipCentralRecord({ name, size, crc, offset, modifiedAt }) {
  assertWritableName(name);
  const nameBytes = encodeUtf8(name);
  const { time, date } = dosDateTime(modifiedAt);
  const w = writer(46 + nameBytes.length);
  w.u32(CDIR_SIG);
  w.u16(ZIP_VERSION);
  w.u16(ZIP_VERSION);
  w.u16(UTF8_NAME_FLAG);
  w.u16(0);
  w.u16(time);
  w.u16(date);
  w.u32(crc);
  w.u32(size);
  w.u32(size);
  w.u16(nameBytes.length);
  w.u16(0);
  w.u16(0);
  w.u16(0);
  w.u16(0);
  w.u32(0);
  w.u32(offset);
  w.bytes(nameBytes);
  return w.out;
}

export function zipEndRecord({ entryCount, centralSize, centralOffset }) {
  if (entryCount > 0xfffe || centralSize >= 0xffffffff || centralOffset >= 0xffffffff) {
    throw new Error("zip is too large for a plain (non-zip64) archive");
  }
  const w = writer(EOCD_MIN_BYTES);
  w.u32(EOCD_SIG);
  w.u16(0);
  w.u16(0);
  w.u16(entryCount);
  w.u16(entryCount);
  w.u32(centralSize);
  w.u32(centralOffset);
  w.u16(0);
  return w.out;
}

// One-shot builder for small archives (tests, Node tooling): entries are
// [{ name, data: string | Uint8Array | ArrayBuffer }]. Returns a Uint8Array.
export function buildStoredZip(entries, { modifiedAt = new Date() } = {}) {
  const chunks = [];
  const records = [];
  let offset = 0;
  for (const entry of entries) {
    const data =
      typeof entry.data === "string"
        ? encodeUtf8(entry.data)
        : entry.data instanceof Uint8Array
          ? entry.data
          : new Uint8Array(entry.data ?? new ArrayBuffer(0));
    const crc = crc32(data);
    const header = zipLocalHeader({ name: entry.name, size: data.length, crc, modifiedAt });
    chunks.push(header, data);
    records.push({ name: entry.name, size: data.length, crc, offset, modifiedAt });
    offset += header.length + data.length;
  }
  const central = records.map(zipCentralRecord);
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  chunks.push(...central, zipEndRecord({ entryCount: records.length, centralSize, centralOffset: offset }));
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let p = 0;
  for (const chunk of chunks) {
    out.set(chunk, p);
    p += chunk.length;
  }
  return out;
}

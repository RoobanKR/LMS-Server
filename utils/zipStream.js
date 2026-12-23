// A ZIP written as a stream, from files on disk, with nothing held in memory.
//
// adm-zip (the zip package this project has) builds the whole archive in one
// Buffer; a class's uploads can be several GB. Entries here are stored as they
// are, not compressed (PDFs, Office files, images and ZIPs are compressed
// already), so the exact size of the archive is known before the first byte is
// sent: the browser gets a Content-Length, shows real progress, and can tell a
// cut-off download from a finished one.
//
// Every header carries the entry's real size and checksum (no "data
// descriptors"), which is what the unzip tools of Windows, macOS and phones
// all read. The checksum comes first, so each file is read twice: once for
// that, once to send. Archives and offsets past 4 GB use ZIP64.
//
//   entry = bufferEntry(name, buffer) | fileEntry(name, path, size) | zipEntry(name, entries)
//   zipSize(entries)    → bytes the archive will be
//   zipChunks(entries)  → async iterator of Buffers

const fs = require("fs");
const zlib = require("zlib");

// ── CRC-32 ──────────────────────────────────────────────────────────────────
const POLY = 0xedb88320;
const TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ POLY : c >>> 1;
  return c >>> 0;
});
const crc32Js = (buf, seed = 0) => {
  let c = ~seed;
  for (let i = 0; i < buf.length; i++) c = TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
};
// Built into Node from 20.15 / 22.2 on.
const crc32 = typeof zlib.crc32 === "function" ? zlib.crc32 : crc32Js;

// The checksum of A+B from the checksums of A and B and B's length (zlib's
// crc32_combine), so an inner ZIP's checksum needs no extra read of its files.
const mulModP = (a, b) => {
  let p = 0;
  for (let m = 0x80000000; m; m >>>= 1) {
    if (a & m) p ^= b;
    b = b & 1 ? (b >>> 1) ^ POLY : b >>> 1;
  }
  return p >>> 0;
};
const crc32Combine = (crcA, crcB, lengthB) => {
  let shift = 0x80000000; // x^0
  let power = 0x00800000; // x^8: one byte
  for (let n = lengthB; n > 0; n = Math.floor(n / 2)) {
    if (n % 2) shift = mulModP(power, shift);
    power = mulModP(power, power);
  }
  return (mulModP(shift, crcA) ^ crcB) >>> 0;
};

// ── Records ─────────────────────────────────────────────────────────────────
const MAX32 = 0xffffffff;
const MAX16 = 0xffff;

// No usable time gives a fixed one, never "now": a header is written twice (for
// the checksum, then to send), and both must be the same bytes.
const dosDateTime = (value) => {
  let d = new Date(value);
  if (!(d.getFullYear() >= 1980 && d.getFullYear() <= 2107)) d = new Date(1980, 0, 1);
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
};

// ZIP64 extra field holding the values that do not fit in 32 bits.
const zip64Extra = (values) => {
  if (!values.length) return Buffer.alloc(0);
  const b = Buffer.alloc(4 + values.length * 8);
  b.writeUInt16LE(1, 0);
  b.writeUInt16LE(values.length * 8, 2);
  values.forEach((v, i) => b.writeBigUInt64LE(BigInt(v), 4 + i * 8));
  return b;
};

// Fields shared by the local header and the central directory record, from
// "version needed" to "extra length".
const writeCommon = (b, at, entry, crc, extraLength) => {
  const { time, date } = dosDateTime(entry.modifiedAt);
  const size = entry.size >= MAX32 ? MAX32 : entry.size;
  b.writeUInt16LE(extraLength ? 45 : 20, at);
  b.writeUInt16LE(0x0800, at + 2); // names are UTF-8
  b.writeUInt16LE(0, at + 4); // stored
  b.writeUInt16LE(time, at + 6);
  b.writeUInt16LE(date, at + 8);
  b.writeUInt32LE(crc, at + 10);
  b.writeUInt32LE(size, at + 14);
  b.writeUInt32LE(size, at + 18);
  b.writeUInt16LE(Buffer.byteLength(entry.name), at + 22);
  b.writeUInt16LE(extraLength, at + 24);
};

const localHeader = (entry, crc) => {
  const extra = zip64Extra(entry.size >= MAX32 ? [entry.size, entry.size] : []);
  const b = Buffer.alloc(30);
  b.writeUInt32LE(0x04034b50, 0);
  writeCommon(b, 4, entry, crc, extra.length);
  return Buffer.concat([b, Buffer.from(entry.name), extra]);
};

const centralRecord = (entry, crc, offset) => {
  const extra = zip64Extra([
    ...(entry.size >= MAX32 ? [entry.size, entry.size] : []),
    ...(offset >= MAX32 ? [offset] : []),
  ]);
  const b = Buffer.alloc(46);
  b.writeUInt32LE(0x02014b50, 0);
  b.writeUInt16LE(extra.length ? 45 : 20, 4);
  writeCommon(b, 6, entry, crc, extra.length);
  b.writeUInt32LE(offset >= MAX32 ? MAX32 : offset, 42);
  return Buffer.concat([b, Buffer.from(entry.name), extra]);
};

const endRecords = (count, centralSize, centralOffset) => {
  const parts = [];
  if (count >= MAX16 || centralSize >= MAX32 || centralOffset >= MAX32) {
    const z = Buffer.alloc(56 + 20);
    z.writeUInt32LE(0x06064b50, 0);
    z.writeBigUInt64LE(44n, 4);
    z.writeUInt16LE(45, 12);
    z.writeUInt16LE(45, 14);
    z.writeBigUInt64LE(BigInt(count), 24);
    z.writeBigUInt64LE(BigInt(count), 32);
    z.writeBigUInt64LE(BigInt(centralSize), 40);
    z.writeBigUInt64LE(BigInt(centralOffset), 48);
    z.writeUInt32LE(0x07064b50, 56);
    z.writeBigUInt64LE(BigInt(centralOffset + centralSize), 64);
    z.writeUInt32LE(1, 72);
    parts.push(z);
  }
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0);
  e.writeUInt16LE(Math.min(count, MAX16), 8);
  e.writeUInt16LE(Math.min(count, MAX16), 10);
  e.writeUInt32LE(Math.min(centralSize, MAX32), 12);
  e.writeUInt32LE(Math.min(centralOffset, MAX32), 16);
  parts.push(e);
  return Buffer.concat(parts);
};

// ── Archive ─────────────────────────────────────────────────────────────────
/** Bytes the archive will take. Reads nothing: only names and sizes count. */
function zipSize(entries) {
  let offset = 0;
  let central = 0;
  for (const entry of entries) {
    central += centralRecord(entry, 0, offset).length;
    offset += localHeader(entry, 0).length + entry.size;
  }
  return offset + central + endRecords(entries.length, central, offset).length;
}

// The archive in order: its own records as Buffers, each entry's data as
// { entry, crc }. The checksum of an entry is worked out when it is reached.
async function* zipParts(entries) {
  let offset = 0;
  const central = [];
  for (const entry of entries) {
    const crc = await entry.crc();
    const head = localHeader(entry, crc);
    yield head;
    yield { entry, crc };
    central.push(centralRecord(entry, crc, offset));
    offset += head.length + entry.size;
  }
  const directory = Buffer.concat(central);
  yield directory;
  yield endRecords(entries.length, directory.length, offset);
}

async function* zipChunks(entries) {
  for await (const part of zipParts(entries)) {
    if (Buffer.isBuffer(part)) yield part;
    else yield* part.entry.read();
  }
}

async function zipCrc(entries) {
  let crc = 0;
  for await (const part of zipParts(entries)) {
    crc = Buffer.isBuffer(part) ? crc32(part, crc) : crc32Combine(crc, part.crc, part.entry.size);
  }
  return crc;
}

// ── Entries ─────────────────────────────────────────────────────────────────
const once = (work) => {
  let result;
  return () => (result = result || work());
};

const bufferEntry = (name, buffer, modifiedAt) => ({
  name,
  size: buffer.length,
  modifiedAt,
  crc: async () => crc32(buffer),
  async *read() { yield buffer; },
});

/** A file on disk. `size` is what the archive promised: a file that has since
 *  changed ends the download with an error instead of a damaged archive. */
const fileEntry = (name, filePath, size, modifiedAt) => {
  async function* read() {
    let seen = 0;
    for await (const chunk of fs.createReadStream(filePath, { highWaterMark: 256 * 1024 })) {
      seen += chunk.length;
      yield chunk;
    }
    if (seen !== size) throw new Error(`File changed while it was being zipped: ${filePath}`);
  }
  return {
    name,
    size,
    modifiedAt,
    read,
    crc: once(async () => {
      let crc = 0;
      for await (const chunk of read()) crc = crc32(chunk, crc);
      return crc;
    }),
  };
};

/** A ZIP inside the ZIP. */
const zipEntry = (name, entries, modifiedAt) => ({
  name,
  size: zipSize(entries),
  modifiedAt,
  crc: once(() => zipCrc(entries)),
  read: () => zipChunks(entries),
});

module.exports = { bufferEntry, fileEntry, zipEntry, zipSize, zipChunks, crc32, crc32Js, crc32Combine };

/**
 * A minimal .zip writer (deflate, UTF-8 names, no ZIP64), so the debug bundle needs no dependency.
 * Uses the platform's CompressionStream, which Chrome and Node both have.
 */

export interface ZipFile {
  name: string;
  /** The file's text, whole or in pieces (a large network log arrives in pieces). */
  text: string | string[];
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, crc: number): number {
  let c = crc;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return c;
}

interface Packed {
  name: Uint8Array;
  crc: number;
  size: number;
  packed: Uint8Array[];
  packedSize: number;
  offset: number;
}

async function pack(file: ZipFile): Promise<Omit<Packed, "offset">> {
  const encoder = new TextEncoder();
  const stream = new CompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  const packed: Uint8Array[] = [];
  const reading = (async () => {
    const reader = stream.readable.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      packed.push(value as Uint8Array);
    }
  })();

  let crc = 0xffffffff;
  let size = 0;
  for (const piece of typeof file.text === "string" ? [file.text] : file.text) {
    const bytes = encoder.encode(piece);
    crc = crc32(bytes, crc);
    size += bytes.length;
    await writer.write(bytes);
  }
  await writer.close();
  await reading;
  return {
    name: encoder.encode(file.name),
    crc: (crc ^ 0xffffffff) >>> 0,
    size,
    packed,
    packedSize: packed.reduce((n, p) => n + p.length, 0),
  };
}

/** MS-DOS date and time, as zip stores them (local time, two-second precision). */
function dosStamp(when: Date): { time: number; date: number } {
  return {
    time: (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1),
    date: ((Math.max(when.getFullYear(), 1980) - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate(),
  };
}

const VERSION = 20;
const FLAG_UTF8 = 0x0800;
const METHOD_DEFLATE = 8;

export async function zip(files: ZipFile[], when = new Date()): Promise<Blob> {
  const { time, date } = dosStamp(when);
  const parts: Uint8Array[] = [];
  const entries: Packed[] = [];
  let offset = 0;
  const push = (bytes: Uint8Array) => {
    parts.push(bytes);
    offset += bytes.length;
  };

  for (const file of files) {
    const entry: Packed = { ...(await pack(file)), offset };
    entries.push(entry);
    const header = new DataView(new ArrayBuffer(30));
    header.setUint32(0, 0x04034b50, true);
    header.setUint16(4, VERSION, true);
    header.setUint16(6, FLAG_UTF8, true);
    header.setUint16(8, METHOD_DEFLATE, true);
    header.setUint16(10, time, true);
    header.setUint16(12, date, true);
    header.setUint32(14, entry.crc, true);
    header.setUint32(18, entry.packedSize, true);
    header.setUint32(22, entry.size, true);
    header.setUint16(26, entry.name.length, true);
    push(new Uint8Array(header.buffer));
    push(entry.name);
    for (const piece of entry.packed) push(piece);
  }

  const directoryOffset = offset;
  for (const entry of entries) {
    const record = new DataView(new ArrayBuffer(46));
    record.setUint32(0, 0x02014b50, true);
    record.setUint16(4, VERSION, true);
    record.setUint16(6, VERSION, true);
    record.setUint16(8, FLAG_UTF8, true);
    record.setUint16(10, METHOD_DEFLATE, true);
    record.setUint16(12, time, true);
    record.setUint16(14, date, true);
    record.setUint32(16, entry.crc, true);
    record.setUint32(20, entry.packedSize, true);
    record.setUint32(24, entry.size, true);
    record.setUint16(28, entry.name.length, true);
    record.setUint32(42, entry.offset, true);
    push(new Uint8Array(record.buffer));
    push(entry.name);
  }

  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, offset - directoryOffset, true);
  end.setUint32(16, directoryOffset, true);
  parts.push(new Uint8Array(end.buffer));

  return new Blob(parts as BlobPart[], { type: "application/zip" });
}

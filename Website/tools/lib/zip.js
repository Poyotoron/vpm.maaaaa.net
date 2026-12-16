// ZIP 生成（STORE または DEFLATE）。ZIP64 には対応しない。
// DOM に依存しないため、ブラウザと Node の両方から読み込める。

const MAX_ENTRIES = 65535;
const MAX_32 = 0xffffffff;
// bit 11: ファイル名を UTF-8 で書く
const FLAG_UTF8 = 0x0800;
const VERSION = 20;

export class ZipError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ZipError";
    this.code = code;
  }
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

export function crc32(data, initial = 0) {
  let crc = (initial ^ MAX_32) >>> 0;
  for (let i = 0; i < data.length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ MAX_32) >>> 0;
}

// Date を DOS 形式の日時に変換する。1980〜2107 年の範囲に丸める
export function toDosDateTime(date) {
  let d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const year = d.getFullYear();
  if (year < 1980) d = new Date(1980, 0, 1, 0, 0, 0);
  else if (year > 2107) d = new Date(2107, 11, 31, 23, 59, 58);
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

// mtime（秒）を Date にする。0 や負の値も時刻として扱い、DOS 時刻への変換で 1980 年に丸める。
// 現在時刻を使うのは、mtime がないか数値として不正な場合だけ
function toDate(mtime, now) {
  if (mtime instanceof Date) return mtime;
  if (mtime == null || typeof mtime !== "number" || !Number.isFinite(mtime)) return now;
  return new Date(mtime * 1000);
}

export function supportsDeflateRaw() {
  if (typeof CompressionStream !== "function") return false;
  try {
    new CompressionStream("deflate-raw");
    return true;
  } catch {
    return false;
  }
}

async function deflateRaw(data) {
  const cs = new CompressionStream("deflate-raw");
  const writer = cs.writable.getWriter();
  const written = writer.write(data).then(() => writer.close());
  written.catch(() => {});
  const reader = cs.readable.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  await written;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}

function tooLarge() {
  return new ZipError("too-large", "出力が ZIP の上限（ファイルあたり・全体とも 4 GB 未満）を超えるため作成できません。");
}

// エントリ一覧から ZIP を作り、Blob に渡せるパーツの配列を返す。
// entries: { path, type: "file" | "directory", data?: Uint8Array, mtime?: 秒 | Date }
export async function createZip(entries, { compress = true, now = new Date(), onProgress } = {}) {
  if (entries.length > MAX_ENTRIES) {
    throw new ZipError("too-many-entries", `エントリ数が ZIP の上限（${MAX_ENTRIES} 件）を超えるため作成できません。`);
  }
  const encoder = new TextEncoder();
  // 先にサイズを確かめ、大きすぎる場合は圧縮を始める前に中断する
  for (const entry of entries) {
    if (entry.type === "file" && entry.data.byteLength >= MAX_32) throw tooLarge();
  }

  const useDeflate = compress && supportsDeflateRaw();
  const parts = [];
  const central = [];
  let offset = 0;

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const isDir = entry.type === "directory";
    let path = entry.path;
    if (isDir && !path.endsWith("/")) path += "/";
    const name = encoder.encode(path);
    if (name.length > 0xffff) throw new ZipError("name-too-long", `ファイル名が長すぎます: ${path}`);

    const data = isDir ? new Uint8Array(0) : entry.data;
    const crc = isDir ? 0 : crc32(data);
    let method = 0;
    let payload = data;
    if (useDeflate && data.length > 0) {
      const deflated = await deflateRaw(data);
      // 小さくならない場合は無圧縮のままにする
      if (deflated.length < data.length) {
        method = 8;
        payload = deflated;
      }
    }
    if (offset >= MAX_32 || payload.length >= MAX_32) throw tooLarge();

    const { time, date } = toDosDateTime(toDate(entry.mtime, now));

    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, VERSION, true);
    lv.setUint16(6, FLAG_UTF8, true);
    lv.setUint16(8, method, true);
    lv.setUint16(10, time, true);
    lv.setUint16(12, date, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, payload.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);

    const header = new Uint8Array(46 + name.length);
    const cv = new DataView(header.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, VERSION, true); // 作成元は MS-DOS 互換として扱う
    cv.setUint16(6, VERSION, true);
    cv.setUint16(8, FLAG_UTF8, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, time, true);
    cv.setUint16(14, date, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, payload.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, isDir ? 0x10 : 0, true);
    cv.setUint32(42, offset, true);
    header.set(name, 46);

    parts.push(local);
    if (payload.length > 0) parts.push(payload);
    central.push(header);
    offset += local.length + payload.length;
    onProgress?.(index + 1, entries.length);
  }

  let centralSize = 0;
  for (const header of central) centralSize += header.length;
  if (offset >= MAX_32 || centralSize >= MAX_32 || offset + centralSize >= MAX_32) throw tooLarge();

  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return [...parts, ...central, end];
}

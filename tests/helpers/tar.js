// テスト用の tar を組み立てるヘルパー
const encoder = new TextEncoder();

function writeString(block, offset, length, value) {
  const bytes = typeof value === "string" ? encoder.encode(value) : value;
  block.set(bytes.subarray(0, length), offset);
}

function writeOctal(block, offset, length, value) {
  writeString(block, offset, length, value.toString(8).padStart(length - 1, "0") + "\0");
}

function writeBase256(block, offset, length, value) {
  let v = BigInt(value);
  for (let i = offset + length - 1; i > offset; i--) {
    block[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  block[offset] = 0x80;
}

export function setChecksum(block) {
  block.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of block) sum += b;
  writeString(block, 148, 8, sum.toString(8).padStart(6, "0") + "\0 ");
  return block;
}

// 512 バイトのヘッダーを作る
export function header({
  name,
  size = 0,
  typeflag = "0",
  mtime = 1700000000,
  prefix = "",
  format = "posix",
  base256Size = false,
}) {
  const block = new Uint8Array(512);
  writeString(block, 0, 100, name);
  writeOctal(block, 100, 8, 0o644);
  writeOctal(block, 108, 8, 0);
  writeOctal(block, 116, 8, 0);
  if (base256Size) writeBase256(block, 124, 12, size);
  else writeOctal(block, 124, 12, size);
  writeOctal(block, 136, 12, mtime);
  block[156] = typeflag === "\0" ? 0 : typeflag.charCodeAt(0);
  if (format === "posix") {
    writeString(block, 257, 6, "ustar\0");
    writeString(block, 263, 2, "00");
    writeString(block, 345, 155, prefix);
  } else if (format === "gnu") {
    writeString(block, 257, 8, "ustar  \0");
  }
  return setChecksum(block);
}

function pad(data) {
  const rest = data.length % 512;
  return rest === 0 ? new Uint8Array(0) : new Uint8Array(512 - rest);
}

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let length = encoder.encode(body).length;
  let total = length + String(length).length;
  if (String(total).length !== String(length).length) total = length + String(total).length;
  return `${total}${body}`;
}

// エントリの配列から tar のバイト列を作る。
// entry: { name, data, typeflag, prefix, pax: {path,size}, gnuLongName, mtime, base256Size, headerSize }
export function buildTar(entries, { end = true } = {}) {
  const parts = [];
  for (const entry of entries) {
    const data = typeof entry.data === "string" ? encoder.encode(entry.data) : entry.data ?? new Uint8Array(0);
    if (entry.pax) {
      const records = Object.entries(entry.pax).map(([k, v]) => paxRecord(k, v)).join("");
      const body = encoder.encode(records);
      parts.push(header({ name: "PaxHeader", size: body.length, typeflag: entry.paxType ?? "x" }), body, pad(body));
    }
    if (entry.gnuLongName) {
      const body = encoder.encode(entry.gnuLongName + "\0");
      parts.push(header({ name: "././@LongLink", size: body.length, typeflag: "L", format: "gnu" }), body, pad(body));
    }
    parts.push(
      header({
        name: entry.name,
        size: entry.headerSize ?? data.length,
        typeflag: entry.typeflag ?? "0",
        prefix: entry.prefix ?? "",
        mtime: entry.mtime,
        format: entry.format ?? "posix",
        base256Size: entry.base256Size,
      }),
      data,
      pad(data),
    );
  }
  if (end) parts.push(new Uint8Array(1024));
  return concat(parts);
}

export function concat(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

// バイト列を指定サイズのチャンクに分けて返す
export async function* chunked(bytes, size = 65536) {
  for (let i = 0; i < bytes.length; i += size) {
    yield bytes.subarray(i, Math.min(i + size, bytes.length));
  }
}

export async function collect(iterable) {
  const out = [];
  for await (const item of iterable) out.push(item);
  return out;
}

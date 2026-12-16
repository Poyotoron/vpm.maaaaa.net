import { test } from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { createZip, crc32, toDosDateTime, supportsDeflateRaw, ZipError } from "../Website/tools/lib/zip.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function build(entries, options) {
  const parts = await createZip(entries, options);
  const blob = new Blob(parts, { type: "application/zip" });
  return new Uint8Array(await blob.arrayBuffer());
}

// ZIP を解析してエントリの一覧を返す
function parseZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = bytes.length - 22;
  assert.equal(view.getUint32(eocd, true), 0x06054b50);
  const count = view.getUint16(eocd + 10, true);
  assert.equal(view.getUint16(eocd + 8, true), count);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  assert.equal(cdOffset + cdSize, eocd);

  const entries = [];
  let pos = cdOffset;
  for (let i = 0; i < count; i++) {
    assert.equal(view.getUint32(pos, true), 0x02014b50);
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const time = view.getUint16(pos + 12, true);
    const date = view.getUint16(pos + 14, true);
    const crc = view.getUint32(pos + 16, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const size = view.getUint32(pos + 24, true);
    const nameLength = view.getUint16(pos + 28, true);
    const extraLength = view.getUint16(pos + 30, true);
    const commentLength = view.getUint16(pos + 32, true);
    const externalAttrs = view.getUint32(pos + 38, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLength));
    pos += 46 + nameLength + extraLength + commentLength;

    // ローカルファイルヘッダーがセントラルディレクトリと一致すること
    assert.equal(view.getUint32(localOffset, true), 0x04034b50);
    assert.equal(view.getUint16(localOffset + 4, true), 20);
    assert.equal(view.getUint16(localOffset + 6, true), flags);
    assert.equal(view.getUint16(localOffset + 8, true), method);
    assert.equal(view.getUint32(localOffset + 14, true), crc);
    assert.equal(view.getUint32(localOffset + 18, true), compressedSize);
    assert.equal(view.getUint32(localOffset + 22, true), size);
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtra = view.getUint16(localOffset + 28, true);
    assert.equal(decoder.decode(bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength)), name);
    const dataStart = localOffset + 30 + localNameLength + localExtra;
    const raw = bytes.subarray(dataStart, dataStart + compressedSize);
    const data = method === 8 ? new Uint8Array(zlib.inflateRawSync(raw)) : raw;
    entries.push({ name, flags, method, time, date, crc, size, compressedSize, externalAttrs, data });
  }
  return entries;
}

test("CRC32 が zlib.crc32 と一致する", () => {
  for (const sample of ["", "a", "hello world", "日本語".repeat(100)]) {
    const data = encoder.encode(sample);
    assert.equal(crc32(data), zlib.crc32(data));
  }
  const random = new Uint8Array(10000).map(() => Math.floor(Math.random() * 256));
  assert.equal(crc32(random), zlib.crc32(random));
});

test("シグネチャ・UTF-8 フラグ・CRC・DEFLATE の往復を検証する", async () => {
  assert.ok(supportsDeflateRaw());
  const text = encoder.encode("compressible ".repeat(500));
  const entries = [
    { path: "Assets/日本語/ファイル.txt", type: "file", data: text, mtime: 1700000000 },
    { path: "Assets/empty.txt", type: "file", data: new Uint8Array(0) },
  ];
  const zip = parseZip(await build(entries));
  assert.equal(zip.length, 2);
  for (const [i, entry] of zip.entries()) {
    assert.equal(entry.name, entries[i].path);
    assert.ok(entry.flags & 0x0800, "GPB bit 11 が立っていません");
    assert.equal(entry.crc, zlib.crc32(entries[i].data));
    assert.deepEqual(new Uint8Array(entry.data), entries[i].data);
    assert.equal(entry.size, entries[i].data.length);
  }
  assert.equal(zip[0].method, 8);
  assert.ok(zip[0].compressedSize < zip[0].size);
  assert.equal(zip[1].method, 0);
});

test("小さくならないデータは STORE のままにする", async () => {
  const random = new Uint8Array(4096).map(() => Math.floor(Math.random() * 256));
  const [entry] = parseZip(await build([{ path: "r.bin", type: "file", data: random }]));
  assert.equal(entry.method, 0);
  assert.deepEqual(new Uint8Array(entry.data), random);
});

test("compress: false ではすべて STORE で出力する", async () => {
  const data = encoder.encode("a".repeat(1000));
  const [entry] = parseZip(await build([{ path: "a.txt", type: "file", data }], { compress: false }));
  assert.equal(entry.method, 0);
  assert.equal(entry.compressedSize, 1000);
});

test("CompressionStream がない環境ではすべて STORE で出力する", async () => {
  const original = globalThis.CompressionStream;
  try {
    delete globalThis.CompressionStream;
    assert.equal(supportsDeflateRaw(), false);
    const data = encoder.encode("b".repeat(1000));
    const [entry] = parseZip(await build([{ path: "b.txt", type: "file", data }]));
    assert.equal(entry.method, 0);
    assert.deepEqual(new Uint8Array(entry.data), data);
  } finally {
    globalThis.CompressionStream = original;
  }
});

test("ディレクトリは末尾を / にし、外部属性に 0x10 を設定する", async () => {
  const zip = parseZip(
    await build([
      { path: "Assets/Dir/", type: "directory" },
      { path: "Assets/NoSlash", type: "directory" },
      { path: "Assets/file.txt", type: "file", data: encoder.encode("x") },
    ]),
  );
  assert.equal(zip[0].name, "Assets/Dir/");
  assert.equal(zip[0].externalAttrs, 0x10);
  assert.equal(zip[0].size, 0);
  assert.equal(zip[1].name, "Assets/NoSlash/");
  assert.equal(zip[1].externalAttrs, 0x10);
  assert.equal(zip[2].externalAttrs, 0);
});

function decodeDos({ time, date }) {
  return {
    year: (date >> 9) + 1980,
    month: (date >> 5) & 0x0f,
    day: date & 0x1f,
    hour: time >> 11,
    minute: (time >> 5) & 0x3f,
    second: (time & 0x1f) * 2,
  };
}

test("DOS 時刻を 1980〜2107 年の範囲に丸める", async () => {
  assert.deepEqual(decodeDos(toDosDateTime(new Date(1970, 0, 1))), { year: 1980, month: 1, day: 1, hour: 0, minute: 0, second: 0 });
  assert.deepEqual(decodeDos(toDosDateTime(new Date(2200, 5, 1))), { year: 2107, month: 12, day: 31, hour: 23, minute: 59, second: 58 });
  assert.deepEqual(decodeDos(toDosDateTime(new Date(2024, 1, 29, 13, 45, 31))), { year: 2024, month: 2, day: 29, hour: 13, minute: 45, second: 30 });

  // tar の mtime（秒）を使い、ないときは現在時刻を使う
  const mtime = new Date(2020, 6, 15, 10, 20, 30).getTime() / 1000;
  const now = new Date(2023, 2, 3, 4, 5, 6);
  const zip = parseZip(
    await build(
      [
        { path: "with.txt", type: "file", data: encoder.encode("1"), mtime },
        { path: "without.txt", type: "file", data: encoder.encode("2") },
        { path: "old.txt", type: "file", data: encoder.encode("3"), mtime: -1000 },
        { path: "epoch.txt", type: "file", data: encoder.encode("4"), mtime: 0 },
        { path: "nan.txt", type: "file", data: encoder.encode("5"), mtime: NaN },
        { path: "null.txt", type: "file", data: encoder.encode("6"), mtime: null },
      ],
      { now },
    ),
  );
  const nowParts = { year: 2023, month: 3, day: 3, hour: 4, minute: 5, second: 6 };
  const dosEpoch = { year: 1980, month: 1, day: 1, hour: 0, minute: 0, second: 0 };
  assert.deepEqual(decodeDos(zip[0]), { year: 2020, month: 7, day: 15, hour: 10, minute: 20, second: 30 });
  assert.deepEqual(decodeDos(zip[1]), nowParts);
  // 0 や負の mtime も時刻として扱い、1980 年に丸める
  assert.deepEqual(decodeDos(zip[2]), dosEpoch);
  assert.deepEqual(decodeDos(zip[3]), dosEpoch);
  // 数値として不正な場合と null は現在時刻を使う
  assert.deepEqual(decodeDos(zip[4]), nowParts);
  assert.deepEqual(decodeDos(zip[5]), nowParts);
});

test("エントリ数が上限を超えたら中断する", async () => {
  const entries = Array.from({ length: 65536 }, (_, i) => ({ path: `d${i}/`, type: "directory" }));
  await assert.rejects(createZip(entries), (error) => error instanceof ZipError && error.code === "too-many-entries");
  // 上限ちょうどは作成できる
  const parts = await createZip(entries.slice(0, 65535), { compress: false });
  assert.ok(parts.length > 0);
});

test("4 GB 以上のファイルは ZIP64 が必要なため中断する", async () => {
  // 実データを確保せずに大きさだけを持つ値で上限を確かめる
  const huge = { byteLength: 2 ** 32 - 1, length: 2 ** 32 - 1 };
  await assert.rejects(
    createZip([{ path: "huge.bin", type: "file", data: huge }]),
    (error) => error instanceof ZipError && error.code === "too-large",
  );
});

import { test } from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { readArchive, readTarEntries, decompressArchive, iterateStream, TarError } from "../Website/tools/lib/tar.js";
import { buildTar, header, setChecksum, chunked, collect, concat } from "./helpers/tar.js";

const text = (bytes) => new TextDecoder().decode(bytes);

async function expectTarError(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof TarError, `TarError ではありません: ${error}`);
    assert.equal(error.code, code);
    return true;
  });
}

test("通常のファイルとディレクトリを読む", async () => {
  const tar = buildTar([
    { name: "dir/", typeflag: "5" },
    { name: "dir/hello.txt", data: "hello", mtime: 1234567890 },
  ]);
  const entries = await collect(readTarEntries(chunked(tar)));
  assert.equal(entries.length, 2);
  assert.equal(entries[0].type, "directory");
  assert.equal(entries[0].name, "dir/");
  assert.equal(entries[1].type, "file");
  assert.equal(entries[1].name, "dir/hello.txt");
  assert.equal(entries[1].size, 5);
  assert.equal(entries[1].mtime, 1234567890);
  assert.equal(text(entries[1].data), "hello");
});

test("typeflag が NUL のエントリもファイルとして扱う", async () => {
  const tar = buildTar([{ name: "a.txt", data: "abc", typeflag: "\0" }]);
  const [entry] = await collect(readTarEntries(chunked(tar)));
  assert.equal(entry.type, "file");
  assert.equal(text(entry.data), "abc");
});

test("チェックサム欄を空白として計算し、不一致ならエラーにする", async () => {
  const tar = buildTar([{ name: "a.txt", data: "abc" }]);
  // 正しいチェックサムなら読める
  assert.equal((await collect(readTarEntries(chunked(tar)))).length, 1);
  const broken = tar.slice();
  broken[0] ^= 0x01;
  await expectTarError(collect(readTarEntries(chunked(broken))), "checksum");
});

test("base-256 表記のサイズを読む", async () => {
  const data = new Uint8Array(700).fill(7);
  const tar = buildTar([{ name: "big.bin", data, base256Size: true }]);
  const [entry] = await collect(readTarEntries(chunked(tar)));
  assert.equal(entry.size, 700);
  assert.deepEqual(entry.data, data);
});

test("USTAR の prefix と name を結合する", async () => {
  const tar = buildTar([{ name: "file.txt", prefix: "very/long/prefix", data: "x" }]);
  const [entry] = await collect(readTarEntries(chunked(tar)));
  assert.equal(entry.name, "very/long/prefix/file.txt");
});

test("GNU 形式のヘッダーでは prefix 欄を使わない", async () => {
  const block = header({ name: "gnu.txt", size: 0, format: "gnu" });
  // GNU 形式ではこの位置に別の情報が入る
  block.set(new TextEncoder().encode("junk"), 345);
  setChecksum(block);
  const tar = concat([block, new Uint8Array(1024)]);
  const [entry] = await collect(readTarEntries(chunked(tar)));
  assert.equal(entry.name, "gnu.txt");
});

test("PAX の path と size を適用し、g ヘッダーは無視する", async () => {
  const longPath = "a/".repeat(80) + "日本語のファイル.txt";
  const tar = buildTar([
    { name: "global", pax: { path: "ignored/by/global" }, paxType: "g", data: "", typeflag: "5" },
    { name: "short", pax: { path: longPath, size: "5" }, data: "12345", headerSize: 0 },
    { name: "next.txt", data: "n" },
  ]);
  const entries = await collect(readTarEntries(chunked(tar)));
  assert.equal(entries[0].name, "global");
  assert.equal(entries[1].name, longPath);
  assert.equal(entries[1].size, 5);
  assert.equal(text(entries[1].data), "12345");
  // PAX の値は次の 1 エントリだけに適用される
  assert.equal(entries[2].name, "next.txt");
});

test("GNU の L ヘッダーによる長いファイル名を読む", async () => {
  const longName = "dir/".repeat(40) + "long-name.txt";
  const tar = buildTar([{ name: "truncated", gnuLongName: longName, data: "L" }, { name: "after.txt", data: "a" }]);
  const entries = await collect(readTarEntries(chunked(tar)));
  assert.equal(entries[0].name, longName);
  assert.equal(entries[1].name, "after.txt");
});

test("半端な境界でチャンクに分かれていても読める", async () => {
  const tar = buildTar([
    { name: "a.txt", data: "first file" },
    { name: "b.bin", data: new Uint8Array(1500).map((_, i) => i & 0xff) },
    { name: "c", pax: { path: "pax/path.txt" }, data: "pax" },
  ]);
  const expected = await collect(readTarEntries(chunked(tar)));
  for (const size of [1, 7, 511, 513]) {
    const entries = await collect(readTarEntries(chunked(tar, size)));
    assert.equal(entries.length, 3);
    for (let i = 0; i < 3; i++) {
      assert.equal(entries[i].name, expected[i].name);
      assert.deepEqual(entries[i].data, expected[i].data);
    }
  }
});

test("シンボリックリンクなどは other として返す", async () => {
  const tar = buildTar([
    { name: "link", typeflag: "2" },
    { name: "hard", typeflag: "1" },
    { name: "file.txt", data: "f" },
  ]);
  const entries = await collect(readTarEntries(chunked(tar)));
  assert.deepEqual(entries.map((e) => e.type), ["other", "other", "file"]);
  assert.equal(entries[0].data, undefined);
});

test("ゼロブロックが 2 つ続いたら後ろのデータは読まない", async () => {
  const tar = concat([buildTar([{ name: "a.txt", data: "a" }]), new Uint8Array(100).fill(0xff)]);
  const entries = await collect(readTarEntries(chunked(tar)));
  assert.equal(entries.length, 1);
});

test("終端ブロックがなくてもストリーム末尾で終える", async () => {
  const tar = buildTar([{ name: "a.txt", data: "a" }], { end: false });
  const entries = await collect(readTarEntries(chunked(tar)));
  assert.equal(entries.length, 1);
});

test("エントリの途中で切れていたらエラーにする", async () => {
  const tar = buildTar([{ name: "a.bin", data: new Uint8Array(2000) }], { end: false });
  await expectTarError(collect(readTarEntries(chunked(tar.subarray(0, 1200)))), "truncated");
  // ヘッダーの途中で切れた場合
  await expectTarError(collect(readTarEntries(chunked(tar.subarray(0, 300)))), "truncated");
  // パディングの途中で切れた場合
  await expectTarError(collect(readTarEntries(chunked(tar.subarray(0, 512 + 2000 + 10)))), "truncated");
});

test("無圧縮 tar と gzip を判別する", async () => {
  const tar = buildTar([{ name: "a.txt", data: "plain" }]);
  const plain = await collect(readArchive(chunked(tar, 100)));
  assert.equal(text(plain[0].data), "plain");

  const gz = zlib.gzipSync(tar);
  const gzipped = await collect(readArchive(chunked(gz, 7)));
  assert.equal(text(gzipped[0].data), "plain");

  const raw = concat(await collect(decompressArchive(chunked(gz, 3))));
  assert.deepEqual(raw, tar);
});

test("アーカイブ以外の入力はエラーにする", async () => {
  await expectTarError(collect(readArchive(chunked(new TextEncoder().encode("hello world")))), "not-archive");
  await expectTarError(collect(readArchive(chunked(new Uint8Array(0)))), "not-archive");
  await expectTarError(collect(readArchive(chunked(new Uint8Array(4096)))), "not-archive");
});

test("壊れた gzip と途中で切れた gzip はエラーにする", async () => {
  const gz = zlib.gzipSync(buildTar([{ name: "a.bin", data: new Uint8Array(50000).map((_, i) => (i * 31) & 0xff) }]));
  const corrupted = gz.slice();
  for (let i = 20; i < 60; i++) corrupted[i] ^= 0x5a;
  await expectTarError(collect(readArchive(chunked(corrupted, 1000))), "gzip");
  await expectTarError(collect(readArchive(chunked(gz.subarray(0, gz.length - 100), 1000))), "gzip");
});

async function* fromChunks(chunks) {
  for (const chunk of chunks) yield chunk;
}

test("tar の終端の後に別のチャンクで届く gzip の末尾も検証する", async () => {
  const gz = zlib.gzipSync(buildTar([{ name: "a.txt", data: "trailer" }]));
  const body = gz.subarray(0, gz.length - 8);
  const trailer = gz.slice(gz.length - 8);

  // 正常な末尾なら読める
  const ok = await collect(readArchive(fromChunks([body, trailer])));
  assert.equal(text(ok[0].data), "trailer");

  // 末尾（CRC とサイズ）が欠けている
  await expectTarError(collect(readArchive(fromChunks([body]))), "gzip");

  // 末尾の CRC が壊れている
  const badCrc = trailer.slice();
  badCrc[0] ^= 0xff;
  await expectTarError(collect(readArchive(fromChunks([body, badCrc]))), "gzip");

  // 末尾のサイズが壊れている
  const badSize = trailer.slice();
  badSize[4] ^= 0xff;
  await expectTarError(collect(readArchive(fromChunks([body, badSize]))), "gzip");
});

test("巨大なサイズを宣言したまま途中で切れた tar は、全体を確保せずに切断エラーにする", async () => {
  // 1 TiB は実際には確保できないため、宣言どおりに確保すると RangeError になる
  for (const size of [2 ** 40, 2 ** 30, 512 * 1024 * 1024]) {
    const block = header({ name: "huge.bin", size, base256Size: size > 0o77777777777 });
    const tar = concat([block, new Uint8Array(3000).fill(9)]);
    await expectTarError(collect(readTarEntries(chunked(tar, 1000))), "truncated");
  }
});

test("1 MiB を超えるエントリも、半端なチャンク境界で正しく読める", async () => {
  const data = new Uint8Array(3 * 1024 * 1024 + 17).map((_, i) => (i * 7 + (i >> 9)) & 0xff);
  const tar = buildTar([{ name: "big.bin", data }, { name: "after.txt", data: "after" }]);
  for (const size of [7, 65536, 100003]) {
    const entries = await collect(readTarEntries(chunked(tar, size)));
    assert.equal(entries[0].data.length, data.length);
    assert.deepEqual(entries[0].data, data);
    assert.equal(text(entries[1].data), "after");
  }
  // ちょうど 1 MiB と、それを 1 バイト超える大きさ
  for (const length of [1024 * 1024, 1024 * 1024 + 1]) {
    const exact = new Uint8Array(length).fill(3);
    const [entry] = await collect(readTarEntries(chunked(buildTar([{ name: "x.bin", data: exact }]), 4099)));
    assert.equal(entry.data.length, length);
    assert.equal(entry.data.byteLength, entry.data.buffer.byteLength);
  }
});

// 指定したチャンクを返したあと、さらに読まれたら失敗するイテラブル
async function* strictChunks(chunks) {
  for (const chunk of chunks) yield chunk;
  throw new Error("終端より後ろまで読まれました");
}

test("無圧縮 tar は終端のゼロブロックで読み取りを止める", async () => {
  const tar = buildTar([{ name: "a.txt", data: "plain" }]);
  const entries = await collect(readArchive(strictChunks([tar])));
  assert.equal(text(entries[0].data), "plain");
  // readTarEntries を直接使う場合も、既定では読み進めない
  assert.equal((await collect(readTarEntries(strictChunks([tar])))).length, 1);
});

test("gzip は終端の後も最後まで読み、末尾の破損を検出する", async () => {
  const gz = zlib.gzipSync(buildTar([{ name: "a.txt", data: "gz" }]));
  // 最後まで読むため、終端の後ろを読もうとして入力側のエラーが伝わる
  await assert.rejects(collect(readArchive(strictChunks([gz]))), /終端より後ろまで読まれました/);
  const broken = gz.slice();
  broken[broken.length - 1] ^= 0xff;
  await expectTarError(collect(readArchive(fromChunks([broken]))), "gzip");
});

test("wantData が false のファイルはデータを確保せずに読み飛ばす", async () => {
  const tar = buildTar([
    { name: "skip.bin", data: new Uint8Array(3000).fill(1) },
    { name: "keep.txt", data: "keep" },
    { name: "skip2.bin", data: new Uint8Array(513).fill(2) },
    { name: "last.txt", data: "last" },
  ]);
  const wantData = (name) => name.endsWith(".txt");
  for (const size of [1, 7, 512, 4096]) {
    const entries = await collect(readTarEntries(chunked(tar, size), { wantData }));
    assert.deepEqual(entries.map((e) => e.name), ["skip.bin", "keep.txt", "skip2.bin", "last.txt"]);
    assert.equal(entries[0].data, null);
    assert.equal(entries[0].size, 3000);
    assert.equal(text(entries[1].data), "keep");
    assert.equal(entries[2].data, null);
    assert.equal(text(entries[3].data), "last");
  }
  // 読み飛ばすエントリが途中で切れていてもエラーにする
  await expectTarError(collect(readTarEntries(chunked(tar.subarray(0, 2000)), { wantData })), "truncated");
});

test("gzip の中身が tar でなければチェックサムエラーになる", async () => {
  const gz = zlib.gzipSync(new Uint8Array(2048).fill(0x41));
  await expectTarError(collect(readArchive(chunked(gz))), "checksum");
});

test("ReadableStream を非同期イテラブルとして読める", async () => {
  const tar = buildTar([{ name: "s.txt", data: "stream" }]);
  const stream = new Blob([tar]).stream();
  const [entry] = await collect(readArchive(iterateStream(stream)));
  assert.equal(text(entry.data), "stream");
});

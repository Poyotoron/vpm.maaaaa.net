import { test } from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { readArchive } from "../Website/tools/lib/tar.js";
import {
  readUnityPackage,
  readUnityPackageArchive,
  buildOutput,
  parsePathname,
  validatePath,
  zipFileName,
} from "../Website/tools/lib/unitypackage.js";
import { buildTar, chunked } from "./helpers/tar.js";

const text = (bytes) => new TextDecoder().decode(bytes);

// アセットの定義から .unitypackage（gzip 圧縮した tar）を作る
function makePackage(assets, extra = []) {
  const entries = [];
  for (const a of assets) {
    const dir = (a.dotSlash ? "./" : "") + a.guid;
    entries.push({ name: `${dir}/`, typeflag: "5" });
    if (a.asset !== undefined) entries.push({ name: `${dir}/asset`, data: a.asset, mtime: a.mtime });
    if (a.meta !== undefined) entries.push({ name: `${dir}/asset.meta`, data: a.meta });
    if (a.pathname !== undefined) entries.push({ name: `${dir}/pathname`, data: a.pathname });
    if (a.preview) entries.push({ name: `${dir}/preview.png`, data: "png" });
  }
  entries.push(...extra);
  return zlib.gzipSync(buildTar(entries));
}

async function load(assets, extra) {
  // DecompressionStream を経由して読む
  return readUnityPackage(readArchive(chunked(makePackage(assets, extra), 4096)));
}

const paths = (output) => output.entries.map((e) => e.path);
const skippedPaths = (output) => output.skipped.map((s) => s.path);

test("通常のファイルを pathname の位置に復元し、.meta を同梱する", async () => {
  const pkg = await load([
    { guid: "g1", asset: "content", meta: "meta1", pathname: "Assets/Foo/Bar.txt", mtime: 1600000000, preview: true },
  ]);
  const output = buildOutput(pkg, { includeMeta: true });
  assert.deepEqual(paths(output), ["Assets/Foo/Bar.txt", "Assets/Foo/Bar.txt.meta"]);
  assert.equal(text(output.entries[0].data), "content");
  assert.equal(output.entries[0].mtime, 1600000000);
  assert.equal(text(output.entries[1].data), "meta1");
  assert.equal(output.stats.files, 2);
  assert.equal(output.stats.totalSize, 12);
  // preview.png は無視して数える
  assert.equal(output.stats.ignored, 1);
});

test(".meta トグルが OFF なら .meta を除外する", async () => {
  const pkg = await load([
    { guid: "g1", asset: "c", meta: "m", pathname: "Assets/A.txt" },
    { guid: "g2", meta: "dm", pathname: "Assets/Dir" },
  ]);
  const on = buildOutput(pkg, { includeMeta: true });
  const off = buildOutput(pkg, { includeMeta: false });
  assert.deepEqual(paths(on), ["Assets/A.txt", "Assets/A.txt.meta", "Assets/Dir.meta", "Assets/Dir/"]);
  assert.deepEqual(paths(off), ["Assets/A.txt", "Assets/Dir/"]);
  // 解析結果は再利用できる
  assert.deepEqual(paths(buildOutput(pkg, { includeMeta: true })), paths(on));
});

test("フォルダだけのエントリはディレクトリとして出力する", async () => {
  const pkg = await load([{ guid: "g1", meta: "m", pathname: "Assets/Empty" }]);
  const output = buildOutput(pkg);
  const dir = output.entries.find((e) => e.path === "Assets/Empty/");
  assert.equal(dir.type, "directory");
  assert.equal(output.stats.directories, 1);
  assert.ok(paths(output).includes("Assets/Empty.meta"));
});

test("複数行の pathname は 1 行目を使い、CRLF と末尾の空白を取り除く", async () => {
  const pkg = await load([
    { guid: "g1", asset: "a", pathname: "Assets/Multi.txt\n00" },
    { guid: "g2", asset: "b", pathname: "Assets/Crlf.txt\r\nabcdef0123456789" },
    { guid: "g3", asset: "c", pathname: "Assets/Trail.txt  \0\0" },
  ]);
  assert.deepEqual(paths(buildOutput(pkg)), ["Assets/Crlf.txt", "Assets/Multi.txt", "Assets/Trail.txt"]);
  assert.equal(parsePathname(new TextEncoder().encode("A/b.txt\r\n")), "A/b.txt");
});

test("./ 付きの tar エントリ名を扱う", async () => {
  const pkg = await load([{ guid: "g1", asset: "a", pathname: "Assets/Dot.txt", dotSlash: true }]);
  assert.deepEqual(paths(buildOutput(pkg)), ["Assets/Dot.txt"]);
});

test("pathname が asset より後に現れても対応付ける", async () => {
  const tar = buildTar([
    { name: "g1/asset", data: "late" },
    { name: "g1/asset.meta", data: "m" },
    { name: "g1/pathname", data: "Assets/Late.txt" },
  ]);
  const pkg = await readUnityPackage(readArchive(chunked(zlib.gzipSync(tar))));
  const output = buildOutput(pkg);
  assert.deepEqual(paths(output), ["Assets/Late.txt", "Assets/Late.txt.meta"]);
});

test("日本語のパスをそのまま扱う", async () => {
  const pkg = await load([{ guid: "g1", asset: "a", pathname: "Assets/日本語/テスト.txt" }]);
  assert.deepEqual(paths(buildOutput(pkg)), ["Assets/日本語/テスト.txt"]);
});

test("危険なパスは理由付きでスキップする", async () => {
  const pkg = await load([
    { guid: "g1", asset: "x", pathname: "../evil.txt" },
    { guid: "g2", asset: "x", pathname: "/abs.txt" },
    { guid: "g3", asset: "x", pathname: "C:\\x" },
    { guid: "g4", asset: "x", pathname: "a\\..\\b" },
    { guid: "g5", asset: "x", pathname: "Assets/nul\0in/the.txt" },
    { guid: "g6", asset: "x", pathname: "//server/share.txt" },
    { guid: "g7", asset: "x", pathname: "Assets/ctrl\u0001.txt" },
    { guid: "g8", asset: "x", pathname: "Assets/./dot.txt" },
    { guid: "g9", asset: "x", pathname: "Assets//empty.txt" },
    { guid: "g10", asset: "x", pathname: "Assets/bad?.txt" },
    { guid: "g11", asset: "x", pathname: "Assets/trail./x.txt" },
    { guid: "ok", asset: "x", pathname: "Assets/ok.txt" },
  ]);
  const output = buildOutput(pkg);
  assert.deepEqual(paths(output), ["Assets/ok.txt"]);
  assert.equal(output.skipped.length, 11);
  for (const s of output.skipped) assert.ok(s.reason.length > 0);
  assert.equal(output.stats.skipped, 11);
});

test("validatePath はバックスラッシュを / に正規化する", () => {
  assert.deepEqual(validatePath("Assets\\Sub\\file.txt"), { ok: true, path: "Assets/Sub/file.txt" });
  assert.equal(validatePath("a\\..\\b").ok, false);
  assert.equal(validatePath("Packages/com.example/x.txt").ok, true);
  assert.equal(validatePath("NotAssets/x.txt").ok, true);
});

test("C1 制御文字と Windows の予約デバイス名を拒否する", () => {
  assert.equal(validatePath("Assets/c1\u0085.txt").ok, false);
  assert.equal(validatePath("Assets/c1\u009f.txt").ok, false);
  assert.equal(validatePath("Assets/del\u007f.txt").ok, false);
  assert.equal(validatePath("Assets/ok name.txt").ok, true);
  for (const name of ["CON", "prn", "Aux", "NUL", "nul.txt", "con.tar.gz", "COM1", "com9.log", "LPT1", "lpt9.meta"]) {
    const result = validatePath(`Assets/${name}`);
    assert.equal(result.ok, false, name);
    assert.match(result.reason, /予約名/);
    assert.equal(validatePath(`${name}/inner.txt`).ok, false, `${name}/inner.txt`);
  }
  // 上付き数字の ¹²³ も予約されている
  for (const path of ["Assets/COM¹.txt", "Assets/LPT³", "Assets/com².meta", "Assets/lpt¹/inner.txt"]) {
    const result = validatePath(path);
    assert.equal(result.ok, false, path);
    assert.match(result.reason, /予約名/);
  }
  for (const name of ["CONSOLE.txt", "nul_file", "COM0", "COM10", "LPT0", "xcon", "aux-1.txt", "COM⁴", "LPT¹²"]) {
    assert.equal(validatePath(`Assets/${name}`).ok, true, name);
  }
});

test("同じ GUID の同じ要素が重複したら先のものを使い、後続をスキップ一覧に載せる", async () => {
  const tar = buildTar([
    { name: "g1/pathname", data: "Assets/First.txt" },
    { name: "g1/asset", data: "first" },
    { name: "g1/asset.meta", data: "meta-first" },
    { name: "g1/asset", data: "second" },
    { name: "./g1/pathname", data: "Assets/Second.txt" },
    { name: "g1/asset.meta", data: "meta-second" },
  ]);
  for (const read of [(s) => readUnityPackage(readArchive(s)), readUnityPackageArchive]) {
    const pkg = await read(chunked(zlib.gzipSync(tar), 7));
    const output = buildOutput(pkg, { includeMeta: true });
    assert.deepEqual(paths(output), ["Assets/First.txt", "Assets/First.txt.meta"]);
    assert.equal(text(output.entries[0].data), "first");
    assert.equal(text(output.entries[1].data), "meta-first");
    assert.deepEqual(skippedPaths(output), ["g1/asset", "./g1/pathname", "g1/asset.meta"]);
    for (const s of output.skipped) assert.match(s.reason, /重複/);
  }
});

test("readUnityPackageArchive は不要なエントリを読み飛ばしても同じ結果になる", async () => {
  const gz = makePackage(
    [
      { guid: "g1", asset: "content", meta: "m", pathname: "Assets/A.txt", preview: true },
      { guid: "g2", meta: "dm", pathname: "Assets/Dir" },
    ],
    [{ name: "g1/unknown", data: new Uint8Array(5000) }],
  );
  const full = buildOutput(await readUnityPackage(readArchive(chunked(gz, 1))));
  const lean = buildOutput(await readUnityPackageArchive(chunked(gz, 1)));
  assert.deepEqual(paths(lean), paths(full));
  assert.deepEqual(lean.entries.map((e) => e.data && text(e.data)), full.entries.map((e) => e.data && text(e.data)));
  assert.equal(lean.stats.ignored, 2);
});

test("完全一致の重複は先のものを残す", async () => {
  const pkg = await load([
    { guid: "g1", asset: "first", pathname: "Assets/Dup.txt" },
    { guid: "g2", asset: "second", pathname: "Assets/Dup.txt" },
  ]);
  const output = buildOutput(pkg);
  assert.deepEqual(paths(output), ["Assets/Dup.txt"]);
  assert.equal(text(output.entries[0].data), "first");
  assert.deepEqual(skippedPaths(output), ["Assets/Dup.txt"]);
});

test("生成した .meta と実ファイルの .meta が衝突したら先のものを残す", async () => {
  const pkg = await load([
    { guid: "g1", asset: "a", meta: "generated", pathname: "Assets/X" },
    { guid: "g2", asset: "real", pathname: "Assets/X.meta" },
  ]);
  const on = buildOutput(pkg, { includeMeta: true });
  assert.deepEqual(paths(on), ["Assets/X", "Assets/X.meta"]);
  assert.equal(text(on.entries[1].data), "generated");
  assert.deepEqual(skippedPaths(on), ["Assets/X.meta"]);
  // .meta を含めない場合は実ファイルが残る
  const off = buildOutput(pkg, { includeMeta: false });
  assert.equal(text(off.entries[1].data), "real");
  assert.equal(off.skipped.length, 0);
});

test("ファイルとフォルダの衝突は後続をスキップする", async () => {
  const pkg = await load([
    { guid: "g1", asset: "file", pathname: "Assets/Thing" },
    { guid: "g2", asset: "child", pathname: "Assets/Thing/child.txt" },
    { guid: "g3", asset: "deep", pathname: "Assets/Folder/inner.txt" },
    { guid: "g4", asset: "conflict", pathname: "Assets/Folder" },
    { guid: "g5", meta: "m", pathname: "Assets/Thing" },
  ]);
  const output = buildOutput(pkg, { includeMeta: true });
  assert.deepEqual(paths(output), ["Assets/Folder/inner.txt", "Assets/Thing"]);
  assert.deepEqual(skippedPaths(output), ["Assets/Thing/child.txt", "Assets/Folder", "Assets/Thing/"]);
});

test("大文字・小文字だけの衝突は警告して両方残す", async () => {
  const pkg = await load([
    { guid: "g1", asset: "a", pathname: "Assets/readme.txt" },
    { guid: "g2", asset: "b", pathname: "Assets/README.txt" },
  ]);
  const output = buildOutput(pkg);
  assert.deepEqual(paths(output), ["Assets/README.txt", "Assets/readme.txt"]);
  assert.equal(output.warnings.length, 1);
  assert.match(output.warnings[0], /大文字・小文字/);
});

test("pathname のない asset は警告してスキップする", async () => {
  const pkg = await load([
    { guid: "orphan", asset: "a", meta: "m" },
    { guid: "g2", asset: "b", pathname: "Assets/B.txt" },
  ]);
  const output = buildOutput(pkg);
  assert.deepEqual(paths(output), ["Assets/B.txt"]);
  assert.deepEqual(skippedPaths(output), ["orphan"]);
});

test("3 階層以上や未知の名前は無視して数え、シンボリックリンクは警告する", async () => {
  const pkg = await load(
    [{ guid: "g1", asset: "a", pathname: "Assets/A.txt" }],
    [
      { name: "g1/extra/deep", data: "x" },
      { name: "g1/unknown", data: "x" },
      { name: "toplevel", data: "x" },
      { name: "g1/link", typeflag: "2" },
    ],
  );
  const output = buildOutput(pkg);
  assert.equal(output.stats.ignored, 3);
  assert.equal(pkg.unsupportedEntries, 1);
  assert.ok(output.warnings.some((w) => w.includes("1 件")));
});

test("出力はパスの昇順に並ぶ", async () => {
  const pkg = await load([
    { guid: "g1", asset: "c", pathname: "Assets/c.txt" },
    { guid: "g2", asset: "a", pathname: "Assets/a.txt" },
    { guid: "g3", asset: "b", pathname: "Assets/B/b.txt" },
  ]);
  assert.deepEqual(paths(buildOutput(pkg)), ["Assets/B/b.txt", "Assets/a.txt", "Assets/c.txt"]);
});

test("ZIP のファイル名を入力ファイル名から決める", () => {
  assert.equal(zipFileName("MyAsset.unitypackage"), "MyAsset.zip");
  assert.equal(zipFileName("Foo.UnityPackage"), "Foo.zip");
  assert.equal(zipFileName("archive.tar"), "archive.tar.zip");
  assert.equal(zipFileName(".unitypackage"), "unitypackage.zip");
  assert.equal(zipFileName(""), "unitypackage.zip");
  assert.equal(zipFileName(undefined), "unitypackage.zip");
});

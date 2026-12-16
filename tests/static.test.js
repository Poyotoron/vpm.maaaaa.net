import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const website = join(root, "Website");

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else files.push(full);
  }
  return files;
}

const files = walk(website).map((full) => ({ full, rel: relative(website, full).split(sep).join("/") }));
const read = (file) => readFileSync(file.full, "utf8");
const toolFiles = files.filter((f) => f.rel.startsWith("tools/"));
const toolPages = toolFiles.filter((f) => f.rel.endsWith(".html"));
const toolScripts = toolFiles.filter((f) => f.rel.endsWith(".js"));

// テンプレートの開始記号は、このファイル自身にも書かないよう分割して組み立てる
const templateOpeners = ["{" + "{", "{" + "%" + "{"];

test("ツールのページとスクリプトがそろっている", () => {
  const names = toolFiles.map((f) => f.rel);
  for (const expected of [
    "tools/common.css",
    "tools/lib/tar.js",
    "tools/lib/unitypackage.js",
    "tools/lib/zip.js",
    "tools/lib/vpm.js",
    "tools/unitypackage/index.html",
    "tools/unitypackage/main.js",
    "tools/vpm/index.html",
    "tools/vpm/main.js",
  ]) {
    assert.ok(names.includes(expected), `${expected} がありません`);
  }
});

test("index.html 以外にテンプレートの開始記号を含まない", () => {
  for (const file of files) {
    if (file.rel === "index.html") continue;
    const content = read(file);
    for (const opener of templateOpeners) {
      assert.ok(!content.includes(opener), `${file.rel} に ${opener} が含まれています`);
    }
  }
});

test("ツール配下で危険な HTML 出力 API を使わない", () => {
  for (const file of toolFiles) {
    const content = read(file);
    for (const api of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write"]) {
      assert.ok(!content.includes(api), `${file.rel} に ${api} が含まれています`);
    }
    assert.ok(!/setAttribute\(\s*["']style["']/.test(content), `${file.rel} で style 属性を設定しています`);
  }
});

test("Website 配下にテストや開発用ファイルを置かない", () => {
  for (const file of files) {
    assert.ok(!file.rel.endsWith(".test.js"), `${file.rel} はテストファイルです`);
    const name = file.rel.split("/").pop();
    assert.notEqual(name, "package.json", `${file.rel} は package.json です`);
    assert.notEqual(name, "package-lock.json", `${file.rel} は package-lock.json です`);
    assert.ok(!file.rel.split("/").includes("node_modules"), `${file.rel} は node_modules 配下です`);
  }
});

test("ツールページにインラインのスクリプトとスタイルがない", () => {
  for (const page of toolPages) {
    const html = read(page);
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      assert.match(match[1], /\bsrc\s*=/, `${page.rel} にインラインスクリプトがあります`);
      assert.equal(match[2].trim(), "", `${page.rel} の script 要素に中身があります`);
    }
    assert.ok(!/<style\b/i.test(html), `${page.rel} に style 要素があります`);
    assert.ok(!/\sstyle\s*=/i.test(html), `${page.rel} に style 属性があります`);
    assert.ok(!/\son[a-z]+\s*=/i.test(html), `${page.rel} にインラインのイベント属性があります`);
    assert.match(html, /http-equiv="Content-Security-Policy"/, `${page.rel} に CSP がありません`);
    assert.match(html, /<html lang="ja">/, `${page.rel} に lang="ja" がありません`);
    assert.match(html, /<meta name="viewport"/, `${page.rel} に viewport がありません`);
    assert.match(html, /<noscript>/, `${page.rel} に noscript がありません`);
  }
});

test("ツールページの href と src は相対パスか許可済みのホストだけ", () => {
  const allowed = ["https://www.maaaaa.net/"];
  for (const page of toolPages) {
    const html = read(page);
    for (const match of html.matchAll(/\b(?:href|src)\s*=\s*["']([^"']*)["']/gi)) {
      const value = match[1];
      const absolute = /^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("//");
      if (absolute) {
        assert.ok(allowed.some((prefix) => value.startsWith(prefix)), `${page.rel} に許可されていない URL があります: ${value}`);
      } else {
        assert.ok(!value.startsWith("/"), `${page.rel} にルートからの絶対パスがあります: ${value}`);
      }
    }
  }
});

test("各ツールページからトップページと他方のツールへリンクする", () => {
  const links = (rel) => [...read(files.find((f) => f.rel === rel)).matchAll(/\bhref\s*=\s*"([^"]*)"/g)].map((m) => m[1]);
  const unity = links("tools/unitypackage/index.html");
  assert.ok(unity.includes("../../"));
  assert.ok(unity.includes("../vpm/"));
  const vpm = links("tools/vpm/index.html");
  assert.ok(vpm.includes("../../"));
  assert.ok(vpm.includes("../unitypackage/"));
});

test("トップページから両ツールへリンクする", () => {
  const html = read(files.find((f) => f.rel === "index.html"));
  assert.match(html, /href="tools\/unitypackage\/"/);
  assert.match(html, /href="tools\/vpm\/"/);
});

test("ツールのスクリプトは ES モジュールとして読み込む", () => {
  for (const page of toolPages) {
    assert.match(read(page), /<script type="module" src="main\.js"><\/script>/);
  }
  for (const script of toolScripts) {
    assert.match(read(script), /^(import|export) /m, `${script.rel} が ES モジュールではありません`);
  }
});

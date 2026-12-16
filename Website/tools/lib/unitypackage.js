// UnityPackage の tar エントリを GUID ごとにまとめ、Unity のフォルダ構造を復元する。
// DOM に依存しないため、ブラウザと Node の両方から読み込める。

import { readArchive } from "./tar.js";

const LEAVES = new Set(["asset", "asset.meta", "pathname"]);
// Windows の予約デバイス名（拡張子が付いていても使えない）。COM と LPT は上付き数字の ¹²³ も予約されている
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\..*)?$/i;
const utf8 = new TextDecoder("utf-8");

// pathname の中身を解釈する。1 行目だけを使い、末尾の改行・空白・NUL を取り除く
export function parsePathname(bytes) {
  const text = typeof bytes === "string" ? bytes : utf8.decode(bytes);
  let line = text.split("\n")[0];
  if (line.endsWith("\r")) line = line.slice(0, -1);
  return line.replace(/[\s\0]+$/u, "");
}

// ZIP に書き込めるパスかを検証する。
// 戻り値は { ok: true, path } または { ok: false, reason }
export function validatePath(raw) {
  const path = String(raw).replace(/\\/g, "/");
  if (path === "") return { ok: false, reason: "パスが空です" };
  if (/[\u0000-\u001f\u007f-\u009f]/.test(path)) return { ok: false, reason: "制御文字または NUL 文字を含んでいます" };
  if (path.startsWith("/")) return { ok: false, reason: "絶対パスです" };
  if (/^[A-Za-z]:/.test(path)) return { ok: false, reason: "ドライブレターを含む絶対パスです" };
  for (const segment of path.split("/")) {
    if (segment === "") return { ok: false, reason: "空のフォルダ名を含んでいます" };
    if (segment === "..") return { ok: false, reason: "親フォルダへの参照（..）を含んでいます" };
    if (segment === ".") return { ok: false, reason: "「.」だけのフォルダ名を含んでいます" };
    if (/[<>:"|?*]/.test(segment)) return { ok: false, reason: "Windows で使えない文字（<>:\"|?*）を含んでいます" };
    if (/[ .]$/.test(segment)) return { ok: false, reason: "末尾が空白またはドットの名前を含んでいます" };
    if (RESERVED_NAME.test(segment)) return { ok: false, reason: `Windows の予約名（${segment}）を含んでいます` };
  }
  return { ok: true, path };
}

// tar のエントリ名を GUID と要素名に分ける。復元に使わない名前なら null
function classify(rawName) {
  let name = rawName;
  while (name.startsWith("./")) name = name.slice(2);
  const parts = name.split("/");
  if (parts.length !== 2 || parts[0] === "" || parts[0] === "." || parts[0] === ".." || !LEAVES.has(parts[1])) {
    return null;
  }
  return { guid: parts[0], leaf: parts[1] };
}

// データを読む必要があるか。preview.png などの不要なエントリや重複は読み飛ばす
function wantsData(context, name) {
  const key = classify(name);
  return key !== null && !context.seen.get(key.guid)?.has(key.leaf);
}

async function collect(entries, context) {
  const { assets, seen } = context;
  const duplicates = [];
  let ignoredEntries = 0;
  let unsupportedEntries = 0;

  for await (const entry of entries) {
    if (entry.type === "other") {
      unsupportedEntries++;
      continue;
    }
    if (entry.type === "directory") continue;

    const key = classify(entry.name);
    if (key === null) {
      // preview.png やその他の名前は使わない
      ignoredEntries++;
      continue;
    }

    const { guid, leaf } = key;
    let leaves = seen.get(guid);
    if (!leaves) {
      leaves = new Set();
      seen.set(guid, leaves);
    }
    if (leaves.has(leaf)) {
      // 同じ要素が繰り返し現れた場合は、先に現れたものを使う
      duplicates.push({ path: entry.name, reason: "同じ GUID の同じ要素が重複しているため、先に現れたものを使いました" });
      continue;
    }
    leaves.add(leaf);

    let asset = assets.get(guid);
    if (!asset) {
      asset = { guid, pathname: null, asset: null, assetMeta: null, mtime: null, metaMtime: null };
      assets.set(guid, asset);
    }
    if (leaf === "pathname") {
      asset.pathname = parsePathname(entry.data);
      if (asset.mtime === null) asset.mtime = entry.mtime;
    } else if (leaf === "asset") {
      asset.asset = entry.data;
      asset.mtime = entry.mtime;
    } else {
      asset.assetMeta = entry.data;
      asset.metaMtime = entry.mtime;
    }
  }

  return { assets: [...assets.values()], duplicates, ignoredEntries, unsupportedEntries };
}

// tar エントリを読み、GUID ごとの構成要素をまとめる。
// 戻り値の assets は tar に現れた順に並ぶ。
export function readUnityPackage(entries) {
  return collect(entries, { assets: new Map(), seen: new Map() });
}

// .unitypackage のバイト列を読む。復元に使わないエントリはデータを確保せずに読み飛ばす
export function readUnityPackageArchive(source) {
  const context = { assets: new Map(), seen: new Map() };
  return collect(readArchive(source, { wantData: (name) => wantsData(context, name) }), context);
}

function ancestors(path) {
  const result = [];
  let index = path.indexOf("/");
  while (index >= 0) {
    result.push(path.slice(0, index));
    index = path.indexOf("/", index + 1);
  }
  return result;
}

// ZIP に入れるエントリの一覧を組み立てる。
// tar の解析結果は変更しないため、.meta の切り替え時に何度でも呼べる。
export function buildOutput(pkg, { includeMeta = true } = {}) {
  const files = new Set();
  const explicitDirs = new Set();
  const impliedDirs = new Set();
  const lowerNames = new Map();
  const caseWarned = new Set();
  const entries = [];
  const skipped = [...(pkg.duplicates ?? [])];
  const warnings = [];

  if (pkg.unsupportedEntries > 0) {
    warnings.push(`シンボリックリンクなど、ファイルとフォルダ以外の tar エントリを ${pkg.unsupportedEntries} 件読み飛ばしました`);
  }

  // 大文字・小文字の違いだけで衝突する名前は、警告だけ出して残す
  const checkCase = (name) => {
    const lower = name.toLowerCase();
    const existing = lowerNames.get(lower);
    if (existing === undefined) {
      lowerNames.set(lower, name);
    } else if (existing !== name && !caseWarned.has(lower)) {
      caseWarned.add(lower);
      warnings.push(`大文字・小文字の違いだけで衝突する名前があります: ${existing} / ${name}（Windows や macOS では上書きされる可能性があります）`);
    }
  };

  const conflictOf = (path, isDir) => {
    if (isDir ? explicitDirs.has(path) : files.has(path)) return "同じパスのエントリが先にあります";
    if (isDir ? files.has(path) : explicitDirs.has(path) || impliedDirs.has(path)) {
      return "同じ名前のファイルとフォルダが衝突しています";
    }
    for (const dir of ancestors(path)) {
      if (files.has(dir)) return "親フォルダと同じ名前のファイルが先にあります";
    }
    return null;
  };

  const add = (path, isDir, data, mtime) => {
    const reason = conflictOf(path, isDir);
    if (reason) return reason;
    for (const dir of ancestors(path)) {
      impliedDirs.add(dir);
      checkCase(dir);
    }
    checkCase(path);
    if (isDir) {
      explicitDirs.add(path);
      entries.push({ path: path + "/", type: "directory", mtime });
    } else {
      files.add(path);
      entries.push({ path, type: "file", data, mtime });
    }
    return null;
  };

  for (const asset of pkg.assets) {
    if (asset.pathname === null) {
      if (asset.asset) {
        skipped.push({ path: asset.guid, reason: "pathname がないため配置先が分かりません" });
      }
      continue;
    }
    const checked = validatePath(asset.pathname);
    if (!checked.ok) {
      skipped.push({ path: asset.pathname, reason: checked.reason });
      continue;
    }

    const path = checked.path;
    const isDir = !asset.asset;
    const reason = add(path, isDir, asset.asset, asset.mtime);
    if (reason) {
      // 本体を書き込まない場合は .meta も書き込まない
      skipped.push({ path: isDir ? path + "/" : path, reason });
      continue;
    }
    if (includeMeta && asset.assetMeta) {
      const metaPath = path + ".meta";
      const metaReason = add(metaPath, false, asset.assetMeta, asset.metaMtime ?? asset.mtime);
      if (metaReason) skipped.push({ path: metaPath, reason: metaReason });
    }
  }

  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  let fileCount = 0;
  let dirCount = 0;
  let totalSize = 0;
  for (const entry of entries) {
    if (entry.type === "file") {
      fileCount++;
      totalSize += entry.data.length;
    } else {
      dirCount++;
    }
  }

  return {
    entries,
    skipped,
    warnings,
    stats: { files: fileCount, directories: dirCount, totalSize, skipped: skipped.length, ignored: pkg.ignoredEntries },
  };
}

// 入力ファイル名から ZIP のファイル名を決める
export function zipFileName(inputName) {
  const base = String(inputName ?? "").replace(/\.unitypackage$/i, "").trim();
  if (base === "" || base === "." || base === "..") return "unitypackage.zip";
  return base + ".zip";
}

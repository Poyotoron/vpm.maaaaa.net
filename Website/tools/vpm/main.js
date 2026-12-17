// VPM リポジトリ閲覧ツールの画面制御
import {
  normalizeRepoUrl,
  safeHttpUrl,
  validateListing,
  filterPackages,
  splitVersions,
  groupPastVersions,
  VpmError,
} from "../lib/vpm.js";

const TIMEOUT_MS = 30_000;
const MAX_TEXT_BYTES = 50 * 1024 * 1024;

const $ = (id) => document.getElementById(id);
const repoUrl = $("repoUrl");
const resolved = $("resolved");
const message = $("message");
const fallback = $("fallback");
const openRaw = $("openRaw");
const openRawRow = $("openRawRow");
const jsonText = $("jsonText");
const jsonFile = $("jsonFile");
const listingSection = $("listing");
const search = $("search");
const showPrerelease = $("showPrerelease");
const packagesBox = $("packages");

// opened は開いているパッケージの ID、openedGroups は開いているバージョングループのキー
const state = { listing: null, base: null, opened: new Set(), openedGroups: new Set(), job: 0, controller: null };

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// 安全な URL のときだけリンクを作る。それ以外は null
function link(raw, text, base) {
  const href = safeHttpUrl(raw, base);
  if (!href) return null;
  const a = el("a", "", text);
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

function showMessage(kind, text) {
  message.textContent = "";
  if (!text) return;
  const p = el("p", `notice ${kind}`, text);
  if (kind === "error") p.setAttribute("role", "alert");
  message.append(p);
}

function setRawLink(url) {
  const href = safeHttpUrl(url);
  if (href) {
    openRaw.href = href;
    openRawRow.hidden = false;
  } else {
    openRaw.removeAttribute("href");
    openRawRow.hidden = true;
  }
}

function openFallback() {
  fallback.open = true;
}

// 本文を上限付きで読む
async function readTextLimited(response) {
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > MAX_TEXT_BYTES) throw new VpmError("too-large", "一覧 JSON が大きすぎます（50 MB を超えています）。");
  if (!response.body) return response.text();
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let total = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_TEXT_BYTES) {
      await reader.cancel().catch(() => {});
      throw new VpmError("too-large", "一覧 JSON が大きすぎます（50 MB を超えています）。");
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function parseListing(text) {
  let json;
  try {
    json = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    throw new VpmError("json", "JSON として読み込めませんでした。内容が一覧 JSON か確認してください。");
  }
  return validateListing(json);
}

// 新しい読み込みを始める。進行中の取得は中止し、その結果は画面に反映しない
function startJob() {
  state.controller?.abort();
  state.controller = null;
  return ++state.job;
}

// アドレスバーの ?url= を更新する。null なら取り除く。ほかのパラメータとハッシュは残す
function setPageUrlParam(url) {
  try {
    const pageUrl = new URL(location.href);
    if (url === null) pageUrl.searchParams.delete("url");
    else pageUrl.searchParams.set("url", url);
    history.replaceState(history.state, "", pageUrl.href);
  } catch {
    // 履歴を更新できなくても読み込みは続ける
  }
}

async function loadFromUrl(raw) {
  const job = startJob();
  let url;
  try {
    url = normalizeRepoUrl(raw);
  } catch (error) {
    resolved.hidden = true;
    setRawLink(null);
    showMessage("error", error instanceof VpmError ? error.message : String(error));
    return;
  }
  resolved.textContent = `読み込む URL: ${url}`;
  resolved.hidden = false;
  repoUrl.value = url;
  setRawLink(url);

  // 共有しやすいよう、アドレスバーにも URL を反映する
  setPageUrlParam(url);

  const target = new URL(url);
  if (location.protocol === "https:" && target.protocol === "http:") {
    showMessage("error", "このページは https で開かれているため、http の URL は混在コンテンツとしてブラウザにブロックされます。下の「URL から読み込めない場合」の方法で読み込んでください。");
    openFallback();
    return;
  }
  if (location.protocol === "http:" && target.protocol === "http:" && target.origin !== location.origin) {
    showMessage("error", "このページのセキュリティ設定により、ほかのサイトの http の URL は読み込めません。https の URL を使うか、下の「URL から読み込めない場合」の方法で読み込んでください。");
    openFallback();
    return;
  }

  showMessage("info", "読み込んでいます…");
  const controller = new AbortController();
  state.controller = controller;
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    let response;
    try {
      response = await fetch(url, { cache: "no-cache", credentials: "omit", mode: "cors", signal: controller.signal });
    } catch (error) {
      if (error?.name === "AbortError") throw new VpmError("timeout", "30 秒以内に応答がなかったため、読み込みを中止しました。");
      throw new VpmError(
        "network",
        "取得できませんでした。ネットワークエラーか、リポジトリ側のサーバーがほかのサイトからの読み込みを許可していない（CORS によるブロック）可能性があります。ブラウザの仕様上、この 2 つは区別できません。下の「URL から読み込めない場合」の方法で読み込んでください。",
      );
    }
    if (!response.ok) {
      throw new VpmError("http", `サーバーがエラーを返しました（HTTP ${response.status}${response.statusText ? " " + response.statusText : ""}）。URL が正しいか確認してください。`);
    }
    let text;
    try {
      text = await readTextLimited(response);
    } catch (error) {
      if (error?.name === "AbortError") throw new VpmError("timeout", "30 秒以内に読み込みが終わらなかったため、中止しました。");
      throw error;
    }
    const listing = parseListing(text);
    if (job !== state.job) return;
    // 相対 URL は取得元を基準に解決する
    showListing(listing, response.url || url);
  } catch (error) {
    if (job !== state.job) return;
    showMessage("error", error instanceof VpmError ? error.message : `予期しないエラーが発生しました: ${error?.message ?? error}`);
    if (!(error instanceof VpmError) || ["network", "http", "timeout"].includes(error.code)) openFallback();
  } finally {
    clearTimeout(timer);
    if (state.controller === controller) state.controller = null;
  }
}

// 貼り付けやファイルから読み込んだ場合は、絶対 URL のリンクだけを使う。
// job は読み込み開始時に startJob() で受け取った番号
function loadFromText(text, job) {
  if (job !== state.job) return;
  try {
    showListing(parseListing(text), null);
  } catch (error) {
    showMessage("error", error instanceof VpmError ? error.message : `予期しないエラーが発生しました: ${error?.message ?? error}`);
    return;
  }
  // 表示中の一覧は URL から読み込んだものではないため、?url= と読み込み先の表示を消す
  resolved.hidden = true;
  setPageUrlParam(null);
}

function showListing(listing, base) {
  state.listing = listing;
  state.base = base;
  state.opened.clear();
  state.openedGroups.clear();

  const notes = [];
  if (listing.skippedPackages > 0) notes.push(`形式が正しくないパッケージ ${listing.skippedPackages} 件`);
  if (listing.skippedVersions > 0) notes.push(`形式が正しくないバージョン ${listing.skippedVersions} 件`);
  if (notes.length > 0) {
    showMessage("warn", `${notes.join("、")}を読み飛ばしました。`);
  } else {
    showMessage("", "");
  }

  $("listingName").textContent = listing.name || "（名前のないリポジトリ）";
  const meta = $("listingMeta");
  meta.textContent = "";
  if (listing.author) meta.append(el("span", "", `作者: ${listing.author}`), document.createTextNode("　"));
  if (listing.url) meta.append(el("span", "", `URL: ${listing.url}`));

  listingSection.hidden = false;
  renderPackages();
}

function renderPackages() {
  const listing = state.listing;
  if (!listing) return;
  const list = filterPackages(listing.packages, search.value);
  $("count").textContent = `${list.length} / ${listing.packages.length} 件のパッケージ`;
  packagesBox.textContent = "";
  if (list.length === 0) {
    packagesBox.append(el("p", "muted", listing.packages.length === 0 ? "パッケージがありません。" : "一致するパッケージがありません。"));
    return;
  }
  for (const pkg of list) packagesBox.append(renderPackage(pkg));
}

function renderPackage(pkg) {
  const details = el("details", "pkg");
  const summary = el("summary");
  summary.append(el("span", "title break", pkg.displayName || pkg.id), document.createTextNode(" "));
  summary.append(el("span", "badge", pkg.latest.version));
  if (pkg.latest.prerelease) summary.append(el("span", "badge", "プレリリース"));
  summary.append(el("br"), el("code", "muted break", pkg.id));
  if (pkg.description) summary.append(el("br"), el("span", "small break", pkg.description));
  details.append(summary);

  const body = el("div");
  details.append(body);
  // バージョン一覧は開いたときに描画する
  const fill = () => {
    body.textContent = "";
    body.append(renderVersions(pkg));
  };
  const listing = state.listing;
  details.addEventListener("toggle", () => {
    // toggle は非同期に届くため、描画し直して外れた要素や、前の一覧の要素からのものは無視する
    if (!details.isConnected || state.listing !== listing) return;
    if (details.open) {
      state.opened.add(pkg.id);
      fill();
    } else {
      state.opened.delete(pkg.id);
    }
  });
  if (state.opened.has(pkg.id)) details.open = true;
  return details;
}

// 最新版を直接表示し、それより古いバージョンはメジャー・マイナー単位で折りたたむ
function renderVersions(pkg) {
  const box = el("div", "versions-box");
  const { top, past } = splitVersions(pkg, showPrerelease.checked);

  const ul = el("ul", "versions");
  if (!pkg.hasStable && !showPrerelease.checked) {
    ul.append(el("li", "muted small", "このパッケージには安定版がないため、プレリリースを表示しています。"));
  }
  for (const v of top) ul.append(renderVersion(v));
  box.append(ul);

  if (past.length === 0) return box;
  const pastGroup = renderGroup(pkg, "past", "vgroup past", `過去のバージョン（${past.length} 件）`);
  const { majors, others } = groupPastVersions(past);
  for (const major of majors) {
    const majorGroup = renderGroup(pkg, `major:${major.label}`, "vgroup", `${major.label}（${major.count} 件）`);
    for (const minor of major.minors) {
      const minorGroup = renderGroup(pkg, `minor:${minor.label}`, "vgroup", `${minor.label}（${minor.count} 件）`);
      minorGroup.append(renderVersionList(minor.versions));
      majorGroup.append(minorGroup);
    }
    pastGroup.append(majorGroup);
  }
  if (others.length > 0) {
    const otherGroup = renderGroup(pkg, "other", "vgroup other", `その他（${others.length} 件）`);
    otherGroup.append(renderVersionList(others));
    pastGroup.append(otherGroup);
  }
  box.append(pastGroup);
  return box;
}

// 折りたたみ式のバージョングループを作る。
// 開閉状態は state.openedGroups に記録し、一覧を描画し直しても元の状態で開く
function renderGroup(pkg, name, className, label) {
  const key = `${pkg.id}\u0000${name}`;
  const details = el("details", className);
  details.append(el("summary", "", label));
  const listing = state.listing;
  details.addEventListener("toggle", () => {
    // パッケージ側と同じく、外れた要素や前の一覧の要素からの toggle は無視する
    if (!details.isConnected || state.listing !== listing) return;
    if (details.open) state.openedGroups.add(key);
    else state.openedGroups.delete(key);
  });
  if (state.openedGroups.has(key)) details.open = true;
  return details;
}

function renderVersionList(versions) {
  const ul = el("ul", "versions");
  for (const v of versions) ul.append(renderVersion(v));
  return ul;
}

function text(value) {
  return typeof value === "string" ? value : "";
}

function renderVersion(v) {
  const m = v.manifest;
  const li = el("li");

  const head = el("div");
  head.append(el("strong", "", v.version));
  if (v.prerelease) head.append(el("span", "badge", "プレリリース"));
  if (v.versionMismatch) {
    head.append(el("span", "badge warn", `manifest の version は ${text(m.version)}`));
  }
  li.append(head);

  const info = [];
  if (text(m.unity)) info.push(`Unity ${text(m.unity)}${text(m.unityRelease) ? " " + text(m.unityRelease) : ""}`);
  if (text(m.license)) info.push(`ライセンス: ${text(m.license)}`);
  if (info.length > 0) li.append(el("div", "muted small", info.join("　")));

  const author = m.author;
  const authorName = typeof author === "string" ? author : text(author?.name);
  if (authorName) {
    const line = el("div", "muted small", "作者: ");
    const a = typeof author === "object" && author !== null ? link(author.url, authorName, state.base) : null;
    line.append(a ?? document.createTextNode(authorName));
    li.append(line);
  }

  if (text(m.zipSHA256)) {
    const line = el("div", "muted small break", "SHA-256: ");
    line.append(el("code", "", text(m.zipSHA256)));
    li.append(line);
  }

  const links = el("div", "links");
  const zip = link(m.url, "ダウンロード", state.base);
  links.append(zip ?? el("span", "muted", "URL なし"));
  for (const [key, label] of [
    ["documentationUrl", "Docs"],
    ["changelogUrl", "Changelog"],
    ["licensesUrl", "ライセンス"],
  ]) {
    const a = link(m[key], label, state.base);
    if (a) links.append(a);
  }
  li.append(links);
  return li;
}

function init() {
  $("load").addEventListener("click", () => loadFromUrl(repoUrl.value));
  repoUrl.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) loadFromUrl(repoUrl.value);
  });
  $("loadSelf").addEventListener("click", () => {
    const self = new URL("../../index.json", location.href).href;
    repoUrl.value = self;
    loadFromUrl(self);
  });

  $("loadText").addEventListener("click", () => {
    // 進行中の URL 取得が後から終わってメッセージを上書きしないよう、先に中止する
    const job = startJob();
    if (jsonText.value.trim() === "") {
      showMessage("error", "JSON を貼り付けてください。");
      return;
    }
    loadFromText(jsonText.value, job);
  });

  jsonFile.addEventListener("change", async () => {
    const file = jsonFile.files?.[0];
    jsonFile.value = "";
    if (!file) return;
    // ファイルの読み込み中に URL の取得が終わっても上書きされないよう、先に番号を受け取る
    const job = startJob();
    if (file.size > MAX_TEXT_BYTES) {
      showMessage("error", "ファイルが大きすぎます（50 MB を超えています）。");
      return;
    }
    showMessage("info", "ファイルを読み込んでいます…");
    let text;
    try {
      text = await file.text();
    } catch {
      if (job === state.job) showMessage("error", "ファイルを読み込めませんでした。");
      return;
    }
    loadFromText(text, job);
  });

  search.addEventListener("input", renderPackages);
  showPrerelease.addEventListener("change", renderPackages);

  const initial = new URLSearchParams(location.search).get("url");
  if (initial) {
    repoUrl.value = initial;
    loadFromUrl(initial);
  }
}

init();

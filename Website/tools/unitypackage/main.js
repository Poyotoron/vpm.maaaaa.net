// UnityPackage → ZIP 変換ツールの画面制御
import { iterateStream, TarError } from "../lib/tar.js";
import { readUnityPackageArchive, buildOutput, zipFileName } from "../lib/unitypackage.js";
import { createZip, ZipError } from "../lib/zip.js";

const LARGE_FILE = 500 * 1024 * 1024;

const $ = (id) => document.getElementById(id);
const fileInput = $("file");
const dropzone = $("dropzone");
const progressArea = $("progressArea");
const progress = $("progress");
const progressText = $("progressText");
const message = $("message");
const result = $("result");
const includeMeta = $("includeMeta");
const downloadButton = $("download");

const state = { pkg: null, output: null, fileName: "", busy: false, job: 0 };

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

function showMessage(kind, text) {
  message.textContent = "";
  if (!text) return;
  const p = el("p", `notice ${kind}`, text);
  if (kind === "error") p.setAttribute("role", "alert");
  message.append(p);
}

function addMessage(kind, text) {
  message.append(el("p", `notice ${kind}`, text));
}

function setBusy(busy) {
  state.busy = busy;
  document.body.classList.toggle("busy", busy);
  document.body.setAttribute("aria-busy", busy ? "true" : "false");
  fileInput.disabled = busy;
  includeMeta.disabled = busy;
  downloadButton.disabled = busy || !canDownload();
}

// ZIP に入れるエントリが 1 件以上あるときだけダウンロードできる
function canDownload() {
  return state.output !== null && state.output.entries.length > 0;
}

function describeError(error) {
  if (error instanceof TarError || error instanceof ZipError) return error.message;
  const text = String(error?.message ?? "");
  if (error instanceof RangeError || /memory|allocation/i.test(text)) {
    return "メモリが不足したため処理できませんでした。ほかのタブを閉じるか、より小さなファイルで試してください。";
  }
  if (error?.name === "NotReadableError" || error?.name === "NotFoundError") {
    return "ファイルを読み込めませんでした。ファイルが移動・削除されていないか確認してください。";
  }
  return `予期しないエラーが発生しました: ${error?.message ?? error}`;
}

// 読み込んだ圧縮バイト数を数えて進捗を表示する
async function* countProgress(chunks, total, job) {
  let loaded = 0;
  for await (const chunk of chunks) {
    loaded += chunk.length;
    if (job === state.job) {
      progress.value = total > 0 ? Math.min(loaded / total, 1) : 0;
      progressText.textContent = `${formatSize(loaded)} / ${formatSize(total)} を読み込みました`;
    }
    yield chunk;
  }
}

async function handleFile(file) {
  if (!file || state.busy) return;
  const job = ++state.job;
  state.pkg = null;
  state.output = null;
  state.fileName = file.name;
  result.hidden = true;
  showMessage("", "");
  progress.value = 0;
  progressText.textContent = "";
  progressArea.hidden = false;
  setBusy(true);

  if (file.size > LARGE_FILE) {
    addMessage("warn", `ファイルサイズが大きいため（${formatSize(file.size)}）、処理に時間がかかったりメモリが不足したりする可能性があります。`);
  }

  try {
    const chunks = countProgress(iterateStream(file.stream()), file.size, job);
    state.pkg = await readUnityPackageArchive(chunks);
    if (job !== state.job) return;
    progress.value = 1;
    progressText.textContent = `${formatSize(file.size)} を読み込みました`;
    render();
  } catch (error) {
    if (job !== state.job) return;
    state.pkg = null;
    state.output = null;
    progressArea.hidden = true;
    addMessage("error", describeError(error));
  } finally {
    if (job === state.job) setBusy(false);
  }
}

function render() {
  state.output = buildOutput(state.pkg, { includeMeta: includeMeta.checked });
  const { entries, skipped, warnings, stats } = state.output;

  $("sourceName").textContent = state.fileName;

  const statsBox = $("stats");
  statsBox.textContent = "";
  const stat = (label, value) => {
    const box = el("div");
    box.append(el("strong", "", value), el("span", "muted small", label));
    statsBox.append(box);
  };
  stat("ファイル", String(stats.files));
  stat("フォルダ", String(stats.directories));
  stat("合計サイズ", formatSize(stats.totalSize));
  stat("スキップ", String(stats.skipped));

  fillIssues("skipped", "skippedSection", skipped.map((s) => `${s.path} — ${s.reason}`));
  const notes = [...warnings];
  if (stats.ignored > 0) notes.push(`プレビュー画像など、復元に使わない tar エントリが ${stats.ignored} 件ありました`);
  fillIssues("warnings", "warningsSection", notes);

  renderTree(entries);
  result.hidden = false;
  if (entries.length === 0) {
    addMessage("warn", "ZIP に入れるファイルがありません。");
  }
  downloadButton.disabled = state.busy || !canDownload();
}

function fillIssues(listId, sectionId, items) {
  const list = $(listId);
  list.textContent = "";
  for (const item of items) list.append(el("li", "break", item));
  $(sectionId).hidden = items.length === 0;
}

// パスの一覧から入れ子のツリーを作る
function buildTree(entries) {
  const root = { dirs: new Map(), files: [] };
  for (const entry of entries) {
    const parts = entry.path.split("/");
    if (entry.type === "directory") parts.pop();
    const leaf = entry.type === "file" ? parts.pop() : null;
    let node = root;
    for (const part of parts) {
      let child = node.dirs.get(part);
      if (!child) {
        child = { dirs: new Map(), files: [] };
        node.dirs.set(part, child);
      }
      node = child;
    }
    if (leaf !== null) node.files.push({ name: leaf, size: entry.data.length });
  }
  return root;
}

function countFiles(node) {
  let count = node.files.length;
  for (const child of node.dirs.values()) count += countFiles(child);
  return count;
}

function fillTree(list, node) {
  const names = [...node.dirs.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names) {
    const child = node.dirs.get(name);
    const li = el("li");
    const details = el("details");
    const summary = el("summary", "", `${name}/`);
    summary.append(el("span", "muted small size", `${countFiles(child)} 件`));
    const ul = el("ul");
    details.append(summary, ul);
    // 大きなパッケージでも軽く動くよう、子要素は開いたときに描画する
    let filled = false;
    details.addEventListener("toggle", () => {
      if (details.open && !filled) {
        filled = true;
        fillTree(ul, child);
      }
    });
    li.append(details);
    list.append(li);
  }
  for (const file of node.files) {
    const li = el("li", "break", file.name);
    li.append(el("span", "muted small size", formatSize(file.size)));
    list.append(li);
  }
}

function renderTree(entries) {
  const tree = $("tree");
  tree.textContent = "";
  fillTree(tree, buildTree(entries));
  // 最上位のフォルダだけ最初から開いておく
  for (const details of tree.querySelectorAll(":scope > li > details")) details.open = true;
}

async function download() {
  if (!canDownload() || state.busy) return;
  const job = state.job;
  setBusy(true);
  showMessage("info", "ZIP を作成しています…");
  progressArea.hidden = false;
  progress.value = 0;
  try {
    const parts = await createZip(state.output.entries, {
      onProgress: (done, total) => {
        progress.value = total > 0 ? done / total : 1;
        progressText.textContent = `${done} / ${total} 件を圧縮しました`;
      },
    });
    const blob = new Blob(parts, { type: "application/zip" });
    const url = URL.createObjectURL(blob);
    const a = el("a");
    a.href = url;
    a.download = zipFileName(state.fileName);
    document.body.append(a);
    a.click();
    a.remove();
    // ダウンロードの開始を待ってから URL を解放する
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
    showMessage("info", `${a.download} を作成しました（${formatSize(blob.size)}）。`);
  } catch (error) {
    showMessage("error", describeError(error));
  } finally {
    if (job === state.job) setBusy(false);
  }
}

function init() {
  if (typeof DecompressionStream !== "function") {
    const box = $("unsupported");
    box.textContent = "このブラウザは gzip の展開（DecompressionStream）に対応していないため、.unitypackage を開けません。最新のブラウザで開いてください。";
    box.hidden = false;
  }

  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    handleFile(file);
  });

  includeMeta.addEventListener("change", () => {
    if (state.pkg && !state.busy) {
      showMessage("", "");
      render();
    }
  });

  downloadButton.addEventListener("click", download);

  // ページ外へのドロップでファイルが開かれないようにする
  for (const type of ["dragover", "drop"]) {
    document.addEventListener(type, (event) => event.preventDefault());
  }
  dropzone.addEventListener("dragenter", () => dropzone.classList.add("over"));
  dropzone.addEventListener("dragover", (event) => {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    dropzone.classList.add("over");
  });
  dropzone.addEventListener("dragleave", (event) => {
    if (!dropzone.contains(event.relatedTarget)) dropzone.classList.remove("over");
  });
  dropzone.addEventListener("drop", (event) => {
    event.preventDefault();
    dropzone.classList.remove("over");
    handleFile(event.dataTransfer?.files?.[0]);
  });
}

init();

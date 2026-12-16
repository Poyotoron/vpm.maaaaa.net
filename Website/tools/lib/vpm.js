// VPM リポジトリの一覧 JSON（リスティング）を扱う純粋ロジック。
// DOM に依存しないため、ブラウザと Node の両方から読み込める。

export class VpmError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "VpmError";
    this.code = code;
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function str(value) {
  return typeof value === "string" ? value : "";
}

// 入力をリポジトリの URL に正規化する。
// vcc://vpm/addRepo?url=... 形式と、末尾が / の URL（index.json を補う）を受け付ける
export function normalizeRepoUrl(input) {
  let text = String(input ?? "").trim();
  if (text === "") throw new VpmError("empty", "URL を入力してください。");

  if (/^vcc:/i.test(text)) {
    let vcc = null;
    try {
      vcc = new URL(text);
    } catch {
      vcc = null;
    }
    // リポジトリ追加用のリンク（vcc://vpm/addRepo）だけを受け付ける。ポートや認証情報が付いたものは拒否する
    if (
      vcc === null ||
      vcc.hostname.toLowerCase() !== "vpm" ||
      vcc.pathname !== "/addRepo" ||
      vcc.port !== "" ||
      vcc.username !== "" ||
      vcc.password !== ""
    ) {
      throw new VpmError("invalid", "vcc:// のリンクは vcc://vpm/addRepo?url=... の形式だけを読み込めます。");
    }
    const inner = vcc.searchParams.get("url");
    if (inner === null || inner.trim() === "") {
      throw new VpmError("invalid", "vcc:// のリンクから url パラメータを読み取れませんでした。");
    }
    text = inner.trim();
  }

  let url;
  try {
    url = new URL(text);
  } catch {
    throw new VpmError("invalid", "URL の形式が正しくありません。https:// から始まる URL を入力してください。");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new VpmError("scheme", "http: または https: の URL だけを読み込めます。");
  }
  if (url.pathname.endsWith("/")) url.pathname += "index.json";
  return url.href;
}

// http: または https: の URL のときだけ href を返す。それ以外は null。
// base を渡したときだけ相対 URL を解決する
export function safeHttpUrl(raw, base) {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  let url;
  try {
    url = base === undefined || base === null ? new URL(raw) : new URL(raw, base);
  } catch {
    return null;
  }
  return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
}

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

export function parseSemver(version) {
  const m = SEMVER.exec(String(version));
  if (!m) return null;
  return {
    core: [BigInt(m[1]), BigInt(m[2]), BigInt(m[3])],
    prerelease: m[4] === undefined ? [] : m[4].split("."),
  };
}

function compareIdentifier(a, b) {
  const an = /^[0-9]+$/.test(a);
  const bn = /^[0-9]+$/.test(b);
  if (an && bn) {
    const x = BigInt(a);
    const y = BigInt(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  // 数値の識別子は英数字の識別子より低い
  if (an) return -1;
  if (bn) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

// SemVer 2.0 の優先順位で比較する（ビルドメタデータは無視）。
// SemVer として不正なバージョンは有効なバージョンより下に置き、文字列順で並べる
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    if (pa) return 1;
    if (pb) return -1;
    const sa = String(a);
    const sb = String(b);
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  }
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] < pb.core[i] ? -1 : 1;
  }
  const ra = pa.prerelease;
  const rb = pb.prerelease;
  if (ra.length === 0 || rb.length === 0) {
    // プレリリースを持たないほうが高い
    return ra.length === rb.length ? 0 : ra.length === 0 ? 1 : -1;
  }
  for (let i = 0; i < Math.min(ra.length, rb.length); i++) {
    const c = compareIdentifier(ra[i], rb[i]);
    if (c !== 0) return c;
  }
  return ra.length === rb.length ? 0 : ra.length < rb.length ? -1 : 1;
}

export function isPrerelease(version) {
  const parsed = parseSemver(version);
  return parsed !== null && parsed.prerelease.length > 0;
}

function authorName(value) {
  if (typeof value === "string") return value;
  if (isPlainObject(value)) return str(own(value, "name"));
  return "";
}

// リスティングの構造を検証し、表示に使う形へ変換する。
// 形式が不正なパッケージやバージョンはスキップして件数を数える
export function validateListing(json) {
  if (!isPlainObject(json)) {
    throw new VpmError("schema", "リスティングの形式が正しくありません（ルートがオブジェクトではありません）。");
  }
  const rawPackages = own(json, "packages");
  if (!isPlainObject(rawPackages)) {
    throw new VpmError("schema", "リスティングの形式が正しくありません（packages がありません）。");
  }

  const packages = [];
  const packageMap = new Map();
  let skippedPackages = 0;
  let skippedVersions = 0;

  for (const id of Object.keys(rawPackages)) {
    const rawPackage = own(rawPackages, id);
    const rawVersions = isPlainObject(rawPackage) ? own(rawPackage, "versions") : undefined;
    if (id === "" || !isPlainObject(rawVersions)) {
      skippedPackages++;
      continue;
    }

    const versions = [];
    for (const version of Object.keys(rawVersions)) {
      const manifest = own(rawVersions, version);
      if (version === "" || !isPlainObject(manifest)) {
        skippedVersions++;
        continue;
      }
      const manifestVersion = own(manifest, "version");
      const parsed = parseSemver(version);
      const prerelease = parsed !== null && parsed.prerelease.length > 0;
      versions.push({
        version,
        manifest,
        validSemver: parsed !== null,
        prerelease,
        // 安定版として扱うのは、SemVer として正しくプレリリースでないものだけ
        stable: parsed !== null && !prerelease,
        // バージョン文字列は versions のキーを正とし、食い違いは警告に使う
        versionMismatch: typeof manifestVersion === "string" && manifestVersion !== version,
      });
    }
    if (versions.length === 0) {
      skippedPackages++;
      continue;
    }
    versions.sort((a, b) => compareSemver(b.version, a.version) || (a.version < b.version ? -1 : a.version > b.version ? 1 : 0));

    // 最新版は安定版の最新、なければ SemVer として正しいものの最新（不正なバージョンは最後の手段）
    const latest = versions.find((v) => v.stable) ?? versions.find((v) => v.validSemver) ?? versions[0];
    const pkg = {
      id,
      displayName: str(own(latest.manifest, "displayName")),
      description: str(own(latest.manifest, "description")),
      latest,
      versions,
      hasStable: versions.some((v) => v.stable),
    };
    packages.push(pkg);
    packageMap.set(id, pkg);
  }

  return {
    name: str(own(json, "name")),
    author: authorName(own(json, "author")),
    url: str(own(json, "url")),
    id: str(own(json, "id")),
    packages,
    packageMap,
    skippedPackages,
    skippedVersions,
  };
}

// 表示するバージョン。正しい安定版がないパッケージは常にプレリリースを表示する。
// SemVer として不正なバージョンはプレリリースとみなさないため、常に一覧の末尾に表示する
export function visibleVersions(pkg, showPrerelease) {
  if (showPrerelease || !pkg.hasStable) return pkg.versions;
  return pkg.versions.filter((v) => !v.prerelease);
}

// パッケージ ID、表示名、説明を対象に、大文字・小文字を区別せず部分一致で絞り込む
export function filterPackages(list, query) {
  const q = String(query ?? "").trim().toLowerCase();
  if (q === "") return list.slice();
  return list.filter(
    (pkg) =>
      pkg.id.toLowerCase().includes(q) ||
      str(pkg.displayName).toLowerCase().includes(q) ||
      str(pkg.description).toLowerCase().includes(q),
  );
}

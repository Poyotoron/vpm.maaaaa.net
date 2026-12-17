import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeRepoUrl,
  safeHttpUrl,
  validateListing,
  compareSemver,
  isPrerelease,
  filterPackages,
  visibleVersions,
  splitVersions,
  groupPastVersions,
  VpmError,
} from "../Website/tools/lib/vpm.js";

function expectVpmError(fn, code) {
  assert.throws(fn, (error) => error instanceof VpmError && error.code === code);
}

test("normalizeRepoUrl: 通常の URL と vcc:// 形式を受け付ける", () => {
  assert.equal(normalizeRepoUrl("https://vpm.maaaaa.net/index.json"), "https://vpm.maaaaa.net/index.json");
  assert.equal(normalizeRepoUrl("  https://example.com/vpm.json \n"), "https://example.com/vpm.json");
  assert.equal(
    normalizeRepoUrl("vcc://vpm/addRepo?url=https%3A%2F%2Fexample.com%2Frepo%2Findex.json"),
    "https://example.com/repo/index.json",
  );
  assert.equal(normalizeRepoUrl("vcc://vpm/addRepo?url=https://example.com/listing.json"), "https://example.com/listing.json");
  assert.equal(normalizeRepoUrl("http://example.com/x.json"), "http://example.com/x.json");
});

test("normalizeRepoUrl: 末尾が / なら index.json を補う", () => {
  assert.equal(normalizeRepoUrl("https://example.com/repo/"), "https://example.com/repo/index.json");
  assert.equal(normalizeRepoUrl("https://example.com"), "https://example.com/index.json");
  assert.equal(normalizeRepoUrl("vcc://vpm/addRepo?url=https://example.com/"), "https://example.com/index.json");
});

test("normalizeRepoUrl: 不正な入力を拒否する", () => {
  expectVpmError(() => normalizeRepoUrl(""), "empty");
  expectVpmError(() => normalizeRepoUrl("   "), "empty");
  expectVpmError(() => normalizeRepoUrl("javascript:alert(1)"), "scheme");
  expectVpmError(() => normalizeRepoUrl("ftp://example.com/index.json"), "scheme");
  expectVpmError(() => normalizeRepoUrl("file:///C:/index.json"), "scheme");
  expectVpmError(() => normalizeRepoUrl("not a url"), "invalid");
  expectVpmError(() => normalizeRepoUrl("example.com/index.json"), "invalid");
  expectVpmError(() => normalizeRepoUrl("vcc://vpm/addRepo"), "invalid");
  expectVpmError(() => normalizeRepoUrl("vcc://vpm/addRepo?url=javascript:alert(1)"), "scheme");
});

test("normalizeRepoUrl: vcc:// は vpm/addRepo だけを受け付ける", () => {
  assert.equal(normalizeRepoUrl("vcc://VPM/addRepo?url=https://example.com/a.json"), "https://example.com/a.json");
  assert.equal(normalizeRepoUrl("VCC://vpm/addRepo?url=https://example.com/a.json"), "https://example.com/a.json");
  expectVpmError(() => normalizeRepoUrl("vcc://other/addRepo?url=https://example.com/a.json"), "invalid");
  expectVpmError(() => normalizeRepoUrl("vcc://vpm/removeRepo?url=https://example.com/a.json"), "invalid");
  expectVpmError(() => normalizeRepoUrl("vcc://vpm/addRepo/extra?url=https://example.com/a.json"), "invalid");
  expectVpmError(() => normalizeRepoUrl("vcc://vpm/?url=https://example.com/a.json"), "invalid");
  expectVpmError(() => normalizeRepoUrl("vcc:addRepo?url=https://example.com/a.json"), "invalid");
  expectVpmError(() => normalizeRepoUrl("vcc://vpm/addRepo?url="), "invalid");
  // ポートや認証情報が付いたものは拒否する
  expectVpmError(() => normalizeRepoUrl("vcc://vpm:123/addRepo?url=https://example.com/a.json"), "invalid");
  expectVpmError(() => normalizeRepoUrl("vcc://user@vpm/addRepo?url=https://example.com/a.json"), "invalid");
  expectVpmError(() => normalizeRepoUrl("vcc://user:pass@vpm/addRepo?url=https://example.com/a.json"), "invalid");
  expectVpmError(() => normalizeRepoUrl("vcc://:pass@vpm/addRepo?url=https://example.com/a.json"), "invalid");
});

test("safeHttpUrl: http と https だけを許可する", () => {
  assert.equal(safeHttpUrl("https://example.com/a.zip"), "https://example.com/a.zip");
  assert.equal(safeHttpUrl("http://example.com/a.zip"), "http://example.com/a.zip");
  assert.equal(safeHttpUrl("javascript:alert(1)"), null);
  assert.equal(safeHttpUrl("JaVaScRiPt:alert(1)"), null);
  assert.equal(safeHttpUrl(" javascript:alert(1)"), null);
  assert.equal(safeHttpUrl("java\tscript:alert(1)"), null);
  assert.equal(safeHttpUrl("data:text/html,<script>alert(1)</script>"), null);
  assert.equal(safeHttpUrl("vbscript:x"), null);
  assert.equal(safeHttpUrl(""), null);
  assert.equal(safeHttpUrl(undefined), null);
  assert.equal(safeHttpUrl(42), null);
  assert.equal(safeHttpUrl({ href: "https://example.com" }), null);
});

test("safeHttpUrl: 相対 URL は base があるときだけ解決する", () => {
  assert.equal(safeHttpUrl("pkg/a.zip"), null);
  assert.equal(safeHttpUrl("/a.zip"), null);
  assert.equal(safeHttpUrl("pkg/a.zip", "https://example.com/repo/index.json"), "https://example.com/repo/pkg/a.zip");
  assert.equal(safeHttpUrl("//cdn.example.com/a.zip", "https://example.com/index.json"), "https://cdn.example.com/a.zip");
  assert.equal(safeHttpUrl("javascript:alert(1)", "https://example.com/"), null);
  assert.equal(safeHttpUrl("https://other.example/a.zip", "https://example.com/"), "https://other.example/a.zip");
});

test("compareSemver: SemVer 2.0 の優先順位の例どおりに並ぶ", () => {
  const ordered = [
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0-rc.1",
    "1.0.0",
    "2.0.0",
    "2.1.0",
    "2.1.1",
    "10.0.0",
  ];
  for (let i = 0; i < ordered.length - 1; i++) {
    assert.equal(compareSemver(ordered[i], ordered[i + 1]), -1, `${ordered[i]} < ${ordered[i + 1]}`);
    assert.equal(compareSemver(ordered[i + 1], ordered[i]), 1, `${ordered[i + 1]} > ${ordered[i]}`);
  }
  const shuffled = [...ordered].reverse();
  shuffled.sort(compareSemver);
  assert.deepEqual(shuffled, ordered);
});

test("compareSemver: ビルドメタデータを無視し、大きな数値も比較できる", () => {
  assert.equal(compareSemver("1.0.0+build.1", "1.0.0+build.2"), 0);
  assert.equal(compareSemver("1.0.0-alpha+001", "1.0.0-alpha"), 0);
  assert.equal(compareSemver("99999999999999999999.0.0", "99999999999999999998.0.0"), 1);
  assert.equal(compareSemver("1.0.0-2", "1.0.0-10"), -1);
  assert.equal(compareSemver("1.0.0-1", "1.0.0-a"), -1);
});

test("compareSemver: 不正なバージョンは有効なものより下で文字列順に並ぶ", () => {
  assert.equal(compareSemver("1.0", "0.0.1"), -1);
  assert.equal(compareSemver("0.0.1", "latest"), 1);
  assert.equal(compareSemver("01.0.0", "0.0.1"), -1);
  assert.equal(compareSemver("abc", "abd"), -1);
  assert.equal(compareSemver("same", "same"), 0);
  const list = ["1.0.0", "zzz", "2.0.0-beta", "aaa", "1.0.0-rc.1"];
  list.sort((a, b) => compareSemver(b, a));
  assert.deepEqual(list, ["2.0.0-beta", "1.0.0", "1.0.0-rc.1", "zzz", "aaa"]);
});

test("isPrerelease を判定する", () => {
  assert.equal(isPrerelease("1.0.0-beta.1"), true);
  assert.equal(isPrerelease("1.0.0"), false);
  assert.equal(isPrerelease("1.0.0+build"), false);
  assert.equal(isPrerelease("bogus-1"), false);
});

function sampleListing() {
  return JSON.parse(`{
    "name": "<b>Sample</b>",
    "author": "Someone",
    "url": "https://example.com/index.json",
    "id": "com.example",
    "packages": {
      "com.example.good": {
        "versions": {
          "1.0.0": { "name": "com.example.good", "version": "1.0.0", "displayName": "Good Old", "url": "https://example.com/good-1.0.0.zip" },
          "1.2.0-beta.1": { "name": "com.example.good", "version": "1.2.0-beta.1", "displayName": "Good Beta" },
          "1.1.0": { "name": "com.example.good", "version": "1.1.1", "displayName": "Good Package", "description": "A <script>nice</script> tool" },
          "broken": "not an object"
        }
      },
      "com.example.pre": {
        "versions": {
          "0.1.0-alpha": { "displayName": "Only Prerelease" },
          "0.2.0-alpha": { "displayName": "Only Prerelease 2", "description": "Searchable TEXT" }
        }
      },
      "__proto__": { "versions": { "1.0.0": { "displayName": "Proto" } } },
      "com.example.noversions": {},
      "com.example.badversions": { "versions": [] },
      "com.example.null": null,
      "com.example.empty": { "versions": { "1.0.0": null } }
    }
  }`);
}

test("validateListing: 壊れたパッケージやバージョンをスキップして数える", () => {
  const listing = validateListing(sampleListing());
  assert.equal(listing.name, "<b>Sample</b>");
  assert.equal(listing.author, "Someone");
  assert.equal(listing.url, "https://example.com/index.json");
  assert.equal(listing.id, "com.example");
  assert.deepEqual(
    listing.packages.map((p) => p.id),
    ["com.example.good", "com.example.pre", "__proto__"],
  );
  assert.equal(listing.skippedPackages, 4);
  assert.equal(listing.skippedVersions, 2);

  const good = listing.packageMap.get("com.example.good");
  assert.deepEqual(good.versions.map((v) => v.version), ["1.2.0-beta.1", "1.1.0", "1.0.0"]);
  // 最新版は安定版の最新を使う
  assert.equal(good.latest.version, "1.1.0");
  assert.equal(good.displayName, "Good Package");
  assert.equal(good.description, "A <script>nice</script> tool");
  assert.equal(good.versions.find((v) => v.version === "1.1.0").versionMismatch, true);
  assert.equal(good.versions.find((v) => v.version === "1.0.0").versionMismatch, false);
  // url の欠落はエラーにしない
  assert.equal(good.versions.find((v) => v.version === "1.1.0").manifest.url, undefined);

  const pre = listing.packageMap.get("com.example.pre");
  assert.equal(pre.latest.version, "0.2.0-alpha");
  assert.equal(pre.hasStable, false);

  const proto = listing.packageMap.get("__proto__");
  assert.equal(proto.displayName, "Proto");
  assert.equal(Object.prototype.versions, undefined);
});

test("validateListing: ルートや packages が不正ならエラーにする", () => {
  expectVpmError(() => validateListing(null), "schema");
  expectVpmError(() => validateListing([]), "schema");
  expectVpmError(() => validateListing("text"), "schema");
  expectVpmError(() => validateListing({}), "schema");
  expectVpmError(() => validateListing({ packages: [] }), "schema");
  const empty = validateListing({ packages: {}, name: 123, author: { name: "Obj" } });
  assert.equal(empty.packages.length, 0);
  assert.equal(empty.name, "");
  assert.equal(empty.author, "Obj");
});

test("visibleVersions: プレリリースの表示を切り替える", () => {
  const listing = validateListing(sampleListing());
  const good = listing.packageMap.get("com.example.good");
  assert.deepEqual(visibleVersions(good, false).map((v) => v.version), ["1.1.0", "1.0.0"]);
  assert.deepEqual(visibleVersions(good, true).map((v) => v.version), ["1.2.0-beta.1", "1.1.0", "1.0.0"]);
  // プレリリースしかない場合は常に表示する
  const pre = listing.packageMap.get("com.example.pre");
  assert.equal(visibleVersions(pre, false).length, 2);
});

test("SemVer として不正なバージョンは安定版として扱わない", () => {
  const listing = validateListing({
    packages: {
      "com.example.mixed": {
        versions: {
          legacy: { displayName: "Legacy" },
          "1.0.0-beta": { displayName: "Beta" },
        },
      },
      "com.example.invalid-only": {
        versions: { legacy: { displayName: "Only Legacy" }, "v2": { displayName: "V2" } },
      },
      "com.example.stable": {
        versions: { legacy: {}, "1.0.0": { displayName: "Stable" }, "2.0.0-rc.1": {} },
      },
    },
  });

  const mixed = listing.packageMap.get("com.example.mixed");
  assert.deepEqual(mixed.versions.map((v) => v.version), ["1.0.0-beta", "legacy"]);
  assert.equal(mixed.hasStable, false);
  assert.equal(mixed.latest.version, "1.0.0-beta");
  assert.equal(mixed.displayName, "Beta");
  assert.equal(mixed.versions[1].validSemver, false);
  assert.equal(mixed.versions[1].stable, false);
  // 正しい安定版がないため、プレリリースを OFF にしても表示する
  assert.deepEqual(visibleVersions(mixed, false).map((v) => v.version), ["1.0.0-beta", "legacy"]);

  const invalidOnly = listing.packageMap.get("com.example.invalid-only");
  assert.equal(invalidOnly.hasStable, false);
  assert.equal(invalidOnly.latest.version, "v2");

  const stable = listing.packageMap.get("com.example.stable");
  assert.equal(stable.hasStable, true);
  assert.equal(stable.latest.version, "1.0.0");
  // 不正なバージョンは末尾に残し、プレリリースだけを隠す
  assert.deepEqual(visibleVersions(stable, false).map((v) => v.version), ["1.0.0", "legacy"]);
  assert.deepEqual(visibleVersions(stable, true).map((v) => v.version), ["2.0.0-rc.1", "1.0.0", "legacy"]);
});

test("filterPackages: ID・表示名・説明で大文字小文字を区別せず絞り込む", () => {
  const { packages } = validateListing(sampleListing());
  assert.deepEqual(filterPackages(packages, "").map((p) => p.id), packages.map((p) => p.id));
  assert.deepEqual(filterPackages(packages, "  ").length, 3);
  assert.deepEqual(filterPackages(packages, "EXAMPLE.GOOD").map((p) => p.id), ["com.example.good"]);
  assert.deepEqual(filterPackages(packages, "good package").map((p) => p.id), ["com.example.good"]);
  assert.deepEqual(filterPackages(packages, "searchable text").map((p) => p.id), ["com.example.pre"]);
  assert.deepEqual(filterPackages(packages, "proto").map((p) => p.id), ["__proto__"]);
  assert.deepEqual(filterPackages(packages, "nothing-matches"), []);
});

// バージョン文字列の一覧から、1 つのパッケージを持つリスティングを検証して返す
function packageOf(...versions) {
  const raw = {};
  for (const version of versions) raw[version] = { displayName: version };
  return validateListing({ packages: { "com.example.pkg": { versions: raw } } }).packageMap.get("com.example.pkg");
}

const names = (list) => list.map((v) => v.version);

function assertSplit(pkg, showPrerelease, top, past) {
  const result = splitVersions(pkg, showPrerelease);
  assert.deepEqual(names(result.top), top);
  assert.deepEqual(names(result.past), past);
  // 重複も欠落もなく、表示対象をすべて含む
  assert.equal(result.top.length + result.past.length, visibleVersions(pkg, showPrerelease).length);
}

test("splitVersions: 安定版より新しいプレリリースは最新安定版と並べて先頭に出す", () => {
  const pkg = packageOf("1.9.0", "2.0.0-beta.1", "1.10.2-rc.1", "1.10.3", "2.0.0-beta.2", "1.10.2");
  assertSplit(pkg, true, ["2.0.0-beta.2", "1.10.3"], ["2.0.0-beta.1", "1.10.2", "1.10.2-rc.1", "1.9.0"]);
  // top の安定版は pkg.latest そのもの
  assert.equal(splitVersions(pkg, true).top[1], pkg.latest);
  // プレリリースを隠すと、最新安定版だけが先頭に出る
  assertSplit(pkg, false, ["1.10.3"], ["1.10.2", "1.9.0"]);
});

test("splitVersions: 安定版より新しいプレリリースがなければ最新安定版だけを先頭に出す", () => {
  const pkg = packageOf("1.10.3-rc.1", "1.10.3");
  assertSplit(pkg, true, ["1.10.3"], ["1.10.3-rc.1"]);
  assertSplit(pkg, false, ["1.10.3"], []);
});

test("splitVersions: 最新安定版と優先順位が同じバージョンはプレリリース扱いしない", () => {
  const pkg = packageOf("1.0.0+b", "1.0.0");
  assert.equal(pkg.latest.version, "1.0.0");
  assertSplit(pkg, true, ["1.0.0"], ["1.0.0+b"]);
  assertSplit(pkg, false, ["1.0.0"], ["1.0.0+b"]);
});

test("splitVersions: 安定版があるとき、不正なバージョンは past に入る", () => {
  const pkg = packageOf("legacy", "1.0.0", "0.9.0", "2.0.0-rc.1");
  assertSplit(pkg, false, ["1.0.0"], ["0.9.0", "legacy"]);
  assertSplit(pkg, true, ["2.0.0-rc.1", "1.0.0"], ["0.9.0", "legacy"]);
});

test("splitVersions: 安定版がなければ最新のプレリリースを先頭に出す", () => {
  const pkg = packageOf("0.1.0-alpha", "0.2.0-alpha", "0.2.0-alpha.2");
  for (const show of [true, false]) {
    assertSplit(pkg, show, ["0.2.0-alpha.2"], ["0.2.0-alpha", "0.1.0-alpha"]);
  }
});

test("splitVersions: 不正なバージョンしかなければ並び順の先頭を出し、pkg.latest と一致する", () => {
  const pkg = packageOf("legacy", "beta", "v2");
  for (const show of [true, false]) {
    // 不正なバージョン同士は文字列の降順で並ぶ
    assertSplit(pkg, show, ["v2"], ["legacy", "beta"]);
    assert.equal(splitVersions(pkg, show).top[0], pkg.latest);
  }
});

test("splitVersions: 安定版がなくプレリリースと不正なバージョンが混在する場合", () => {
  const pkg = packageOf("legacy", "1.0.0-beta", "0.9.0-alpha");
  for (const show of [true, false]) {
    assertSplit(pkg, show, ["1.0.0-beta"], ["0.9.0-alpha", "legacy"]);
  }
  assert.deepEqual(groupPastVersions(splitVersions(pkg, false).past).others.map((v) => v.version), ["legacy"]);
});

test("splitVersions: バージョンが 1 件だけなら past は空", () => {
  for (const version of ["1.0.0", "1.0.0-beta", "legacy"]) {
    const pkg = packageOf(version);
    for (const show of [true, false]) assertSplit(pkg, show, [version], []);
  }
});

test("splitVersions: 表示するバージョンがなければ両方とも空", () => {
  const pkg = { versions: [], hasStable: false, latest: undefined };
  assert.deepEqual(splitVersions(pkg, true), { top: [], past: [] });
  assert.deepEqual(splitVersions(pkg, false), { top: [], past: [] });
});

test("groupPastVersions: メジャー・マイナーを数値の降順でまとめ、ラベルと件数を付ける", () => {
  const pkg = packageOf("1.9.0", "2.0.0-beta.1", "1.10.2-rc.1", "1.10.2", "10.0.0", "9.1.0", "1.9.1");
  const { majors, others } = groupPastVersions(pkg.versions);
  assert.deepEqual(
    majors.map((m) => [m.major, m.label, m.count]),
    [
      [10n, "10.x.x", 1],
      [9n, "9.x.x", 1],
      [2n, "2.x.x", 1],
      [1n, "1.x.x", 4],
    ],
  );
  const one = majors[3];
  assert.deepEqual(
    one.minors.map((m) => [m.minor, m.label, m.count, names(m.versions)]),
    [
      [10n, "1.10.x", 2, ["1.10.2", "1.10.2-rc.1"]],
      [9n, "1.9.x", 2, ["1.9.1", "1.9.0"]],
    ],
  );
  assert.deepEqual(names(majors[2].minors[0].versions), ["2.0.0-beta.1"]);
  assert.equal(majors[2].minors[0].label, "2.0.x");
  assert.deepEqual(others, []);
});

test("groupPastVersions: 不正なバージョンは others に新しい順で入る", () => {
  const pkg = packageOf("legacy", "1.0.0", "aaa", "01.0.0", "zzz");
  const { majors, others } = groupPastVersions(pkg.versions);
  assert.deepEqual(majors.map((m) => m.label), ["1.x.x"]);
  assert.deepEqual(names(others), ["zzz", "legacy", "aaa", "01.0.0"]);
});

test("groupPastVersions: 大きなメジャー番号も BigInt で正しく分類・ソートする", () => {
  const pkg = packageOf("99999999999999999999.0.0", "99999999999999999998.5.0", "99999999999999999999.18446744073709551616.1");
  const { majors } = groupPastVersions(pkg.versions);
  assert.deepEqual(majors.map((m) => m.label), ["99999999999999999999.x.x", "99999999999999999998.x.x"]);
  assert.equal(majors[0].major, 99999999999999999999n);
  assert.equal(majors[0].count, 2);
  assert.deepEqual(majors[0].minors.map((m) => m.label), [
    "99999999999999999999.18446744073709551616.x",
    "99999999999999999999.0.x",
  ]);
});

test("groupPastVersions: 入力の順序に依存しない", () => {
  const pkg = packageOf("1.9.0", "2.0.0-beta.1", "1.10.2-rc.1", "1.10.2", "legacy", "1.10.2+b", "zzz", "1.9.1");
  const expected = groupPastVersions(pkg.versions);
  assert.deepEqual(groupPastVersions([...pkg.versions].reverse()), expected);
  const shuffled = [pkg.versions[3], pkg.versions[7], pkg.versions[0], pkg.versions[5], pkg.versions[1], pkg.versions[6], pkg.versions[2], pkg.versions[4]];
  assert.deepEqual(groupPastVersions(shuffled), expected);
  // 優先順位が同じものは文字列の昇順
  assert.deepEqual(names(expected.majors[1].minors[0].versions), ["1.10.2", "1.10.2+b", "1.10.2-rc.1"]);
  // 入力の配列は書き換えない
  const input = [...pkg.versions].reverse();
  const copy = input.slice();
  groupPastVersions(input);
  assert.deepEqual(input, copy);
});

test("groupPastVersions: 空の入力では空の結果を返す", () => {
  assert.deepEqual(groupPastVersions([]), { majors: [], others: [] });
});

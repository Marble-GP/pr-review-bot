import test from "node:test";
import assert from "node:assert/strict";

import {
  buildChunks, splitFileDiff, splitHunks, splitDiff, filterDiff, isExcluded, globToRegExp,
  DEFAULT_EXCLUDE_PATHS,
} from "../lib/diff.mjs";

// --- 差分の生成ヘルパ ---------------------------------------------------------
function header(path) {
  return `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n`;
}
function hunk(start, lines, tag = "x") {
  const body = Array.from({ length: lines }, (_, i) => `+${tag} line ${start + i} ${"y".repeat(20)}\n`).join("");
  return `@@ -${start},0 +${start},${lines} @@\n${body}`;
}
function fileDiff(path, hunkSizes) {
  let start = 1;
  return header(path) + hunkSizes.map((n) => { const h = hunk(start, n, path); start += n + 10; return h; }).join("");
}

// 決定的な疑似乱数（再現性のため）
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

// --- glob ---------------------------------------------------------------------
test("'**/' matches zero or more directories", () => {
  const re = globToRegExp("**/third_party/**");
  assert.ok(re.test("third_party/CDT/include/CDT.h"));
  assert.ok(re.test("libs/third_party/x.h"));
  assert.ok(!re.test("src/third_party_wrapper.cpp"));
  assert.ok(!re.test("mythird_party/x.h"));
  // 既存パターンの挙動は変わらない
  assert.ok(globToRegExp("vendor/**").test("vendor/a/b.js"));
  assert.ok(!globToRegExp("vendor/**").test("src/vendor/a.js"));
  assert.ok(globToRegExp("src/**").test("src/a/b.js"));
});

test("default excludes drop vendored code but keep project sources", () => {
  for (const p of ["third_party/CDT/include/CDT.h", "third_party/CDT/LICENSE", "deps/vendor/lib.c",
    "web/node_modules/x/index.js", "package-lock.json", "app/bundle.min.js"]) {
    assert.ok(isExcluded(p, DEFAULT_EXCLUDE_PATHS), `${p} should be excluded`);
  }
  for (const p of ["FemEngine.cpp", "tests/fem_regression_test.cpp", "src/vendor.cpp", "third_party.md"]) {
    assert.ok(!isExcluded(p, DEFAULT_EXCLUDE_PATHS), `${p} should be kept`);
  }
});

// --- splitHunks / splitFileDiff ----------------------------------------------
test("splitHunks separates the file header from hunks", () => {
  const d = fileDiff("a.cpp", [3, 4]);
  const { header: h, hunks } = splitHunks(d);
  assert.equal(h, header("a.cpp"));
  assert.equal(hunks.length, 2);
  assert.ok(hunks.every((x) => x.startsWith("@@ ")));
  assert.equal(h + hunks.join(""), d);
});

test("splitHunks keeps binary/rename-only diffs as header", () => {
  const d = "diff --git a/img.png b/img.png\nBinary files differ\n";
  assert.deepEqual(splitHunks(d), { header: d, hunks: [] });
});

test("a file within the limit is a single piece", () => {
  const d = fileDiff("a.cpp", [3]);
  const pieces = splitFileDiff({ path: "a.cpp", text: d }, 10000);
  assert.deepEqual(pieces, [{ path: "a.cpp", text: d, part: 1, parts: 1, cut: false }]);
});

test("a large file is split at hunk boundaries, each piece with the header", () => {
  const d = fileDiff("big.cpp", [20, 20, 20, 20, 20]);
  const max = 2000;
  assert.ok(d.length > max);
  const pieces = splitFileDiff({ path: "big.cpp", text: d }, max);
  assert.ok(pieces.length > 1);
  for (const p of pieces) {
    assert.ok(p.text.length <= max, `piece ${p.part} is ${p.text.length} > ${max}`);
    assert.ok(p.text.startsWith(header("big.cpp")));
    assert.equal(p.parts, pieces.length);
    assert.equal(p.cut, false);
  }
  // ヘッダを除いて連結すると元のハンク列に戻る（欠落・重複なし）
  const { header: h, hunks } = splitHunks(d);
  assert.equal(pieces.map((p) => p.text.slice(h.length)).join(""), hunks.join(""));
});

test("a single hunk larger than the limit is cut on a line boundary and marked", () => {
  const d = fileDiff("huge.cpp", [400]);
  const max = 3000;
  const pieces = splitFileDiff({ path: "huge.cpp", text: d }, max);
  assert.equal(pieces.length, 1);
  assert.ok(pieces[0].cut);
  assert.ok(pieces[0].text.length <= max);
  assert.match(pieces[0].text, /切り捨てました/);
  // 切り捨て位置は行頭（行の途中で切れていない）
  const beforeMarker = pieces[0].text.split("\n... (")[0];
  assert.ok(beforeMarker.split("\n").slice(1).every((l) => l === "" || /^[@+\-\\ di]/.test(l)));
});

// --- buildChunks -------------------------------------------------------------
test("small diff stays one chunk with nothing skipped", () => {
  const d = fileDiff("a.js", [2]) + fileDiff("b.js", [2]);
  const r = buildChunks(d, { maxChars: 100000, maxChunks: 5 });
  assert.equal(r.chunks.length, 1);
  assert.equal(r.totalChunks, 1);
  assert.equal(r.chunks[0].text, d);
  assert.deepEqual(r.skippedFiles, []);
  assert.deepEqual(r.partialFiles, []);
  assert.deepEqual(r.files, ["a.js", "b.js"]);
});

test("files are packed in order and never exceed the limit", () => {
  const files = ["a", "b", "c", "d", "e"].map((n) => fileDiff(`${n}.cpp`, [15]));
  const d = files.join("");
  const max = Math.ceil(files[0].length * 2.5);
  const r = buildChunks(d, { maxChars: max, maxChunks: 10 });
  assert.equal(r.chunks.length, 3); // 2 + 2 + 1
  assert.deepEqual(r.chunks.map((c) => c.entries.map((e) => e.path)), [["a.cpp", "b.cpp"], ["c.cpp", "d.cpp"], ["e.cpp"]]);
  assert.equal(r.chunks.map((c) => c.text).join(""), d);
});

test("chunks beyond maxChunks are reported as skipped, split files as partial", () => {
  const d = fileDiff("a.cpp", [15]) + fileDiff("big.cpp", [15, 15, 15, 15]) + fileDiff("z.cpp", [15]);
  const one = fileDiff("a.cpp", [15]).length;
  const r = buildChunks(d, { maxChars: Math.ceil(one * 1.6), maxChunks: 2 });
  assert.ok(r.totalChunks > 2);
  assert.equal(r.chunks.length, 2);
  assert.deepEqual(r.skippedFiles, ["z.cpp"]);
  assert.deepEqual(r.partialFiles, ["big.cpp"]);
});

test("a cut hunk makes the file partial even when all pieces are reviewed", () => {
  const d = fileDiff("huge.cpp", [400]);
  const r = buildChunks(d, { maxChars: 3000, maxChunks: 5 });
  assert.equal(r.chunks.length, 1);
  assert.deepEqual(r.partialFiles, ["huge.cpp"]);
  assert.deepEqual(r.skippedFiles, []);
});

test("property: random diffs keep every invariant", () => {
  const rand = rng(12345);
  for (let iter = 0; iter < 300; iter++) {
    const nFiles = 1 + Math.floor(rand() * 8);
    const fileTexts = [];
    for (let f = 0; f < nFiles; f++) {
      const nh = 1 + Math.floor(rand() * 6);
      fileTexts.push(fileDiff(`dir${f % 3}/f${f}.cpp`, Array.from({ length: nh }, () => 1 + Math.floor(rand() * 60))));
    }
    const d = fileTexts.join("");
    const maxChars = 1000 + Math.floor(rand() * 8000);
    const maxChunks = 1 + Math.floor(rand() * 6);
    const r = buildChunks(d, { maxChars, maxChunks });
    const ctx = `iter=${iter} maxChars=${maxChars} maxChunks=${maxChunks}`;

    assert.ok(r.chunks.length >= 1 && r.chunks.length <= maxChunks, ctx);
    assert.equal(r.chunks.length, Math.min(r.totalChunks, maxChunks), ctx);
    for (const c of r.chunks) assert.ok(c.text.length <= maxChars, `${ctx} chunk ${c.text.length}`);

    // 各ファイルは「レビュー済み」「一部」「未レビュー」のいずれか 1 つに分類される
    const paths = splitDiff(d).map((f) => f.path);
    const seen = new Set(r.chunks.flatMap((c) => c.entries.map((e) => e.path)));
    for (const p of paths) {
      const states = [seen.has(p) && !r.partialFiles.includes(p), r.partialFiles.includes(p), r.skippedFiles.includes(p)];
      assert.equal(states.filter(Boolean).length, 1, `${ctx} ${p} ${states}`);
    }
    // 何も切り捨てず全塊をレビューできる場合は、元の差分を（ヘッダの重複を除き）完全に含む
    const anyCut = r.chunks.some((c) => c.entries.some((e) => e.cut));
    if (!anyCut && r.totalChunks <= maxChunks) {
      assert.deepEqual(r.skippedFiles, [], ctx);
      assert.deepEqual(r.partialFiles, [], ctx);
      // 各ファイルの断片からハンク列を復元すると元と一致する
      const joined = r.chunks.map((c) => c.text).join("");
      for (const f of splitDiff(d)) {
        const { header: h, hunks } = splitHunks(f.text);
        const got = splitDiff(joined).filter((x) => x.path === f.path).map((x) => x.text.slice(h.length)).join("");
        assert.equal(got, hunks.join(""), `${ctx} ${f.path}`);
      }
    }
  }
});

test("PR #9-like shape: vendored files excluded, remainder split within maxChunks", () => {
  const d = [
    fileDiff("CMakeLists.txt", [5]),
    fileDiff("FemEngine.cpp", Array(30).fill(100)),
    fileDiff("third_party/CDT/include/Triangulation.hpp", Array(30).fill(100)),
    fileDiff("FemMesh.cpp", Array(12).fill(100)),
    fileDiff("tests/fem_regression_test.cpp", Array(5).fill(100)),
  ].join("");
  const filtered = filterDiff(d, DEFAULT_EXCLUDE_PATHS);
  assert.equal(filtered.excluded, 1);
  const r = buildChunks(filtered.text, { maxChars: 120000, maxChunks: 5 });
  assert.deepEqual(r.skippedFiles, []);
  assert.deepEqual(r.partialFiles, []);
  assert.ok(r.chunks.length >= 2);
  assert.ok(r.files.includes("tests/fem_regression_test.cpp"));
});

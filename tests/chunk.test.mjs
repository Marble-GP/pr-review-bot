import test from "node:test";
import assert from "node:assert/strict";

import {
  buildChunks, splitFileDiff, splitHunk, splitHunks, splitDiff, filterDiff, isExcluded, globToRegExp,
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

// ハンクヘッダの行数表記と、本文の行数が一致しているか検証する
function checkHunkHeaders(text) {
  const hunks = text.split(/^(?=@@ )/m).filter((h) => h.startsWith("@@ "));
  const starts = [];
  for (const h of hunks) {
    const [head, ...body] = h.split("\n");
    const m = head.match(/^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/);
    assert.ok(m, `bad header ${head}`);
    const lines = body.filter((l) => l !== "");
    const oldN = lines.filter((l) => l[0] === " " || l[0] === "-").length;
    const newN = lines.filter((l) => l[0] === " " || l[0] === "+").length;
    assert.equal(Number(m[2]), oldN, `old count in ${head}`);
    assert.equal(Number(m[4]), newN, `new count in ${head}`);
    starts.push({ newStart: Number(m[3]), newN, oldStart: Number(m[1]), oldN });
  }
  return starts;
}

test("a single hunk larger than the limit is split into sub-hunks without losing lines", () => {
  // 新規ファイルは 1 ハンクになる（PR #11 のレビュー指摘 #1 の再現）
  const body = Array.from({ length: 400 }, (_, i) => `+new line ${i + 1} ${"q".repeat(30)}\n`).join("");
  const d = `diff --git a/new.cpp b/new.cpp\nnew file mode 100644\nindex 0000000..2222222\n--- /dev/null\n+++ b/new.cpp\n@@ -0,0 +1,400 @@\n${body}`;
  const max = 3000;
  const pieces = splitFileDiff({ path: "new.cpp", text: d }, max);
  assert.ok(pieces.length > 1);
  for (const p of pieces) {
    assert.ok(p.text.length <= max, `piece ${p.part} is ${p.text.length}`);
    assert.equal(p.cut, false);
    assert.ok(p.text.startsWith("diff --git a/new.cpp b/new.cpp\n"));
  }
  // 全行が欠けず重複せず、順番どおりに含まれる
  const got = pieces.map((p) => p.text.split("\n").filter((l) => l.startsWith("+new line")).join("\n")).join("\n");
  assert.equal(got, body.trimEnd());
  // 小ハンクのヘッダは連続した行番号を指す（新規ファイルなので旧側は -0,0）
  let expect = 1;
  for (const p of pieces) {
    for (const h of checkHunkHeaders(p.text)) {
      assert.equal(h.newStart, expect);
      assert.equal(h.oldStart, 0);
      expect += h.newN;
    }
  }
  assert.equal(expect, 401);
  const r = buildChunks(d, { maxChars: max, maxChunks: 50 });
  assert.deepEqual(r.partialFiles, []);
  assert.deepEqual(r.skippedFiles, []);
});

test("sub-hunks of a mixed hunk keep correct old/new line numbers", () => {
  const lines = [];
  for (let i = 0; i < 300; i++) lines.push(i % 3 === 0 ? ` ctx ${i}\n` : i % 3 === 1 ? `-old ${i}\n` : `+new ${i} ${"w".repeat(25)}\n`);
  const oldN = lines.filter((l) => l[0] !== "+").length;
  const newN = lines.filter((l) => l[0] !== "-").length;
  const h = `@@ -50,${oldN} +70,${newN} @@ void f()\n${lines.join("")}`;
  const subs = splitHunk(h, 1500);
  assert.ok(subs.length > 1);
  let o = 50, n = 70;
  for (const s of subs) {
    assert.ok(s.text.length <= 1500);
    assert.match(s.text, /^@@ -\d+,\d+ \+\d+,\d+ @@ void f\(\)\n/);
    const [hd] = checkHunkHeaders(s.text);
    assert.equal(hd.oldN === 0 ? hd.oldStart + 1 : hd.oldStart, o);
    assert.equal(hd.newN === 0 ? hd.newStart + 1 : hd.newStart, n);
    o += hd.oldN; n += hd.newN;
  }
  assert.equal(o, 50 + oldN);
  assert.equal(n, 70 + newN);
  assert.equal(subs.map((s) => s.text.replace(/^@@.*\n/, "")).join(""), lines.join(""));
});

test("only a single over-long line (e.g. minified) is cut and marked", () => {
  const d = `diff --git a/app.js b/app.js\n--- a/app.js\n+++ b/app.js\n@@ -1,1 +1,2 @@\n+${"m".repeat(9000)}\n+short\n`;
  const pieces = splitFileDiff({ path: "app.js", text: d }, 3000);
  assert.ok(pieces.every((p) => p.text.length <= 3000));
  assert.ok(pieces.some((p) => p.cut));
  assert.ok(pieces.some((p) => p.text.includes("この行は長すぎるため")));
  assert.ok(pieces.some((p) => p.text.includes("+short")));
  const r = buildChunks(d, { maxChars: 3000, maxChunks: 5 });
  assert.deepEqual(r.partialFiles, ["app.js"]);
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

test("a huge single-hunk file is partial only when maxChunks runs out", () => {
  const d = fileDiff("huge.cpp", [400]);
  const short = buildChunks(d, { maxChars: 3000, maxChunks: 5 });
  assert.ok(short.totalChunks > 5);
  assert.deepEqual(short.partialFiles, ["huge.cpp"]);
  const enough = buildChunks(d, { maxChars: 3000, maxChunks: 20 });
  assert.equal(enough.chunks.length, enough.totalChunks);
  assert.deepEqual(enough.partialFiles, []);
  assert.deepEqual(enough.skippedFiles, []);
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
      // 各ファイルの断片から本文の行（ハンクヘッダ以外）を復元すると元と一致する
      // （大きいハンクは小ハンクに分かれ、ヘッダが付け直されるため、ヘッダ行は比較しない）
      const joined = r.chunks.map((c) => c.text).join("");
      const bodyLines = (t) => t.split("\n").filter((l) => !l.startsWith("@@ "));
      for (const f of splitDiff(d)) {
        const { header: h, hunks } = splitHunks(f.text);
        const got = splitDiff(joined).filter((x) => x.path === f.path).map((x) => x.text.slice(h.length)).join("");
        assert.deepEqual(bodyLines(got), bodyLines(hunks.join("")), `${ctx} ${f.path}`);
        checkHunkHeaders(got);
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

// --- パスの解析（引用符付き・削除・名前の変更・バイナリ） ------------------------------
import { unquoteGitPath } from "../lib/diff.mjs";

test("unquoteGitPath decodes git's octal UTF-8 escapes and C escapes", () => {
  assert.equal(unquoteGitPath(String.raw`"\346\227\245\346\234\254\350\252\236.txt"`), "日本語.txt");
  assert.equal(unquoteGitPath(String.raw`"a\tb\"c\\d.txt"`), 'a\tb"c\\d.txt');
  assert.equal(unquoteGitPath("plain/path.txt"), "plain/path.txt");
});

test("splitDiff finds the right path for every kind of file diff", () => {
  const d = [
    String.raw`diff --git "a/third_party/\346\227\245.h" "b/third_party/\346\227\245.h"` + "\nindex 1..2 100644\n" +
      String.raw`--- "a/third_party/\346\227\245.h"` + "\n" + String.raw`+++ "b/third_party/\346\227\245.h"` + "\n@@ -1 +1 @@\n-a\n+b\n",
    "diff --git a/with space.txt b/with space.txt\nindex 1..2 100644\n--- a/with space.txt\n+++ b/with space.txt\n@@ -1 +1 @@\n-a\n+b\n",
    "diff --git a/gone.cpp b/gone.cpp\ndeleted file mode 100644\nindex 1..0\n--- a/gone.cpp\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n",
    "diff --git a/old name.cpp b/new name.cpp\nsimilarity index 100%\nrename from old name.cpp\nrename to new name.cpp\n",
    "diff --git a/img.png b/img.png\nnew file mode 100644\nindex 0..1\nBinary files /dev/null and b/img.png differ\n",
    "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n",
  ].join("");
  assert.deepEqual(splitDiff(d).map((f) => f.path),
    ["third_party/日.h", "with space.txt", "gone.cpp", "new name.cpp", "img.png", "run.sh"]);
  // 非 ASCII のパスにも除外パターンが効く
  assert.equal(filterDiff(d, ["**/third_party/**"]).excluded, 1);
});

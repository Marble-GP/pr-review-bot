import test from "node:test";
import assert from "node:assert/strict";
import { buildInstructions, buildReviewBody, MARKER } from "../lib/prompt.mjs";

const meta = { number: 42, title: "Fix bug", body: "fixes #1", author: { login: "alice" }, headRefName: "feat", baseRefName: "main", additions: 10, deletions: 2, changedFiles: 3 };

test("buildInstructions includes PR meta", () => {
  const out = buildInstructions({ language: "ja", meta, truncated: false, excludedFiles: 0 });
  assert.ok(out.includes("PR #42: Fix bug"));
  assert.ok(out.includes("alice"));
  assert.ok(out.includes("ファイルは編集しないでください"));
});

test("buildInstructions english", () => {
  const out = buildInstructions({ language: "en", meta, truncated: true, excludedFiles: 2 });
  assert.ok(out.includes("Do not edit any files"));
  assert.ok(out.includes("truncated") || out.includes("omitted") || out.includes("exceeded"));
  assert.ok(!out.includes("切り捨て"));
});

test("buildReviewBody includes marker and model", () => {
  const out = buildReviewBody({ model: "anthropic/claude", review: "LGTM", truncated: false, excludedFiles: 0 });
  assert.ok(out.startsWith(MARKER));
  assert.ok(out.includes("anthropic/claude"));
  assert.ok(out.includes("LGTM"));
});

// --- 分割レビュー -------------------------------------------------------------
import { MAX_BODY_CHARS } from "../lib/prompt.mjs";

const chunk = {
  index: 2, total: 3,
  entries: [{ path: "FemEngine.cpp", part: 2, parts: 2 }, { path: "FemMesh.cpp", part: 1, parts: 1 }],
  allFiles: ["CMakeLists.txt", "FemEngine.cpp", "FemMesh.cpp", "tests/a.cpp"],
};

test("single-chunk instructions are unchanged from the unsplit format", () => {
  const plain = buildInstructions({ language: "ja", meta, truncated: false, excludedFiles: 0 });
  const one = buildInstructions({ language: "ja", meta, truncated: false, excludedFiles: 0,
    chunk: { index: 1, total: 1, entries: [{ path: "a", part: 1, parts: 1 }], allFiles: ["a"] } });
  assert.equal(one, plain);
});

test("chunk instructions name the part, its files and all PR files (ja/en)", () => {
  const ja = buildInstructions({ language: "ja", meta, truncated: false, excludedFiles: 0, chunk });
  assert.match(ja, /3 回中 2 回目/);
  assert.match(ja, /- FemEngine\.cpp（2\/2 分割目）/);
  assert.match(ja, /- FemMesh\.cpp$/m);
  assert.match(ja, /- tests\/a\.cpp/);
  assert.match(ja, /他のパートは別にレビューします/);
  const en = buildInstructions({ language: "en", meta, truncated: false, excludedFiles: 0, chunk });
  assert.match(en, /part 2 of 3/);
  assert.match(en, /FemEngine\.cpp \(part 2\/2\)/);
  assert.ok(!/[ぁ-ん]/.test(en));
});

test("huge file lists in instructions are capped", () => {
  const allFiles = Array.from({ length: 500 }, (_, i) => `f${i}.c`);
  const out = buildInstructions({ language: "ja", meta, truncated: false, excludedFiles: 0, chunk: { ...chunk, allFiles } });
  assert.match(out, /\+300/);
  assert.ok(!out.includes("f499.c"));
});

test("single part body keeps the previous layout (no part headings)", () => {
  const viaParts = buildReviewBody({ model: "p/m", parts: [{ index: 1, total: 1, entries: [], review: "LGTM\n" }], excludedFiles: 0 });
  const viaReview = buildReviewBody({ model: "p/m", review: "LGTM", excludedFiles: 0 });
  assert.equal(viaParts, viaReview);
  assert.ok(!viaParts.includes("パート"));
});

test("multi-part body has per-part sections and lists unreviewed files", () => {
  const out = buildReviewBody({
    model: "p/m", language: "ja", excludedFiles: 2,
    parts: [
      { index: 1, total: 3, entries: [{ path: "a.cpp", part: 1, parts: 1 }], review: "指摘A" },
      { index: 2, total: 3, entries: [{ path: "b.cpp", part: 1, parts: 2 }], error: "タイムアウト" },
      { index: 3, total: 3, entries: [{ path: "b.cpp", part: 2, parts: 2 }], review: "指摘B" },
    ],
    skippedFiles: ["z.cpp"], partialFiles: ["big.cpp"],
  });
  assert.ok(out.startsWith(MARKER));
  assert.match(out, /### パート 1\/3[\s\S]*指摘A[\s\S]*### パート 2\/3[\s\S]*失敗しました: タイムアウト[\s\S]*### パート 3\/3[\s\S]*指摘B/);
  assert.match(out, /`b\.cpp（1\/2 分割目）`/);
  assert.match(out, /> パート 2 のレビューに失敗しました/);
  assert.match(out, /> 次のファイルはレビュー回数の上限（maxChunks）を超えたため、レビューしていません: `z\.cpp`/);
  assert.match(out, /> 次のファイルは一部だけをレビューしています: `big\.cpp`/);
  assert.match(out, /> これらのファイルに指摘がなくても、問題がないとは限りません。/);
  assert.match(out, /> 2 件のファイルはレビュー対象外/);
  assert.ok(!out.includes("一部のみを対象にレビューしています")); // 旧来の曖昧な注記は出さない
});

test("no caveat when everything was reviewed", () => {
  const out = buildReviewBody({ model: "p/m", excludedFiles: 0, parts: [
    { index: 1, total: 2, entries: [{ path: "a", part: 1, parts: 1 }], review: "ok" },
    { index: 2, total: 2, entries: [{ path: "b", part: 1, parts: 1 }], review: "ok" },
  ] });
  assert.ok(!out.includes("問題がないとは限りません"));
});

test("body always fits GitHub's comment limit and keeps the footer", () => {
  const big = "x".repeat(50000);
  const parts = Array.from({ length: 5 }, (_, i) => ({
    index: i + 1, total: 5, entries: [{ path: `f${i}.cpp`, part: 1, parts: 1 }], review: big,
  }));
  const skippedFiles = Array.from({ length: 400 }, (_, i) => `very/long/path/to/some/file_${i}.cpp`);
  const out = buildReviewBody({ model: "p/m", excludedFiles: 0, parts, skippedFiles });
  assert.ok(out.length <= 65536, `body length ${out.length}`);
  assert.ok(out.length <= MAX_BODY_CHARS + 100);
  assert.match(out, /AIによる自動生成/);
  for (let i = 1; i <= 5; i++) assert.match(out, new RegExp(`### パート ${i}/5`));
  assert.match(out, /省略しました/);
  assert.match(out, /\(\+350\)/);
  const single = buildReviewBody({ model: "p/m", excludedFiles: 0, review: "y".repeat(200000) });
  assert.ok(single.length <= 65536);
});

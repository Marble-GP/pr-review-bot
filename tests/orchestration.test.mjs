import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CrosscheckBoard, formatQuestions, parseCrosscheck } from "../lib/crosscheck.mjs";
import { encodeRepoPath, fetchHeadFiles, isDeletedFile, isSafeHeadPath } from "../lib/headfiles.mjs";
import {
  buildInstructions, buildIntegrationInstructions, buildPartsDigest, buildReviewBody, MAX_BODY_CHARS,
} from "../lib/prompt.mjs";

const meta = { number: 9, title: "Big", body: "", author: { login: "dev" }, headRefName: "f", baseRefName: "main", additions: 1, deletions: 0, changedFiles: 3 };

// --- 共有ボード -----------------------------------------------------------------
test("parseCrosscheck extracts asks/answers and strips the block from the review", () => {
  const out = [
    "## 指摘", "- High: a.cpp:10 null 参照", "",
    "```prbot-crosscheck",
    "- ask: FemMesh.cpp | buildMesh() が null を返すか確認したい",
    "* answer: q2 | 返さない（FemMesh.cpp:120）",
    "- ask: missing separator line",
    "- something else",
    "```",
    "",
  ].join("\n");
  const r = parseCrosscheck(out);
  assert.equal(r.review, "## 指摘\n- High: a.cpp:10 null 参照");
  assert.deepEqual(r.asks, [{ target: "FemMesh.cpp", text: "buildMesh() が null を返すか確認したい" }]);
  assert.deepEqual(r.answers, [{ id: "Q2", text: "返さない（FemMesh.cpp:120）" }]);
});

test("parseCrosscheck leaves output without a block untouched and caps long fields", () => {
  assert.deepEqual(parseCrosscheck("LGTM\n"), { review: "LGTM", asks: [], answers: [] });
  const long = parseCrosscheck("```prbot-crosscheck\n- ask: " + "t".repeat(999) + " | " + "x".repeat(5000) + "\n```");
  assert.equal(long.asks[0].target.length, 200);
  assert.equal(long.asks[0].text.length, 500);
  // 普通のコードブロックは残す
  assert.match(parseCrosscheck("```js\nfoo()\n```").review, /foo\(\)/);
});

test("board assigns IDs, routes open questions and records answers from other parts only", () => {
  const b = new CrosscheckBoard();
  b.record(1, { asks: [{ target: "b.cpp", text: "q-a" }, { target: "c.cpp", text: "q-b" }] });
  assert.deepEqual(b.all().map((q) => q.id), ["Q1", "Q2"]);
  assert.deepEqual(b.openFor(2).map((q) => q.id), ["Q1", "Q2"]);
  assert.deepEqual(b.openFor(1), []); // 自分の質問は自分に戻さない
  b.record(2, { answers: [{ id: "Q1", text: "ok" }, { id: "Q99", text: "unknown id" }], asks: [{ target: "a.cpp", text: "q-c" }] });
  b.record(1, { answers: [{ id: "Q2", text: "self answer ignored" }] });
  assert.deepEqual(b.all()[0].answers, [{ part: 2, text: "ok" }]);
  assert.deepEqual(b.all()[1].answers, []);
  assert.deepEqual(b.openFor(3).map((q) => q.id), ["Q2", "Q3"]);
  const text = formatQuestions(b.all(), "ja");
  assert.match(text, /- Q1 \(パート 1 から\) \[b\.cpp\] q-a\n {2}- 回答 パート 2: ok/);
});

test("board caps the number of questions", () => {
  const b = new CrosscheckBoard();
  b.record(1, { asks: Array.from({ length: 40 }, (_, i) => ({ target: "x", text: `q${i}` })) });
  assert.equal(b.all().length, 30);
  assert.equal(b.dropped, 10);
});

// --- PR 適用後のファイル ----------------------------------------------------------
test("isSafeHeadPath rejects traversal, absolute paths and agent config files", () => {
  for (const ok of ["FemMesh.cpp", "src/a/b.ts", "docs/README.md", "tests/.gitkeep", "web/agents.mdx"]) {
    assert.ok(isSafeHeadPath(ok), ok);
  }
  for (const bad of ["../x", "a/../../x", "/etc/passwd", "C:/x", "\\\\srv\\x", "a//b", "./a",
    ".opencode/agents/prbot-review.md", "sub/.opencode/x.md", "AGENTS.md", "pkg/AGENTS.md", "CLAUDE.md",
    "opencode.json", "opencode.jsonc", ".github/workflows/x.yml", ".prbot/review.mjs", ".git/config",
    "conf/.env", ".env.local", "certs/key.pem", "id.key", "a\nb", ""]) {
    assert.ok(!isSafeHeadPath(bad), JSON.stringify(bad));
  }
});

test("encodeRepoPath leaves no shell-special characters", () => {
  const enc = encodeRepoPath("dir with space/a&b|c^d%e!f'(g)*h\"i<j>k.cpp");
  assert.equal(enc.split("/").length, 2);
  assert.ok(!/[ &|^!'()*"<>]/.test(enc), enc);
  assert.equal(decodeURIComponent(enc.split("/")[1]), "a&b|c^d%e!f'(g)*h\"i<j>k.cpp");
});

test("isDeletedFile detects deletions", () => {
  assert.ok(isDeletedFile("diff --git a/x b/x\ndeleted file mode 100644\n--- a/x\n+++ /dev/null\n"));
  assert.ok(!isDeletedFile("diff --git a/x b/x\n--- a/x\n+++ b/x\n"));
});

test("fetchHeadFiles writes allowed files only and never calls gh for rejected paths", () => {
  const dest = mkdtempSync(join(tmpdir(), "prbot-head-"));
  const calls = [];
  const contents = {
    "src/a.cpp": "int a;\n",
    "big.bin": "x\0y",
    "huge.txt": "z".repeat(1_000_001),
  };
  const fakeSh = (cmd, args) => {
    calls.push(args.join(" "));
    const m = args[3].match(/contents\/(.+)\?ref=([0-9a-f]+)$/);
    const path = decodeURIComponent(m[1]);
    if (path === "fail.cpp") return { status: 1, stdout: "", stderr: "404" };
    return { status: 0, stdout: contents[path] ?? `// ${path}\n`, stderr: "" };
  };
  const files = [
    { path: "src/a.cpp", text: "diff --git a/src/a.cpp b/src/a.cpp\n" },
    { path: "gone.cpp", text: "diff --git a/gone.cpp b/gone.cpp\ndeleted file mode 100644\n" },
    { path: "AGENTS.md", text: "diff --git a/AGENTS.md b/AGENTS.md\n" },
    { path: "../escape.cpp", text: "" },
    { path: "fail.cpp", text: "" },
    { path: "big.bin", text: "" },
    { path: "huge.txt", text: "" },
  ];
  try {
    const r = fetchHeadFiles({ repo: "o/r", sha: "abc1234", files, destDir: dest, env: {}, sh: fakeSh });
    assert.deepEqual(r.fetched, ["src/a.cpp"]);
    assert.deepEqual(Object.fromEntries(r.skipped.map((s) => [s.path, s.reason])), {
      "gone.cpp": "deleted", "AGENTS.md": "not allowed", "../escape.cpp": "not allowed",
      "fail.cpp": "fetch failed", "big.bin": "binary", "huge.txt": "too large",
    });
    assert.equal(readFileSync(join(dest, "src/a.cpp"), "utf8"), "int a;\n");
    assert.ok(!existsSync(join(dest, "AGENTS.md")));
    assert.ok(calls.every((c) => !c.includes("AGENTS") && !c.includes("escape") && !c.includes("gone")));
    assert.ok(calls.every((c) => c.includes("?ref=abc1234") && c.startsWith("api -H Accept: application/vnd.github.raw")));
    // head コミットが不明なら何も取得しない
    const none = fetchHeadFiles({ repo: "o/r", sha: "", files, destDir: dest, env: {}, sh: () => { throw new Error("must not call"); } });
    assert.deepEqual(none.fetched, []);
  } finally {
    rmSync(dest, { recursive: true, force: true });
  }
});

// --- PR #11 のレビュー指摘 #2: maxChunks 1 でも一部であることを伝える -------------------
test("instructions say the diff is partial even when only one run is allowed", () => {
  const out = buildInstructions({
    language: "ja", meta, truncated: false, excludedFiles: 0,
    chunk: { index: 1, total: 1, needed: 3, entries: [{ path: "a.cpp", part: 1, parts: 1 }], allFiles: ["a.cpp", "b.cpp", "c.cpp"], skippedFiles: ["b.cpp", "c.cpp"] },
  });
  assert.match(out, /一部だけをレビューします/);
  assert.match(out, /どのパートでもレビューしません:\n- b\.cpp\n- c\.cpp/);
  assert.ok(!out.includes("他のパートは別にレビューします"));
  assert.match(out, /PR 全体をまとめたりしないでください/);
  const en = buildInstructions({
    language: "en", meta, truncated: false, excludedFiles: 0,
    chunk: { index: 1, total: 1, needed: 2, entries: [{ path: "a.cpp", part: 1, parts: 1 }], allFiles: ["a.cpp", "b.cpp"], skippedFiles: ["b.cpp"] },
  });
  assert.match(en, /Only part of it is reviewed/);
  assert.match(en, /NOT reviewed in any part/);
});

// --- PR #11 のレビュー指摘 #3: 長いパスが大量にあっても上限内 ------------------------
test("footer with many very long paths stays within GitHub's limit", () => {
  const longPaths = Array.from({ length: 2000 }, (_, i) => `${"deep/".repeat(80)}file_${i}.cpp`);
  const parts = Array.from({ length: 20 }, (_, i) => ({
    index: i + 1, total: 20, entries: longPaths.slice(i * 5, i * 5 + 5).map((p) => ({ path: p, part: 1, parts: 1 })), review: "r".repeat(20000),
  }));
  for (const integrated of [undefined, { review: "i".repeat(100000) }, { error: "exit 1" }]) {
    const out = buildReviewBody({ model: "p/m", excludedFiles: 0, parts, skippedFiles: longPaths, partialFiles: longPaths, integrated });
    assert.ok(out.length <= MAX_BODY_CHARS, `length ${out.length}`);
    assert.match(out, /AIによる自動生成/);
    assert.match(out, /\(\+\d+\)/);
  }
});

// --- 統合パス -------------------------------------------------------------------
test("instructions point to post-PR files and the crosscheck format", () => {
  const out = buildInstructions({
    language: "ja", meta, truncated: false, excludedFiles: 0,
    chunk: { index: 2, total: 3, needed: 3, entries: [{ path: "b.cpp", part: 1, parts: 1 }], allFiles: ["a.cpp", "b.cpp", "c.cpp"], skippedFiles: [] },
    headFiles: { dir: ".prbot/work/run-x/pr-head", paths: ["a.cpp", "b.cpp"] },
    crosscheck: { open: [{ id: "Q1", fromPart: 1, target: "b.cpp", text: "確認したい", answers: [] }] },
  });
  assert.match(out, /`\.prbot\/work\/run-x\/pr-head\/` 配下/);
  assert.match(out, /- \.prbot\/work\/run-x\/pr-head\/a\.cpp/);
  assert.match(out, /```prbot-crosscheck/);
  assert.match(out, /- Q1 \(パート 1 から\) \[b\.cpp\] 確認したい/);
  // 単一レビューでは共有ボードの説明を出さない
  const single = buildInstructions({ language: "ja", meta, truncated: false, excludedFiles: 0, headFiles: { dir: "d", paths: ["a"] } });
  assert.ok(!single.includes("prbot-crosscheck"));
  assert.match(single, /`d\/` 配下/);
});

test("integration instructions and digest carry parts, questions and gaps", () => {
  const parts = [
    { index: 1, total: 2, entries: [{ path: "a.cpp", part: 1, parts: 1 }], review: "指摘A" },
    { index: 2, total: 2, entries: [{ path: "b.cpp", part: 1, parts: 1 }], error: "タイムアウト" },
  ];
  const questions = [{ id: "Q1", fromPart: 1, target: "b.cpp", text: "確認", answers: [] }];
  const ins = buildIntegrationInstructions({ language: "ja", meta, parts, questions, skippedFiles: ["z.cpp"], partialFiles: [], excludedFiles: 2, headFiles: { dir: "h", paths: ["b.cpp"] } });
  assert.match(ins, /PR 全体に対する最終レビュー/);
  assert.match(ins, /パート 2 はレビューに失敗しました/);
  assert.match(ins, /どのパートでもレビューしていないファイル（上限超過）:\n- z\.cpp/);
  assert.match(ins, /- h\/b\.cpp/);
  assert.match(ins, /prbot-crosscheck ブロックは出力しないでください/);
  const digest = buildPartsDigest({ language: "ja", parts, questions });
  assert.match(digest, /## パート 1\/2\n\n対象: a\.cpp\n\n指摘A/);
  assert.match(digest, /（レビュー失敗: タイムアウト）/);
  assert.match(digest, /## パート間の確認事項\n\n- Q1/);
});

test("integrated body leads with the final review and folds per-part results", () => {
  const parts = [
    { index: 1, total: 2, entries: [{ path: "a.cpp", part: 1, parts: 1 }], review: "指摘A" },
    { index: 2, total: 2, entries: [{ path: "b.cpp", part: 1, parts: 1 }], review: "指摘B" },
  ];
  const ok = buildReviewBody({ model: "p/m", excludedFiles: 0, parts, integrated: { review: "## 総合\n統合結果" } });
  assert.match(ok, /^<!-- prbot:review -->\n## 🤖 prbot 自動レビュー（p\/m）\n## 総合\n統合結果\n\n<details>\n<summary>パート別の結果（2 パート）<\/summary>/);
  assert.match(ok, /### パート 1\/2[\s\S]*指摘A[\s\S]*### パート 2\/2[\s\S]*指摘B[\s\S]*<\/details>/);
  const failed = buildReviewBody({ model: "p/m", excludedFiles: 0, parts, integrated: { error: "タイムアウト" } });
  assert.ok(!failed.includes("<details>"));
  assert.match(failed, /> 統合レビューに失敗したため（タイムアウト）、パート別の結果をそのまま掲載しています。/);
  assert.match(failed, /### パート 1\/2/);
});

test("submodules and symlinks are not fetched as files", () => {
  const dest = mkdtempSync(join(tmpdir(), "prbot-head-"));
  try {
    const r = fetchHeadFiles({
      repo: "o/r", sha: "abc1234", destDir: dest, env: {},
      sh: () => ({ status: 0, stdout: "content\n", stderr: "" }),
      files: [
        { path: "ext/lib", text: "diff --git a/ext/lib b/ext/lib\nnew file mode 160000\nindex 0..abc\n--- /dev/null\n+++ b/ext/lib\n@@ -0,0 +1 @@\n+Subproject commit abc\n" },
        { path: "link", text: "diff --git a/link b/link\nindex 1..2 120000\n--- a/link\n+++ b/link\n@@ -1 +1 @@\n-x\n+y\n" },
        { path: "ok.cpp", text: "diff --git a/ok.cpp b/ok.cpp\nindex 1..2 100644\n--- a/ok.cpp\n+++ b/ok.cpp\n" },
      ],
    });
    assert.deepEqual(r.fetched, ["ok.cpp"]);
    assert.deepEqual(r.skipped.map((s) => s.reason), ["submodule or symlink", "submodule or symlink"]);
  } finally {
    rmSync(dest, { recursive: true, force: true });
  }
});

test("an unclosed crosscheck block is still stripped", () => {
  const r = parseCrosscheck("review text\n```prbot-crosscheck\n- ask: a.cpp | q\n- answer: Q1 | a");
  assert.equal(r.review, "review text");
  assert.equal(r.asks.length, 1);
  assert.equal(r.answers.length, 1);
});

test("integration digest caps each part's review", () => {
  const parts = [{ index: 1, total: 2, entries: [{ path: "a", part: 1, parts: 1 }], review: "x".repeat(100000) },
    { index: 2, total: 2, entries: [{ path: "b", part: 1, parts: 1 }], review: "ok" }];
  const d = buildPartsDigest({ language: "ja", parts, questions: [] });
  assert.ok(d.length < 32000, `digest ${d.length}`);
  assert.match(d, /省略しました/);
  assert.match(d, /## パート 2\/2[\s\S]*ok/);
});

test("only a trailing crosscheck block is stripped; a quoted or mid-review one is kept", () => {
  const mid = "R\n```prbot-crosscheck\n- ask: a | b\n```\nmore findings";
  assert.deepEqual(parseCrosscheck(mid), { review: mid, asks: [], answers: [] });
  const quoted = "R\n```text\n```prbot-crosscheck\n```\nmore findings";
  assert.equal(parseCrosscheck(quoted).review, quoted);
  const two = parseCrosscheck("R\n```prbot-crosscheck\n- ask: a | 1\n```\n\n```prbot-crosscheck\n- ask: b | 2\n```\n");
  assert.equal(two.review, "R");
  assert.deepEqual(two.asks.map((a) => a.text), ["1", "2"]);
});

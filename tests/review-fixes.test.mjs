// 独立コードレビューで見つかった問題の再現テスト
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { splitHunk, buildChunks } from "../lib/diff.mjs";
import { fetchHeadFiles, MAX_HEAD_FILES } from "../lib/headfiles.mjs";
import { buildInstructions, buildReviewBody, MAX_BODY_CHARS } from "../lib/prompt.mjs";
import { jobBudgetMs } from "../src/review.mjs";

const meta = { number: 1, title: "t", body: "", author: { login: "x" }, headRefName: "h", baseRefName: "main", additions: 1, deletions: 0, changedFiles: 1 };

// --- 持ち時間: ワークフローの timeout-minutes を上限にする ----------------------------
test("jobBudgetMs reads timeout-minutes from the checked-out workflow, only on Actions", () => {
  const dir = mkdtempSync(join(tmpdir(), "prbot-job-"));
  try {
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(dir, ".github", "workflows", "prbot-review.yml"), "jobs:\n  review:\n    timeout-minutes: 90\n");
    assert.equal(jobBudgetMs({ env: { GITHUB_ACTIONS: "true" }, cwd: dir }), 80 * 60 * 1000);
    assert.equal(jobBudgetMs({ env: {}, cwd: dir }), null, "local runs use only the configured budget");
    writeFileSync(join(dir, ".github", "workflows", "prbot-review.yml"), "jobs:\n  review:\n    timeout-minutes: 5\n");
    assert.equal(jobBudgetMs({ env: { GITHUB_ACTIONS: "true" }, cwd: dir }), 60 * 1000, "never below one minute");
    rmSync(join(dir, ".github"), { recursive: true });
    assert.equal(jobBudgetMs({ env: { GITHUB_ACTIONS: "true" }, cwd: dir }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("head fetch stops at its deadline and gives each call a timeout", () => {
  const dest = mkdtempSync(join(tmpdir(), "prbot-head-"));
  let t = 0;
  const timeouts = [];
  const sh = (cmd, args, opts) => { timeouts.push(opts.timeout); t += 10_000; return { status: 0, stdout: Buffer.from("x\n"), stderr: "" }; };
  const files = ["a", "b", "c", "d"].map((p) => ({ path: `${p}.cpp`, text: "" }));
  try {
    const r = fetchHeadFiles({ repo: "o/r", sha: "abc1234", files, destDir: dest, env: {}, sh, deadline: 25_000, now: () => t });
    assert.deepEqual(r.fetched, ["a.cpp", "b.cpp", "c.cpp"]);
    assert.deepEqual(r.skipped, [{ path: "d.cpp", reason: "time limit" }]);
    assert.deepEqual(timeouts, [25_000, 15_000, 5_000], "per-call timeout never exceeds the time left");
  } finally {
    rmSync(dest, { recursive: true, force: true });
  }
});

// --- 取得件数は一覧に載せられる件数以内 ------------------------------------------------
test("every fetched post-PR file is listed in the instructions", () => {
  const paths = Array.from({ length: MAX_HEAD_FILES }, (_, i) => `src/f${i}.ts`);
  const out = buildInstructions({ language: "ja", meta, truncated: false, excludedFiles: 0, headFiles: { dir: "h", paths } });
  for (const p of paths) assert.ok(out.includes(`- h/${p}\n`) || out.endsWith(`- h/${p}`), p);
  assert.match(out, /PR 適用前の古い内容/);
  // 1 件も取得できなかった場合も、通常のパスが古い内容であることを伝える
  const none = buildInstructions({ language: "ja", meta, truncated: false, excludedFiles: 0, headFiles: { dir: "h", paths: [] } });
  assert.match(none, /PR 適用前の内容です/);
});

// --- 切り詰めがコードブロック・折りたたみを壊さない ------------------------------------
test("truncation never leaves a code fence or <details> open", () => {
  const fenced = "指摘\n\n```cpp\n" + "int x = 0; // long\n".repeat(5000) + "```\n\n後続の文";
  const parts = Array.from({ length: 5 }, (_, i) => ({ index: i + 1, total: 5, entries: [{ path: `f${i}.cpp`, part: 1, parts: 1 }], review: fenced }));
  for (const integrated of [{ review: "## 総合\n" + fenced }, undefined]) {
    const out = buildReviewBody({ model: "p/m", excludedFiles: 0, parts, integrated });
    assert.ok(out.length <= MAX_BODY_CHARS, `length ${out.length}`);
    const fences = (out.match(/^[ \t]*```/gm) ?? []).length;
    assert.equal(fences % 2, 0, "every code fence is closed");
    if (integrated) {
      assert.equal((out.match(/<details>/g) ?? []).length, (out.match(/<\/details>/g) ?? []).length);
      assert.ok(out.indexOf("</details>") < out.indexOf("AIによる自動生成"), "footer is outside <details>");
    }
    assert.match(out, /AIによる自動生成/);
  }
});

test("the integrated review is not cut when per-part results are short", () => {
  const parts = [1, 2, 3].map((i) => ({ index: i, total: 3, entries: [{ path: `f${i}`, part: 1, parts: 1 }], review: "short" }));
  const integratedText = "## 総合\n" + "- High: finding\n".repeat(2500); // 約 40k 文字
  const out = buildReviewBody({ model: "p/m", excludedFiles: 0, parts, integrated: { review: integratedText } });
  assert.ok(out.includes(integratedText.trim()), "whole integrated review kept");
  assert.ok(!out.includes("省略しました"));
});

// --- UTF-8 以外のテキストもそのまま置く ------------------------------------------------
test("non-UTF-8 text is kept byte-for-byte; NUL bytes and oversize are skipped", () => {
  const dest = mkdtempSync(join(tmpdir(), "prbot-head-"));
  const sjis = Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea, 0x0a]); // "日本語\n"（Shift_JIS）
  const sh = (cmd, args) => {
    const p = decodeURIComponent(args[3].match(/contents\/(.+)\?/)[1]);
    if (p === "sjis.cpp") return { status: 0, stdout: sjis, stderr: Buffer.alloc(0) };
    if (p === "bin.dat") return { status: 0, stdout: Buffer.from([1, 0, 2]), stderr: Buffer.alloc(0) };
    return { status: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), error: Object.assign(new Error("ENOBUFS"), { code: "ENOBUFS" }) };
  };
  try {
    const r = fetchHeadFiles({ repo: "o/r", sha: "abc1234", destDir: dest, env: {}, sh,
      files: [{ path: "sjis.cpp", text: "" }, { path: "bin.dat", text: "" }, { path: "huge.txt", text: "" }] });
    assert.deepEqual(r.fetched, ["sjis.cpp"]);
    assert.deepEqual(readFileSync(join(dest, "sjis.cpp")), sjis);
    assert.deepEqual(r.skipped, [{ path: "bin.dat", reason: "binary" }, { path: "huge.txt", reason: "too large" }]);
  } finally {
    rmSync(dest, { recursive: true, force: true });
  }
});

// --- "\ No newline at end of file" だけの小ハンクを作らない ------------------------------
test("a '\\ No newline' marker always stays with its line, and pieces stay within the limit", () => {
  for (let n = 20; n < 200; n += 7) {
    const lines = Array.from({ length: n }, (_, i) => `+line ${i} ${"p".repeat(20 + (i % 13))}\n`);
    const hunk = `@@ -0,0 +1,${n} @@\n${lines.join("")}\\ No newline at end of file\n`;
    for (const max of [500, 777, 1000, 1500]) {
      const subs = splitHunk(hunk, max);
      for (const s of subs) {
        assert.ok(s.text.length <= max, `n=${n} max=${max} len=${s.text.length}`);
        const body = s.text.split("\n").slice(1).filter(Boolean);
        assert.ok(!(body.length === 1 && body[0].startsWith("\\")), `n=${n} max=${max}: marker-only sub-hunk`);
      }
      assert.ok(subs.at(-1).text.endsWith("\\ No newline at end of file\n"));
    }
  }
  // ファイル単位でも上限を守る
  const d = "diff --git a/x b/x\n--- a/x\n+++ b/x\n" + `@@ -1 +1,300 @@\n` + Array.from({ length: 300 }, (_, i) => `+${"q".repeat(i % 50)}\n`).join("") + "\\ No newline at end of file\n";
  const r = buildChunks(d, { maxChars: 1000, maxChunks: 20 });
  for (const c of r.chunks) assert.ok(c.text.length <= 1000, `chunk ${c.text.length}`);
});

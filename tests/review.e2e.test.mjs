// runReview を偽の gh / opencode で端から端まで動かすテスト。
// 実際の GitHub や LLM には接続しない。
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "prbot-e2e-"));
const bin = join(root, "bin");
const proj = join(root, "proj");
mkdirSync(bin);
mkdirSync(join(proj, ".opencode", "agents"), { recursive: true });
writeFileSync(join(proj, ".opencode", "agents", "prbot-review.md"), "---\nmode: primary\n---\nreview\n");

// --- 偽 gh: pr view / pr diff / pr review を再現し、投稿内容をファイルに残す ---
writeFileSync(join(bin, "gh.mjs"), `
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const st = JSON.parse(readFileSync(join(here, "state.json"), "utf8"));
const a = process.argv.slice(2);
appendFileSync(join(here, "gh-calls.log"), JSON.stringify(a) + "\\n");
if (a[0] === "pr" && a[1] === "view") process.stdout.write(JSON.stringify(st.meta));
else if (a[0] === "pr" && a[1] === "diff") process.stdout.write(readFileSync(join(here, "pr.diff"), "utf8"));
else if (a[0] === "pr" && a[1] === "review") {
  const body = readFileSync(a[a.indexOf("--body-file") + 1], "utf8");
  writeFileSync(join(here, "posted.md"), body);
} else { console.error("unexpected gh call " + a.join(" ")); process.exit(2); }
`);

// --- 偽 opencode: 添付ファイルを読み、呼び出し内容を記録して擬似レビューを返す ---
writeFileSync(join(bin, "opencode.mjs"), `
import { readFileSync, appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const st = JSON.parse(readFileSync(join(here, "state.json"), "utf8"));
const a = process.argv.slice(2);
const files = a.flatMap((v, i) => (a[i - 1] === "--file" ? [v] : []));
const instr = readFileSync(files.find((f) => f.endsWith("instructions.md")), "utf8");
const diff = readFileSync(files.find((f) => f.endsWith("diff.patch")), "utf8");
const part = Number((instr.match(/(\\d+) 回中 (\\d+) 回目/) || [0, 0, 1])[2]);
const paths = [...diff.matchAll(/^diff --git a\\/(\\S+) /gm)].map((m) => m[1]);
appendFileSync(join(here, "opencode-calls.log"), JSON.stringify({
  part, diffLen: diff.length, paths, agent: a[a.indexOf("--agent") + 1],
  hasGhToken: Object.keys(process.env).some((k) => /^(GH|GITHUB)_/.test(k)),
  hasProviderKey: process.env.OPENCODE_API_KEY === "sk-test",
  model: process.env.OPENCODE_MODEL,
}) + "\\n");
if ((st.failParts || []).includes(part)) { console.error("provider error for part " + part + " SECRET-DETAIL"); process.exit(3); }
process.stdout.write("REVIEW-PART-" + part + " files=" + paths.join(",") + "\\n");
`);

if (process.platform === "win32") {
  writeFileSync(join(bin, "gh.cmd"), `@node "%~dp0gh.mjs" %*\r\n`);
  writeFileSync(join(bin, "opencode.cmd"), `@node "%~dp0opencode.mjs" %*\r\n`);
} else {
  for (const n of ["gh", "opencode"]) {
    writeFileSync(join(bin, n), `#!/bin/sh\nexec node "$(dirname "$0")/${n}.mjs" "$@"\n`);
    chmodSync(join(bin, n), 0o755);
  }
}

const originalCwd = process.cwd();
const originalPath = process.env.PATH;
process.chdir(proj);
process.env.PATH = bin + delimiter + originalPath;
process.env.GH_TOKEN = "ghs_must_not_leak";
process.env.GITHUB_TOKEN = "ghs_must_not_leak_2";
process.env.OPENCODE_API_KEY = "sk-test";

const { runReview } = await import("../src/review.mjs");

after(() => {
  process.chdir(originalCwd);
  process.env.PATH = originalPath;
  delete process.env.GH_TOKEN;
  delete process.env.GITHUB_TOKEN;
  delete process.env.OPENCODE_API_KEY;
  rmSync(root, { recursive: true, force: true });
});

// --- ヘルパ ---------------------------------------------------------------------
function fileDiff(path, nHunks, linesPerHunk) {
  let out = `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n`;
  for (let h = 0; h < nHunks; h++) {
    out += `@@ -${h * 100 + 1},0 +${h * 100 + 1},${linesPerHunk} @@\n`;
    for (let i = 0; i < linesPerHunk; i++) out += `+${path} hunk ${h} line ${i} ${"z".repeat(30)}\n`;
  }
  return out;
}
function setup({ diff, failParts = [], config = {} }) {
  for (const f of ["posted.md", "gh-calls.log", "opencode-calls.log"]) rmSync(join(bin, f), { force: true });
  writeFileSync(join(bin, "pr.diff"), diff);
  writeFileSync(join(bin, "state.json"), JSON.stringify({
    failParts,
    meta: { number: 9, title: "Big PR", body: "desc", author: { login: "dev" }, isDraft: false,
      baseRefName: "main", headRefName: "feature", additions: 1, deletions: 0, changedFiles: 1 },
  }));
  writeFileSync(join(proj, ".prbot.json"), JSON.stringify({
    repo: "o/r", model: "p/m", language: "ja", maxDiffChars: 4000, maxChunks: 3,
    excludePaths: ["**/third_party/**"], timeoutMinutes: 5, ...config,
  }));
}
const calls = () => existsSync(join(bin, "opencode-calls.log"))
  ? readFileSync(join(bin, "opencode-calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
const posted = () => (existsSync(join(bin, "posted.md")) ? readFileSync(join(bin, "posted.md"), "utf8") : null);

let logs;
const origLog = console.log;
beforeEach(() => { logs = []; console.log = (...a) => { logs.push(a.join(" ")); }; });
after(() => { console.log = origLog; });

// --- シナリオ -------------------------------------------------------------------
test("large PR is reviewed in parts, failures and skipped files are reported", async () => {
  const diff = [
    fileDiff("a.cpp", 1, 20),              // ~1.2k
    fileDiff("big.cpp", 4, 25),            // ~6k → ハンク単位で分割
    fileDiff("third_party/lib.h", 5, 40),  // 除外
    fileDiff("b.cpp", 1, 30),
    fileDiff("c.cpp", 2, 30),
    fileDiff("z.cpp", 2, 30),              // 上限 3 回を超える → スキップ
  ].join("");
  setup({ diff, failParts: [2] });
  const res = await runReview({ pr: "9", config: ".prbot.json", dryRun: false });
  console.log = origLog;
  assert.deepEqual(res, { posted: true });

  const c = calls();
  assert.equal(c.length, 3, "opencode runs once per part, up to maxChunks");
  assert.deepEqual(c.map((x) => x.part), [1, 2, 3]);
  for (const x of c) {
    assert.ok(x.diffLen <= 4000, `part ${x.part} diff ${x.diffLen} exceeds maxDiffChars`);
    assert.equal(x.agent, "prbot-review");
    assert.equal(x.hasGhToken, false, "GitHub tokens must never reach opencode");
    assert.equal(x.hasProviderKey, true);
    assert.equal(x.model, "p/m");
    assert.ok(!x.paths.includes("third_party/lib.h"));
  }
  const reviewed = c.flatMap((x) => x.paths);
  assert.ok(reviewed.includes("a.cpp") && reviewed.includes("big.cpp"));
  assert.ok(!reviewed.includes("z.cpp"));

  const body = posted();
  assert.ok(body, "review must be posted even if one part failed");
  assert.match(body, /^<!-- prbot:review -->/);
  assert.match(body, /### パート 1\/3[\s\S]*REVIEW-PART-1/);
  assert.match(body, /### パート 2\/3[\s\S]*レビューに失敗しました: exit 3/);
  assert.match(body, /### パート 3\/3[\s\S]*REVIEW-PART-3/);
  assert.ok(!body.includes("SECRET-DETAIL"), "stderr details must not be posted to the PR");
  assert.match(body, /レビューしていません: [^\n]*`z\.cpp`/);
  assert.match(body, /問題がないとは限りません/);
  assert.match(body, /1 件のファイルはレビュー対象外/);
  // stderr の詳細はジョブログにだけ出る
  assert.ok(logs.some((l) => l.includes("SECRET-DETAIL")));
  // 作業ディレクトリは片付けられる
  assert.deepEqual(readdirSync(join(proj, ".prbot", "work")), []);
});

test("all parts failing posts nothing and fails the run", async () => {
  setup({ diff: fileDiff("a.cpp", 3, 30) + fileDiff("b.cpp", 3, 30), failParts: [1, 2, 3] });
  await assert.rejects(runReview({ pr: "9", config: ".prbot.json", dryRun: false }), /opencode run が失敗しました/);
  console.log = origLog;
  assert.equal(posted(), null);
  assert.ok(calls().length >= 2);
  assert.deepEqual(readdirSync(join(proj, ".prbot", "work")), []);
});

test("small PR is a single run with the original layout", async () => {
  setup({ diff: fileDiff("a.cpp", 1, 5) });
  await runReview({ pr: "9", config: ".prbot.json", dryRun: false });
  console.log = origLog;
  assert.equal(calls().length, 1);
  const body = posted();
  assert.match(body, /REVIEW-PART-1 files=a\.cpp/);
  assert.ok(!body.includes("パート"));
  assert.ok(!body.includes("問題がないとは限りません"));
});

test("dry-run prints the combined review and does not post", async () => {
  setup({ diff: fileDiff("a.cpp", 3, 30) + fileDiff("b.cpp", 3, 30) });
  const res = await runReview({ pr: "9", config: ".prbot.json", dryRun: true });
  console.log = origLog;
  assert.equal(res.posted, false);
  assert.match(res.body, /### パート 1\//);
  assert.equal(posted(), null);
});

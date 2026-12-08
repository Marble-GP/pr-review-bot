// runReview を偽の gh / opencode で端から端まで動かすテスト。
// 実際の GitHub や LLM には接続しない（OpenCode のトークンを消費しない）。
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

// --- 偽 gh: pr view / pr diff / pr review / api contents を再現し、呼び出しと投稿内容を残す ---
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
} else if (a[0] === "api" && /contents\\//.test(a[a.length - 1])) {
  const m = a[a.length - 1].match(/contents\\/(.+)\\?ref=(\\w+)$/);
  process.stdout.write("// post-PR content of " + decodeURIComponent(m[1]) + " @" + m[2] + "\\n");
} else { console.error("unexpected gh call " + a.join(" ")); process.exit(2); }
`);

// --- 偽 opencode: 添付ファイルを読み、呼び出し内容を記録して擬似レビューを返す ---
// パート 1 は b.cpp について質問し、後続パートは届いた質問に回答する。統合パスは parts.md を読む。
writeFileSync(join(bin, "opencode.mjs"), `
import { readFileSync, appendFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const st = JSON.parse(readFileSync(join(here, "state.json"), "utf8"));
const a = process.argv.slice(2);
const files = a.flatMap((v, i) => (a[i - 1] === "--file" ? [v] : []));
const instr = readFileSync(files.find((f) => f.endsWith("instructions.md")), "utf8");
const headPaths = [...instr.matchAll(/^- (\\S*pr-head\\/\\S+)$/gm)].map((m) => m[1]);
const common = {
  agent: a[a.indexOf("--agent") + 1],
  hasGhToken: Object.keys(process.env).some((k) => /^(GH|GITHUB)_/.test(k)),
  hasProviderKey: process.env.OPENCODE_API_KEY === "sk-test",
  model: process.env.OPENCODE_MODEL,
  headListed: headPaths.length,
  headReadable: headPaths.filter((p) => existsSync(p) && readFileSync(p, "utf8").startsWith("// post-PR content of")).length,
};
const log = (o) => appendFileSync(join(here, "opencode-calls.log"), JSON.stringify({ ...common, ...o }) + "\\n");
if (instr.includes("PR 全体に対する最終レビュー")) {
  const digest = readFileSync(files.find((f) => f.endsWith("parts.md")), "utf8");
  log({ integration: true, digest, files: files.length });
  if (st.failIntegration) { console.error("integration provider error SECRET-DETAIL"); process.exit(4); }
  process.stdout.write("## 総合\\nINTEGRATED-REVIEW\\n\\n\\u0060\\u0060\\u0060prbot-crosscheck\\n- ask: x | must be stripped\\n\\u0060\\u0060\\u0060\\n");
} else {
  const diff = readFileSync(files.find((f) => f.endsWith("diff.patch")), "utf8");
  const part = Number((instr.match(/(\\d+) 回中 (\\d+) 回目/) || [0, 0, 1])[2]);
  const paths = [...diff.matchAll(/^diff --git a\\/(\\S+) /gm)].map((m) => m[1]);
  const openQs = [...instr.matchAll(/^- (Q\\d+) \\(パート/gm)].map((m) => m[1]);
  log({ part, diffLen: diff.length, paths, openQs, hasCrosscheckHelp: instr.includes("prbot-crosscheck") });
  if ((st.failParts || []).includes(part)) { console.error("provider error for part " + part + " SECRET-DETAIL"); process.exit(3); }
  let out = "REVIEW-PART-" + part + " files=" + paths.join(",") + "\\n";
  const block = [];
  if (part === 1 && st.ask) block.push("- ask: b.cpp | does b() handle null?");
  for (const q of openQs) block.push("- answer: " + q + " | yes, b.cpp:3 checks null");
  if (block.length) out += "\\n\\u0060\\u0060\\u0060prbot-crosscheck\\n" + block.join("\\n") + "\\n\\u0060\\u0060\\u0060\\n";
  process.stdout.write(out);
}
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
function setup({ diff, failParts = [], failIntegration = false, ask = false, config = {} }) {
  for (const f of ["posted.md", "gh-calls.log", "opencode-calls.log"]) rmSync(join(bin, f), { force: true });
  writeFileSync(join(bin, "pr.diff"), diff);
  writeFileSync(join(bin, "state.json"), JSON.stringify({
    failParts, failIntegration, ask,
    meta: { number: 9, title: "Big PR", body: "desc", author: { login: "dev" }, isDraft: false,
      baseRefName: "main", headRefName: "feature", headRefOid: "0123abcd", additions: 1, deletions: 0, changedFiles: 1 },
  }));
  writeFileSync(join(proj, ".prbot.json"), JSON.stringify({
    repo: "o/r", model: "p/m", language: "ja", maxDiffChars: 4000, maxChunks: 3,
    excludePaths: ["**/third_party/**"], timeoutMinutes: 5, ...config,
  }));
}
const calls = () => existsSync(join(bin, "opencode-calls.log"))
  ? readFileSync(join(bin, "opencode-calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
const partCalls = () => calls().filter((c) => !c.integration);
const integrationCalls = () => calls().filter((c) => c.integration);
const ghCalls = () => (existsSync(join(bin, "gh-calls.log"))
  ? readFileSync(join(bin, "gh-calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const posted = () => (existsSync(join(bin, "posted.md")) ? readFileSync(join(bin, "posted.md"), "utf8") : null);

let logs;
const origLog = console.log;
beforeEach(() => { logs = []; console.log = (...a) => { logs.push(a.join(" ")); }; });
after(() => { console.log = origLog; });

const bigDiff = () => [
  fileDiff("a.cpp", 1, 20),              // ~1.2k
  fileDiff("big.cpp", 4, 25),            // ~6k → ハンク単位で分割
  fileDiff("third_party/lib.h", 5, 40),  // 除外
  fileDiff("b.cpp", 1, 30),
  fileDiff("c.cpp", 2, 30),
  fileDiff("z.cpp", 2, 30),              // 上限 3 回を超える → スキップ
].join("") + "diff --git a/old.cpp b/old.cpp\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/old.cpp\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-gone\n";

// --- シナリオ -------------------------------------------------------------------
test("large PR: parts + integration, failures and skipped files are reported", async () => {
  setup({ diff: bigDiff(), failParts: [2] });
  const res = await runReview({ pr: "9", config: ".prbot.json", dryRun: false });
  console.log = origLog;
  assert.deepEqual(res, { posted: true });

  const c = partCalls();
  assert.equal(c.length, 3, "opencode runs once per part, up to maxChunks");
  assert.deepEqual(c.map((x) => x.part), [1, 2, 3]);
  assert.equal(integrationCalls().length, 1, "one integration pass after the parts");
  for (const x of calls()) {
    assert.equal(x.agent, "prbot-review");
    assert.equal(x.hasGhToken, false, "GitHub tokens must never reach opencode");
    assert.equal(x.hasProviderKey, true);
    assert.equal(x.model, "p/m");
  }
  for (const x of c) {
    assert.ok(x.diffLen <= 4000, `part ${x.part} diff ${x.diffLen} exceeds maxDiffChars`);
    assert.ok(!x.paths.includes("third_party/lib.h"));
    assert.ok(x.hasCrosscheckHelp);
  }
  const reviewed = c.flatMap((x) => x.paths);
  assert.ok(reviewed.includes("a.cpp") && reviewed.includes("big.cpp"));
  assert.ok(!reviewed.includes("z.cpp"));

  const body = posted();
  assert.ok(body, "review must be posted even if one part failed");
  assert.match(body, /^<!-- prbot:review -->\n## 🤖 prbot 自動レビュー（p\/m）\n## 総合\nINTEGRATED-REVIEW/);
  assert.match(body, /<details>[\s\S]*### パート 1\/3[\s\S]*REVIEW-PART-1[\s\S]*### パート 2\/3[\s\S]*レビューに失敗しました: exit 3[\s\S]*### パート 3\/3[\s\S]*REVIEW-PART-3[\s\S]*<\/details>/);
  assert.ok(!body.includes("prbot-crosscheck"), "crosscheck blocks are never posted");
  assert.ok(!body.includes("SECRET-DETAIL"), "stderr details must not be posted to the PR");
  assert.match(body, /レビューしていません: [^\n]*`z\.cpp`/);
  assert.match(body, /問題がないとは限りません/);
  assert.match(body, /1 件のファイルはレビュー対象外/);
  assert.ok(logs.some((l) => l.includes("SECRET-DETAIL")), "stderr details stay in the job log");
  assert.deepEqual(readdirSync(join(proj, ".prbot", "work")), [], "work dir is cleaned up");
});

test("post-PR files are fetched (not excluded/deleted) and readable by every run", async () => {
  setup({ diff: bigDiff() });
  await runReview({ pr: "9", config: ".prbot.json", dryRun: true });
  console.log = origLog;
  const fetched = ghCalls().filter((a) => a[0] === "api").map((a) => decodeURIComponent(a[a.length - 1].match(/contents\/(.+)\?/)[1]));
  assert.deepEqual(fetched.sort(), ["a.cpp", "b.cpp", "big.cpp", "c.cpp", "z.cpp"]);
  assert.ok(ghCalls().filter((a) => a[0] === "api").every((a) => a.at(-1).endsWith("?ref=0123abcd")));
  for (const x of calls()) {
    assert.equal(x.headListed, 5, "instructions list the post-PR files");
    assert.equal(x.headReadable, 5, "listed files exist when opencode runs");
  }
  assert.deepEqual(readdirSync(join(proj, ".prbot", "work")), []);
});

test("crosscheck questions flow from part 1 to later parts and into the integration pass", async () => {
  setup({ diff: fileDiff("a.cpp", 3, 30) + fileDiff("b.cpp", 3, 30), ask: true });
  const res = await runReview({ pr: "9", config: ".prbot.json", dryRun: true });
  console.log = origLog;
  const c = partCalls();
  assert.ok(c.length >= 2);
  assert.deepEqual(c[0].openQs, [], "part 1 sees no questions");
  assert.deepEqual(c[1].openQs, ["Q1"], "part 2 receives part 1's question");
  for (const x of c.slice(2)) assert.deepEqual(x.openQs, [], "answered questions are no longer open");
  const [integ] = integrationCalls();
  assert.equal(integ.files, 2, "integration gets instructions.md and parts.md");
  assert.match(integ.digest, /- Q1 \(パート 1 から\) \[b\.cpp\] does b\(\) handle null\?\n {2}- 回答 パート 2: yes, b\.cpp:3 checks null/);
  assert.ok(!integ.digest.includes("prbot-crosscheck"), "blocks are stripped from part reviews");
  assert.ok(logs.some((l) => l.includes("確認事項 1 件")));
  assert.match(res.body, /INTEGRATED-REVIEW/);
});

test("integration failure falls back to per-part results with a note", async () => {
  setup({ diff: fileDiff("a.cpp", 3, 30) + fileDiff("b.cpp", 3, 30), failIntegration: true });
  await runReview({ pr: "9", config: ".prbot.json", dryRun: false });
  console.log = origLog;
  const body = posted();
  assert.ok(!body.includes("<details>"));
  assert.match(body, /### パート 1\//);
  assert.match(body, /統合レビューに失敗したため（exit 4）/);
  assert.ok(!body.includes("SECRET-DETAIL"));
});

test("integrate:false and fetchHeadFiles:false turn the features off", async () => {
  setup({ diff: fileDiff("a.cpp", 3, 30) + fileDiff("b.cpp", 3, 30), config: { integrate: false, fetchHeadFiles: false } });
  await runReview({ pr: "9", config: ".prbot.json", dryRun: false });
  console.log = origLog;
  assert.equal(integrationCalls().length, 0);
  assert.equal(ghCalls().filter((a) => a[0] === "api").length, 0);
  assert.ok(partCalls().every((x) => x.headListed === 0));
  assert.match(posted(), /### パート 1\//);
});

test("all parts failing posts nothing and fails the run", async () => {
  setup({ diff: fileDiff("a.cpp", 3, 30) + fileDiff("b.cpp", 3, 30), failParts: [1, 2, 3] });
  await assert.rejects(runReview({ pr: "9", config: ".prbot.json", dryRun: false }), /opencode run が失敗しました/);
  console.log = origLog;
  assert.equal(posted(), null);
  assert.ok(partCalls().length >= 2);
  assert.equal(integrationCalls().length, 0);
  assert.deepEqual(readdirSync(join(proj, ".prbot", "work")), []);
});

test("small PR is a single run with the original layout and no integration", async () => {
  setup({ diff: fileDiff("a.cpp", 1, 5) });
  await runReview({ pr: "9", config: ".prbot.json", dryRun: false });
  console.log = origLog;
  assert.equal(calls().length, 1);
  assert.equal(partCalls()[0].hasCrosscheckHelp, false);
  assert.equal(partCalls()[0].headReadable, 1, "single runs can read post-PR files too");
  const body = posted();
  assert.match(body, /REVIEW-PART-1 files=a\.cpp/);
  assert.ok(!body.includes("パート"));
  assert.ok(!body.includes("問題がないとは限りません"));
});

test("maxChunks 1 on a large PR: one run, told it is partial, no integration", async () => {
  setup({ diff: fileDiff("a.cpp", 3, 30) + fileDiff("b.cpp", 3, 30), config: { maxChunks: 1 } });
  await runReview({ pr: "9", config: ".prbot.json", dryRun: false });
  console.log = origLog;
  assert.equal(calls().length, 1);
  const body = posted();
  assert.match(body, /レビューしていません: [^\n]*`b\.cpp`/);
});

test("on Actions with a short (old) workflow timeout, integration is skipped instead of being killed", async () => {
  setup({ diff: fileDiff("a.cpp", 3, 30) + fileDiff("b.cpp", 3, 30) });
  mkdirSync(join(proj, ".github", "workflows"), { recursive: true });
  // 余裕 10 分を引くと 2 分しか残らない → パートは実行し、統合パス（最低 3 分）は実行しない
  writeFileSync(join(proj, ".github", "workflows", "prbot-review.yml"), "jobs:\n  review:\n    timeout-minutes: 12\n");
  process.env.GITHUB_ACTIONS = "true";
  try {
    await runReview({ pr: "9", config: ".prbot.json", dryRun: false });
  } finally {
    delete process.env.GITHUB_ACTIONS;
    rmSync(join(proj, ".github"), { recursive: true, force: true });
  }
  console.log = origLog;
  assert.ok(partCalls().length >= 2);
  assert.equal(integrationCalls().length, 0);
  assert.ok(logs.some((l) => l.includes("持ち時間を 2 分")));
  const body = posted();
  assert.match(body, /統合レビューに失敗したため（制限時間に達したため）/);
  assert.match(body, /### パート 1\//);
});

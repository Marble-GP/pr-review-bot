import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// wizard は import 時の cwd を ROOT として使うため、先に一時ディレクトリへ移動する
const dir = mkdtempSync(join(tmpdir(), "prbot-wf-"));
const originalCwd = process.cwd();
process.chdir(dir);

const { writeWorkflow, writeAgentFile } = await import("../src/wizard.mjs");

after(() => {
  process.chdir(originalCwd);
  rmSync(dir, { recursive: true, force: true });
});

test("generated workflow runs the trusted default-branch commit only", () => {
  writeWorkflow({
    workflowMode: "actions",
    secretName: "OPENCODE_API_KEY",
    model: "opencode-go/kimi-k3",
  });
  const wf = readFileSync(join(dir, ".github/workflows/prbot-review.yml"), "utf8");

  assert.match(wf, /pull_request_target:/);
  // ワークフロー定義と同じコミット（デフォルトブランチの最新）のランナーを使う。
  // base.sha は PR 作成時のまま更新されず、main の prbot 更新が既存 PR に反映されない
  const refs = [...wf.matchAll(/^\s*ref:\s*(.+)$/gm)].map((m) => m[1].trim());
  assert.deepEqual(refs, ["${{ github.sha }}"]);
  assert.doesNotMatch(wf, /ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/);
  assert.match(wf, /persist-credentials: false/);
  assert.match(wf, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  // PR 側のコードをチェックアウトしない
  assert.doesNotMatch(wf, /ref: \$\{\{ github\.event\.pull_request\.head/);
  assert.doesNotMatch(wf, /github\.head_ref/);
  assert.match(wf, /secrets\.OPENCODE_API_KEY/);
  // 分割レビューの最大回数 + 統合パスぶんのジョブ時間を確保する（既定 15 分 × (5 + 1) 回 + 15 分）
  assert.match(wf, /timeout-minutes: 105\r?\n/);
});

test("job timeout follows timeoutMinutes x maxChunks", () => {
  rmSync(join(dir, ".github"), { recursive: true, force: true });
  writeWorkflow({ workflowMode: "actions", secretName: "K", model: "p/m", timeoutMinutes: 10, maxChunks: 3 });
  const wf = readFileSync(join(dir, ".github/workflows/prbot-review.yml"), "utf8");
  assert.match(wf, /timeout-minutes: 55\r?\n/);
});

test("review permissions live in a dedicated agent file, not project config", () => {
  writeAgentFile({ language: "ja" });
  const agent = readFileSync(join(dir, ".opencode/agents/prbot-review.md"), "utf8");

  assert.match(agent, /^---\n/);
  assert.match(agent, /mode: primary/);
  for (const action of [
    "external_directory", "shell", "webfetch", "websearch",
    "edit", "subagent", "skill", "question", "execute",
  ]) {
    assert.match(
      agent,
      new RegExp(`action: ${action}\\s*\\n\\s*resource: "\\*"\\s*\\n\\s*effect: deny`),
      `prbot-review agent must deny ${action}`,
    );
  }
  assert.match(agent, /resource: "\*\.env"/);
  assert.match(agent, /resource: "\*\.pem"/);

  // 開発セッションに影響するルート直下の設定ファイルは生成しない
  // （旧版はルートの opencode.jsonc に permissions を書き、開発セッションから
  //   shell / edit / execute を奪う事故を起こしていた）
  assert.equal(existsSync(join(dir, "opencode.jsonc")), false, "must not create root opencode.jsonc");
  assert.equal(existsSync(join(dir, "AGENTS.md")), false, "must not create root AGENTS.md");
});

test("runner launches the dedicated prbot-review agent", () => {
  const src = readFileSync(new URL("../src/review.mjs", import.meta.url), "utf8");
  assert.match(src, /"prbot-review"/);
  assert.doesNotMatch(src, /--agent", "plan"/);
  // エージェント定義ファイルがない場合は事前に明確なエラーを出す
  assert.match(src, /prbot-review\.md が見つかりません/);
});

test("wizard copies every lib module the runner imports (transitively)", async () => {
  const { RUNNER_LIB_FILES } = await import("../src/wizard.mjs");
  const libDir = new URL("../lib/", import.meta.url);
  const needed = new Set();
  const visit = (src) => {
    for (const m of src.matchAll(/from "(?:\.\.\/lib\/|\.\/)([\w-]+\.mjs)"/g)) {
      if (needed.has(m[1])) continue;
      needed.add(m[1]);
      visit(readFileSync(new URL(m[1], libDir), "utf8"));
    }
  };
  visit(readFileSync(new URL("../src/review.mjs", import.meta.url), "utf8"));
  for (const f of needed) assert.ok(RUNNER_LIB_FILES.includes(f), `${f} is imported by the runner but not copied`);
});

#!/usr/bin/env node
// prbot CLI
import { parseArgs } from "node:util";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(process.cwd());

const HELP = `
prbot — GitHub PR 自動レビュー (OpenCode ベース)

使い方:
  prbot init [--repo owner/name] [--model provider/model]   インストールウィザードを実行
  prbot review --pr <番号> [--dry-run] [--config PATH]       PRをレビュー
  prbot doctor                                              環境・設定を診断
  prbot help                                                このヘルプ

例:
  prbot init
  prbot init --repo myorg/myrepo --model anthropic/claude-sonnet-5-5
  prbot review --pr 42 --dry-run
  prbot doctor
`.trim();

function runNode(script, args) {
  const r = spawnSync("node", [script, ...args], { stdio: "inherit", cwd: ROOT });
  process.exitCode = r.status ?? 0;
}

async function main() {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      pr: { type: "string" },
      config: { type: "string" },
      repo: { type: "string" },
      model: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      "non-interactive": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });

  const cmd = positionals[0] ?? "help";

  if (values.help || cmd === "help") {
    console.log(HELP);
    return;
  }

  if (cmd === "init") {
    const wizardPath = resolve(process.argv[1], "..", "..", "src", "wizard.mjs");
    const args = [];
    if (values.repo) args.push("--repo", values.repo);
    if (values.model) args.push("--model", values.model);
    if (values["non-interactive"]) args.push("--non-interactive");
    runNode(wizardPath, args);
    return;
  }

  if (cmd === "review") {
    const runnerPath = join(ROOT, ".prbot", "review.mjs");
    if (!existsSync(runnerPath)) {
      console.error("[prbot] .prbot/review.mjs が見つかりません。先に `prbot init` を実行してください。");
      process.exitCode = 1;
      return;
    }
    const args = [];
    if (values.pr) args.push("--pr", values.pr);
    if (values.config) args.push("--config", values.config);
    if (values["dry-run"]) args.push("--dry-run");
    runNode(runnerPath, args);
    return;
  }

  if (cmd === "doctor") {
    const { sh } = await import("../lib/shell.mjs");
    const checks = [
      ["Node.js", "node", ["--version"]],
      ["Git", "git", ["--version"]],
      ["GitHub CLI", "gh", ["--version"]],
      ["OpenCode", "opencode", ["--version"]],
    ];
    console.log("prbot doctor — 環境診断");
    console.log("");
    for (const [name, cmd, args] of checks) {
      const r = sh(cmd, args);
      const status = r.status === 0 ? "OK" : "NG";
      console.log(`  ${status.padEnd(3)} ${name}: ${r.status === 0 ? r.stdout.split("\n")[0] : "未インストール"}`);
    }
    console.log("");
    const cfgPath = join(ROOT, ".prbot.json");
    console.log(`  設定ファイル: ${existsSync(cfgPath) ? "存在" : "未作成 (prbot init を実行)"}`);
    const runnerPath = join(ROOT, ".prbot", "review.mjs");
    console.log(`  ランナー:     ${existsSync(runnerPath) ? "存在" : "未作成"}`);
    const agentPath = join(ROOT, ".opencode", "agents", "prbot-review.md");
    console.log(`  レビューエージェント: ${existsSync(agentPath) ? "存在" : "未作成"}`);
    const wfPath = join(ROOT, ".github", "workflows", "prbot-review.yml");
    console.log(`  ワークフロー: ${existsSync(wfPath) ? "存在" : "未作成"}`);
    const ghAuth = sh("gh", ["auth", "status"]);
    console.log(`  gh 認証:     ${ghAuth.status === 0 ? "OK" : "未認証 (gh auth login)"}`);
    // base.sha は PR 作成時のベースのまま更新されないため、main の prbot 更新が既存 PR に反映されない
    if (existsSync(wfPath) && /ref:\s*\$\{\{\s*github\.event\.pull_request\.base\.sha\s*\}\}/.test(readFileSync(wfPath, "utf8"))) {
      console.log(`  チェックアウト: NG (ref が github.event.pull_request.base.sha です)`);
      console.log(`        PR 作成時のベースのまま更新されず、既存 PR では古いランナーが動き続けます。`);
      console.log(`        ${wfPath} の ref を \${{ github.sha }} に変更してください。`);
    }
    // 分割レビューに必要なジョブ時間がワークフローの timeout-minutes に収まるか確認する
    if (existsSync(wfPath) && existsSync(cfgPath)) {
      const { validateConfig, workflowTimeoutMinutes } = await import("../lib/config.mjs");
      try {
        const cfg = validateConfig(JSON.parse(readFileSync(cfgPath, "utf8")));
        const m = readFileSync(wfPath, "utf8").match(/^\s*timeout-minutes:\s*(\d+)/m);
        const need = workflowTimeoutMinutes(cfg);
        if (m && Number(m[1]) < need) {
          console.log(`  ジョブ時間:   NG (timeout-minutes: ${m[1]}。分割レビュー最大 ${cfg.maxChunks} 回には ${need} 分が必要)`);
          console.log(`        ${wfPath} の timeout-minutes を ${need} に変更してください。`);
        } else if (m) {
          console.log(`  ジョブ時間:   OK (timeout-minutes: ${m[1]})`);
        }
      } catch (e) {
        console.log(`  設定の検証:   NG (${e.message.split("\n")[0]})`);
      }
    }
    // 公開リポジトリでは pull_request_target が既定でブロックされるため、ポリシーを確認する
    if (existsSync(wfPath) && existsSync(cfgPath) && ghAuth.status === 0) {
      const { checkRepoPolicy, manualPolicyInstructions } = await import("../lib/policy.mjs");
      let repo = null;
      try { repo = JSON.parse(readFileSync(cfgPath, "utf8")).repo; } catch { /* 設定不正は無視 */ }
      if (repo) {
        const res = checkRepoPolicy(repo);
        const label = {
          not_required: "OK (非公開リポジトリのため不要)",
          allowed: "OK (pull_request_target 許可済み)",
          blocked_by_default: "NG (公開リポジトリの既定ポリシーで pull_request_target がブロックされます)",
          blocked_by_policy: `NG (既存ポリシーが pull_request_target を許可していません: ${(res.blocking ?? []).map((p) => p.name).join(", ")})`,
          unknown: `確認不可 (${(res.error ?? "").split("\n")[0]})`,
        }[res.status];
        console.log(`  Actions ポリシー: ${label}`);
        if (res.status === "blocked_by_default" || res.status === "unknown") {
          for (const l of manualPolicyInstructions(repo)) console.log(`        ${l}`);
        }
      }
    }
    // 旧版（v1.0.x）が生成したプロジェクトルートの設定ファイルを検出して警告する
    const legacyCfg = join(ROOT, "opencode.jsonc");
    if (existsSync(legacyCfg)) {
      const legacy = readFileSync(legacyCfg, "utf8");
      if (legacy.includes("\"permissions\"") && legacy.includes("\"effect\": \"deny\"")) {
        console.log("");
        console.log(`  警告: opencode.jsonc に permissions があります。`);
        console.log(`        プロジェクトルートの opencode.jsonc はそのディレクトリの全セッションに適用されるため、`);
        console.log(`        開発セッションの shell/edit/execute まで拒否されます。`);
        console.log(`        prbot v1.1+ は .opencode/agents/prbot-review.md に権限を定義します。`);
        console.log(`        prbot が生成した opencode.jsonc であれば削除し、prbot init を再実行してください。`);
      }
    }
    const agentsMd = join(ROOT, "AGENTS.md");
    if (existsSync(agentsMd)) {
      const cur = readFileSync(agentsMd, "utf8");
      if (cur.includes("PR Review Bot")) {
        console.log("");
        console.log(`  警告: AGENTS.md は prbot 旧版が生成したものです。`);
        console.log(`        開発セッションにも「編集禁止」が適用されるため削除してください。`);
        console.log(`        レビュー方針は .opencode/agents/prbot-review.md に移動しました。`);
      }
    }
    return;
  }

  console.error(`[prbot] 不明なコマンド: ${cmd}`);
  console.log(HELP);
  process.exitCode = 1;
}

main().catch((e) => {
  console.error(`[prbot] エラー: ${e.message}`);
  process.exitCode = 1;
});

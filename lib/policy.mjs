// GitHub Actions ポリシー（pull_request_target の許可）の判定と作成
//
// 背景: GitHub は 2026-12-02 から、公開リポジトリでの pull_request_target を
// 既定のイベントポリシーでブロックする。該当リポジトリでは prbot-review.yml が
// startup_failure になり、ジョブが 1 つも起動しない。
// 対処として、prbot-review.yml だけを対象に pull_request_target を許可する
// リポジトリ単位の Actions ポリシーを作成する。
// https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target
import { sh } from "./shell.mjs";

export const WORKFLOW_PATH = ".github/workflows/prbot-review.yml";
export const POLICY_NAME = "prbot-review: allow pull_request_target";
export const API_VERSION = "2026-03-10";
const EVENT = "pull_request_target";

/** prbot-review.yml のみを対象に pull_request_target を許可するポリシー本文 */
export function buildPrbotPolicy(workflowPath = WORKFLOW_PATH) {
  return {
    name: POLICY_NAME,
    enforcement: "active",
    conditions: { workflow_path: { include: [workflowPath], exclude: [] } },
    rules: [
      { type: "restrict_action_events", parameters: { allowed_events: [EVENT] } },
    ],
  };
}

function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") { re += ".*"; i++; }
      else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

function matchesAny(patterns, path) {
  return patterns.some((p) => p === "~ALL" || globToRegExp(p).test(path));
}

/** ポリシーが指定ワークフローに適用されるか */
export function policyAppliesTo(policy, workflowPath = WORKFLOW_PATH) {
  const wp = policy?.conditions?.workflow_path;
  if (!wp) return true; // workflow_path 省略時は全ワークフローが対象
  const include = wp.include ?? [];
  const exclude = wp.exclude ?? [];
  if (include.length > 0 && !matchesAny(include, workflowPath)) return false;
  if (exclude.length > 0 && matchesAny(exclude, workflowPath)) return false;
  return true;
}

/**
 * ポリシー一覧から prbot ワークフローでの pull_request_target の扱いを判定する。
 * - "allowed":           有効なイベントポリシーがあり、すべてが pull_request_target を許可
 * - "blocked_by_policy": 適用されるイベントポリシーのいずれかが pull_request_target を許可していない
 * - "blocked_by_default": 適用されるイベントポリシーがなく、公開リポジトリの既定ポリシーでブロックされる
 */
export function evaluatePolicies(policies, workflowPath = WORKFLOW_PATH) {
  const eventRules = [];
  for (const p of policies ?? []) {
    if (p.enforcement !== "active" || !policyAppliesTo(p, workflowPath)) continue;
    for (const r of p.rules ?? []) {
      if (r.type === "restrict_action_events") eventRules.push({ policy: p, rule: r });
    }
  }
  if (eventRules.length === 0) return { status: "blocked_by_default", blocking: [] };
  const blocking = eventRules
    .filter(({ rule }) => !(rule.parameters?.allowed_events ?? []).includes(EVENT))
    .map(({ policy }) => policy);
  return blocking.length > 0
    ? { status: "blocked_by_policy", blocking }
    : { status: "allowed", blocking: [] };
}

function ghApi(args, input) {
  return sh("gh", ["api", "-H", `X-GitHub-Api-Version: ${API_VERSION}`, ...args], { input });
}

/**
 * リポジトリの状態を確認する。
 * 戻り値の status: "not_required"（非公開）/ "allowed" / "blocked_by_default" /
 * "blocked_by_policy" / "unknown"（API 取得失敗。error に理由）
 */
export function checkRepoPolicy(repo, workflowPath = WORKFLOW_PATH) {
  const vis = ghApi([`repos/${repo}`, "-q", ".visibility"]);
  if (vis.status !== 0) return { status: "unknown", error: vis.stderr.trim() };
  if (vis.stdout.trim() !== "public") return { status: "not_required", blocking: [] };
  const list = ghApi([`repos/${repo}/actions/policies`]);
  if (list.status !== 0) return { status: "unknown", error: list.stderr.trim() };
  let summaries;
  try { summaries = JSON.parse(list.stdout).policies ?? []; }
  catch { return { status: "unknown", error: "ポリシー一覧の解析に失敗しました" }; }
  // 一覧には conditions / rules が含まれないため、有効なものは詳細を取得する
  const policies = [];
  for (const s of summaries) {
    if (s.enforcement !== "active") continue;
    const href = s._links?.self?.href;
    const path = href ? href.replace(/^https:\/\/[^/]+\//, "") : `repos/${repo}/actions/policies/${s.id}`;
    const d = ghApi([path]);
    if (d.status !== 0) return { status: "unknown", error: d.stderr.trim() };
    try { policies.push(JSON.parse(d.stdout)); }
    catch { return { status: "unknown", error: `ポリシー ${s.id} の解析に失敗しました` }; }
  }
  return evaluatePolicies(policies, workflowPath);
}

/** prbot 用ポリシーを作成する。成功時は { ok: true, policy }、失敗時は { ok: false, error } */
export function createPrbotPolicy(repo, workflowPath = WORKFLOW_PATH) {
  const body = JSON.stringify(buildPrbotPolicy(workflowPath));
  const r = ghApi(["-X", "POST", `repos/${repo}/actions/policies`, "--input", "-"], body);
  if (r.status !== 0) return { ok: false, error: (r.stderr || r.stdout).trim() };
  try { return { ok: true, policy: JSON.parse(r.stdout) }; }
  catch { return { ok: true, policy: null }; }
}

/** 手動設定の案内文 */
export function manualPolicyInstructions(repo) {
  return [
    `GitHub の https://github.com/${repo}/settings で Actions > Policies を開き、次のポリシーを作成してください:`,
    `  - 対象ワークフロー: ${WORKFLOW_PATH}`,
    `  - Restrict events: ${EVENT} を許可`,
    `  - Enforcement: Active`,
    `または: prbot init を再実行し、ポリシー作成で「はい」を選んでください。`,
  ];
}

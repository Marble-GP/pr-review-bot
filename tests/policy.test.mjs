import test from "node:test";
import assert from "node:assert/strict";

import {
  buildPrbotPolicy, evaluatePolicies, policyAppliesTo, WORKFLOW_PATH,
} from "../lib/policy.mjs";

const allowPrt = (conditions) => ({
  name: "allow", enforcement: "active", conditions,
  rules: [{ type: "restrict_action_events", parameters: { allowed_events: ["pull_request_target"] } }],
});

test("generated policy targets only the prbot workflow and allows pull_request_target", () => {
  const p = buildPrbotPolicy();
  assert.equal(p.enforcement, "active");
  assert.deepEqual(p.conditions.workflow_path, { include: [WORKFLOW_PATH], exclude: [] });
  assert.deepEqual(p.rules, [
    { type: "restrict_action_events", parameters: { allowed_events: ["pull_request_target"] } },
  ]);
  // 生成したポリシー自身で許可と判定される
  assert.equal(evaluatePolicies([p]).status, "allowed");
});

test("no event policy means the public-repo default blocks pull_request_target", () => {
  assert.equal(evaluatePolicies([]).status, "blocked_by_default");
  // イベント制限を持たないポリシーだけでは既定ポリシーは置き換わらない
  assert.equal(evaluatePolicies([{
    name: "actors", enforcement: "active",
    rules: [{ type: "restrict_actions_actors", parameters: { allowed_actors: [] } }],
  }]).status, "blocked_by_default");
});

test("evaluate/disabled policies are ignored", () => {
  assert.equal(evaluatePolicies([{ ...allowPrt(), enforcement: "evaluate" }]).status, "blocked_by_default");
  assert.equal(evaluatePolicies([{ ...allowPrt(), enforcement: "disabled" }]).status, "blocked_by_default");
});

test("a policy for other workflows does not apply", () => {
  const other = allowPrt({ workflow_path: { include: [".github/workflows/other.yml"], exclude: [] } });
  assert.equal(policyAppliesTo(other), false);
  assert.equal(evaluatePolicies([other]).status, "blocked_by_default");
});

test("workflow_path matching: omitted, empty include, ~ALL, globs and exclude", () => {
  assert.equal(policyAppliesTo(allowPrt(undefined)), true);
  assert.equal(policyAppliesTo(allowPrt({ workflow_path: { include: [], exclude: [] } })), true);
  assert.equal(policyAppliesTo(allowPrt({ workflow_path: { include: ["~ALL"], exclude: [] } })), true);
  assert.equal(policyAppliesTo(allowPrt({ workflow_path: { include: [".github/workflows/*.yml"], exclude: [] } })), true);
  assert.equal(policyAppliesTo(allowPrt({ workflow_path: { include: ["**"], exclude: [WORKFLOW_PATH] } })), false);
  assert.equal(policyAppliesTo(allowPrt({ workflow_path: { include: [".github/workflows/prbot-*.yaml"], exclude: [] } })), false);
});

test("an applicable policy that omits pull_request_target blocks it", () => {
  const pushOnly = {
    name: "push only", id: 7, enforcement: "active",
    rules: [{ type: "restrict_action_events", parameters: { allowed_events: ["push"] } }],
  };
  const res = evaluatePolicies([buildPrbotPolicy(), pushOnly]);
  assert.equal(res.status, "blocked_by_policy");
  assert.deepEqual(res.blocking.map((p) => p.id), [7]);
});

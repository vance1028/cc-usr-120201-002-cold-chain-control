import { test } from "node:test";
import assert from "node:assert/strict";
import { runAllDrills, runDrillBranch, loadDrillScenario } from "../src/drill/run-drill.mjs";
import { DRILL_IDS, dT } from "../src/drill/adapter.mjs";

test("handover-scenario 分支一：实物先行→R2 回执→截止正式转接 C2", () => {
  const r = runDrillBranch(0);
  const failed = r.checks.filter((c) => !c.passed);
  assert.equal(failed.length, 0, `失败检查：\n${failed.map((c) => `[${c.id}] ${c.detail}`).join("\n")}`);
  assert.equal(r.ok, true);
  const ho = r.platform.state.handovers.get(DRILL_IDS.handoverA);
  assert.equal(ho.status, "TRANSFERRED");
  assert.equal(ho.transfer.at, dT(31));
});

test("handover-scenario 分支二：暂存独立证明点→C2 错过→重新安排", () => {
  const r = runDrillBranch(1);
  const failed = r.checks.filter((c) => !c.passed);
  assert.equal(failed.length, 0, `失败检查：\n${failed.map((c) => `[${c.id}] ${c.detail}`).join("\n")}`);
  assert.equal(r.ok, true);
  const ho = r.platform.state.handovers.get(DRILL_IDS.handoverA);
  assert.equal(ho.status, "WITHDRAWN");
  assert.equal(r.platform.state.tasks.get("JOB-A").status, "HELD");
  assert.ok(r.platform.state.segmentRequests.size >= 1);
});

test("两条分支共享同一份 before 脚本且场景包含两个分支", () => {
  const scenario = loadDrillScenario();
  assert.equal(scenario.branches.length, 2);
  assert.ok(scenario.before.length >= 7);
  const all = runAllDrills();
  assert.deepEqual(all.map((r) => r.ok), [true, true]);
  // 每个分支都产出可解释报告、完整 trace 与至少两个测量代际档案。
  for (const r of all) {
    assert.ok(r.trace.length >= scenario.before.length);
    assert.ok(r.reportA.timeline.length > 10);
    assert.ok(r.reportA.generations.length >= 2);
    assert.ok(r.reportA.curves.length >= 1);
  }
});

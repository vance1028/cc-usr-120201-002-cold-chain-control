import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { replayBatch, replayFile } from "../src/replay.mjs";
import { Platform } from "../src/domain/Platform.mjs";

const batchPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../scenarios/batch-replay.json");

test("批次脚本是合法 JSON 且每条入口都存在于 Platform", async () => {
  const batch = JSON.parse(await readFile(batchPath, "utf8"));
  const p = new Platform();
  for (const entry of batch.entries) {
    assert.equal(typeof p[entry.call], "function", `未知入口 ${entry.call}`);
  }
  assert.ok(batch.entries.length >= 40);
});

test("另一批箱体/探头/任务/交接可完整重放，且预期越权被拒", async () => {
  const result = await replayFile(batchPath);
  assert.equal(result.batch.batchId, "batch-second-2026-12-02");
  assert.equal(result.expectedErrors.length, 1);
  assert.equal(result.expectedErrors[0].code, "FORBIDDEN_NOT_RESPONSIBLE");

  const p = result.platform;
  const t1 = p.getTaskReport("T-BATCH-1");
  const t2 = p.getTaskReport("T-BATCH-2");

  // 模板修订不回写。
  assert.equal(t1.task.frozen.templateVersion, "2026.01");
  assert.deepEqual(t1.task.frozen.allowed, { minC: 2, maxC: 8 });
  assert.equal(t1.task.statusLabel, "已签收");

  // 三个测量代际、曲线断裂 2 处；迟到旧缓存留在 GEN-PRB-7A-2。
  assert.deepEqual(t1.curves.map((c) => c.generationId), ["GEN-PRB-7A-1", "GEN-PRB-7A-2", "GEN-PRB-7B-1"]);
  assert.equal(t1.curveBreaks, 2);
  const late = p.state.readings.find((r) => r.messageId === "b2-m-late-cache" && r.observedAt.includes("09:45"));
  assert.equal(late.generationId, "GEN-PRB-7A-2");
  assert.equal(late.lateAcrossGeneration, true);
  assert.equal(late.carrierId, "C7");

  // R2 类紧急限制已回执应用；高告警被确认但未闭合。
  const dep = [...p.state.deployments.values()].find((d) => d.sourceRestrictionIds.includes("EMG-7-01"));
  assert.equal(dep.status, "APPLIED");
  assert.equal(t1.openAlarms.length, 1);
  assert.equal(t1.openAlarms[0].severity, "high");
  assert.equal(t1.openAlarms[0].status, "ACKNOWLEDGED");

  // 交接一完成。
  assert.equal(p.state.handovers.get("HO-BATCH-1").status, "TRANSFERRED");
  assert.equal(p.authorize({ carrierId: "C8", taskId: "T-BATCH-1", at: "2026-12-02T12:00:00Z" }).canControl, true);

  // 任务二：隔离→解除→撤回退回→重排完成。
  assert.equal(p.state.tasks.get("T-BATCH-2").quarantined, false);
  assert.equal(p.state.handovers.get("HO-BATCH-2").status, "WITHDRAWN");
  assert.equal(p.state.handovers.get("HO-BATCH-3").status, "TRANSFERRED");
  assert.equal(t2.openAlarms.length, 0);
  const cmd = p.state.commands.get([...p.state.commands.keys()].find((k) => k.startsWith("CMD")));
  assert.equal(cmd.carrierId, "C13");
  assert.equal(cmd.status, "SENT");
});

test("重放具有确定性：同批次两次运行的报告一致", async () => {
  const batch = JSON.parse(await readFile(batchPath, "utf8"));
  const a = await replayBatch(batch);
  const b = await replayBatch(batch);
  assert.equal(JSON.stringify(a.reports), JSON.stringify(b.reports));
  assert.equal(a.platform.snapshot().counts.events, b.platform.snapshot().counts.events);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { Platform } from "../src/domain/Platform.mjs";
import { DomainError } from "../src/domain/errors.mjs";

const T = {
  0: "2026-12-04T08:00:00.000Z",
  1: "2026-12-04T08:30:00.000Z",
  2: "2026-12-04T09:00:00.000Z",
  3: "2026-12-04T09:30:00.000Z",
  4: "2026-12-04T10:00:00.000Z",
  5: "2026-12-04T10:30:00.000Z",
  6: "2026-12-04T11:00:00.000Z",
  7: "2026-12-04T12:00:00.000Z",
};

function newPlatform() {
  const p = new Platform();
  p.registerCarrier({ id: "C1", at: T[0] });
  p.registerCarrier({ id: "C2", at: T[0] });
  p.registerCarrier({ id: "C3", at: T[0] });
  p.registerBox({ id: "B1", at: T[0] });
  p.registerBox({ id: "B2", at: T[0] });
  p.registerProbe({ id: "P1", boxId: "B1", installedAt: T[0], at: T[0] });
  p.registerProbe({ id: "P9", boxId: "B2", installedAt: T[0], at: T[0] });
  p.publishTemplateVersion({ templateId: "TPL", version: "v1", constraints: { minC: 2, maxC: 8 }, control: { mode: "COOL", setpointC: 5 }, at: T[0] });
  return p;
}

function packTask(p, { id = "T1", box = "B1", from = "C1", to = "C2", at = T[1] } = {}) {
  p.createTask({
    id, boxId: box, templateId: "TPL", templateVersion: "v1", at: T[0],
    segments: [
      { index: 0, carrierId: from, plannedFrom: T[0], plannedTo: T[7] },
      { index: 1, carrierId: to, plannedFrom: T[4], plannedTo: T[7] },
    ],
  });
  p.confirmPacking({ taskId: id, at, actorCarrierId: from });
}

function reading(p, box, value, observedAt, extra = {}) {
  return p.ingestDeviceMessage({
    boxId: box,
    at: observedAt,
    message: {
      eventId: extra.eventId ?? `e-${box}-${observedAt}-${value}-${Math.random().toString(36).slice(2, 7)}`,
      messageId: extra.messageId ?? `m-${box}-${observedAt}-${value}`,
      type: "temperature_sampled",
      observedAt,
      receivedAt: extra.receivedAt ?? observedAt,
      payload: { valueC: value, unit: "C", probeId: extra.probeId ?? null, ...extra.payload },
    },
  }).readings[0];
}

test("装箱确认冻结范围与责任段，后续模板修订不回写在途任务", () => {
  const p = newPlatform();
  packTask(p);
  // 通用模板发布修订版（更窄的 3–7）。
  p.publishTemplateVersion({ templateId: "TPL", version: "v2", constraints: { minC: 3, maxC: 7 }, at: T[3] });
  const report = p.getTaskReport("T1");
  assert.equal(report.task.frozen.templateVersion, "v1");
  assert.deepEqual(report.task.frozen.allowed, { minC: 2, maxC: 8 });
  // 2.5°C 在冻结承诺内；若被 v2 改写则会被判越界。
  const r = reading(p, "B1", 2.5, T[3]);
  assert.equal(r.evaluation.withinTask, true);
  assert.equal(r.carrierId, "C1");
  // 报告中模板谱系同时保留两个版本，但任务绑定 v1。
  assert.ok(report.timeline.some((e) => e.kind === "template_version" && e.title.includes("v2")));
  assert.equal(p.state.tasks.get("T1").frozen.templateVersion, "v1");
});

test("紧急收紧：冲突评估、部署单状态机、回执前不得标记已执行", () => {
  const p = newPlatform();
  packTask(p);
  p.publishEmergencyRestriction({
    restrictionId: "R2", version: "v1", at: T[2], validFrom: T[2], validTo: T[7],
    scope: { type: "box", id: "B1" }, envelope: { minC: 2, maxC: 6 },
  });
  const cf = [...p.state.conflicts.values()].find((c) => c.taskId === "T1");
  const dep = [...p.state.deployments.values()].find((d) => d.sourceRestrictionIds.includes("R2"));
  assert.equal(cf.assessment.kind, "TIGHTENED_FEASIBLE");
  assert.deepEqual([cf.assessment.envelope.minC, cf.assessment.envelope.maxC], [2, 6]);
  assert.equal(dep.status, "PUBLISHED");
  const pendingAlarm = [...p.state.alarms.values()].find((a) => a.dedupKey === `CONFIG_PENDING:${dep.id}`);
  assert.ok(pendingAlarm && pendingAlarm.status === "OPEN");

  // 6.5°C 仍在任务范围但超出紧急包络 → 高告警，且按观察时间归因 C1。
  const r = reading(p, "B1", 6.5, T[3]);
  assert.equal(r.withinTask, true);
  assert.equal(r.withinEnvelope, false);
  assert.equal(r.carrierId, "C1");
  const breachAlarm = [...p.state.alarms.values()].find((a) => a.type === "TEMP_OUT_OF_EMERGENCY_LIMIT");
  assert.ok(breachAlarm && breachAlarm.severity === "high");

  // 调度选择受限运行；此时部署仍未回执。
  p.resolveConflict({ conflictId: cf.id, decision: "RESTRICTED_RUN", at: T[3] });
  assert.equal(p.state.conflicts.get(cf.id).decision, "RESTRICTED_RUN");
  assert.equal(p.state.deployments.get(dep.id).status, "PUBLISHED");

  // 箱端回执（带哈希与新代际身份）后才 APPLIED，并自动闭合待回执告警。
  const gen = p.state.boxes.get("B1").currentGenerationId;
  p.ingestDeviceMessage({
    boxId: "B1", at: T[5],
    message: { eventId: "ack-1", messageId: "ack-m-1", type: "config_ack", observedAt: T[5], receivedAt: T[5], payload: { policyId: "R2", configHash: dep.configHash, result: "applied", adoptedTaskId: "T1", generationId: gen } },
  });
  assert.equal(p.state.deployments.get(dep.id).status, "APPLIED");
  assert.equal(p.state.deployments.get(dep.id).ack.generationId, gen);
  assert.equal(p.state.alarms.get(pendingAlarm.id).status, "RESOLVED");
  assert.equal(p.state.boxes.get("B1").controllerAdoption.taskId, "T1");
});

test("不相交紧急限制 → 隔离处置；待确认处置产生明确下一步", () => {
  const p = newPlatform();
  packTask(p, { id: "T2", box: "B2", from: "C1", to: "C2" });
  p.publishEmergencyRestriction({
    restrictionId: "R-BAD", at: T[2], validFrom: T[2], validTo: T[7],
    scope: { type: "task", id: "T2" }, envelope: { minC: -25, maxC: -10 }, severity: "CRITICAL",
  });
  const cf = [...p.state.conflicts.values()].find((c) => c.taskId === "T2");
  assert.equal(cf.assessment.kind, "DISJOINT");
  assert.equal(cf.assessment.envelope.feasible, false);
  const crit = [...p.state.alarms.values()].find((a) => a.type === "CONFLICT_ENVELOPE_DISJOINT");
  assert.ok(crit && crit.severity === "critical");
  p.resolveConflict({ conflictId: cf.id, decision: "ISOLATE", at: T[3] });
  assert.equal(p.state.tasks.get("T2").quarantined, true);
  const rep = p.getTaskReport("T2");
  assert.equal(rep.nextAction.code, "ISOLATION_ACTIVE");

  // 第三个任务：选择“待确认”。
  p.registerBox({ id: "B3", at: T[0] });
  p.registerProbe({ id: "P3", boxId: "B3", at: T[0] });
  packTask(p, { id: "T3", box: "B3", from: "C1", to: "C2" });
  p.publishEmergencyRestriction({ restrictionId: "R-WAIT", at: T[2], validFrom: T[2], validTo: T[7], scope: { type: "box", id: "B3" }, envelope: { minC: 0, maxC: 4 } });
  const cf3 = [...p.state.conflicts.values()].find((c) => c.taskId === "T3");
  p.resolveConflict({ conflictId: cf3.id, decision: "PENDING_CONFIRMATION", at: T[3] });
  assert.equal(p.getTaskReport("T3").nextAction.code, "AWAIT_SECURITY_CONFIRMATION");
});

test("探头校准与更换产生新代际；旧缓存迟到按观察时间归旧代且去重", () => {
  const p = newPlatform();
  packTask(p);
  assert.equal(p.state.boxes.get("B1").currentGenerationId, "GEN-P1-1");
  // 第一代有一个基线测点。
  reading(p, "B1", 4.9, "2026-12-04T08:40:00.000Z", { eventId: "g1-r", messageId: "g1-m" });
  // 重新校准：偏移 +0.2。
  p.calibrateProbe({ probeId: "P1", boxId: "B1", at: T[2], offsetC: 0.2, certificate: "CAL-2" });
  assert.equal(p.state.boxes.get("B1").currentGenerationId, "GEN-P1-2");
  const rCal = reading(p, "B1", 5.0, "2026-12-04T09:10:00.000Z");
  assert.equal(rCal.generationId, "GEN-P1-2");
  assert.equal(rCal.correctedC, 5.2);

  // 更换为新探头 P2（观察时间 10:00，后台 10:20 才收到事件）。
  p.ingestDeviceMessage({
    boxId: "B1", at: "2026-12-04T10:20:00.000Z",
    message: { eventId: "rep-1", messageId: "rep-m-1", type: "probe_replaced", observedAt: T[4], receivedAt: "2026-12-04T10:20:00.000Z", payload: { newProbeId: "P2", calibration: { offsetC: 0 } } },
  });
  assert.equal(p.state.boxes.get("B1").currentGenerationId, "GEN-P2-1");
  assert.equal(p.state.generations.get("GEN-P1-2").closedAt, T[4]);

  // 旧探头缓存批次在更换后上传。
  const batch = p.ingestDeviceMessage({
    boxId: "B1", at: "2026-12-04T10:30:00.000Z",
    message: { eventId: "late-batch", messageId: "late-batch-m", type: "temperature_batch", observedAt: "2026-12-04T10:30:00.000Z", receivedAt: "2026-12-04T10:30:00.000Z", payload: { readings: [
      { observedAt: "2026-12-04T09:30:00.000Z", valueC: 6.0, probeId: "P1" },
      { observedAt: "2026-12-04T09:45:00.000Z", valueC: 4.0, probeId: "P1" },
    ] } },
  });
  assert.equal(batch.readings[0].generationId, "GEN-P1-2");
  assert.equal(batch.readings[0].correctedC, 6.2); // 6.0 + 0.2
  assert.equal(batch.readings[0].lateAcrossGeneration, true);
  assert.equal(batch.readings[1].generationId, "GEN-P1-2");

  // 新代际读数。
  const rNew = reading(p, "B1", 5.1, "2026-12-04T10:10:00.000Z", { probeId: "P2", eventId: "new-1", messageId: "new-m-1" });
  assert.equal(rNew.generationId, "GEN-P2-1");

  const report = p.getTaskReport("T1");
  const ids = report.curves.map((c) => c.generationId).sort();
  assert.deepEqual(ids, ["GEN-P1-1", "GEN-P1-2", "GEN-P2-1"]);
  assert.equal(report.curveBreaks, 2);
  // 没有任何旧观察时间的点进入新代际。
  for (const c of report.curves.filter((c) => c.generationId === "GEN-P2-1")) {
    assert.ok(c.points.every((pt) => Date.parse(pt.at) >= Date.parse(T[4])));
  }

  // 同一 messageId 重复转发（不同 eventId）→ 业务去重。
  const before = p.state.readings.length;
  const dup = p.ingestDeviceMessage({
    boxId: "B1", at: "2026-12-04T10:31:00.000Z",
    message: { eventId: "new-1-relay", messageId: "new-m-1", type: "temperature_sampled", observedAt: "2026-12-04T10:10:00.000Z", receivedAt: "2026-12-04T10:31:00.000Z", payload: { valueC: 5.1, probeId: "P2" } },
  });
  assert.equal(dup.duplicateMessage, true);
  assert.equal(p.state.readings.length, before);

  // 错误代际声明 → 标记 mismatch，但仍按观察时间归代。
  const mismatch = reading(p, "B1", 5.0, "2026-12-04T10:12:00.000Z", { probeId: "P2", payload: { generationId: "GEN-FAKE-9" }, eventId: "mm-1", messageId: "mm-m-1" });
  assert.ok(mismatch.flags.includes("GENERATION_CLAIM_MISMATCH"));
  assert.equal(mismatch.generationId, "GEN-P2-1");
});

test("交接不能仅凭双方确认：staged 流程的权限、归因与接收闸门", () => {
  const p = newPlatform();
  packTask(p);
  reading(p, "B1", 5.0, "2026-12-04T10:20:00.000Z", { eventId: "win-r", messageId: "win-m" });

  const ho = p.createHandover({ id: "HO-1", taskId: "T1", fromCarrierId: "C1", toCarrierId: "C2", mode: "CUSTODY_STAGED", at: T[4], deadlineAt: T[5], location: "dock" });
  p.confirmHandover({ handoverId: "HO-1", party: "to", actorCarrierId: "C2", at: "2026-12-04T10:05:00.000Z" });
  p.confirmHandover({ handoverId: "HO-1", party: "from", actorCarrierId: "C1", at: "2026-12-04T10:06:00.000Z" });
  assert.equal(p.state.handovers.get("HO-1").status, "BOTH_CONFIRMED");

  // 双方都点了确认，但缺少实物交接与现场证明 → 转接被拒并返回清单。
  assert.throws(() => p.completeHandover({ handoverId: "HO-1", at: T[5] }), (err) => {
    assert.ok(err instanceof DomainError);
    assert.equal(err.code, "ACCEPTANCE_NOT_MET");
    const ids = err.details.blocking.map((c) => c.id);
    assert.ok(ids.includes("physical_custody_recorded"));
    assert.ok(ids.includes("field_proof_passed"));
    return true;
  });

  // 转接前 C2 无控制权；越权指令被拒。
  const authBefore = p.authorize({ carrierId: "C2", taskId: "T1", at: "2026-12-04T10:07:00.000Z" });
  assert.equal(authBefore.canControl, false);
  assert.equal(authBefore.scope, "handover_dossier");
  assert.throws(
    () => p.sendControlCommand({ taskId: "T1", carrierId: "C2", at: "2026-12-04T10:07:00.000Z", command: { type: "set_setpoint", setpointC: 4 } }),
    (err) => err instanceof DomainError && err.code === "FORBIDDEN_NOT_RESPONSIBLE",
  );

  // 站点办理实物接走：保管归 C2，控制仍 C1。
  p.recordPhysicalPickup({ handoverId: "HO-1", at: "2026-12-04T10:10:00.000Z", acceptedByCarrierId: "C2", location: "dock" });
  const authWindow = p.authorize({ carrierId: "C2", taskId: "T1", at: "2026-12-04T10:15:00.000Z" });
  assert.equal(authWindow.canViewFull, false);
  assert.equal(authWindow.currentControlCarrierId, "C1");

  // 窗口内控制动作与遥测归原段 C1。
  const cmd = p.sendControlCommand({ taskId: "T1", carrierId: "C1", at: "2026-12-04T10:15:00.000Z", command: { type: "set_setpoint", setpointC: 5 } });
  assert.equal(cmd.attributionCarrierId, "C1");
  const rBefore = reading(p, "B1", 5.1, "2026-12-04T10:25:00.000Z", { eventId: "att-before", messageId: "att-m-before" });
  assert.equal(rBefore.carrierId, "C1");

  // 现场证明通过后正式转接。
  const proofReading = reading(p, "B1", 4.6, "2026-12-04T10:22:00.000Z", { probeId: "P1", eventId: "proof-r", messageId: "proof-m" });
  p.submitFieldProof({ handoverId: "HO-1", at: "2026-12-04T10:23:00.000Z", readingIds: [proofReading.id], evidence: { type: "local_reading" } });
  assert.equal(p.state.handovers.get("HO-1").status, "FIELD_VERIFIED");
  p.completeHandover({ handoverId: "HO-1", at: T[5] });
  assert.equal(p.state.handovers.get("HO-1").status, "TRANSFERRED");

  const authAfter = p.authorize({ carrierId: "C2", taskId: "T1", at: "2026-12-04T10:31:00.000Z" });
  assert.equal(authAfter.canControl, true);
  assert.equal(authAfter.currentControlCarrierId, "C2");
  const rAfter = reading(p, "B1", 5.3, "2026-12-04T10:35:00.000Z", { eventId: "att-after", messageId: "att-m-after" });
  assert.equal(rAfter.carrierId, "C2");

  // 任务报告的下一步在签收前为运输中（当前责任 C2）。
  assert.equal(p.getTaskReport("T1").nextAction.code, "IN_TRANSIT");
});

test("撤回（实物已接走）→ 退回 → 再次安排 DIRECT 交接并完成", () => {
  const p = newPlatform();
  packTask(p, { id: "T9", box: "B2", from: "C1", to: "C2" });
  p.registerCarrier({ id: "C3", at: T[0] });
  p.createHandover({ id: "HO-W1", taskId: "T9", fromCarrierId: "C1", toCarrierId: "C2", mode: "CUSTODY_STAGED", at: T[2] });
  p.recordPhysicalPickup({ handoverId: "HO-W1", at: T[3], acceptedByCarrierId: "C2" });
  p.withdrawHandover({ handoverId: "HO-W1", at: "2026-12-04T09:40:00.000Z", byParty: "to", byCarrierId: "C2", reason: "fault" });
  assert.equal(p.state.handovers.get("HO-W1").returnRequired, true);
  let rep = p.getTaskReport("T9");
  assert.equal(rep.nextAction.code, "RETURN_PHYSICAL_GOODS");

  p.recordPhysicalReturn({ handoverId: "HO-W1", at: "2026-12-04T09:45:00.000Z" });
  const custodyBack = p.authorize({ carrierId: "C1", taskId: "T9", at: "2026-12-04T09:46:00.000Z" });
  assert.equal(custodyBack.currentCustodyParty, "C1");

  // 再次安排给 C3（DIRECT）。
  p.createHandover({ id: "HO-W2", taskId: "T9", fromCarrierId: "C1", toCarrierId: "C3", mode: "DIRECT", at: T[4], segmentIndex: 2 });
  p.confirmHandover({ handoverId: "HO-W2", party: "from", actorCarrierId: "C1", at: "2026-12-04T10:05:00.000Z" });
  p.confirmHandover({ handoverId: "HO-W2", party: "to", actorCarrierId: "C3", at: "2026-12-04T10:06:00.000Z" });
  reading(p, "B2", 4.8, "2026-12-04T10:20:00.000Z", { eventId: "w-r", messageId: "w-m" });
  p.completeHandover({ handoverId: "HO-W2", at: "2026-12-04T10:30:00.000Z" });
  const auth = p.authorize({ carrierId: "C3", taskId: "T9", at: "2026-12-04T10:31:00.000Z" });
  assert.equal(auth.canControl, true);
  // 旧交接仍保留撤回档案。
  assert.equal(p.state.handovers.get("HO-W1").status, "WITHDRAWN");
  assert.equal(p.state.handovers.get("HO-W2").status, "TRANSFERRED");
});

test("事件日志可持久化重放重建投影", () => {
  const store = new EventStoreFile();
  const p1 = new Platform({ store });
  p1.registerBox({ id: "B-PERSIST", at: T[0] });
  p1.registerCarrier({ id: "C1", at: T[0] });
  const events = store.events.length;
  assert.ok(events > 0);
  const p2 = new Platform({ store: new EventStoreFile(store.file) });
  assert.equal(p2.state.boxes.has("B-PERSIST"), true);
  assert.equal(p2.state.carriers.has("C1"), true);
  assert.equal(p2.store.events.length, events);
});

// 小辅助：临时 JSONL 存储
import { EventStore } from "../src/store/EventStore.mjs";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
function EventStoreFile(file) {
  const f = file ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cc-chain-")), "events.jsonl");
  return new EventStore({ file: f });
}

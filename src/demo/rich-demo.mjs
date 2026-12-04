// 内置端到端演示：在一个全新 Platform 上用真实 ISO 时间走完
// 冻结不回写 → 模板修订 → 校准/换探头三代际 → 旧缓存跨代迟到 →
// 紧急收紧冲突（受限运行 + 未回执不记已执行）→ 实物先行 staged 交接 →
// 回执+现场证明后正式转接 → 第二个任务的不相交冲突/隔离/撤回退回/重排/越权拒绝。
// CLI `demo` 与 HTTP `/api/seed/demo` 共用本脚本。

import { Platform } from "../domain/Platform.mjs";
import { DomainError } from "../domain/errors.mjs";

export const DEMO_BASE = "2026-12-04T08:00:00.000Z";

function iso(hm, day = "2026-12-04") {
  // hm 形如 "09:30"
  return `${day}T${hm}:00.000Z`;
}

function tempMessage({ eventId, messageId, type = "temperature_sampled", observed, received, payload, sequence }) {
  return { eventId, messageId, deviceId: payload?.boxId ?? undefined, type, sequence, observedAt: observed, receivedAt: received ?? observed, payload };
}

export function runRichDemo(platform = new Platform()) {
  const p = platform;
  const rejections = [];

  // ---- 基础资料 ----
  p.registerCarrier({ id: "CARR-NORTH", name: "北段承运（原段）", at: iso("07:50") });
  p.registerCarrier({ id: "CARR-DOCK", name: "码头接驳承运", at: iso("07:50") });
  p.registerCarrier({ id: "CARR-EAST", name: "东线首段", at: iso("07:50") });
  p.registerCarrier({ id: "CARR-WEST", name: "西线拟接驳（撤回）", at: iso("07:50") });
  p.registerCarrier({ id: "CARR-SOUTH", name: "重排南段承运", at: iso("07:50") });
  p.registerSite({ id: "DOCK-DEMO", name: "演示码头冷库暂存点", location: "dock-demo-coldroom", temperatureProof: "dock-signed", at: iso("07:55") });
  p.registerBox({ id: "BOX-DEMO-01", hardwareEpoch: "hw-demo-1", at: iso("07:56") });
  p.registerBox({ id: "BOX-DEMO-02", hardwareEpoch: "hw-demo-2", at: iso("07:56") });
  p.registerProbe({ id: "PROBE-A", serial: "SN-A-0001", boxId: "BOX-DEMO-01", installedAt: iso("06:40"), calibration: { offsetC: 0, certificate: "CAL-A-INIT" }, at: iso("07:56") });
  p.registerProbe({ id: "PROBE-C", serial: "SN-C-0001", boxId: "BOX-DEMO-02", installedAt: iso("06:45"), calibration: { offsetC: 0, certificate: "CAL-C-INIT" }, at: iso("07:56") });
  p.publishTemplateVersion({ templateId: "TPL-BIO", version: "2026.01", issuedAt: iso("07:30"), at: iso("07:30"), constraints: { minC: 2, maxC: 8 }, control: { mode: "COOL", setpointC: 5 } });

  // ================= 任务一：收紧限制 + staged 交接 =================
  p.createTask({
    id: "TASK-DEMO-1", code: "演示任务 001（生物样本）", boxId: "BOX-DEMO-01",
    sample: { type: "biological_specimen", desc: "合成生物样本，装箱冻结 2–8°C" },
    templateId: "TPL-BIO", templateVersion: "2026.01", at: iso("08:00"),
    segments: [
      { index: 0, carrierId: "CARR-NORTH", role: "北段", plannedFrom: iso("08:30"), plannedTo: iso("10:30"), location: "北仓" },
      { index: 1, carrierId: "CARR-DOCK", role: "码头接驳", plannedFrom: iso("10:00"), plannedTo: iso("12:30"), location: "dock-demo-coldroom" },
    ],
  });
  p.confirmPacking({ taskId: "TASK-DEMO-1", at: iso("08:30"), actorCarrierId: "CARR-NORTH" });

  // 通用模板后来修订（08:45）：不得改写 TASK-DEMO-1 的冻结承诺。
  p.publishTemplateVersion({ templateId: "TPL-BIO", version: "2026.02", issuedAt: iso("08:45"), at: iso("08:45"), constraints: { minC: 3, maxC: 7 }, control: { mode: "COOL", setpointC: 5 } });

  const rd = (id, msgId, t, value, opts = {}) =>
    p.ingestDeviceMessage({
      boxId: "BOX-DEMO-01",
      at: iso(t),
      message: tempMessage({ eventId: id, messageId: msgId, observed: iso(t), received: iso(opts.recv ?? t, "2026-12-04"), payload: { valueC: value, unit: "C", probeId: opts.probe ?? "PROBE-A", origin: opts.origin ?? "device", ...opts.payload }, sequence: opts.seq ?? 1 }),
    }).readings[0];

  rd("d1-r1", "d1-m1", "08:35", 4.8, { seq: 1 });
  rd("d1-r2", "d1-m2", "08:50", 5.2, { seq: 2 });
  rd("d1-r3", "d1-m3", "09:00", 4.9, { seq: 3 });

  // 重新校准 → 新测量代际 GEN-PROBE-A-2（偏移 -0.3）。
  p.calibrateProbe({ probeId: "PROBE-A", boxId: "BOX-DEMO-01", at: iso("09:10"), offsetC: -0.3, certificate: "CAL-A-RECAL-0910" });
  rd("d1-r4", "d1-m4", "09:20", 5.0, { seq: 4 }); // 校正后 4.7
  rd("d1-r5", "d1-m5", "09:28", 5.4, { seq: 5 }); // 校正后 5.1

  // 紧急限制 R-DEMO-1：收紧到 [2,6]，有效期 09:30–13:00。
  p.publishEmergencyRestriction({
    restrictionId: "EMG-DEMO-1", version: "v1", title: "安全部门紧急限制（收紧 2–6°C）",
    at: iso("09:30"), issuedAt: iso("09:30"), validFrom: iso("09:30"), validTo: iso("13:00"),
    scope: { type: "box", id: "BOX-DEMO-01" }, envelope: { minC: 2, maxC: 6 }, control: { mode: "COOL", setpointC: 5 }, severity: "HIGH",
  });
  const cf1 = [...p.state.conflicts.values()].find((c) => c.taskId === "TASK-DEMO-1");
  const dep1 = [...p.state.deployments.values()].find((d) => d.sourceRestrictionIds.includes("EMG-DEMO-1"));
  p.ingestDeviceMessage({ boxId: "BOX-DEMO-01", at: iso("09:35"), message: { eventId: "d1-off", messageId: "d1-conn-off", type: "connection_status", observedAt: iso("09:35"), receivedAt: iso("09:35"), payload: { status: "offline", reason: "链路中断" } } });
  p.resolveConflict({ conflictId: cf1.id, decision: "RESTRICTED_RUN", actor: "调度台", at: iso("09:40"), note: "交集 [2,6] 可行：后台受限核对，等待箱端回执" });

  // 交接申请（staged），双方先后确认，但确认本身不转移。
  p.createHandover({ id: "HO-DEMO-1", taskId: "TASK-DEMO-1", fromCarrierId: "CARR-NORTH", toCarrierId: "CARR-DOCK", mode: "CUSTODY_STAGED", at: iso("09:50"), deadlineAt: iso("10:30"), location: "dock-demo-coldroom", segmentIndex: 1, requiresRestrictionAck: true });
  p.confirmHandover({ handoverId: "HO-DEMO-1", party: "to", actorCarrierId: "CARR-DOCK", at: iso("10:02"), userId: "dock-driver" });
  p.confirmHandover({ handoverId: "HO-DEMO-1", party: "from", actorCarrierId: "CARR-NORTH", at: iso("10:03"), userId: "north-driver" });
  // 站点实际办理：仅接走实物。
  p.recordPhysicalPickup({ handoverId: "HO-DEMO-1", at: iso("10:05"), siteActorId: "dock-clerk", location: "dock-demo-coldroom", acceptedByCarrierId: "CARR-DOCK" });

  // 重连后控制器心跳：断网期间一直按冻结任务约束 + 旧代际运行。
  p.ingestDeviceMessage({
    boxId: "BOX-DEMO-01", at: iso("10:18"),
    message: { eventId: "d1-state", messageId: "d1-ctrl-state", type: "controller_state", observedAt: iso("10:15"), receivedAt: iso("10:18"), payload: { online: true, adoption: { taskId: "TASK-DEMO-1", generationId: "GEN-PROBE-A-2", mode: "COOL", setpointC: 5, note: "断网期间采用装箱冻结配置" } } },
  });
  // 探头更换（设备事件观察时间 10:00，链路恢复后 10:20 才到后台）。
  p.ingestDeviceMessage({
    boxId: "BOX-DEMO-01", at: iso("10:20"),
    message: { eventId: "d1-replace", messageId: "d1-probe-replace", type: "probe_replaced", observedAt: iso("10:00"), receivedAt: iso("10:20"), payload: { newProbeId: "PROBE-B", serial: "SN-B-0002", calibration: { offsetC: 0, certificate: "CAL-B-NEW" } } },
  });
  // 旧探头缓存的两条读数在更换后才上传：留在 GEN-PROBE-A-2，并触发紧急包络高告警（聚合为一条）。
  p.ingestDeviceMessage({
    boxId: "BOX-DEMO-01", at: iso("10:21"),
    message: { eventId: "d1-late-batch", messageId: "d1-late-cache", type: "temperature_batch", observedAt: iso("10:21"), receivedAt: iso("10:21"), payload: { origin: "cached_batch", readings: [
      { observedAt: iso("09:45"), valueC: 7.2, probeId: "PROBE-A", generationId: "GEN-PROBE-A-2" },
      { observedAt: iso("09:55"), valueC: 6.5, probeId: "PROBE-A" },
    ] } },
  });
  const field = rd("d1-local", "d1-local", "10:22", 5.4, { probe: "PROBE-B", origin: "field_local", recv: "10:22" });
  p.submitFieldProof({ handoverId: "HO-DEMO-1", at: iso("10:23"), readingIds: [field.id], evidence: { type: "local_reading", documentRef: "DOCK-DEMO-LOCAL-1023" }, note: "新探头现场实测 5.4°C，满足 R2 收紧包络" });
  // R2 箱端回执（携带与部署单一致的哈希与新代际身份）。
  p.ingestDeviceMessage({
    boxId: "BOX-DEMO-01", at: iso("10:24"),
    message: { eventId: "d1-ack", messageId: "d1-ack-emg1", type: "config_ack", observedAt: iso("10:24"), receivedAt: iso("10:24"), payload: { policyId: "EMG-DEMO-1", configHash: dep1.configHash, result: "applied", adoptedTaskId: "TASK-DEMO-1", generationId: "GEN-PROBE-B-1", mode: "COOL", setpointC: 5 } },
  });
  p.completeHandover({ handoverId: "HO-DEMO-1", at: iso("10:30"), actorUserId: "dock-dispatch", note: "条件齐备，截止时刻正式转接" });
  rd("d1-after", "d1-m-after", "10:40", 5.8, { probe: "PROBE-B", seq: 9 });
  p.reconcileTelemetry({ boxId: "BOX-DEMO-01", at: iso("10:45") });
  const emgAlarm = [...p.state.alarms.values()].find((a) => a.dedupKey?.startsWith("TEMP_EMERGENCY_BREACH:BOX-DEMO-01"));
  if (emgAlarm) p.ackAlarm({ alarmId: emgAlarm.id, actor: "CARR-NORTH-duty", at: iso("11:00"), note: "迟到旧代际读数已归段核对，确认知晓" });
  p.deliverTask({ taskId: "TASK-DEMO-1", at: iso("12:10"), actorCarrierId: "CARR-DOCK", proof: "POD-DEMO-1210" });
  p.returnBox({ boxId: "BOX-DEMO-01", at: iso("12:15") });

  // ================= 任务二：不相交冲突 → 隔离 → 撤回退回 → 重排 =================
  p.createTask({
    id: "TASK-DEMO-2", code: "演示任务 002（冲突与撤回重排）", boxId: "BOX-DEMO-02",
    sample: { type: "biological_specimen", desc: "合成样本，冻结 2–8°C" },
    templateId: "TPL-BIO", templateVersion: "2026.01", at: iso("08:10"),
    segments: [
      { index: 0, carrierId: "CARR-EAST", role: "首段", plannedFrom: iso("08:15"), plannedTo: iso("11:00") },
      { index: 1, carrierId: "CARR-WEST", role: "拟接驳", plannedFrom: iso("10:30"), plannedTo: iso("13:00") },
      { index: 2, carrierId: "CARR-SOUTH", role: "重排", plannedFrom: iso("12:00"), plannedTo: iso("15:00") },
    ],
  });
  p.confirmPacking({ taskId: "TASK-DEMO-2", at: iso("08:15"), actorCarrierId: "CARR-EAST" });
  p.ingestDeviceMessage({ boxId: "BOX-DEMO-02", at: iso("08:30"), message: { eventId: "d2-r1", messageId: "d2-m1", type: "temperature_sampled", observedAt: iso("08:30"), receivedAt: iso("08:30"), payload: { valueC: 4.9, probeId: "PROBE-C" } } });
  p.ingestDeviceMessage({ boxId: "BOX-DEMO-02", at: iso("09:00"), message: { eventId: "d2-r2", messageId: "d2-m2", type: "temperature_sampled", observedAt: iso("09:00"), receivedAt: iso("09:00"), payload: { valueC: 5.0, probeId: "PROBE-C" } } });

  p.publishEmergencyRestriction({
    restrictionId: "EMG-DEMO-2", version: "v1", title: "安全紧急限制（演练：-25–-10°C，与样本范围不相交）",
    at: iso("10:00"), issuedAt: iso("10:00"), validFrom: iso("10:00"), validTo: iso("10:50"),
    scope: { type: "task", id: "TASK-DEMO-2" }, envelope: { minC: -25, maxC: -10 }, severity: "CRITICAL",
  });
  const cf2 = [...p.state.conflicts.values()].find((c) => c.taskId === "TASK-DEMO-2");
  const dep2 = [...p.state.deployments.values()].find((d) => d.sourceRestrictionIds.includes("EMG-DEMO-2"));
  p.resolveConflict({ conflictId: cf2.id, decision: "ISOLATE", actor: "安全部门", at: iso("10:05"), note: "无可行交集，隔离 BOX-DEMO-02，等待复核" });

  p.createHandover({ id: "HO-DEMO-2", taskId: "TASK-DEMO-2", fromCarrierId: "CARR-EAST", toCarrierId: "CARR-WEST", mode: "CUSTODY_STAGED", at: iso("10:10"), deadlineAt: iso("11:00"), location: "dock-demo-coldroom", segmentIndex: 1 });
  p.recordPhysicalPickup({ handoverId: "HO-DEMO-2", at: iso("10:20"), siteActorId: "dock-clerk", acceptedByCarrierId: "CARR-WEST" });
  p.withdrawHandover({ handoverId: "HO-DEMO-2", at: iso("10:25"), byParty: "to", byCarrierId: "CARR-WEST", reason: "vehicle-fault", note: "WEST 车辆故障撤回，实物已在 WEST" });
  p.recordPhysicalReturn({ handoverId: "HO-DEMO-2", at: iso("10:40"), note: "实物退回 EAST" });
  p.liftIsolation({ taskId: "TASK-DEMO-2", actor: "安全部门", at: iso("10:55"), note: "EMG-DEMO-2 到期，复核解除隔离" });
  const pending2 = [...p.state.alarms.values()].find((a) => a.dedupKey === `CONFIG_PENDING:${dep2.id}` && a.status !== "RESOLVED");
  if (pending2) p.resolveAlarm({ alarmId: pending2.id, actor: "调度台", at: iso("10:56"), note: "不可行配置随限制到期作废" });

  // 再次安排下一段（DIRECT，双方确认 + 新鲜读数后正式转接）。
  p.createHandover({ id: "HO-DEMO-3", taskId: "TASK-DEMO-2", fromCarrierId: "CARR-EAST", toCarrierId: "CARR-SOUTH", mode: "DIRECT", at: iso("11:00"), deadlineAt: iso("12:00"), location: "dock-demo-coldroom", segmentIndex: 2 });
  p.ingestDeviceMessage({ boxId: "BOX-DEMO-02", at: iso("11:04"), message: { eventId: "d2-on", messageId: "d2-conn", type: "connection_status", observedAt: iso("11:04"), receivedAt: iso("11:04"), payload: { status: "online" } } });
  p.confirmHandover({ handoverId: "HO-DEMO-3", party: "from", actorCarrierId: "CARR-EAST", at: iso("11:05") });
  p.confirmHandover({ handoverId: "HO-DEMO-3", party: "to", actorCarrierId: "CARR-SOUTH", at: iso("11:10") });
  p.ingestDeviceMessage({ boxId: "BOX-DEMO-02", at: iso("11:12"), message: { eventId: "d2-ready", messageId: "d2-ready", type: "temperature_sampled", observedAt: iso("11:12"), receivedAt: iso("11:12"), payload: { valueC: 4.7, probeId: "PROBE-C" } } });
  p.completeHandover({ handoverId: "HO-DEMO-3", at: iso("11:15") });
  const cmd = p.sendControlCommand({ taskId: "TASK-DEMO-2", carrierId: "CARR-SOUTH", at: iso("11:20"), actorUserId: "south-driver", command: { type: "set_setpoint", setpointC: 4.5 } });
  try {
    p.sendControlCommand({ taskId: "TASK-DEMO-2", carrierId: "CARR-EAST", at: iso("11:21"), command: { type: "set_setpoint", setpointC: 6 } });
  } catch (err) {
    if (err instanceof DomainError) rejections.push({ code: err.code, message: err.message });
    else throw err;
  }
  p.deliverTask({ taskId: "TASK-DEMO-2", at: iso("15:00"), actorCarrierId: "CARR-SOUTH", proof: "POD-DEMO-1500" });
  p.returnBox({ boxId: "BOX-DEMO-02", at: iso("15:05") });

  return {
    platform: p,
    rejections,
    commandStatus: cmd.status,
    reports: {
      "TASK-DEMO-1": p.getTaskReport("TASK-DEMO-1"),
      "TASK-DEMO-2": p.getTaskReport("TASK-DEMO-2"),
    },
  };
}

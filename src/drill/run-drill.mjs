// 执行 handover-scenario.json 的 before + 指定分支，并对“业务结论”做自动核对。
// 这是题目要求的双分支交接演练的可运行入口，也是 test/drill.test.mjs 的断言来源。

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Platform } from "../domain/Platform.mjs";
import { findInterval } from "../domain/rules.mjs";
import { parseTime } from "../domain/time.mjs";
import { seedDrill, handleDrillEvent, dT, DRILL_IDS } from "./adapter.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DRILL_SCENARIO_PATH = path.resolve(__dirname, "../../handover-scenario.json");

export function loadDrillScenario(file = DRILL_SCENARIO_PATH) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function partyAt(p, { taskId, boxId, axis, tick, second = 30 }) {
  const atMs = parseTime(dT(tick, second));
  const iv = findInterval(p.state, { boxId, taskId, axis, atMs });
  return iv ? { partyId: iv.partyId, basis: iv.basis, from: iv.from, to: iv.to } : null;
}

function check(id, label, passed, detail = "") {
  return { id, label, passed: !!passed, detail: String(detail ?? "") };
}

function evaluateShared(p, reportA) {
  const I = DRILL_IDS;
  const checks = [];
  const oldLate = p.state.readings.filter((r) => r.messageId === "msg-late-old-cache");
  checks.push(
    check(
      "shared-late-cache-old-generation",
      "更换后才上传的旧探头缓存仍归旧代际且标记跨代迟到",
      oldLate.length === 2 && oldLate.every((r) => r.generationId === "GEN-P-old-1" && r.lateAcrossGeneration === true && r.carrierId === "C1"),
      oldLate.map((r) => `${r.observedAt}→${r.generationId}/${r.carrierId}/late=${r.lateAcrossGeneration}`).join("；"),
    ),
  );
  const gens = reportA.generations;
  checks.push(
    check(
      "shared-two-measurement-generations",
      "探头更换产生两个测量代际，边界在 tick30",
      gens.some((g) => g.id === "GEN-P-old-1" && g.closedAt === dT(30)) && gens.some((g) => g.id === "GEN-new-P-1" && g.openedAt === dT(30)),
      gens.map((g) => `${g.id}[${g.reason}] ${g.openedAt}..${g.closedAt ?? "开放"} points=${g.pointCount}`).join("；"),
    ),
  );
  const boundary = parseTime(dT(30));
  const crossMix = p.state.readings.some(
    (r) => (parseTime(r.observedAt) < boundary && r.generationId === "GEN-new-P-1") || (parseTime(r.observedAt) >= boundary && r.generationId === "GEN-P-old-1" && r.origin !== "cached_batch"),
  );
  checks.push(check("shared-no-curve-stitching", "新旧代际读数没有被拼成一条连续曲线", !crossMix, crossMix ? "发现跨代混点" : "按观察时间严格分代"));

  const r2 = [...p.state.restrictions.values()].find((r) => r.restrictionId === "R2");
  const cf = [...p.state.conflicts.values()].find((c) => c.taskId === I.taskA);
  const dep = [...p.state.deployments.values()].find((d) => d.sourceRestrictionIds.includes("R2"));
  checks.push(
    check(
      "shared-r2-conflict-and-deployment",
      "R2 生效即产生收紧冲突评估与配置部署单",
      !!r2 && cf?.assessment.kind === "TIGHTENED_FEASIBLE" && cf.assessment.envelope.minC === 2 && cf.assessment.envelope.maxC === 6 && !!dep,
      `R2=${!!r2} conflict=${cf?.assessment.kind} envelope=[${cf?.assessment.envelope?.minC},${cf?.assessment.envelope?.maxC}] dep=${dep?.id ?? "无"}`,
    ),
  );
  checks.push(
    check(
      "shared-r2-ack-applied",
      "R2 箱端回执到达后部署才标记 APPLIED，并记录新代际与任务身份",
      dep?.status === "APPLIED" && dep.ack?.generationId === "GEN-new-P-1" && dep.ack?.adoptedTaskId === "JOB-A",
      dep ? `dep=${dep.id} status=${dep.status} ackGen=${dep.ack?.generationId} ackTask=${dep.ack?.adoptedTaskId} appliedAt=${dep.appliedAt}` : "无部署单",
    ),
  );

  const ctrl30 = partyAt(p, { taskId: I.taskA, boxId: I.boxVerified, axis: "TEMP_CONTROL", tick: 30, second: 30 });
  checks.push(check("shared-control-stays-c1-at-30", "tick30 窗口内温控责任仍归原段 C1", ctrl30?.partyId === "C1", JSON.stringify(ctrl30)));
  return checks;
}

function evaluateBranch1(p, reportA) {
  const I = DRILL_IDS;
  const checks = evaluateShared(p, reportA);
  const ho = p.state.handovers.get(I.handoverA);

  const custody30 = partyAt(p, { taskId: I.taskA, boxId: I.boxVerified, axis: "CUSTODY", tick: 30, second: 30 });
  checks.push(check("b1-physical-custody-c2-at-30", "tick30 站点办理后实物保管归 C2", custody30?.partyId === "C2" && custody30.basis === "physical_pickup", JSON.stringify(custody30)));

  const authBefore = p.authorize({ carrierId: "C2", taskId: I.taskA, at: dT(30, 30) });
  checks.push(
    check(
      "b1-c2-limited-permission-window",
      "转接前 C2 只有交接档案/实物保管视角，无全量查看与控制",
      authBefore.scope === "handover_dossier" && authBefore.canViewFull === false && authBefore.canControl === false,
      JSON.stringify({ scope: authBefore.scope, canViewFull: authBefore.canViewFull, canControl: authBefore.canControl, reason: authBefore.reason }),
    ),
  );
  const authC1Before = p.authorize({ carrierId: "C1", taskId: I.taskA, at: dT(30, 30) });
  checks.push(check("b1-c1-retains-full-control-window", "窗口内 C1 仍有完整查看与控制权限", authC1Before.canControl === true && authC1Before.canViewFull === true, authC1Before.scope));

  const dep = [...p.state.deployments.values()].find((d) => d.sourceRestrictionIds.includes("R2"));
  const cf = [...p.state.conflicts.values()].find((c) => c.taskId === I.taskA);
  checks.push(
    check(
      "b1-restricted-run-before-ack",
      "回执前冲突处置为受限运行，且部署未被写成已执行",
      cf?.decision === "RESTRICTED_RUN" && dep.publishedAt <= dT(31) && dep.appliedAt != null && parseTime(dep.appliedAt) >= parseTime(dT(31)),
      `decision=${cf?.decision} depStatus=${dep.status} appliedAt=${dep.appliedAt}`,
    ),
  );

  checks.push(
    check(
      "b1-transfer-at-deadline-31",
      "R2 回执与现场证明齐备后，控制权在截止 tick31 正式转移给 C2（不晚于截止）",
      ho.status === "TRANSFERRED" && ho.transfer?.at === dT(31) && parseTime(ho.transfer.at) <= parseTime(dT(31)),
      `status=${ho.status} transferAt=${ho.transfer?.at} deadline=${dT(31)}`,
    ),
  );
  const ctrlBefore = partyAt(p, { taskId: I.taskA, boxId: I.boxVerified, axis: "TEMP_CONTROL", tick: 30, second: 59 });
  const ctrl31 = partyAt(p, { taskId: I.taskA, boxId: I.boxVerified, axis: "TEMP_CONTROL", tick: 31, second: 30 });
  checks.push(check("b1-control-interval-c2-from-31", "转接前一刻 C1 仍负责，tick31 后责任区间为 C2", ctrlBefore?.partyId === "C1" && ctrl31?.partyId === "C2", `at30:59=${ctrlBefore?.partyId} at31:30=${ctrl31?.partyId}`));

  const authAfter = p.authorize({ carrierId: "C2", taskId: I.taskA, at: dT(31, 30) });
  checks.push(check("b1-c2-full-permission-after-transfer", "正式转接后 C2 获得全量查看与控制目标", authAfter.canViewFull === true && authAfter.canControl === true, authAfter.scope));
  const authC1After = p.authorize({ carrierId: "C1", taskId: I.taskA, at: dT(31, 30) });
  checks.push(check("b1-c1-loses-control-after-transfer", "转接后 C1 不再是控制责任方", authC1After.canControl === false, authC1After.scope));

  const taskB = p.state.tasks.get(I.taskB);
  checks.push(check("b1-job-b-rescheduled-cold8", "分支1：JOB-B 在 tick32 改配备用箱 cold-8", taskB.boxId === "cold-8" && taskB.status === "RESCHEDULED", `box=${taskB.boxId} status=${taskB.status}`));
  const rental = [...p.state.rentals.values()].find((r) => r.taskId === I.taskB && r.boxId === "cold-8");
  checks.push(check("b1-rental-cold8-at-34", "tick34 就储就绪的 cold-8 提出租赁", !!rental && rental.requestedAt === dT(34) && rental.readyAt === dT(34), JSON.stringify(rental ?? null)));
  const leaseCold3ToB = p.state.leases.some((l) => l.taskId === I.taskB && l.boxId === "cold-3");
  checks.push(check("b1-no-b-lease-cold3", "分支1 中 cold-3 没有被租给 B", !leaseCold3ToB, `leases=${p.state.leases.map((l) => `${l.taskId}:${l.boxId}`).join(",")}`));

  const taskA = p.state.tasks.get(I.taskA);
  checks.push(check("b1-job-a-delivered-34-c2", "JOB-A 在 tick34 由 C2 实收签收", taskA.status === "DELIVERED" && taskA.delivery?.at === dT(34) && taskA.delivery.actorCarrierId === "C2", JSON.stringify(taskA.delivery)));
  const box3 = p.state.boxes.get(I.boxVerified);
  const openCustody = p.state.intervals.filter((iv) => iv.boxId === I.boxVerified && iv.axis === "CUSTODY" && iv.to === null);
  checks.push(check("b1-cold3-returned-pool", "cold-3 签收归还后占用状态为 POOL 且无开放保管区间", box3.occupancy.state === "POOL" && openCustody.length === 0, `occupancy=${box3.occupancy.state} openCustody=${openCustody.map((iv) => iv.partyId).join(",") || "无"}`));

  const openCritical = reportA.openAlarms.filter((a) => a.severity === "critical");
  checks.push(check("b1-no-open-critical-alarms", "分支1 结束时无未闭合严重告警", openCritical.length === 0, openCritical.map((a) => a.id).join(",") || "无"));
  checks.push(check("b1-report-next-action-complete", "报告下一步指向任务闭环", reportA.nextAction.code === "TASK_COMPLETE" || reportA.nextAction.code === "RETURN_BOX", reportA.nextAction.code));
  return checks;
}

function evaluateBranch2(p, reportA) {
  const I = DRILL_IDS;
  const checks = evaluateShared(p, reportA);
  const ho = p.state.handovers.get(I.handoverA);

  checks.push(check("b2-ho-withdrawn-for-hold", "C1 选择暂存后，C1→C2 交接被撤回且从未转移", ho.status === "WITHDRAWN" && ho.withdrawal?.reason === "HOLD_AT_PROVEN_SITE" && !ho.transfer, `status=${ho.status} reason=${ho.withdrawal?.reason}`));
  const hold = [...p.state.holdArrangements.values()].find((h) => h.taskId === I.taskA);
  checks.push(check("b2-hold-arrangement-proof", "暂存安排位于 dock-coldroom，窗口 [30,35] 且有 dock-signed 独立证明", !!hold && hold.location === I.site && hold.spanFrom === dT(30) && hold.spanTo === dT(35) && hold.temperatureProof === "dock-signed" && hold.status === "RECEIVED", JSON.stringify(hold ? { location: hold.location, span: [hold.spanFrom, hold.spanTo], proof: hold.temperatureProof, status: hold.status, releases: hold.releasesBox } : null)));

  const ctrl31 = partyAt(p, { taskId: I.taskA, boxId: I.boxVerified, axis: "TEMP_CONTROL", tick: 31, second: 30 });
  checks.push(check("b2-control-to-hold-site-31", "tick31 暂存签收后温控责任归独立证明的暂存点", ctrl31?.partyId === `SITE:${I.site}` && ctrl31.basis === "hold_receipt", JSON.stringify(ctrl31)));
  const custody31 = partyAt(p, { taskId: I.taskA, boxId: I.boxVerified, axis: "CUSTODY", tick: 31, second: 30 });
  checks.push(check("b2-custody-to-site-31", "实物保管同步归暂存点", custody31?.partyId === `SITE:${I.site}`, JSON.stringify(custody31)));

  const box3 = p.state.boxes.get(I.boxVerified);
  const siteHoldIv = p.state.intervals.find((iv) => iv.taskId === I.taskA && iv.axis === "TEMP_CONTROL" && iv.partyId === `SITE:${I.site}`);
  checks.push(
    check(
      "b2-cold3-released-at-31",
      "hold receipt 声明 releases=cold-3：暂存点责任区间在 B 租赁 tick32 时闭合，箱体随后可被 B 租用",
      hold?.releasesBox === true && !!siteHoldIv && siteHoldIv.from === dT(31, 20) && siteHoldIv.to === dT(32) && box3.occupancy.state === "RENTED",
      `hold.releases=${hold?.releasesBox} siteIv=${siteHoldIv ? `${siteHoldIv.from}..${siteHoldIv.to ?? "开放"}` : "无"} finalOccupancy=${box3.occupancy.state}`,
    ),
  );

  const leaseB = p.state.leases.find((l) => l.taskId === I.taskB && l.boxId === I.boxVerified);
  const taskB = p.state.tasks.get(I.taskB);
  const ctrlB32 = partyAt(p, { taskId: I.taskB, boxId: I.boxVerified, axis: "TEMP_CONTROL", tick: 32, second: 30 });
  checks.push(
    check(
      "b2-job-b-leases-cold3-32",
      "tick32 JOB-B 从暂存点租赁 cold-3 并装箱冻结，C3 开始计时段",
      !!leaseB && taskB.status === "IN_TRANSIT" && taskB.frozen?.templateVersion === "R1" && ctrlB32?.partyId === "C3",
      `lease=${leaseB?.id} taskB=${taskB.status} ctrlB@32:30=${ctrlB32?.partyId}`,
    ),
  );

  const missed = p.state.missedHandoffs.find((m) => m.taskId === I.taskA && m.carrierId === "C2");
  checks.push(check("b2-c2-handoff-missed-32", "tick32 记录 C2 接驳窗口错过（截止 31）", !!missed && missed.at === dT(32) && missed.deadlineAt === dT(31), JSON.stringify(missed ?? null)));
  const c2ControlEver = p.state.intervals.some((iv) => iv.taskId === I.taskA && iv.axis === "TEMP_CONTROL" && iv.partyId === "C2");
  checks.push(check("b2-c2-never-controls-a", "C2 从未取得 JOB-A 的温控责任区间", !c2ControlEver, `C2 intervals=${p.state.intervals.filter((iv) => iv.taskId === I.taskA && iv.partyId === "C2").map((iv) => `${iv.axis}:${iv.from}`).join(",") || "无"}`));
  const authC2 = p.authorize({ carrierId: "C2", taskId: I.taskA, at: dT(33) });
  checks.push(check("b2-c2-no-full-access", "错过后 C2 对 JOB-A 无全量权限", authC2.canViewFull === false && authC2.canControl === false, authC2.scope));

  const req = [...p.state.segmentRequests.values()].find((r) => r.taskId === I.taskA);
  const taskA = p.state.tasks.get(I.taskA);
  checks.push(check("b2-rebook-request-33", "tick33 JOB-A 在暂存点提出新承运窗口需求", !!req && req.requestedAt === dT(33) && req.location === I.site && req.status === "OPEN", JSON.stringify(req ?? null)));
  checks.push(check("b2-job-a-held-not-delivered", "JOB-A 处于 HELD 而非已交给 C2/已签收", taskA.status === "HELD" && !taskA.delivery, `status=${taskA.status}`));
  checks.push(check("b2-next-action-arrange-segment", "报告下一步明确为重新安排承运段", reportA.nextAction.code === "ARRANGE_NEW_SEGMENT", `${reportA.nextAction.code}：${reportA.nextAction.title}`));
  return checks;
}

export function runDrillBranch(branchIndex, options = {}) {
  const scenario = options.scenario ?? loadDrillScenario();
  const platform = new Platform();
  seedDrill(platform);
  const trace = [];
  for (const ev of scenario.before) {
    trace.push(handleDrillEvent(platform, ev, { phase: "before" }));
  }
  const branchEvents = scenario.branches[branchIndex];
  if (!Array.isArray(branchEvents)) throw new Error(`分支 ${branchIndex + 1} 不存在`);
  for (const ev of branchEvents) {
    trace.push(handleDrillEvent(platform, ev, { phase: `branch${branchIndex + 1}` }));
  }
  const reportA = platform.getTaskReport("JOB-A");
  const reportB = platform.getTaskReport("JOB-B");
  const checks = branchIndex === 0 ? evaluateBranch1(platform, reportA) : evaluateBranch2(platform, reportA);
  return {
    branch: branchIndex + 1,
    branchName: branchIndex === 0 ? "分支一：实物先行 → R2 回执 → 正式转接 C2" : "分支二：暂存独立证明点 → C2 错过 → 重新安排",
    platform,
    trace,
    reportA,
    reportB,
    checks,
    ok: checks.every((c) => c.passed),
  };
}

export function runAllDrills(options = {}) {
  const scenario = options.scenario ?? loadDrillScenario();
  return [runDrillBranch(0, { scenario }), runDrillBranch(1, { scenario })];
}

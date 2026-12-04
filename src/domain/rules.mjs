// 纯业务规则：时间包络合并、紧急限制匹配、冲突评估、交接接收条件。
// 不依赖 Platform 内部状态结构之外的东西，便于单测。

import { containsHalfOpen, parseTime } from "./time.mjs";

export const EPS = 1e-9;

/** 限制的适用范围匹配。scope: {type:'global'|'box'|'task'|'carrier', id?} */
export function scopeMatches(scope, { boxId, taskId, carrierId }) {
  if (!scope || scope.type === "global") return true;
  switch (scope.type) {
    case "box":
      return scope.id === boxId;
    case "task":
      return scope.id === taskId;
    case "carrier":
      return scope.id === carrierId;
    default:
      return false;
  }
}

/** 返回在 atMs 时刻有效的紧急限制（半开有效期 [validFrom, validTo)）。 */
export function activeRestrictions(state, { boxId, taskId, carrierId, atMs }) {
  const out = [];
  for (const r of state.restrictions.values()) {
    const from = parseTime(r.validFrom);
    const to = parseTime(r.validTo);
    if (from === null || to === null) continue;
    if (atMs < from || atMs >= to) continue;
    if (scopeMatches(r.scope, { boxId, taskId, carrierId })) out.push(r);
  }
  return out.sort((a, b) => parseTime(a.issuedAt) - parseTime(b.issuedAt));
}

/**
 * 把冻结的样本允许范围与全部适用紧急限制做“交集”合并。
 * 交集永远不会放宽任何一条边界 —— 这是安全红线。
 */
export function effectiveEnvelope(frozenAllowed, restrictions) {
  let minC = frozenAllowed?.minC ?? Number.NEGATIVE_INFINITY;
  let maxC = frozenAllowed?.maxC ?? Number.POSITIVE_INFINITY;
  const sources = [];
  if (frozenAllowed) {
    sources.push({ kind: "task_freeze", label: "装箱冻结的样本允许范围", minC: frozenAllowed.minC, maxC: frozenAllowed.maxC });
  }
  for (const r of restrictions) {
    const b = r.envelope ?? {};
    if (Number.isFinite(b.minC)) minC = Math.max(minC, b.minC);
    if (Number.isFinite(b.maxC)) maxC = Math.min(maxC, b.maxC);
    sources.push({
      kind: "emergency",
      restrictionId: r.restrictionId,
      version: r.version,
      label: r.title ?? r.restrictionId,
      minC: b.minC ?? null,
      maxC: b.maxC ?? null,
    });
  }
  const feasible = minC <= maxC + EPS;
  return {
    minC: Number.isFinite(minC) ? Number(minC.toFixed(6)) : null,
    maxC: Number.isFinite(maxC) ? Number(maxC.toFixed(6)) : null,
    feasible,
    sources,
  };
}

/** 评估紧急限制与在途任务冻结范围的冲突形态。 */
export function assessConflict(task, restrictions, atMs) {
  const frozen = task.frozen?.allowed ?? task.draftAllowed;
  const envelope = effectiveEnvelope(frozen, restrictions);
  const fMin = frozen?.minC ?? null;
  const fMax = frozen?.maxC ?? null;
  const tightened =
    (envelope.minC !== null && fMin !== null && envelope.minC > fMin + EPS) ||
    (envelope.maxC !== null && fMax !== null && envelope.maxC < fMax - EPS);
  let kind = "NO_CHANGE";
  if (!envelope.feasible) kind = "DISJOINT";
  else if (tightened) kind = "TIGHTENED_FEASIBLE";
  return { kind, envelope, frozen: { minC: fMin, maxC: fMax }, at: atMs };
}

/** 在责任台账中查找某箱体在 atMs 时刻的某类责任区间。 */
export function findInterval(state, { boxId, taskId = null, axis = "TEMP_CONTROL", atMs }) {
  let hit = null;
  for (const iv of state.intervals) {
    if (iv.axis !== axis || iv.boxId !== boxId) continue;
    if (taskId && iv.taskId !== taskId) continue;
    const from = parseTime(iv.from);
    const to = iv.to ? parseTime(iv.to) : null;
    if (containsHalfOpen(from, to, atMs)) {
      // 理论上区间不重叠；若历史数据出现重叠，取开始时间最晚的一条。
      if (!hit || from > parseTime(hit.from)) hit = iv;
    }
  }
  return hit;
}

export function intervalsForTask(state, taskId, axis = null) {
  return state.intervals
    .filter((iv) => iv.taskId === taskId && (!axis || iv.axis === axis))
    .sort((a, b) => parseTime(a.from) - parseTime(b.from));
}

/** 交接正式转接前的接收条件核对。返回结构化检查清单，不抛异常。 */
export function evaluateAcceptance(state, handover, atMs) {
  const task = state.tasks.get(handover.taskId);
  const box = state.boxes.get(handover.boxId);
  const checks = [];
  const add = (id, label, passed, detail, severity = "block") =>
    checks.push({ id, label, passed: !!passed, detail, severity });

  add(
    "handover_active",
    "交接申请处于可转接状态",
    ["BOTH_CONFIRMED", "PHYSICAL_TAKEN", "FIELD_VERIFIED"].includes(handover.status),
    `当前状态：${handover.status}`,
  );

  if (handover.mode === "CUSTODY_STAGED") {
    add(
      "physical_custody_recorded",
      "站点已实际办理仅接走实物（保管权转移，控制权未动）",
      !!handover.physicalPickup?.at,
      handover.physicalPickup
        ? `实物接收时间 ${handover.physicalPickup.at}，接收方 ${handover.physicalPickup.acceptedByCarrierId ?? handover.toCarrierId}`
        : "缺少实物交接记录",
    );
    add(
      "field_proof_passed",
      "现场已证明箱体温度/控温能力满足承接条件",
      handover.fieldProof?.passed === true,
      handover.fieldProof
        ? `现场证明 ${handover.fieldProof.type} @ ${handover.fieldProof.at}`
        : "尚未提交现场证明（本地读数/实测/冷链证明）",
    );
  } else {
    add(
      "both_parties_confirmed",
      "交接双方均已确认（确认本身不等于转移）",
      !!handover.confirmations?.from?.at && !!handover.confirmations?.to?.at,
      `原段=${handover.confirmations?.from?.at ?? "未确认"}；接驳段=${handover.confirmations?.to?.at ?? "未确认"}`,
    );
  }

  add("probe_generation_known", "探头测量代际身份可核对", !!box?.currentGenerationId, box?.currentGenerationId ? `当前代际 ${box.currentGenerationId}` : "箱体尚无探头代际");

  const active = task ? activeRestrictions(state, { boxId: handover.boxId, taskId: handover.taskId, atMs }) : [];
  const requiredRestrictionIds = new Set(active.map((r) => r.restrictionId));
  if (handover.requiresRestrictionAck) active.forEach((r) => requiredRestrictionIds.add(r.restrictionId));

  if (requiredRestrictionIds.size > 0) {
    const acks = [];
    for (const dep of state.deployments.values()) {
      if (dep.boxId !== handover.boxId || dep.status !== "APPLIED") continue;
      if (parseTime(dep.appliedAt) > atMs) continue;
      for (const rid of dep.sourceRestrictionIds ?? []) {
        if (requiredRestrictionIds.has(rid)) acks.push({ rid, deploymentId: dep.id, appliedAt: dep.appliedAt });
      }
    }
    const acked = new Set(acks.map((a) => a.rid));
    const missing = [...requiredRestrictionIds].filter((rid) => !acked.has(rid));
    add(
      "new_restriction_acknowledged",
      "新限制已有箱端可核对回执并实际应用",
      missing.length === 0,
      missing.length ? `缺少箱端回执的限制：${missing.join(", ")}` : `已回执：${[...acked].join(", ")}`,
    );
  } else {
    add("new_restriction_acknowledged", "无生效中的新限制需要箱端回执", true, "当前时刻无适用紧急限制");
  }

  // 温度证据：现场证明读数或交接窗口内的在域读数。
  const sinceMs = Math.max(parseTime(handover.createdAt), handover.physicalPickup?.at ? parseTime(handover.physicalPickup.at) : 0);
  const recent = state.readings
    .filter((r) => r.boxId === handover.boxId && parseTime(r.observedAt) >= sinceMs)
    .sort((a, b) => parseTime(b.observedAt) - parseTime(a.observedAt));
  const good = recent.find((r) => r.withinEnvelope === true);
  add(
    "temperature_within_envelope",
    "交接窗口内存在落在有效包络内的温度证据",
    !!good || handover.fieldProof?.passed === true,
    good ? `最近合格读数 ${good.observedAt} = ${good.correctedC}°C（代际 ${good.generationId}）` : "窗口内没有可核对的合格温度读数",
  );

  const criticalOpen = [...state.alarms.values()].filter(
    (a) => a.status !== "RESOLVED" && a.severity === "critical" && (a.taskId === handover.taskId || a.boxId === handover.boxId),
  );
  add(
    "no_open_critical_alarms",
    "没有未闭合的严重告警（样本范围/配置拒绝/包络不可行）",
    criticalOpen.length === 0,
    criticalOpen.length ? criticalOpen.map((a) => `${a.id} ${a.title}`).join("；") : "无未闭合严重告警",
  );

  const highOpen = [...state.alarms.values()].filter(
    (a) => a.status !== "RESOLVED" && a.severity === "high" && (a.taskId === handover.taskId || a.boxId === handover.boxId),
  );
  add(
    "open_high_alarms_warning",
    "存在未闭合高优先级告警（不阻断转接，但必须随交接告知）",
    true,
    highOpen.length ? highOpen.map((a) => `${a.id} ${a.title}（${a.status === "ACKNOWLEDGED" ? "已确认" : "未确认"}）`).join("；") : "无",
    "warn",
  );

  const blocking = checks.filter((c) => c.severity === "block" && !c.passed);
  return { ok: blocking.length === 0, checks, blocking };
}

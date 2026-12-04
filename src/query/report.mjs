// 运输人员视图：把事件投影整理成“可解释的运输档案”，而不是原始读数文件。

import { parseTime, formatClock, toISO } from "../domain/time.mjs";
import { findInterval, intervalsForTask, evaluateAcceptance } from "../domain/rules.mjs";

const STATUS_LABEL = {
  DRAFT: "待绑定箱体",
  WAITING_BOX: "等待箱体",
  RESCHEDULED: "已改配箱体",
  IN_TRANSIT: "运输中",
  HELD: "站点暂存",
  DELIVERED: "已签收",
  CANCELLED: "已取消",
};

const HANDOVER_STATUS_LABEL = {
  REQUESTED: "已发起",
  FROM_CONFIRMED: "原段已确认",
  TO_CONFIRMED: "接驳段已确认",
  BOTH_CONFIRMED: "双方已确认（未转移）",
  PHYSICAL_TAKEN: "实物已接走（控制权暂留原段）",
  FIELD_VERIFIED: "现场证明通过",
  FIELD_PROOF_REJECTED: "现场证明未通过",
  TRANSFERRED: "控制权已正式转移",
  WITHDRAWN: "已撤回",
  MISSED: "接驳窗口错过",
};

function ms(v) {
  return parseTime(v) ?? 0;
}

export function deriveNextAction(state, task, asOfMs) {
  const openAlarms = [...state.alarms.values()].filter((a) => a.status !== "RESOLVED" && (a.taskId === task.id || a.boxId === task.boxId));
  const critical = openAlarms.filter((a) => a.severity === "critical");
  const activeHos = [...state.handovers.values()]
    .filter((h) => h.taskId === task.id && !["TRANSFERRED", "WITHDRAWN", "MISSED"].includes(h.status))
    .sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
  const ho = activeHos[0] ?? null;
  const openConflicts = [...state.conflicts.values()].filter((c) => c.taskId === task.id && !c.decision);
  const decidedConflicts = [...state.conflicts.values()].filter((c) => c.taskId === task.id && c.decision).sort((a, b) => ms(b.decisionAt) - ms(a.decisionAt));
  const openRequests = [...state.segmentRequests.values()].filter((r) => r.taskId === task.id && r.status === "OPEN");

  if (task.status === "DELIVERED") {
    const box = state.boxes.get(task.boxId);
    if (box && box.occupancy?.state !== "POOL") {
      return { code: "RETURN_BOX", severity: "info", title: "任务已签收，办理箱体归还", detail: `箱体 ${task.boxId} 仍处于占用状态，请办理回池。`, actions: [{ code: "returnBox", label: "登记箱体归还" }] };
    }
    return { code: "TASK_COMPLETE", severity: "info", title: "运输任务已闭环", detail: "责任段、温度时间线与告警均已归档可查。", actions: [] };
  }

  if (task.quarantined) {
    return {
      code: "ISOLATION_ACTIVE",
      severity: "critical",
      title: "箱体/样本处于隔离状态，禁止继续运输",
      detail: task.quarantine?.reason ?? "紧急限制与冻结范围无可行交集，调度已选择隔离；需安全复核并解除隔离后才能重新安排。",
      actions: [
        { code: "resolveAlarm", label: "闭合相关告警" },
        { code: "liftIsolation", label: "安全复核后解除隔离" },
      ],
    };
  }

  if (critical.length) {
    return {
      code: "CRITICAL_REVIEW_REQUIRED",
      severity: "critical",
      title: "存在未闭合严重告警，必须复核",
      detail: critical.map((a) => `${a.id}：${a.title}`).join("；"),
      actions: [{ code: "ackAlarm", label: "确认告警" }, { code: "resolveAlarm", label: "复核并闭合告警" }],
      alarms: critical.map((a) => a.id),
    };
  }

  if (openConflicts.length) {
    const c = openConflicts[0];
    return {
      code: "CONFLICT_DECISION_REQUIRED",
      severity: "warning",
      title: "紧急限制与在途承诺冲突，等待调度处置",
      detail: `冲突单 ${c.id}：${c.assessment.kind === "DISJOINT" ? "范围不相交" : "范围收紧"}，有效包络 [${c.assessment.envelope.minC}, ${c.assessment.envelope.maxC}]°C。系统不会静默放宽边界，也不会把未回执配置记为已执行。`,
      options: [
        { code: "PENDING_CONFIRMATION", label: "待安全/调度确认" },
        { code: "RESTRICTED_RUN", label: "受限运行（按交集包络）" },
        { code: "ISOLATE", label: "隔离待处" },
      ],
      conflictId: c.id,
    };
  }

  const lastDecision = decidedConflicts[0];
  if (lastDecision?.decision === "PENDING_CONFIRMATION") {
    return { code: "AWAIT_SECURITY_CONFIRMATION", severity: "warning", title: "冲突处置为“待确认”，等待安全部门明确", detail: `冲突单 ${lastDecision.id} 已挂起；在确认前保留任务范围与紧急限制两套边界。`, actions: [{ code: "resolveConflict", label: "给出最终处置" }] };
  }
  if (lastDecision?.decision === "RESTRICTED_RUN") {
    const dep = lastDecision.deploymentId ? state.deployments.get(lastDecision.deploymentId) : null;
    const restrictionPending = dep && dep.status !== "APPLIED";
    if (restrictionPending) {
      return {
        code: "RESTRICTED_RUN_PENDING_RECEIPT",
        severity: "warning",
        title: "按收紧包络受限运行，等待箱端配置回执/现场补证",
        detail: `冲突单 ${lastDecision.id} 决定受限运行；部署单 ${dep?.id ?? "?"} 状态 ${dep?.status ?? "未知"}，箱端尚未确认新限制已执行。`,
        actions: [{ code: "ingestDeviceMessage", label: "录入箱端回执/重连消息" }, { code: "submitFieldProof", label: "提交现场证明" }],
      };
    }
  }

  if (ho) {
    const acceptance = evaluateAcceptance(state, ho, asOfMs);
    if (["REQUESTED", "FROM_CONFIRMED", "TO_CONFIRMED", "BOTH_CONFIRMED"].includes(ho.status)) {
      const missing = acceptance.blocking.map((c) => c.label);
      if (acceptance.ok) {
        return { code: "READY_TO_TRANSFER", severity: "success", title: "接收条件已满足，可以正式转接控制权", detail: "双方确认与接收核对均通过；执行正式转接后新承运段的查看权限与控制目标才生效。", handoverId: ho.id, actions: [{ code: "completeHandover", label: "执行正式转接" }] };
      }
      return {
        code: "HANDOVER_IN_PROGRESS",
        severity: "warning",
        title: `交接进行中（${HANDOVER_STATUS_LABEL[ho.status] ?? ho.status}）`,
        detail: `尚未满足：${missing.join("；") || "无"}。双方点击确认本身不构成责任转移。`,
        handoverId: ho.id,
        checks: acceptance.checks,
        actions: [{ code: "confirmHandover", label: "承运段确认" }, { code: "completeHandover", label: "条件满足后转接" }],
      };
    }
    if (ho.status === "PHYSICAL_TAKEN") {
      return {
        code: "AWAIT_FIELD_PROOF",
        severity: "warning",
        title: "实物已由接驳段接走，控制权仍在原段；等待现场证明",
        detail: `原段 ${ho.fromCarrierId} 仍承担温控责任，只需补交现场证明/箱端回执；接驳段 ${ho.toCarrierId} 已保管实物但尚无完整查看与控制权。`,
        handoverId: ho.id,
        fromGuidance: { carrierId: ho.fromCarrierId, stillResponsible: true, action: "提交现场温度证明并取得新限制箱端回执" },
        toGuidance: { carrierId: ho.toCarrierId, custodyOnly: true, canAcceptControl: false, action: "等待正式转接完成后开始计自己的时段" },
        actions: [{ code: "submitFieldProof", label: "提交现场证明" }, { code: "ingestDeviceMessage", label: "录入配置回执" }],
      };
    }
    if (ho.status === "FIELD_VERIFIED") {
      const acceptance = evaluateAcceptance(state, ho, asOfMs);
      if (acceptance.ok) {
        return { code: "READY_TO_TRANSFER", severity: "success", title: "现场证明通过且接收条件齐备，可正式转接", detail: "执行 completeHandover 后责任、权限与控制目标同时切换。", handoverId: ho.id, actions: [{ code: "completeHandover", label: "执行正式转接" }] };
      }
      return { code: "AWAIT_RESTRICTION_ACK", severity: "warning", title: "现场证明已通过，仍缺新限制箱端回执等条件", detail: acceptance.blocking.map((c) => c.detail).join("；"), handoverId: ho.id, checks: acceptance.checks };
    }
    if (ho.status === "FIELD_PROOF_REJECTED") {
      return { code: "FIELD_PROOF_REJECTED", severity: "critical", title: "现场证明未通过，不能转接", detail: "请重新现场核验温度/控温能力后再次提交证明，或撤回交接改排。", handoverId: ho.id, actions: [{ code: "submitFieldProof", label: "重新提交证明" }, { code: "withdrawHandover", label: "撤回并重新安排" }] };
    }
  }

  const latestTerminal = [...state.handovers.values()].filter((h) => h.taskId === task.id && ["WITHDRAWN", "MISSED"].includes(h.status)).sort((a, b) => ms(b.withdrawal?.at ?? b.transfer?.at ?? b.createdAt) - ms(a.withdrawal?.at ?? a.transfer?.at ?? a.createdAt))[0];

  if (latestTerminal?.returnRequired) {
    return { code: "RETURN_PHYSICAL_GOODS", severity: "warning", title: "交接撤回且实物已在接驳段，需先办理实物退回", detail: `交接 ${latestTerminal.id} 撤回于 ${latestTerminal.withdrawal?.at ?? "?"}；退回原段后才能再次安排下一段。`, handoverId: latestTerminal.id, actions: [{ code: "recordPhysicalReturn", label: "登记实物退回" }, { code: "createHandover", label: "重新安排下一段" }] };
  }

  if (task.status === "HELD" || openRequests.length) {
    return { code: "ARRANGE_NEW_SEGMENT", severity: "warning", title: "任务在暂存点，需要办理新的承运窗口", detail: openRequests[0]?.reason ?? "原交接未完成/已错过；暂存点有独立温度证明，但任务不能记成已交给原接驳段。", actions: [{ code: "createHandover", label: "从暂存点发起新交接" }, { code: "requestNewSegment", label: "登记新运输需求" }] };
  }

  if (task.status === "WAITING_BOX" || task.status === "RESCHEDULED" || task.status === "DRAFT") {
    const rental = [...state.rentals.values()].find((r) => r.taskId === task.id && r.status === "REQUESTED");
    return { code: "WAITING_BOX", severity: "info", title: "任务等待箱体/租赁落实", detail: rental ? `已提出箱体租赁 ${rental.boxId}，约定就绪 ${rental.readyAt ?? "未定"}。` : "任务尚未绑定并冻结箱体。", actions: [{ code: "acceptBoxLease", label: "确认箱体租赁" }, { code: "confirmPacking", label: "装箱确认并冻结" }] };
  }

  if (task.status === "IN_TRANSIT") {
    const ctrl = findInterval(state, { boxId: task.boxId, taskId: task.id, axis: "TEMP_CONTROL", atMs: asOfMs });
    return { code: "IN_TRANSIT", severity: "info", title: `运输中，当前温控责任段：${ctrl?.partyId ?? "未分配"}`, detail: "遥测按观察时间与责任台账自动归因；如到达交接点请发起交接。", actions: [{ code: "createHandover", label: "发起下一段交接" }] };
  }

  return { code: "REVIEW", severity: "warning", title: "需要人工复核", detail: "当前状态没有匹配的自动下一步，请查看时间线与告警。" };
}

export function buildTaskReport(state, taskId, options = {}) {
  const task = state.tasks.get(taskId);
  if (!task) throw new Error(`任务不存在：${taskId}`);
  const asOfMs = options.at ? parseTime(options.at) : state.lastEventAtMs ?? Date.now();

  const responsibility = intervalsForTask(state, taskId).map((iv) => ({
    id: iv.id,
    axis: iv.axis,
    axisLabel: iv.axis === "TEMP_CONTROL" ? "温控责任" : "实物保管",
    partyId: iv.partyId,
    partyType: iv.partyType,
    segmentIndex: iv.segmentIndex,
    from: iv.from,
    to: iv.to,
    current: iv.to === null && iv.fromMs <= asOfMs && (iv.toMs === null || asOfMs < iv.toMs),
    basis: iv.basis,
    handoverId: iv.handoverId,
    note: iv.note,
  }));

  // 温度点（按任务归因；同时保留箱体上属于本任务的点）
  const readings = state.readings
    .filter((r) => r.taskId === taskId || (r.boxId === task.boxId && r.observedAt >= task.createdAt && (!task.delivery || r.observedAt <= task.delivery.at)))
    .sort((a, b) => ms(a.observedAt) - ms(b.observedAt) || a.id.localeCompare(b.id));

  const curves = new Map();
  for (const r of readings) {
    const key = r.generationId ?? "UNATTRIBUTED";
    if (!curves.has(key)) {
      const gen = state.generations.get(key);
      curves.set(key, {
        generationId: key,
        probeId: r.probeId ?? gen?.probeId ?? null,
        seq: r.generationSeq ?? gen?.seq ?? null,
        reason: gen?.reason ?? "unknown",
        calibrationOffsetC: r.calibrationOffsetC ?? gen?.calibration?.offsetC ?? 0,
        openedAt: gen?.openedAt ?? null,
        closedAt: gen?.closedAt ?? null,
        points: [],
        lateCount: 0,
        anomalyCount: 0,
      });
    }
    const c = curves.get(key);
    c.points.push({
      id: r.id,
      at: r.observedAt,
      rawC: r.rawC,
      valueC: r.correctedC,
      withinTask: r.evaluation.withinTask,
      withinEnvelope: r.evaluation.withinEnvelope,
      lateUpload: r.lateUpload,
      lateAcrossGeneration: r.lateAcrossGeneration,
      flags: r.flags,
      carrierId: r.carrierId,
      messageId: r.messageId,
      origin: r.origin,
    });
    if (r.lateUpload) c.lateCount += 1;
    if (r.flags.length) c.anomalyCount += 1;
  }

  const generations = [...state.generations.values()]
    .filter((g) => g.boxId === task.boxId)
    .sort((a, b) => a.openedAtMs - b.openedAtMs)
    .map((g) => ({
      id: g.id,
      probeId: g.probeId,
      seq: g.seq,
      reason: g.reason,
      openedAt: g.openedAt,
      closedAt: g.closedAt,
      calibration: g.calibration,
      pointCount: readings.filter((r) => r.generationId === g.id).length,
      lateCount: readings.filter((r) => r.generationId === g.id && r.lateUpload).length,
    }));

  // 可解释时间线：温度点 + 代际边界 + 策略/配置/交接/告警/操作。
  const timeline = [];
  for (const r of readings) {
    timeline.push({
      order: 10,
      at: r.observedAt,
      kind: "temperature",
      id: r.id,
      title: `温度 ${r.correctedC}°C（原始 ${r.rawC}°C）`,
      generationId: r.generationId,
      probeId: r.probeId,
      carrierId: r.carrierId,
      late: r.lateUpload,
      lateAcrossGeneration: r.lateAcrossGeneration,
      flags: r.flags,
      withinTask: r.evaluation.withinTask,
      withinEnvelope: r.evaluation.withinEnvelope,
      envelope: r.evaluation.envelope,
      activeRestrictionIds: r.evaluation.activeRestrictionIds,
      receivedAt: r.receivedAt,
      detail: explainReading(r, task, state),
    });
  }
  for (const g of generations) {
    timeline.push({ order: 2, at: g.openedAt, kind: "generation_boundary", title: `测量代际开启 ${g.id}（${reasonLabel(g.reason)}，探头 ${g.probeId}#${g.seq}）`, generationId: g.id, detail: g.calibration?.certificate ? `校准证书 ${g.calibration.certificate}，偏移 ${g.calibration.offsetC ?? 0}°C` : `校准偏移 ${g.calibration?.offsetC ?? 0}°C` });
    if (g.closedAt) timeline.push({ order: 3, at: g.closedAt, kind: "generation_closed", title: `测量代际闭合 ${g.id}`, generationId: g.id });
  }
  for (const tpl of state.templates.values()) {
    if (tpl.templateId === task.templateId) {
      timeline.push({ order: 4, at: tpl.issuedAt, kind: "template_version", title: `通用模板版本发布 ${tpl.templateId}@${tpl.version}`, detail: `范围 [${tpl.constraints.minC}, ${tpl.constraints.maxC}]°C；任务冻结版本为 ${task.templateVersion}，后续修订不改写在途承诺` });
    }
  }
  for (const r of state.restrictions.values()) {
    if (scopeIncludesTask(r.scope, task)) {
      timeline.push({ order: 5, at: r.issuedAt, kind: "emergency_restriction", title: `紧急限制生效 ${r.restrictionId}@${r.version}`, detail: `有效期 ${r.validFrom} → ${r.validTo}；包络 [${r.envelope.minC ?? "-∞"}, ${r.envelope.maxC ?? "+∞"}]°C；范围 ${JSON.stringify(r.scope)}` });
    }
  }
  for (const d of state.deployments.values().filter((d) => d.taskId === taskId)) {
    timeline.push({ order: 6, at: d.publishedAt, kind: "config_published", title: `温控配置同步单 ${d.id} 发布（${d.status}）`, detail: `哈希 ${d.configShort}；来源 ${d.sourceRefs.map((s) => `${s.kind}:${s.templateId ?? s.restrictionId}@${s.version ?? ""}`).join(" + ")}` });
    if (d.appliedAt) timeline.push({ order: 6, at: d.appliedAt, kind: "config_applied", title: `箱端回执：配置 ${d.id} 已应用`, detail: `采用任务 ${d.ack?.adoptedTaskId ?? d.taskId}、代际 ${d.ack?.generationId ?? "?"}、模式 ${d.ack?.mode ?? "?"}` });
    if (d.status === "REJECTED") timeline.push({ order: 6, at: d.appliedAt ?? d.publishedAt, kind: "config_rejected", title: `箱体拒绝配置 ${d.id}` });
  }
  for (const h of state.handovers.values().filter((h) => h.taskId === taskId)) {
    timeline.push({ order: 7, at: h.createdAt, kind: "handover_created", title: `交接申请 ${h.id}（${h.mode === "CUSTODY_STAGED" ? "实物先行/控制暂留" : "直接交接"}）：${h.fromCarrierId} → ${h.toCarrierId}`, handoverId: h.id });
    for (const [party, c] of Object.entries(h.confirmations)) {
      if (c?.at) timeline.push({ order: 7, at: c.at, kind: "handover_confirmed", title: `交接${party === "from" ? "原段" : "接驳段"} ${party === "from" ? h.fromCarrierId : h.toCarrierId} 确认`, handoverId: h.id });
    }
    if (h.physicalPickup?.at) timeline.push({ order: 7, at: h.physicalPickup.at, kind: "physical_pickup", title: `站点办理实物接走：${h.physicalPickup.acceptedByCarrierId} 保管实物，控制权暂留 ${h.fromCarrierId}`, handoverId: h.id, detail: h.physicalPickup.location ?? "" });
    if (h.fieldProof?.at) timeline.push({ order: 7, at: h.fieldProof.at, kind: "field_proof", title: `现场证明${h.fieldProof.passed ? "通过" : "未通过"}：${h.fieldProof.type}`, handoverId: h.id, detail: h.fieldProof.documentRef ?? h.fieldProof.note ?? "" });
    if (h.transfer?.at) timeline.push({ order: 8, at: h.transfer.at, kind: "handover_transferred", title: `控制权正式转移：${h.fromCarrierId} → ${h.toCarrierId}`, handoverId: h.id });
    if (h.withdrawal?.at) timeline.push({ order: 8, at: h.withdrawal.at, kind: "handover_withdrawn", title: `交接撤回（${h.withdrawal.byParty}）：${h.withdrawal.reason}`, handoverId: h.id });
  }
  for (const a of state.alarms.values().filter((a) => a.taskId === taskId || a.boxId === task.boxId)) {
    timeline.push({ order: 9, at: a.raisedAt, kind: "alarm", title: `告警 ${a.id} [${severityLabel(a.severity)}] ${a.title}`, detail: a.detail, alarmId: a.id, status: a.status });
    if (a.resolvedAt) timeline.push({ order: 9, at: a.resolvedAt, kind: "alarm_resolved", title: `告警 ${a.id} 已闭合（${a.resolvedBy}）`, detail: a.resolutionNote ?? "" });
  }
  for (const c of state.commands.values().filter((c) => c.taskId === taskId)) {
    timeline.push({ order: 11, at: c.at, kind: "control_command", title: `控制指令 ${c.id}：${c.type}（${c.carrierId}）→ ${c.status}`, detail: JSON.stringify(c.params) });
  }
  for (const arr of state.arrivals.filter((a) => a.taskId === taskId)) {
    timeline.push({ order: 6, at: arr.at, kind: "carrier_arrival", title: `承运段 ${arr.carrierId} 到达装载点${arr.location ? `（${arr.location}）` : ""}` });
  }
  for (const u of state.unloads.filter((u) => u.taskId === taskId)) {
    timeline.push({ order: 6, at: u.at, kind: "physical_unload", title: `箱体 ${u.boxId} 实卸于 ${u.location ?? "?"}` });
  }
  for (const h of state.holdArrangements.values().filter((h) => h.taskId === taskId)) {
    timeline.push({ order: 6, at: h.arrangedAt, kind: "hold_arranged", title: `暂存安排：${h.location}（证明 ${h.temperatureProof ?? "?"}，窗口 ${h.spanFrom}~${h.spanTo ?? "?"}）` });
    if (h.receiptAt) timeline.push({ order: 6, at: h.receiptAt, kind: "hold_received", title: `暂存点签收箱体并承担温控责任（独立证明 ${h.temperatureProof ?? "?"}）${h.releasesBox ? "；箱体占用释放，可另行租赁" : ""}` });
  }
  for (const m of state.missedHandoffs.filter((m) => m.taskId === taskId)) {
    timeline.push({ order: 8, at: m.at, kind: "handoff_missed", title: `接驳窗口错过：${m.carrierId}（截止 ${m.deadlineAt ?? "?"}）` });
  }
  for (const r of state.segmentRequests.values().filter((r) => r.taskId === taskId)) {
    timeline.push({ order: 8, at: r.requestedAt, kind: "segment_requested", title: `申请新承运窗口${r.location ? ` @ ${r.location}` : ""}${r.desiredCarrierId ? `，期望 ${r.desiredCarrierId}` : ""}` });
  }
  if (task.delivery?.at) timeline.push({ order: 12, at: task.delivery.at, kind: "delivered", title: `任务签收：${task.delivery.actorCarrierId ?? "?"}${task.delivery.proof ? `（凭证 ${task.delivery.proof}）` : ""}` });
  for (const box of state.boxes.values()) {
    if (box.id === task.boxId && box.occupancy?.state === "POOL" && task.delivery?.at) {
      timeline.push({ order: 12, at: box.occupancy.at, kind: "box_returned", title: `箱体 ${box.id} 已归还池` });
    }
  }

  timeline.sort((a, b) => ms(a.at) - ms(b.at) || a.order - b.order || String(a.id ?? a.kind).localeCompare(String(b.id ?? b.kind)));

  const alarms = [...state.alarms.values()]
    .filter((a) => a.taskId === taskId || a.boxId === task.boxId)
    .sort((a, b) => ms(b.raisedAt) - ms(a.raisedAt))
    .map((a) => ({ ...a }));
  const openAlarms = alarms.filter((a) => a.status !== "RESOLVED");

  const handovers = [...state.handovers.values()].filter((h) => h.taskId === taskId).sort((a, b) => ms(a.createdAt) - ms(b.createdAt));
  const conflicts = [...state.conflicts.values()].filter((c) => c.taskId === taskId).sort((a, b) => ms(b.openedAt) - ms(a.openedAt));
  const deployments = [...state.deployments.values().filter((d) => d.taskId === taskId)].sort((a, b) => ms(b.publishedAt) - ms(a.publishedAt));
  const adoptionHistory = state.adoptionRecords.filter((a) => a.taskId === taskId || a.boxId === task.boxId).sort((a, b) => ms(b.at) - ms(a.at));

  const nextAction = deriveNextAction(state, task, asOfMs);
  const reconciliation = state.reconciliations.filter((r) => r.taskId === taskId || r.boxId === task.boxId).at(-1) ?? null;

  return {
    generatedAt: toISO(asOfMs),
    task: {
      id: task.id,
      code: task.code,
      status: task.status,
      statusLabel: STATUS_LABEL[task.status] ?? task.status,
      boxId: task.boxId,
      requestedBoxId: task.requestedBoxId,
      sample: task.sample,
      templateId: task.templateId,
      templateVersion: task.templateVersion,
      createdAt: task.createdAt,
      packedAt: task.packedAt,
      frozen: task.frozen ? {
        frozenAt: task.frozen.frozenAt,
        templateId: task.frozen.templateId,
        templateVersion: task.frozen.templateVersion,
        allowed: task.frozen.allowed,
        control: task.frozen.control,
        segments: task.frozen.segments.map((s) => ({ index: s.index, carrierId: s.carrierId, role: s.role, location: s.location, plannedFrom: s.plannedFrom, plannedTo: s.plannedTo })),
      } : null,
      hold: task.hold,
      quarantined: task.quarantined,
      quarantine: task.quarantine,
      delivery: task.delivery,
      requireRestrictionAck: task.requireRestrictionAck,
    },
    responsibility,
    timeline,
    curves: [...curves.values()],
    curveBreaks: Math.max(0, curves.size - 1),
    generations,
    configLineage: deployments.map((d) => ({
      id: d.id,
      status: d.status,
      configShort: d.configShort,
      config: d.config,
      sourceRefs: d.sourceRefs,
      publishedAt: d.publishedAt,
      appliedAt: d.appliedAt,
      ackGenerationId: d.ack?.generationId ?? null,
      ackTaskId: d.ack?.adoptedTaskId ?? null,
      reason: d.reason,
    })),
    adoptionHistory: adoptionHistory.slice(0, 20),
    alarms,
    openAlarms,
    handovers: handovers.map((h) => ({ id: h.id, mode: h.mode, status: h.status, statusLabel: HANDOVER_STATUS_LABEL[h.status] ?? h.status, fromCarrierId: h.fromCarrierId, toCarrierId: h.toCarrierId, createdAt: h.createdAt, deadlineAt: h.deadlineAt, location: h.location, physicalPickup: h.physicalPickup, fieldProof: h.fieldProof, transfer: h.transfer, withdrawal: h.withdrawal, returnRequired: h.returnRequired })),
    conflicts,
    nextAction,
    reconciliation,
    summary: {
      readingCount: readings.length,
      generationCount: curves.size,
      lateReconciled: readings.filter((r) => r.lateAcrossGeneration).length,
      openAlarmCount: openAlarms.length,
      criticalOpenCount: openAlarms.filter((a) => a.severity === "critical").length,
      handoverCount: handovers.length,
      transferred: handovers.some((h) => h.status === "TRANSFERRED"),
    },
  };
}

function reasonLabel(reason) {
  return { initial: "初始安装", replaced: "探头更换", recalibrated: "重新校准" }[reason] ?? reason;
}

function severityLabel(s) {
  return { critical: "严重", high: "高", warning: "警告", info: "信息" }[s] ?? s;
}

function scopeIncludesTask(scope, task) {
  if (!scope || scope.type === "global") return true;
  if (scope.type === "task") return scope.id === task.id;
  if (scope.type === "box") return scope.id === task.boxId || scope.id === task.requestedBoxId;
  return false;
}

function explainReading(r, task, state) {
  const parts = [];
  parts.push(`观察时间 ${r.observedAt}，入口接收 ${r.receivedAt}${r.lateUpload ? "（迟到上传）" : ""}`);
  parts.push(`归代 ${r.generationId ?? "无法归代"}${r.lateAcrossGeneration ? "：该代际已闭合后才上传，已留在旧代际" : ""}`);
  parts.push(`归因责任段 ${r.carrierId ?? "责任缺口"}`);
  if (r.evaluation.frozenRange) parts.push(`冻结范围 [${r.evaluation.frozenRange.minC}, ${r.evaluation.frozenRange.maxC}]°C ${r.withinTask ? "内" : "外"}`);
  if (r.evaluation.activeRestrictionIds.length) parts.push(`适用紧急限制 ${r.evaluation.activeRestrictionIds.join(",")}，有效包络 [${r.evaluation.envelope.minC}, ${r.evaluation.envelope.maxC}]°C`);
  if (r.flags.length) parts.push(`核对标记：${r.flags.join(",")}`);
  return parts.join("；");
}

export { formatClock };

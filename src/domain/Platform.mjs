// 冷链温控箱运输交接平台：事件溯源 + 命令入口。
// 所有公开方法都接收单个输入对象（含可选 at，ISO/毫秒），便于 CLI、HTTP、回放共用。

import { EventStore } from "../store/EventStore.mjs";
import { DomainError, assert } from "./errors.mjs";
import { sha256 } from "./hash.mjs";
import {
  activeRestrictions,
  assessConflict,
  effectiveEnvelope,
  evaluateAcceptance,
  findInterval,
  scopeMatches,
} from "./rules.mjs";
import { parseTime, toISO } from "./time.mjs";
import { buildTaskReport } from "../query/report.mjs";

const LATE_THRESHOLD_MS = 5 * 60_000;

export function createInitialState() {
  return {
    lastEventAtMs: null,
    counters: {},
    carriers: new Map(),
    sites: new Map(),
    siteConfirmations: [],
    arrivals: [],
    unloads: [],
    boxes: new Map(),
    probes: new Map(),
    generations: new Map(),
    templates: new Map(), // `${templateId}@${version}`
    restrictions: new Map(), // `${restrictionId}@${version}`
    tasks: new Map(),
    handovers: new Map(),
    alarms: new Map(),
    deployments: new Map(),
    commands: new Map(),
    conflicts: new Map(),
    rentals: new Map(),
    segmentRequests: new Map(),
    holdArrangements: new Map(),
    leases: [],
    missedHandoffs: [],
    adoptionRecords: [],
    reconciliations: [],
    readings: [],
    ingestRecords: [],
    intervals: [],
    messageIds: new Set(),
    ingestEventIds: new Set(),
  };
}

export class Platform {
  constructor({ store } = {}) {
    this.store = store ?? new EventStore();
    this.state = createInitialState();
    for (const event of this.store.events) this._reduce(event);
  }

  // ---------- 基础设施 ----------

  _alloc(key, prefix) {
    const n = (this.state.counters[key] ?? 0) + 1;
    this.state.counters[key] = n;
    return `${prefix}-${n}`;
  }

  _emit(type, payload, at) {
    const atMs = parseTime(at) ?? Date.now();
    const event = { seq: this.store.events.length + 1, type, at: toISO(atMs), payload };
    this.store.append(event);
    this._reduce(event);
    return event;
  }

  _reduce(event) {
    return reduceEvent(this.state, event);
  }

  _makeInterval(spec, atMs) {
    return {
      id: this._alloc("interval", "IV"),
      axis: spec.axis,
      boxId: spec.boxId,
      taskId: spec.taskId,
      partyId: spec.partyId,
      partyType: spec.partyType ?? "CARRIER",
      segmentIndex: spec.segmentIndex ?? null,
      from: toISO(atMs),
      fromMs: atMs,
      to: null,
      toMs: null,
      basis: spec.basis,
      handoverId: spec.handoverId ?? null,
      note: spec.note ?? null,
    };
  }

  _applyIntervalPlan(plan, atISO) {
    const atMs = parseTime(atISO);
    for (const close of plan.close ?? []) {
      for (const iv of this.state.intervals) {
        if (iv.to !== null) continue;
        if (close.axis && iv.axis !== close.axis) continue;
        if (close.taskId && iv.taskId !== close.taskId) continue;
        if (close.boxId && iv.boxId !== close.boxId) continue;
        if (close.partyId && iv.partyId !== close.partyId) continue;
        iv.to = atISO;
        iv.toMs = atMs;
      }
    }
    for (const open of plan.open ?? []) {
      this.state.intervals.push(open);
    }
  }

  _raiseAlarm(input) {
    const { dedupKey, severity, type, title, detail, at, taskId = null, boxId = null, readingId = null } = input;
    const atMs = parseTime(at) ?? Date.now();
    const existing = [...this.state.alarms.values()].find((a) => a.dedupKey === dedupKey && a.status !== "RESOLVED");
    if (existing) {
      this._emit(
        "alarm_occurrence",
        { alarmId: existing.id, at: toISO(atMs), readingId, detail },
        atMs,
      );
      return this.state.alarms.get(existing.id);
    }
    const id = this._alloc("alarm", "ALM");
    const alarm = {
      id,
      dedupKey,
      type,
      severity,
      title,
      detail,
      status: "OPEN",
      raisedAt: toISO(atMs),
      lastAt: toISO(atMs),
      occurrences: 1,
      taskId,
      boxId,
      readingIds: readingId ? [readingId] : [],
      acknowledgedAt: null,
      resolvedAt: null,
      resolvedBy: null,
      resolutionNote: null,
    };
    this._emit("alarm_raised", { alarm }, atMs);
    return this.state.alarms.get(id);
  }

  // ---------- 基础资料入口 ----------

  registerCarrier(input = {}) {
    const { id, name = id, at } = input;
    assert(id, "INVALID_INPUT", "承运段 id 必填");
    if (this.state.carriers.has(id)) return this.state.carriers.get(id);
    const carrier = { id, name, kind: "CARRIER", registeredAt: toISO(parseTime(at) ?? Date.now()) };
    this._emit("carrier_registered", { carrier }, at);
    return carrier;
  }

  registerSite(input = {}) {
    const { id, name = id, location = id, temperatureProof = null, at } = input;
    assert(id, "INVALID_INPUT", "站点 id 必填");
    if (this.state.sites.has(id)) return this.state.sites.get(id);
    const site = { id, name, location, temperatureProof, kind: "HOLD_SITE", registeredAt: toISO(parseTime(at) ?? Date.now()) };
    this._emit("site_registered", { site }, at);
    return site;
  }

  registerBox(input = {}) {
    const { id, kind = "cold_chain_box", hardwareEpoch = null, at } = input;
    assert(id, "INVALID_INPUT", "箱体 id 必填");
    if (this.state.boxes.has(id)) return this.state.boxes.get(id);
    const box = {
      id,
      kind,
      hardwareEpoch,
      registeredAt: toISO(parseTime(at) ?? Date.now()),
      online: false,
      lastSeenAt: null,
      offlineSince: null,
      currentProbeId: null,
      currentGenerationId: null,
      controllerAdoption: null,
      occupancy: { state: "POOL", taskId: null, at: toISO(parseTime(at) ?? Date.now()) },
    };
    this._emit("box_registered", { box }, at);
    return box;
  }

  registerProbe(input = {}) {
    const { id, serial = id, boxId = null, model = "PT100", installedAt = null, calibration = null, at } = input;
    assert(id, "INVALID_INPUT", "探头 id（序列号）必填");
    const atMs = parseTime(at) ?? Date.now();
    if (!this.state.probes.has(id)) {
      const probe = { id, serial, model, boxId, installedAt: installedAt ? toISO(parseTime(installedAt)) : toISO(atMs), generationSeq: 1 };
      this._emit("probe_registered", { probe }, atMs);
      const genId = `GEN-${id}-1`;
      const generation = {
        id: genId,
        probeId: id,
        seq: 1,
        reason: "initial",
        boxId: boxId ?? null,
        openedAt: toISO(parseTime(installedAt) ?? atMs),
        openedAtMs: parseTime(installedAt) ?? atMs,
        closedAt: null,
        closedAtMs: null,
        calibration: calibration ?? { offsetC: 0 },
      };
      this._emit("generation_opened", { generation }, generation.openedAt);
      if (boxId && this.state.boxes.has(boxId)) {
        this._emit("probe_mounted", { boxId, probeId: id, generationId: genId }, generation.openedAt);
      }
    }
    return this.state.probes.get(id);
  }

  publishTemplateVersion(input = {}) {
    const { templateId, version, issuedAt = null, at, constraints, control = null } = input;
    assert(templateId && version, "INVALID_INPUT", "templateId 与 version 必填");
    assert(constraints && Number.isFinite(constraints.minC) && Number.isFinite(constraints.maxC), "INVALID_INPUT", "模板必须包含 minC/maxC");
    const key = `${templateId}@${version}`;
    if (this.state.templates.has(key)) return this.state.templates.get(key);
    const tpl = {
      templateId,
      version,
      issuedAt: toISO(parseTime(issuedAt ?? at) ?? Date.now()),
      constraints: { minC: constraints.minC, maxC: constraints.maxC },
      control: control ?? { mode: "COOL", setpointC: (constraints.minC + constraints.maxC) / 2 },
    };
    this._emit("template_version_published", { template: tpl }, tpl.issuedAt);
    return tpl;
  }

  publishEmergencyRestriction(input = {}) {
    const {
      restrictionId,
      version = "v1",
      title = restrictionId,
      at,
      issuedAt = null,
      validFrom,
      validTo,
      scope = { type: "global" },
      envelope = {},
      control = null,
      severity = "HIGH",
    } = input;
    assert(restrictionId, "INVALID_INPUT", "restrictionId 必填");
    const fromMs = parseTime(validFrom ?? at);
    const toMs = parseTime(validTo);
    assert(fromMs !== null && toMs !== null && fromMs < toMs, "INVALID_TIME", "紧急限制必须有有效期限 [validFrom, validTo)");
    assert(Number.isFinite(envelope.minC) || Number.isFinite(envelope.maxC), "INVALID_INPUT", "紧急限制必须给出至少一个温度边界");
    const key = `${restrictionId}@${version}`;
    if (this.state.restrictions.has(key)) return this.state.restrictions.get(key);
    const restriction = {
      restrictionId,
      version,
      title,
      kind: "emergency_limit",
      issuedAt: toISO(parseTime(issuedAt ?? at) ?? Date.now()),
      validFrom: toISO(fromMs),
      validTo: toISO(toMs),
      scope,
      envelope: { minC: envelope.minC ?? null, maxC: envelope.maxC ?? null },
      control,
      severity,
    };
    this._emit("emergency_restriction_published", { restriction }, at ?? fromMs);

    // 发布即对所有在途且范围匹配的冻结任务产生冲突评估与配置部署单（尚未送达绝不写成已应用）。
    for (const task of [...this.state.tasks.values()]) {
      if (!task.frozen || !["IN_TRANSIT", "HELD"].includes(task.status)) continue;
      if (!task.boxId) continue;
      if (!scopeMatches(scope, { boxId: task.boxId, taskId: task.id })) continue;
      const dep = this._publishConfigSync({ taskId: task.id, at: fromMs, reason: `emergency:${restrictionId}` });
      this._openConflict({ task, atMs: fromMs, deploymentId: dep?.id ?? null, reason: `紧急限制 ${restrictionId} 生效` });
    }
    return restriction;
  }

  confirmHoldLocation(input = {}) {
    const { location, siteId = location, taskId = null, spanFrom, spanTo, temperatureProof = null, proofRef = null, at } = input;
    const rec = {
      id: this._alloc("siteConfirmation", "HLC"),
      location,
      siteId,
      taskId,
      spanFrom: spanFrom ? toISO(parseTime(spanFrom)) : null,
      spanTo: spanTo ? toISO(parseTime(spanTo)) : null,
      temperatureProof,
      proofRef,
      at: toISO(parseTime(at) ?? Date.now()),
    };
    this._emit("hold_location_confirmed", { confirmation: rec }, rec.at);
    if (this.state.sites.has(siteId)) {
      this._emit("site_updated", { siteId, patch: { temperatureProof: temperatureProof ?? this.state.sites.get(siteId).temperatureProof } }, rec.at);
    }
    return rec;
  }

  // ---------- 任务与装箱冻结 ----------

  createTask(input = {}) {
    const {
      id,
      code = id,
      boxId = null,
      requestedBoxId = null,
      sample = null,
      templateId,
      templateVersion,
      allowed = null,
      control = null,
      segments = [],
      requireRestrictionAck = false,
      at,
    } = input;
    assert(id, "INVALID_INPUT", "task id 必填");
    assert(templateId && templateVersion, "INVALID_INPUT", "任务必须绑定模板 templateId@version");
    assert(Array.isArray(segments) && segments.length > 0, "INVALID_INPUT", "任务必须包含责任段 segments");
    if (this.state.tasks.has(id)) return this.state.tasks.get(id);
    const tpl = this.state.templates.get(`${templateId}@${templateVersion}`);
    const segMs = segments.map((s, i) => ({
      index: s.index ?? i,
      carrierId: s.carrierId,
      role: s.role ?? `责任段 ${i + 1}`,
      location: s.location ?? null,
      plannedFrom: toISO(parseTime(s.plannedFrom)),
      plannedTo: s.plannedTo ? toISO(parseTime(s.plannedTo)) : null,
      plannedFromMs: parseTime(s.plannedFrom),
      plannedToMs: s.plannedTo ? parseTime(s.plannedTo) : null,
    }));
    const task = {
      id,
      code,
      boxId,
      requestedBoxId: requestedBoxId ?? boxId,
      sample: sample ?? { type: "biological_sample" },
      templateId,
      templateVersion,
      draftAllowed: allowed ?? tpl?.constraints ?? null,
      draftControl: control ?? tpl?.control ?? null,
      segments: segMs,
      requireRestrictionAck: !!requireRestrictionAck,
      status: boxId ? "DRAFT" : "WAITING_BOX",
      createdAt: toISO(parseTime(at) ?? Date.now()),
      packedAt: null,
      frozen: null,
      hold: null,
      quarantined: false,
      quarantine: null,
      currentSegmentIndex: 0,
      delivery: null,
    };
    assert(task.draftAllowed, "TEMPLATE_NOT_FOUND", `模板 ${templateId}@${templateVersion} 尚未发布，无法确定样本允许范围`);
    this._emit("task_created", { task }, task.createdAt);
    return task;
  }

  /** 装箱确认：冻结样本允许范围与责任段快照。此后通用模板修订不得改写本任务。 */
  confirmPacking(input = {}) {
    const { taskId, at, actorCarrierId = null, note = null } = input;
    const task = this.state.tasks.get(taskId);
    assert(task, "TASK_NOT_FOUND", `任务不存在：${taskId}`);
    assert(task.boxId && this.state.boxes.has(task.boxId), "TASK_WAITING_BOX", "任务尚未绑定箱体，不能装箱冻结");
    if (task.frozen) return task;
    const atMs = parseTime(at) ?? Date.now();
    const tpl = this.state.templates.get(`${task.templateId}@${task.templateVersion}`);
    const frozen = {
      frozenAt: toISO(atMs),
      templateId: task.templateId,
      templateVersion: task.templateVersion,
      templateIssuedAt: tpl?.issuedAt ?? null,
      allowed: { ...task.draftAllowed },
      control: { ...(task.draftControl ?? tpl?.control ?? {}) },
      segments: task.segments.map((s) => ({ ...s })),
      note,
    };
    const first = task.segments[0];
    const controlIv = this._makeInterval(
      { axis: "TEMP_CONTROL", boxId: task.boxId, taskId, partyId: first.carrierId, segmentIndex: first.index, basis: "packing_confirmed", note: "装箱确认冻结责任段" },
      atMs,
    );
    const custodyIv = this._makeInterval(
      { axis: "CUSTODY", boxId: task.boxId, taskId, partyId: first.carrierId, segmentIndex: first.index, basis: "packing_confirmed" },
      atMs,
    );
    this._emit(
      "task_packed",
      { taskId, frozen, actorCarrierId, intervalPlan: { close: [], open: [controlIv, custodyIv] } },
      atMs,
    );
    return this.state.tasks.get(taskId);
  }

  assignBox(input = {}) {
    const { taskId, boxId, at } = input;
    const task = this.state.tasks.get(taskId);
    assert(task && this.state.boxes.has(boxId), "NOT_FOUND", "任务或箱体不存在");
    const atMs = parseTime(at) ?? Date.now();
    this._emit("box_assigned", { taskId, boxId, at: toISO(atMs) }, atMs);
    return this.state.tasks.get(taskId);
  }

  rescheduleTaskBox(input = {}) {
    const { taskId, toBoxId, at, reason = null } = input;
    const task = this.state.tasks.get(taskId);
    assert(task && this.state.boxes.has(toBoxId), "NOT_FOUND", "任务或目标箱体不存在");
    const atMs = parseTime(at) ?? Date.now();
    this._emit("task_box_rescheduled", { taskId, fromBoxId: task.boxId ?? task.requestedBoxId, toBoxId, reason }, atMs);
    return this.state.tasks.get(taskId);
  }

  acceptBoxLease(input = {}) {
    const { taskId, boxId, carrierId, at, note = null } = input;
    const task = this.state.tasks.get(taskId);
    assert(task && this.state.boxes.has(boxId), "NOT_FOUND", "任务或箱体不存在");
    const atMs = parseTime(at) ?? Date.now();
    const id = this._alloc("lease", "LSE");
    const lease = { id, taskId, boxId, carrierId: carrierId ?? task.segments[0]?.carrierId ?? null, at: toISO(atMs), note, status: "ACCEPTED" };
    // 租赁通常发生在箱体处于暂存点/池状态：闭合该箱体上仍开放的旧责任区间，避免台账重叠。
    const intervalPlan = { close: [{ axis: "TEMP_CONTROL", boxId }, { axis: "CUSTODY", boxId }], open: [] };
    this._emit("box_lease_accepted", { lease, intervalPlan }, atMs);
    return lease;
  }

  requestRental(input = {}) {
    const { boxId, taskId = null, at, readyAt = null, provider = "rental-pool", note = null } = input;
    assert(this.state.boxes.has(boxId), "BOX_NOT_FOUND", `箱体不存在：${boxId}`);
    const atMs = parseTime(at) ?? Date.now();
    const id = this._alloc("rental", "RNT");
    const rental = { id, boxId, taskId, provider, requestedAt: toISO(atMs), readyAt: readyAt ? toISO(parseTime(readyAt)) : null, status: "REQUESTED", note };
    this._emit("rental_requested", { rental }, atMs);
    return rental;
  }

  recordCarrierArrival(input = {}) {
    const { carrierId, taskId, boxId = null, location = null, at, note = null } = input;
    const atMs = parseTime(at) ?? Date.now();
    const rec = { id: this._alloc("arrival", "ARR"), carrierId, taskId, boxId, location, at: toISO(atMs), note };
    this._emit("carrier_arrived", { arrival: rec }, atMs);
    return rec;
  }

  // ---------- 探头代际 ----------

  replaceProbe(input = {}) {
    const { boxId, oldProbeId = null, newProbeId, serial = null, model = "PT100", calibration = null, at, reason = "replaced" } = input;
    const box = this.state.boxes.get(boxId);
    assert(box, "BOX_NOT_FOUND", `箱体不存在：${boxId}`);
    assert(newProbeId, "INVALID_INPUT", "新探头 id 必填");
    const atMs = parseTime(at) ?? Date.now();

    let newProbe = this.state.probes.get(newProbeId);
    if (!newProbe) {
      newProbe = { id: newProbeId, serial: serial ?? newProbeId, model, boxId, installedAt: toISO(atMs), generationSeq: 0 };
      this._emit("probe_registered", { probe: newProbe }, atMs);
    }
    const closedGenerationId = box.currentGenerationId;
    const seq = (newProbe.generationSeq ?? 0) + 1;
    const genId = `GEN-${newProbeId}-${seq}`;
    const generation = {
      id: genId,
      probeId: newProbeId,
      seq,
      reason,
      boxId,
      openedAt: toISO(atMs),
      openedAtMs: atMs,
      closedAt: null,
      closedAtMs: null,
      calibration: calibration ?? { offsetC: 0 },
    };
    this._emit("probe_generation_changed", { boxId, at: toISO(atMs), reason, closedGenerationId, probe: { id: newProbeId, serial: serial ?? newProbe.serial, model }, generation }, atMs);
    return { probe: this.state.probes.get(newProbeId), generation: this.state.generations.get(genId) };
  }

  calibrateProbe(input = {}) {
    const { probeId, boxId = null, offsetC = 0, certificate = null, at, note = null } = input;
    const probe = this.state.probes.get(probeId);
    assert(probe, "PROBE_NOT_FOUND", `探头不存在：${probeId}`);
    const targetBoxId = boxId ?? probe.boxId ?? this._boxOfCurrentGeneration(probeId);
    assert(targetBoxId && this.state.boxes.has(targetBoxId), "BOX_NOT_FOUND", "校准需要明确的在装箱体");
    const atMs = parseTime(at) ?? Date.now();
    const seq = (probe.generationSeq ?? 1) + 1;
    const genId = `GEN-${probeId}-${seq}`;
    const closedGenerationId = this.state.boxes.get(targetBoxId)?.currentGenerationId ?? null;
    const generation = {
      id: genId,
      probeId,
      seq,
      reason: "recalibrated",
      boxId: targetBoxId,
      openedAt: toISO(atMs),
      openedAtMs: atMs,
      closedAt: null,
      closedAtMs: null,
      calibration: { offsetC: Number(offsetC), certificate, note },
    };
    this._emit("probe_generation_changed", { boxId: targetBoxId, at: toISO(atMs), reason: "recalibrated", closedGenerationId, probe: { id: probeId }, generation }, atMs);
    return { generation: this.state.generations.get(genId) };
  }

  _boxOfCurrentGeneration(probeId) {
    for (const g of this.state.generations.values()) {
      if (g.probeId === probeId && g.closedAt === null) return g.boxId;
    }
    return null;
  }

  // ---------- 配置同步 ----------

  _computeDesired(task, atMs) {
    const active = activeRestrictions(this.state, { boxId: task.boxId, taskId: task.id, atMs });
    const envelope = effectiveEnvelope(task.frozen.allowed, active);
    const baseControl = task.frozen.control ?? {};
    const setpointC = Number.isFinite(baseControl.setpointC)
      ? baseControl.setpointC
      : envelope.feasible
        ? (envelope.minC + envelope.maxC) / 2
        : null;
    const configBody = {
      envelope: { minC: envelope.minC, maxC: envelope.maxC },
      control: { mode: baseControl.mode ?? "COOL", setpointC: setpointC === null ? null : Number(setpointC.toFixed(3)) },
    };
    return { active, envelope, configBody, configHash: sha256(configBody) };
  }

  _publishConfigSync({ taskId, at, reason = null, deploymentId = null }) {
    const task = this.state.tasks.get(taskId);
    assert(task?.frozen, "TASK_NOT_FROZEN", `任务 ${taskId} 尚未装箱冻结，不能同步配置`);
    const atMs = parseTime(at) ?? Date.now();
    const { active, configBody, configHash } = this._computeDesired(task, atMs);

    const sameHash = [...this.state.deployments.values()].filter((d) => d.boxId === task.boxId && d.configHash === configHash);
    const applied = sameHash.find((d) => d.status === "APPLIED");
    if (applied) return { ...applied, reused: true };
    const pending = sameHash.find((d) => d.status === "PUBLISHED" || d.status === "DELIVERED");
    if (pending) return pending;

    const id = deploymentId ?? this._alloc("deployment", "DEP");
    const dep = {
      id,
      taskId,
      boxId: task.boxId,
      configHash,
      configShort: configHash.slice(0, 12),
      config: configBody,
      sourceRefs: [{ kind: "task_freeze", templateId: task.templateId, version: task.templateVersion }, ...active.map((r) => ({ kind: "emergency", restrictionId: r.restrictionId, version: r.version }))],
      sourceRestrictionIds: active.map((r) => r.restrictionId),
      status: "PUBLISHED", // PUBLISHED -> DELIVERED -> APPLIED；未收到箱端回执前不得前进
      reason,
      publishedAt: toISO(atMs),
      deliveredAt: null,
      appliedAt: null,
      ack: null,
    };
    this._emit("config_deployment_published", { deployment: dep }, atMs);
    this._raiseAlarm({
      dedupKey: `CONFIG_PENDING:${id}`,
      severity: "warning",
      type: "CONFIG_DELIVERY_PENDING",
      title: "温控配置已发布但箱端尚无回执",
      detail: `部署单 ${id}（配置 ${dep.configShort}）等待箱体 ${task.boxId} 回执；断网期间箱体继续运行最近一次已应用配置。`,
      at: atMs,
      taskId,
      boxId: task.boxId,
    });
    return this.state.deployments.get(id);
  }

  syncConfig(input = {}) {
    return this._publishConfigSync(input);
  }

  _openConflict({ task, atMs, deploymentId = null, reason }) {
    const active = activeRestrictions(this.state, { boxId: task.boxId, taskId: task.id, atMs });
    const assessment = assessConflict(task, active, atMs);
    if (assessment.kind === "NO_CHANGE") return null;
    const id = this._alloc("conflict", "CF");
    const conflict = {
      id,
      taskId: task.id,
      boxId: task.boxId,
      openedAt: toISO(atMs),
      reason,
      assessment: { kind: assessment.kind, envelope: assessment.envelope, frozen: assessment.frozen },
      deploymentId,
      decision: null, // PENDING_CONFIRMATION | RESTRICTED_RUN | ISOLATE
      decisionAt: null,
      decisionBy: null,
      note: null,
    };
    this._emit("conflict_opened", { conflict }, atMs);
    if (assessment.kind === "DISJOINT") {
      this._raiseAlarm({
        dedupKey: `CONFLICT_UNFEASIBLE:${id}`,
        severity: "critical",
        type: "CONFLICT_ENVELOPE_DISJOINT",
        title: "紧急限制与冻结温度范围无可行交集",
        detail: `任务 ${task.id} 冻结范围 [${assessment.frozen.minC}, ${assessment.frozen.maxC}]°C 与紧急包络 [${assessment.envelope.minC}, ${assessment.envelope.maxC}]°C 不相交；不得静默放宽，需调度选择待确认/受限运行/隔离。`,
        at: atMs,
        taskId: task.id,
        boxId: task.boxId,
      });
    }
    return this.state.conflicts.get(id);
  }

  resolveConflict(input = {}) {
    const { conflictId, decision, actor = "dispatch", at, note = null } = input;
    const cf = this.state.conflicts.get(conflictId);
    assert(cf, "CONFLICT_NOT_FOUND", `冲突单不存在：${conflictId}`);
    assert(["PENDING_CONFIRMATION", "RESTRICTED_RUN", "ISOLATE"].includes(decision), "INVALID_DECISION", "处置必须是 PENDING_CONFIRMATION / RESTRICTED_RUN / ISOLATE");
    const atMs = parseTime(at) ?? Date.now();
    this._emit("conflict_resolved", { conflictId, decision, actor, note }, atMs);
    if (decision === "ISOLATE") {
      this._emit(
        "task_quarantined",
        { taskId: cf.taskId, conflictId, since: toISO(atMs), reason: note ?? "紧急限制与在途范围冲突，调度决定隔离" },
        atMs,
      );
    }
    return this.state.conflicts.get(conflictId);
  }

  liftIsolation(input = {}) {
    const { taskId, actor = "security", at, note = "限制解除/复核通过" } = input;
    const task = this.state.tasks.get(taskId);
    assert(task, "TASK_NOT_FOUND", `任务不存在：${taskId}`);
    const atMs = parseTime(at) ?? Date.now();
    for (const alarm of [...this.state.alarms.values()]) {
      if (alarm.taskId === taskId && alarm.status !== "RESOLVED" && ["CONFLICT_ENVELOPE_DISJOINT", "CONFLICT_ISOLATION"].includes(alarm.type)) {
        this.resolveAlarm({ alarmId: alarm.id, actor, at: atMs, note });
      }
    }
    this._emit("isolation_lifted", { taskId, actor, note }, atMs);
    return this.state.tasks.get(taskId);
  }

  // ---------- 交接 ----------

  createHandover(input = {}) {
    const {
      id = null,
      taskId,
      fromCarrierId = null,
      toCarrierId,
      mode = "DIRECT", // DIRECT：双方确认后一次转移；CUSTODY_STAGED：先实物保管、后控制权
      at,
      deadlineAt = null,
      plannedAt = null,
      location = null,
      segmentIndex = null,
      requiresRestrictionAck = false,
      note = null,
    } = input;
    const task = this.state.tasks.get(taskId);
    assert(task?.frozen, "TASK_NOT_FROZEN", `任务 ${taskId} 未装箱冻结，不能创建交接`);
    assert(toCarrierId, "INVALID_INPUT", "接驳承运段 toCarrierId 必填");
    const atMs = parseTime(at) ?? Date.now();
    const active = [...this.state.handovers.values()].find(
      (h) => h.taskId === taskId && ["REQUESTED", "FROM_CONFIRMED", "TO_CONFIRMED", "BOTH_CONFIRMED", "PHYSICAL_TAKEN", "FIELD_VERIFIED", "FIELD_PROOF_REJECTED"].includes(h.status),
    );
    assert(!active, "ACTIVE_HANDOVER_EXISTS", `任务 ${taskId} 已有进行中的交接 ${active?.id ?? "?"}（${active?.status ?? "?"}）；撤回/闭合后才能再次安排`);

    const ctrl = findInterval(this.state, { boxId: task.boxId, taskId, axis: "TEMP_CONTROL", atMs });
    const from = fromCarrierId ?? ctrl?.partyId ?? task.segments[task.currentSegmentIndex]?.carrierId;
    const segIndex = segmentIndex ?? task.segments.find((s) => s.carrierId === toCarrierId)?.index ?? (task.currentSegmentIndex ?? 0) + 1;
    const handoverId = id ?? this._alloc("handover", "HO");
    const handover = {
      id: handoverId,
      taskId,
      boxId: task.boxId,
      fromCarrierId: from,
      toCarrierId,
      mode,
      segmentIndex: segIndex,
      status: "REQUESTED",
      createdAt: toISO(atMs),
      at: toISO(atMs),
      deadlineAt: deadlineAt ? toISO(parseTime(deadlineAt)) : null,
      plannedAt: plannedAt ? toISO(parseTime(plannedAt)) : null,
      location,
      requiresRestrictionAck: !!requiresRestrictionAck || task.requireRestrictionAck,
      confirmations: { from: null, to: null },
      physicalPickup: null,
      fieldProof: null,
      transfer: null,
      withdrawal: null,
      returnRequired: false,
      custodyState: "WITH_FROM",
      note,
    };
    this._emit("handover_created", { handover }, atMs);
    return this.state.handovers.get(handoverId);
  }

  confirmHandover(input = {}) {
    const { handoverId, party, at, actorCarrierId = null, userId = null, note = null } = input;
    const h = this.state.handovers.get(handoverId);
    assert(h, "HANDOVER_NOT_FOUND", `交接不存在：${handoverId}`);
    assert(["from", "to"].includes(party), "INVALID_INPUT", "party 必须是 from 或 to");
    const atMs = parseTime(at) ?? Date.now();
    const expectedCarrier = party === "from" ? h.fromCarrierId : h.toCarrierId;
    assert(!actorCarrierId || actorCarrierId === expectedCarrier, "FORBIDDEN_PARTY", `确认方与交接${party === "from" ? "原段" : "接驳段"}不一致`);
    if (h.confirmations[party]?.at) return h; // 幂等
    const confirmation = { at: toISO(atMs), actorCarrierId: actorCarrierId ?? expectedCarrier, userId, note };
    const confirmations = { ...h.confirmations, [party]: confirmation };
    let status = h.status;
    if (confirmations.from?.at && confirmations.to?.at) status = "BOTH_CONFIRMED";
    else status = party === "from" ? "FROM_CONFIRMED" : "TO_CONFIRMED";
    this._emit("handover_confirmed", { handoverId, party, confirmation, status }, atMs);
    return this.state.handovers.get(handoverId);
  }

  /** 站点实际办理“仅接走实物、控制权暂留原段”。 */
  recordPhysicalPickup(input = {}) {
    const { handoverId, at, siteActorId = null, location = null, acceptedByCarrierId = null, note = null } = input;
    const h = this.state.handovers.get(handoverId);
    assert(h, "HANDOVER_NOT_FOUND", `交接不存在：${handoverId}`);
    assert(h.mode === "CUSTODY_STAGED", "INVALID_MODE", "实物先行交接仅用于 CUSTODY_STAGED 模式");
    assert(["REQUESTED", "FROM_CONFIRMED", "TO_CONFIRMED", "BOTH_CONFIRMED", "PHYSICAL_TAKEN"].includes(h.status), "INVALID_STATE", `当前状态 ${h.status} 不能办理实物接收`);
    const atMs = parseTime(at) ?? Date.now();
    const receiver = acceptedByCarrierId ?? h.toCarrierId;
    const custodyIv = this._makeInterval(
      { axis: "CUSTODY", boxId: h.boxId, taskId: h.taskId, partyId: receiver, segmentIndex: h.segmentIndex, basis: "physical_pickup", handoverId, note: "实物保管转移，温控控制权暂留原段" },
      atMs,
    );
    const pickup = { at: toISO(atMs), siteActorId, location: location ?? h.location, acceptedByCarrierId: receiver, note };
    this._emit(
      "physical_custody_taken",
      { handoverId, pickup, status: "PHYSICAL_TAKEN", custodyState: "WITH_TO", intervalPlan: { close: [{ axis: "CUSTODY", taskId: h.taskId }], open: [custodyIv] } },
      atMs,
    );
    return this.state.handovers.get(handoverId);
  }

  submitFieldProof(input = {}) {
    const { handoverId, at, evidence = {}, readingIds = [], note = null } = input;
    const h = this.state.handovers.get(handoverId);
    assert(h, "HANDOVER_NOT_FOUND", `交接不存在：${handoverId}`);
    const atMs = parseTime(at) ?? Date.now();
    const linked = readingIds.map((id) => this.state.readings.find((r) => r.id === id)).filter(Boolean);
    let passed;
    if (linked.length) passed = linked.every((r) => r.withinEnvelope === true && r.withinTask === true);
    else passed = evidence.passed === true;
    const proof = {
      at: toISO(atMs),
      type: evidence.type ?? "local_reading",
      documentRef: evidence.documentRef ?? null,
      readingIds: linked.map((r) => r.id),
      measurements: linked.map((r) => ({ at: r.observedAt, valueC: r.correctedC, generationId: r.generationId })),
      passed,
      note: note ?? evidence.note ?? null,
    };
    this._emit("field_proof_recorded", { handoverId, proof, status: passed ? "FIELD_VERIFIED" : "FIELD_PROOF_REJECTED" }, atMs);
    return this.state.handovers.get(handoverId);
  }

  /** 正式转接：接收条件全部满足后，控制权与查看/控制权限才切换。 */
  completeHandover(input = {}) {
    const { handoverId, at, actorUserId = null, override = false, note = null } = input;
    const h = this.state.handovers.get(handoverId);
    assert(h, "HANDOVER_NOT_FOUND", `交接不存在：${handoverId}`);
    if (h.status === "TRANSFERRED") return h;
    const atMs = parseTime(at) ?? Date.now();
    const acceptance = evaluateAcceptance(this.state, h, atMs);
    if (!acceptance.ok && !override) {
      throw new DomainError("ACCEPTANCE_NOT_MET", "交接接收条件未全部满足，不能正式转移控制权", {
        handoverId,
        checks: acceptance.checks,
        blocking: acceptance.blocking,
      });
    }

    const controlIv = this._makeInterval(
      { axis: "TEMP_CONTROL", boxId: h.boxId, taskId: h.taskId, partyId: h.toCarrierId, segmentIndex: h.segmentIndex, basis: "handover_transfer", handoverId, note },
      atMs,
    );
    const open = [controlIv];
    const close = [{ axis: "TEMP_CONTROL", taskId: h.taskId }];
    if (h.mode === "DIRECT") {
      const custodyIv = this._makeInterval(
        { axis: "CUSTODY", boxId: h.boxId, taskId: h.taskId, partyId: h.toCarrierId, segmentIndex: h.segmentIndex, basis: "handover_transfer", handoverId },
        atMs,
      );
      close.push({ axis: "CUSTODY", taskId: h.taskId });
      open.push(custodyIv);
    }
    this._emit(
      "handover_transferred",
      {
        handoverId,
        transfer: { at: toISO(atMs), actorUserId, note, acceptance: acceptance.checks.map((c) => ({ id: c.id, passed: c.passed, detail: c.detail })), overridden: !!override },
        status: "TRANSFERRED",
        intervalPlan: { close, open },
      },
      atMs,
    );
    return this.state.handovers.get(handoverId);
  }

  withdrawHandover(input = {}) {
    const { handoverId, at, byParty = "SITE", byCarrierId = null, reason = "party_withdrew", note = null } = input;
    const h = this.state.handovers.get(handoverId);
    assert(h, "HANDOVER_NOT_FOUND", `交接不存在：${handoverId}`);
    const activeStatuses = ["REQUESTED", "FROM_CONFIRMED", "TO_CONFIRMED", "BOTH_CONFIRMED", "PHYSICAL_TAKEN", "FIELD_VERIFIED", "FIELD_PROOF_REJECTED"];
    assert(activeStatuses.includes(h.status), "INVALID_STATE", `交接已处于终态 ${h.status}`);
    const atMs = parseTime(at) ?? Date.now();
    const custodyMoved = ["PHYSICAL_TAKEN", "FIELD_VERIFIED", "FIELD_PROOF_REJECTED"].includes(h.status) || !!h.physicalPickup;
    const withdrawal = { at: toISO(atMs), byParty, byCarrierId, reason, note, stage: h.status };
    this._emit(
      "handover_withdrawn",
      { handoverId, withdrawal, status: "WITHDRAWN", returnRequired: custodyMoved, custodyState: custodyMoved ? "WITH_TO_PENDING_RETURN" : h.custodyState },
      atMs,
    );
    return this.state.handovers.get(handoverId);
  }

  /** 撤回且实物已在接驳段手中时，办理实物退回原段，之后可再次安排下一段。 */
  recordPhysicalReturn(input = {}) {
    const { handoverId = null, boxId = null, at, location = null, note = null } = input;
    const atMs = parseTime(at) ?? Date.now();
    let h = handoverId ? this.state.handovers.get(handoverId) : null;
    if (!h && boxId) {
      h = [...this.state.handovers.values()].filter((x) => x.boxId === boxId && x.returnRequired).sort((a, b) => parseTime(b.createdAt) - parseTime(a.createdAt))[0];
    }
    assert(h, "HANDOVER_NOT_FOUND", "找不到需要退回实物的交接");
    const returnIv = this._makeInterval(
      { axis: "CUSTODY", boxId: h.boxId, taskId: h.taskId, partyId: h.fromCarrierId, segmentIndex: h.segmentIndex, basis: "physical_return", handoverId: h.id, note: "撤回后实物退回原段" },
      atMs,
    );
    this._emit(
      "physical_returned",
      { handoverId: h.id, at: toISO(atMs), location, note, custodyState: "RETURNED_TO_FROM", returnRequired: false, intervalPlan: { close: [{ axis: "CUSTODY", taskId: h.taskId, partyId: h.toCarrierId }], open: [returnIv] } },
      atMs,
    );
    return this.state.handovers.get(h.id);
  }

  acceptHold(input = {}) {
    const { taskId, handoverId = null, at, carrierId, location, spanFrom, spanTo, temperatureProof = null, proofRef = null, note = null } = input;
    const task = this.state.tasks.get(taskId);
    assert(task, "TASK_NOT_FOUND", `任务不存在：${taskId}`);
    const atMs = parseTime(at) ?? Date.now();
    if (handoverId) {
      const h = this.state.handovers.get(handoverId);
      if (h && !["WITHDRAWN", "TRANSFERRED", "MISSED"].includes(h.status)) {
        this.withdrawHandover({ handoverId, at: atMs, byParty: "from", byCarrierId: carrierId, reason: "HOLD_AT_PROVEN_SITE", note: `原段选择在 ${location} 暂存` });
      }
    }
    const id = this._alloc("hold", "HOLD");
    const arrangement = {
      id,
      taskId,
      boxId: task.boxId,
      siteId: location,
      location,
      acceptedByCarrierId: carrierId,
      arrangedAt: toISO(atMs),
      spanFrom: spanFrom ? toISO(parseTime(spanFrom)) : toISO(atMs),
      spanTo: spanTo ? toISO(parseTime(spanTo)) : null,
      temperatureProof,
      proofRef,
      status: "ARRANGED",
      note,
      receiptAt: null,
      releasesBox: false,
    };
    this._emit("hold_accepted", { arrangement }, atMs);
    return arrangement;
  }

  recordUnload(input = {}) {
    const { taskId, boxId, at, location = null, note = null } = input;
    const atMs = parseTime(at) ?? Date.now();
    const rec = { id: this._alloc("unload", "UL"), taskId, boxId, location, at: toISO(atMs), note };
    this._emit("box_unloaded", { unload: rec }, atMs);
    return rec;
  }

  recordHoldReceipt(input = {}) {
    const { taskId, boxId, at, location, spanFrom = null, spanTo = null, temperatureProof = null, proofRef = null, releasesBox = true, note = null } = input;
    const task = this.state.tasks.get(taskId);
    assert(task && this.state.boxes.has(boxId), "NOT_FOUND", "任务或箱体不存在");
    const atMs = parseTime(at) ?? Date.now();
    const holdIv = this._makeInterval(
      { axis: "TEMP_CONTROL", boxId, taskId, partyId: `SITE:${location}`, partyType: "HOLD_SITE", basis: "hold_receipt", note: `暂存点独立温度证明：${temperatureProof ?? "无"}` },
      atMs,
    );
    const custodyIv = this._makeInterval(
      { axis: "CUSTODY", boxId, taskId, partyId: `SITE:${location}`, partyType: "HOLD_SITE", basis: "hold_receipt" },
      atMs,
    );
    const hold = [...this.state.holdArrangements.values()].filter((h) => h.taskId === taskId && h.status === "ARRANGED").sort((a, b) => parseTime(b.arrangedAt) - parseTime(a.arrangedAt))[0];
    const patch = {
      receiptAt: toISO(atMs),
      status: "RECEIVED",
      releasesBox: !!releasesBox,
      spanFrom: spanFrom ? toISO(parseTime(spanFrom)) : hold?.spanFrom ?? null,
      spanTo: spanTo ? toISO(parseTime(spanTo)) : hold?.spanTo ?? null,
      temperatureProof: temperatureProof ?? hold?.temperatureProof ?? null,
      proofRef: proofRef ?? hold?.proofRef ?? null,
    };
    this._emit(
      "hold_receipt_recorded",
      { taskId, boxId, location, patch, holdId: hold?.id ?? null, note, intervalPlan: { close: [{ axis: "TEMP_CONTROL", taskId }, { axis: "CUSTODY", taskId }], open: [holdIv, custodyIv] } },
      atMs,
    );
    return this.state.holdArrangements.get(hold?.id) ?? patch;
  }

  markHandoverMissed(input = {}) {
    const { handoverId = null, taskId, carrierId, at, deadlineAt = null, reason = "deadline_passed_without_transfer", note = null } = input;
    const atMs = parseTime(at) ?? Date.now();
    const rec = { id: this._alloc("missed", "MISS"), handoverId, taskId, carrierId, at: toISO(atMs), deadlineAt: deadlineAt ? toISO(parseTime(deadlineAt)) : null, reason, note };
    if (handoverId && this.state.handovers.has(handoverId)) {
      const h = this.state.handovers.get(handoverId);
      if (!["TRANSFERRED", "WITHDRAWN", "MISSED"].includes(h.status)) {
        this._emit("handover_marked_missed", { handoverId, status: "MISSED", missed: rec }, atMs);
      } else {
        this._emit("handoff_missed_recorded", { missed: rec, handoverStatus: h.status }, atMs);
      }
    } else {
      this._emit("handoff_missed_recorded", { missed: rec }, atMs);
    }
    return rec;
  }

  requestNewSegment(input = {}) {
    const { taskId, at, location = null, desiredCarrierId = null, reason = null } = input;
    const task = this.state.tasks.get(taskId);
    assert(task, "TASK_NOT_FOUND", `任务不存在：${taskId}`);
    const atMs = parseTime(at) ?? Date.now();
    const id = this._alloc("segmentRequest", "SR");
    const req = { id, taskId, location, desiredCarrierId, requestedAt: toISO(atMs), status: "OPEN", reason };
    this._emit("segment_requested", { request: req }, atMs);
    return req;
  }

  // ---------- 控制指令与告警 ----------

  authorize(input = {}) {
    const { carrierId, taskId, at } = input;
    const atMs = parseTime(at) ?? this.state.lastEventAtMs ?? Date.now();
    const task = this.state.tasks.get(taskId);
    assert(task, "TASK_NOT_FOUND", `任务不存在：${taskId}`);
    const ctrl = findInterval(this.state, { boxId: task.boxId, taskId, axis: "TEMP_CONTROL", atMs });
    const custody = findInterval(this.state, { boxId: task.boxId, taskId, axis: "CUSTODY", atMs });
    const currentControlCarrierId = ctrl?.partyType === "CARRIER" ? ctrl.partyId : null;
    const currentControlParty = ctrl?.partyId ?? null;
    const full = !!carrierId && currentControlCarrierId === carrierId;
    const isHandoverParty = [...this.state.handovers.values()].some((h) => h.taskId === taskId && (h.fromCarrierId === carrierId || h.toCarrierId === carrierId));
    const custodyParty = custody?.partyId ?? null;
    const dossier = !!carrierId && (isHandoverParty || custodyParty === carrierId || currentControlParty === carrierId);
    return {
      carrierId: carrierId ?? null,
      taskId,
      at: toISO(atMs),
      currentControlParty,
      currentControlCarrierId,
      currentCustodyParty: custodyParty,
      scope: full ? "full" : dossier ? "handover_dossier" : "none",
      canViewFull: full,
      canControl: full,
      canViewHandoverDossier: dossier,
      reason: full
        ? "当前时刻该承运段是温度控制责任方"
        : dossier
          ? "交接相关方/实物保管方，仅可查看交接档案与接收条件，控制目标未生效"
          : "当前时刻与该任务无责任关系",
    };
  }

  sendControlCommand(input = {}) {
    const { taskId = null, boxId = null, carrierId, actorUserId = null, at, command = {}, note = null } = input;
    const atMs = parseTime(at) ?? Date.now();
    let resolvedTaskId = taskId;
    if (!resolvedTaskId && boxId) {
      const iv = findInterval(this.state, { boxId, axis: "TEMP_CONTROL", atMs });
      resolvedTaskId = iv?.taskId ?? null;
    }
    assert(resolvedTaskId, "TASK_NOT_FOUND", "控制指令需要可定位的运输任务");
    const auth = this.authorize({ carrierId, taskId: resolvedTaskId, at: atMs });
    assert(auth.canControl, "FORBIDDEN_NOT_RESPONSIBLE", `承运段 ${carrierId} 在 ${toISO(atMs)} 不是 ${resolvedTaskId} 的控制责任方：${auth.reason}`, { auth });
    const task = this.state.tasks.get(resolvedTaskId);
    const box = this.state.boxes.get(task.boxId);
    const id = this._alloc("command", "CMD");
    const cmd = {
      id,
      taskId: resolvedTaskId,
      boxId: task.boxId,
      carrierId,
      actorUserId,
      at: toISO(atMs),
      type: command.type ?? "set_setpoint",
      params: command.params ?? command,
      status: box?.online ? "SENT" : "QUEUED",
      attributionCarrierId: auth.currentControlCarrierId,
      note,
    };
    this._emit("control_command_issued", { command: cmd }, atMs);
    return cmd;
  }

  ackAlarm(input = {}) {
    const { alarmId, actor = "operator", at, note = null } = input;
    const alarm = this.state.alarms.get(alarmId);
    assert(alarm, "ALARM_NOT_FOUND", `告警不存在：${alarmId}`);
    if (alarm.status === "RESOLVED") return alarm;
    const atMs = parseTime(at) ?? Date.now();
    this._emit("alarm_acknowledged", { alarmId, actor, note, at: toISO(atMs) }, atMs);
    return this.state.alarms.get(alarmId);
  }

  resolveAlarm(input = {}) {
    const { alarmId, actor = "operator", at, note = null } = input;
    const alarm = this.state.alarms.get(alarmId);
    assert(alarm, "ALARM_NOT_FOUND", `告警不存在：${alarmId}`);
    if (alarm.status === "RESOLVED") return alarm;
    const atMs = parseTime(at) ?? Date.now();
    this._emit("alarm_resolved", { alarmId, actor, note, at: toISO(atMs) }, atMs);
    return this.state.alarms.get(alarmId);
  }

  deliverTask(input = {}) {
    const { taskId, at, actorCarrierId = null, proof = null, note = null } = input;
    const task = this.state.tasks.get(taskId);
    assert(task, "TASK_NOT_FOUND", `任务不存在：${taskId}`);
    assert(task.status !== "DELIVERED", "TASK_ALREADY_DELIVERED", "任务已签收");
    const atMs = parseTime(at) ?? Date.now();
    if (actorCarrierId) {
      const auth = this.authorize({ carrierId: actorCarrierId, taskId, at: atMs });
      assert(auth.canControl, "FORBIDDEN_NOT_RESPONSIBLE", `签收方 ${actorCarrierId} 当前不是控制责任方`);
    }
    this._emit(
      "task_delivered",
      { taskId, delivery: { at: toISO(atMs), actorCarrierId, proof, note }, intervalPlan: { close: [{ axis: "TEMP_CONTROL", taskId }, { axis: "CUSTODY", taskId }], open: [] } },
      atMs,
    );
    return this.state.tasks.get(taskId);
  }

  returnBox(input = {}) {
    const { boxId, at, to = "POOL", note = null } = input;
    assert(this.state.boxes.has(boxId), "BOX_NOT_FOUND", `箱体不存在：${boxId}`);
    const atMs = parseTime(at) ?? Date.now();
    this._emit("box_returned", { boxId, to, note, intervalPlan: { close: [{ axis: "CUSTODY", boxId }], open: [] } }, atMs);
    return this.state.boxes.get(boxId);
  }

  // ---------- 设备消息入口（契约事件） ----------

  /**
   * 接收一条设备原始消息。message 遵循 docs/message-contract.md：
   * {eventId, messageId, deviceId?, type, sequence?, observedAt, receivedAt?, payload}
   * 入口保留原始接收记录，业务去重按 messageId，时间归因按 observedAt。
   */
  ingestDeviceMessage(input = {}) {
    const { boxId, message, at = null } = input;
    const box = this.state.boxes.get(boxId);
    assert(box, "BOX_NOT_REGISTERED", `箱体未接入：${boxId}（请先 registerBox）`);
    assert(message && typeof message === "object", "INVALID_MESSAGE", "设备消息必须是对象");
    const observedMs = parseTime(message.observedAt) ?? parseTime(at) ?? Date.now();
    const receivedMs = parseTime(message.receivedAt) ?? parseTime(at) ?? Date.now();
    const eventId = message.eventId ?? `ING-${this.state.ingestRecords.length + 1}`;

    if (this.state.ingestEventIds.has(eventId)) {
      return { duplicateReceive: true, eventId, readings: [] };
    }

    const record = {
      recordId: `ING-${this.state.ingestRecords.length + 1}`,
      eventId,
      messageId: message.messageId ?? null,
      boxId,
      deviceId: message.deviceId ?? boxId,
      type: message.type,
      sequence: message.sequence ?? null,
      observedAt: toISO(observedMs),
      receivedAt: toISO(receivedMs),
      payload: message.payload ?? {},
    };
    this._emit("device_message_received", { record, raw: message }, receivedMs);

    const result = { record, readings: [], effects: [] };
    const payload = message.payload ?? {};

    switch (message.type) {
      case "temperature_sampled": {
        if (this._isDuplicateMessage(message.messageId)) {
          result.duplicateMessage = true;
          break;
        }
        const reading = this._ingestReading({
          boxId,
          observedMs,
          receivedMs,
          value: payload.valueC ?? payload.value,
          unit: payload.unit ?? "C",
          probeId: payload.probeId ?? null,
          claimGenerationId: payload.generationId ?? payload.probeGenerationId ?? null,
          messageId: message.messageId ?? null,
          sequence: message.sequence ?? null,
          origin: payload.origin ?? "device",
        });
        result.readings.push(reading);
        break;
      }
      case "temperature_batch":
      case "telemetry.batch": {
        const batchKey = message.messageId ?? eventId;
        if (this._isDuplicateMessage(batchKey)) {
          result.duplicateMessage = true;
          break;
        }
        const items = payload.readings ?? payload.samples ?? [];
        for (const item of items) {
          const rObs = parseTime(item.observedAt) ?? observedMs;
          result.readings.push(
            this._ingestReading({
              boxId,
              observedMs: rObs,
              receivedMs,
              value: item.valueC ?? item.value,
              unit: item.unit ?? payload.unit ?? "C",
              probeId: item.probeId ?? payload.probeId ?? null,
              claimGenerationId: item.generationId ?? item.probeGenerationId ?? null,
              messageId: batchKey,
              sequence: item.sequence ?? null,
              origin: item.origin ?? "cached_batch",
            }),
          );
        }
        break;
      }
      case "probe_replaced": {
        const r = this.replaceProbe({
          boxId,
          at: observedMs,
          oldProbeId: payload.oldProbeId ?? null,
          newProbeId: payload.newProbeId ?? payload.probeId ?? `PROBE-${boxId}-NEW-${this.state.counters.probe ?? 0 + 1}`,
          serial: payload.serial ?? null,
          model: payload.model ?? "PT100",
          calibration: payload.calibration ?? (payload.offsetC != null ? { offsetC: Number(payload.offsetC) } : null),
        });
        result.effects.push({ type: "probe_replaced", generationId: r.generation.id });
        break;
      }
      case "probe_calibrated":
      case "probe_calibration": {
        const r = this.calibrateProbe({
          probeId: payload.probeId ?? box.currentProbeId,
          boxId,
          at: observedMs,
          offsetC: payload.offsetC ?? payload.offset ?? 0,
          certificate: payload.certificate ?? null,
        });
        result.effects.push({ type: "probe_calibrated", generationId: r.generation.id });
        break;
      }
      case "config_ack":
      case "config.ack": {
        result.effects.push(this._applyConfigAck({ boxId, observedMs, receivedMs, payload }));
        break;
      }
      case "control_applied": {
        // 设备上报“控制已应用”：可能携带 policyVersion（如 R2/v2）或 deploymentId/hash。
        result.effects.push(
          this._applyConfigAck({
            boxId,
            observedMs,
            receivedMs,
            payload: {
              result: payload.result === "observed" ? "applied" : payload.result ?? "applied",
              deploymentId: payload.deploymentId ?? null,
              configHash: payload.hash ?? null,
              policyId: payload.policyId ?? payload.policyVersion ?? null,
              policyVersion: payload.policyVersion ?? null,
              adoptedTaskId: payload.taskId ?? null,
              generationId: payload.generationId ?? null,
              mode: payload.mode ?? null,
              setpointC: payload.setpointC ?? null,
            },
          }),
        );
        break;
      }
      case "controller_state":
      case "controller.state":
      case "heartbeat": {
        result.effects.push(this._applyControllerState({ boxId, observedMs, receivedMs, payload }));
        break;
      }
      case "connection_status":
      case "box_status": {
        const status = payload.status ?? payload.connection;
        if (status === "offline") {
          this._emit("connection_changed", { boxId, online: false, at: toISO(observedMs), reason: payload.reason ?? null }, observedMs);
        } else if (status === "online") {
          this._emit("connection_changed", { boxId, online: true, at: toISO(observedMs), reason: payload.reason ?? null }, observedMs);
        }
        break;
      }
      default:
        // segment_confirmed 等观测事实保留在原始接收记录与时间线中，不臆造业务结论。
        result.effects.push({ type: "observation_recorded", messageType: message.type });
    }
    return result;
  }

  _isDuplicateMessage(messageId) {
    return !!messageId && this.state.messageIds.has(messageId) && this.state.readings.some((r) => r.messageId === messageId);
  }

  _ingestReading(args) {
    const { boxId, observedMs, receivedMs, value, unit, probeId, claimGenerationId, messageId, sequence, origin } = args;
    const box = this.state.boxes.get(boxId);
    assert(Number.isFinite(Number(value)), "INVALID_READING", `温度读数无效：${JSON.stringify(value)}`);
    let rawC = Number(value);
    if (unit === "F" || unit === "°F") rawC = ((rawC - 32) * 5) / 9;

    const generation =
      [...this.state.generations.values()]
        .filter((g) => g.boxId === boxId && (!probeId || g.probeId === probeId))
        .filter((g) => g.openedAtMs <= observedMs && (g.closedAtMs === null || observedMs < g.closedAtMs))
        .sort((a, b) => b.openedAtMs - a.openedAtMs)[0] ?? null;

    const flags = [];
    if (claimGenerationId && generation && claimGenerationId !== generation.id) flags.push("GENERATION_CLAIM_MISMATCH");
    if (!generation) flags.push("GENERATION_UNATTRIBUTED");

    const offsetC = generation?.calibration?.offsetC ?? 0;
    const correctedC = Number((rawC + offsetC).toFixed(4));

    const interval = findInterval(this.state, { boxId, axis: "TEMP_CONTROL", atMs: observedMs });
    const task = interval?.taskId ? this.state.tasks.get(interval.taskId) : null;
    const carrierId = interval?.partyType === "CARRIER" ? interval.partyId : interval?.partyId ?? null;

    const restrictions = activeRestrictions(this.state, { boxId, taskId: interval?.taskId ?? null, carrierId: interval?.partyId ?? null, atMs: observedMs });
    const envelope = effectiveEnvelope(task?.frozen?.allowed ?? task?.draftAllowed ?? null, restrictions);
    const frozen = task?.frozen?.allowed ?? task?.draftAllowed ?? null;
    const withinTask = frozen ? correctedC >= frozen.minC - 1e-6 && correctedC <= frozen.maxC + 1e-6 : null;
    const withinEnvelope = envelope.feasible ? correctedC >= envelope.minC - 1e-6 && correctedC <= envelope.maxC + 1e-6 : false;

    const lagMs = receivedMs - observedMs;
    const lateAcrossGeneration = !!(generation?.closedAtMs != null && receivedMs >= generation.closedAtMs);
    const lateUpload = lateAcrossGeneration || lagMs >= LATE_THRESHOLD_MS;

    const id = this._alloc("reading", "RD");
    const reading = {
      id,
      boxId,
      messageId,
      sequence: sequence ?? null,
      origin,
      observedAt: toISO(observedMs),
      receivedAt: toISO(receivedMs),
      lagMs: Math.round(lagMs),
      rawC: Number(rawC.toFixed(4)),
      correctedC,
      unit: "C",
      calibrationOffsetC: offsetC,
      probeId: generation?.probeId ?? probeId ?? box.currentProbeId,
      generationId: generation?.id ?? null,
      generationSeq: generation?.seq ?? null,
      claimGenerationId: claimGenerationId ?? null,
      flags,
      lateUpload,
      lateAcrossGeneration,
      taskId: interval?.taskId ?? null,
      carrierId,
      intervalId: interval?.id ?? null,
      withinTask: withinTask === true,
      withinEnvelope: withinEnvelope === true,
      evaluation: {
        frozenRange: frozen ? { ...frozen } : null,
        envelope: { minC: envelope.minC, maxC: envelope.maxC, feasible: envelope.feasible },
        activeRestrictionIds: restrictions.map((r) => r.restrictionId),
        withinTask,
        withinEnvelope,
      },
    };
    this._emit("reading_ingested", { reading }, receivedMs);

    // 核对告警（按条件聚合去重）。
    if (task && frozen && withinTask === false) {
      this._raiseAlarm({
        dedupKey: `TEMP_TASK_BREACH:${boxId}:${task.id}`,
        severity: "critical",
        type: "TEMP_OUT_OF_TASK_RANGE",
        title: "温度超出装箱冻结的样本允许范围",
        detail: `${reading.observedAt} 读数 ${correctedC}°C（原始 ${rawC}°C，代际 ${reading.generationId ?? "?"}）超出任务 ${task.id} 冻结范围 [${frozen.minC}, ${frozen.maxC}]°C；归因责任段 ${carrierId ?? "未分配"}。`,
        at: observedMs,
        taskId: task.id,
        boxId,
        readingId: id,
      });
    } else if (!envelope.feasible) {
      this._raiseAlarm({
        dedupKey: `ENVELOPE_INFEASIBLE:${boxId}`,
        severity: "critical",
        type: "ENVELOPE_INFEASIBLE",
        title: "当前有效包络无可行温度区间",
        detail: `读数 ${correctedC}°C 无法满足合并包络 [${envelope.minC}, ${envelope.maxC}]°C。`,
        at: observedMs,
        taskId: interval?.taskId ?? null,
        boxId,
        readingId: id,
      });
    } else if (restrictions.length > 0 && withinEnvelope === false) {
      const rid = restrictions[restrictions.length - 1].restrictionId;
      this._raiseAlarm({
        dedupKey: `TEMP_EMERGENCY_BREACH:${boxId}:${rid}`,
        severity: "high",
        type: "TEMP_OUT_OF_EMERGENCY_LIMIT",
        title: "读数超出紧急限制包络",
        detail: `${reading.observedAt} 校正后 ${correctedC}°C 超出紧急限制 ${rid} 包络 [${envelope.minC}, ${envelope.maxC}]°C（仍在任务冻结范围 ${frozen ? `[${frozen.minC},${frozen.maxC}]` : "?"} 内）；该读数按观察时间归因 ${carrierId ?? "未分配"}。`,
        at: observedMs,
        taskId: interval?.taskId ?? null,
        boxId,
        readingId: id,
      });
    }
    if (flags.length) {
      this._raiseAlarm({
        dedupKey: `PROBE_GENERATION_ANOMALY:${boxId}`,
        severity: "warning",
        type: "PROBE_GENERATION_ANOMALY",
        title: "探头测量代际无法按时间核对",
        detail: `读数 ${id}（observedAt ${reading.observedAt}）存在标记 ${flags.join(",")}；已按观察时间尽量归代，未并入任何连续曲线。`,
        at: observedMs,
        taskId: interval?.taskId ?? null,
        boxId,
        readingId: id,
      });
    }
    return reading;
  }

  _matchDeployment(boxId, payload, observedMs) {
    const deps = [...this.state.deployments.values()]
      .filter((d) => d.boxId === boxId)
      .sort((a, b) => parseTime(b.publishedAt) - parseTime(a.publishedAt));
    if (payload.deploymentId && this.state.deployments.has(payload.deploymentId)) {
      return this.state.deployments.get(payload.deploymentId);
    }
    if (payload.configHash) {
      const byHash = deps.find((d) => d.configHash === payload.configHash);
      if (byHash) return byHash;
    }
    const policyIds = [payload.policyId, payload.policyVersion].filter(Boolean).map(String);
    if (policyIds.length) {
      return deps.find((d) => d.sourceRestrictionIds.some((rid) => policyIds.includes(rid) || policyIds.includes(`${rid}@${d.sourceRefs.find((r) => r.restrictionId === rid)?.version}`)));
    }
    return deps.find((d) => d.status === "PUBLISHED" || d.status === "DELIVERED") ?? null;
  }

  _applyConfigAck({ boxId, observedMs, receivedMs, payload }) {
    const dep = this._matchDeployment(boxId, payload, observedMs);
    const box = this.state.boxes.get(boxId);
    if (!dep) {
      this._raiseAlarm({
        dedupKey: `CONFIG_ACK_UNMATCHED:${boxId}:${payload.configHash ?? payload.policyId ?? observedMs}`,
        severity: "warning",
        type: "CONFIG_ACK_UNMATCHED",
        title: "收到无法匹配部署单的配置回执",
        detail: `箱体 ${boxId} 回执 policy=${payload.policyId ?? "?"} hash=${payload.configHash ?? "?"}，未找到对应配置部署。`,
        at: observedMs,
        boxId,
      });
      return { matched: false };
    }
    if (payload.result === "rejected") {
      this._emit("config_deployment_rejected", { deploymentId: dep.id, payload, at: toISO(observedMs) }, observedMs);
      this._raiseAlarm({
        dedupKey: `CONFIG_REJECTED:${dep.id}`,
        severity: "critical",
        type: "CONFIG_REJECTED_BY_BOX",
        title: "箱体拒绝了温控配置",
        detail: `部署单 ${dep.id}（${dep.configShort}）被 ${boxId} 拒绝：${payload.reason ?? payload.detail ?? "无原因"}。`,
        at: observedMs,
        taskId: dep.taskId,
        boxId,
      });
      return { matched: true, deploymentId: dep.id, status: "REJECTED" };
    }
    const ack = {
      at: toISO(observedMs),
      receivedAt: toISO(receivedMs),
      messageId: payload.messageId ?? null,
      configHash: payload.configHash ?? dep.configHash,
      adoptedTaskId: payload.adoptedTaskId ?? dep.taskId,
      generationId: payload.generationId ?? box.currentGenerationId,
      mode: payload.mode ?? dep.config.control.mode,
      setpointC: payload.setpointC ?? dep.config.control.setpointC ?? null,
      result: "applied",
    };
    this._emit("config_deployment_applied", { deploymentId: dep.id, ack }, observedMs);
    const adoption = {
      id: this._alloc("adoption", "ADP"),
      at: ack.at,
      receivedAt: ack.receivedAt,
      boxId,
      taskId: ack.adoptedTaskId,
      deploymentId: dep.id,
      configHash: ack.configHash,
      generationId: ack.generationId,
      mode: ack.mode,
      setpointC: ack.setpointC,
      source: "config_ack",
    };
    this._emit("controller_adoption_recorded", { adoption }, observedMs);
    const pendingAlarm = [...this.state.alarms.values()].find((a) => a.dedupKey === `CONFIG_PENDING:${dep.id}` && a.status !== "RESOLVED");
    if (pendingAlarm) this.resolveAlarm({ alarmId: pendingAlarm.id, actor: "device-ack", at: observedMs, note: `箱端回执 ${ack.at} 确认已应用（代际 ${ack.generationId ?? "?"}）` });
    return { matched: true, deploymentId: dep.id, status: "APPLIED", adoption };
  }

  _applyControllerState({ boxId, observedMs, receivedMs, payload }) {
    const box = this.state.boxes.get(boxId);
    if (typeof payload.online === "boolean") {
      this._emit("connection_changed", { boxId, online: payload.online, at: toISO(observedMs), reason: "controller_state" }, observedMs);
    }
    const a = payload.adoption ?? payload.controllerAdoption ?? null;
    if (!a) return { recorded: true };
    const adoption = {
      id: this._alloc("adoption", "ADP"),
      at: toISO(observedMs),
      receivedAt: toISO(receivedMs),
      boxId,
      taskId: a.taskId ?? null,
      deploymentId: a.deploymentId ?? null,
      configHash: a.configHash ?? null,
      generationId: a.generationId ?? a.probeGenerationId ?? box.currentGenerationId,
      mode: a.mode ?? null,
      setpointC: a.setpointC ?? null,
      source: "controller_state",
      note: a.note ?? null,
    };
    this._emit("controller_adoption_recorded", { adoption }, observedMs);
    // 心跳中的采用信息若与某个已发布部署哈希一致，视为该配置已在箱端运行。
    if (adoption.configHash) {
      const dep = [...this.state.deployments.values()].find((d) => d.boxId === boxId && d.configHash === adoption.configHash && d.status !== "APPLIED");
      if (dep) {
        this._emit("config_deployment_applied", { deploymentId: dep.id, ack: { ...adoption, at: adoption.at, result: "applied", via: "controller_state" } }, observedMs);
        const pendingAlarm = [...this.state.alarms.values()].find((al) => al.dedupKey === `CONFIG_PENDING:${dep.id}` && al.status !== "RESOLVED");
        if (pendingAlarm) this.resolveAlarm({ alarmId: pendingAlarm.id, actor: "controller-heartbeat", at: observedMs, note: "控制器心跳报告已采用该配置" });
      }
    }
    return { recorded: true, adoptionId: adoption.id };
  }

  reconcileTelemetry(input = {}) {
    const { boxId = null, taskId = null, at } = input;
    const atMs = parseTime(at) ?? this.state.lastEventAtMs ?? Date.now();
    const readings = this.state.readings.filter((r) => (!boxId || r.boxId === boxId) && (!taskId || r.taskId === taskId));
    const byGeneration = new Map();
    let lateReconciled = 0;
    let anomalies = 0;
    let responsibilityGaps = 0;
    for (const r of readings) {
      const key = r.generationId ?? "UNATTRIBUTED";
      if (!byGeneration.has(key)) byGeneration.set(key, { generationId: key, points: 0, late: 0 });
      const g = byGeneration.get(key);
      g.points += 1;
      if (r.lateUpload) {
        g.late += 1;
        if (r.lateAcrossGeneration) lateReconciled += 1;
      }
      if (r.flags.length) anomalies += 1;
      if (!r.taskId) responsibilityGaps += 1;
    }
    const summary = {
      id: this._alloc("reconciliation", "REC"),
      at: toISO(atMs),
      boxId,
      taskId,
      totalPoints: readings.length,
      generationGroups: [...byGeneration.values()],
      lateReconciled,
      anomalies,
      responsibilityGaps,
      curveBreaks: Math.max(0, byGeneration.size - 1),
    };
    this._emit("telemetry_reconciled", { summary }, atMs);
    return summary;
  }

  // ---------- 查询入口 ----------

  getTaskReport(taskId, options = {}) {
    return buildTaskReport(this.state, taskId, options);
  }

  getBoxStatus(boxId) {
    const box = this.state.boxes.get(boxId);
    assert(box, "BOX_NOT_FOUND", `箱体不存在：${boxId}`);
    return {
      box,
      generations: [...this.state.generations.values()].filter((g) => g.boxId === boxId).sort((a, b) => a.openedAtMs - b.openedAtMs),
      latestReadings: this.state.readings.filter((r) => r.boxId === boxId).sort((a, b) => parseTime(b.observedAt) - parseTime(a.observedAt)).slice(0, 10),
      deployments: [...this.state.deployments.values()].filter((d) => d.boxId === boxId).sort((a, b) => parseTime(b.publishedAt) - parseTime(a.publishedAt)),
      openAlarms: [...this.state.alarms.values()].filter((a) => a.boxId === boxId && a.status !== "RESOLVED"),
      adoptionHistory: this.state.adoptionRecords.filter((a) => a.boxId === boxId).sort((a, b) => parseTime(b.at) - parseTime(a.at)),
    };
  }

  getCarrierView(carrierId, options = {}) {
    const atMs = parseTime(options.at) ?? this.state.lastEventAtMs ?? Date.now();
    const tasks = [...this.state.tasks.values()].filter((t) => t.frozen || t.status !== "WAITING_BOX");
    const responsibilities = [];
    for (const iv of this.state.intervals) {
      if (iv.partyId === carrierId || iv.partyId === `SITE:${carrierId}`) {
        responsibilities.push({ ...iv, current: iv.to === null && iv.fromMs <= atMs && (iv.toMs === null || atMs < iv.toMs) });
      }
    }
    const handovers = [...this.state.handovers.values()].filter((h) => h.fromCarrierId === carrierId || h.toCarrierId === carrierId);
    const taskAccess = tasks
      .filter((t) => handovers.some((h) => h.taskId === t.id) || this.state.intervals.some((iv) => iv.taskId === t.id && iv.partyId === carrierId))
      .map((t) => ({ taskId: t.id, code: t.code, status: t.status, authorization: this.authorize({ carrierId, taskId: t.id, at: atMs }) }));
    return { carrierId, at: toISO(atMs), responsibilities: responsibilities.sort((a, b) => parseTime(a.from) - parseTime(b.from)), handovers, taskAccess };
  }

  snapshot() {
    return {
      counts: {
        carriers: this.state.carriers.size,
        sites: this.state.sites.size,
        boxes: this.state.boxes.size,
        probes: this.state.probes.size,
        generations: this.state.generations.size,
        templates: this.state.templates.size,
        restrictions: this.state.restrictions.size,
        tasks: this.state.tasks.size,
        handovers: this.state.handovers.size,
        alarms: this.state.alarms.size,
        openAlarms: [...this.state.alarms.values()].filter((a) => a.status !== "RESOLVED").length,
        deployments: this.state.deployments.size,
        readings: this.state.readings.length,
        intervals: this.state.intervals.length,
        events: this.store.events.length,
      },
    };
  }
}

// ---------- 事件归约（投影更新的唯一入口） ----------

export function reduceEvent(state, event) {
  const p = event.payload ?? {};
  const atMs = parseTime(event.at);
  state.lastEventAtMs = Math.max(state.lastEventAtMs ?? 0, atMs ?? 0);

  const applyIntervalPlan = (plan, atISO) => {
    const tMs = parseTime(atISO);
    for (const close of plan?.close ?? []) {
      for (const iv of state.intervals) {
        if (iv.to !== null) continue;
        if (close.axis && iv.axis !== close.axis) continue;
        if (close.taskId && iv.taskId !== close.taskId) continue;
        if (close.boxId && iv.boxId !== close.boxId) continue;
        if (close.partyId && iv.partyId !== close.partyId) continue;
        iv.to = atISO;
        iv.toMs = tMs;
      }
    }
    for (const open of plan?.open ?? []) state.intervals.push(open);
  };

  switch (event.type) {
    case "carrier_registered":
      state.carriers.set(p.carrier.id, p.carrier);
      break;
    case "site_registered":
      state.sites.set(p.site.id, p.site);
      break;
    case "site_updated": {
      const site = state.sites.get(p.siteId);
      if (site) Object.assign(site, p.patch);
      break;
    }
    case "hold_location_confirmed":
      state.siteConfirmations.push(p.confirmation);
      break;
    case "box_registered":
      state.boxes.set(p.box.id, p.box);
      break;
    case "probe_registered":
      state.probes.set(p.probe.id, p.probe);
      break;
    case "generation_opened":
      state.generations.set(p.generation.id, p.generation);
      break;
    case "probe_mounted": {
      const box = state.boxes.get(p.boxId);
      if (box) {
        box.currentProbeId = p.probeId;
        box.currentGenerationId = p.generationId;
      }
      break;
    }
    case "template_version_published":
      state.templates.set(`${p.template.templateId}@${p.template.version}`, p.template);
      break;
    case "emergency_restriction_published":
      state.restrictions.set(`${p.restriction.restrictionId}@${p.restriction.version}`, p.restriction);
      break;
    case "task_created":
      state.tasks.set(p.task.id, p.task);
      break;
    case "task_packed": {
      const task = state.tasks.get(p.taskId);
      if (task) {
        task.frozen = p.frozen;
        task.status = "IN_TRANSIT";
        task.packedAt = p.frozen.frozenAt;
      }
      applyIntervalPlan(p.intervalPlan, event.at);
      break;
    }
    case "box_assigned": {
      const task = state.tasks.get(p.taskId);
      if (task) {
        task.boxId = p.boxId;
        if (task.status === "WAITING_BOX" || task.status === "DRAFT") task.status = "DRAFT";
      }
      const box = state.boxes.get(p.boxId);
      if (box) box.occupancy = { state: "ASSIGNED", taskId: p.taskId, at: p.at };
      break;
    }
    case "task_box_rescheduled": {
      const task = state.tasks.get(p.taskId);
      if (task) {
        task.requestedBoxId = p.toBoxId;
        task.boxId = p.toBoxId;
        task.rescheduledFrom = p.fromBoxId;
        task.rescheduleReason = p.reason;
        task.status = "RESCHEDULED";
      }
      const box = state.boxes.get(p.toBoxId);
      if (box) box.occupancy = { state: "RESERVED", taskId: p.taskId, at: event.at, note: p.reason };
      break;
    }
    case "box_lease_accepted":
      state.leases.push(p.lease);
      {
        const task = state.tasks.get(p.lease.taskId);
        if (task) task.boxId = p.lease.boxId;
        const box = state.boxes.get(p.lease.boxId);
        if (box) box.occupancy = { state: "RENTED", taskId: p.lease.taskId, carrierId: p.lease.carrierId, at: p.lease.at };
      }
      applyIntervalPlan(p.intervalPlan, event.at);
      break;
    case "rental_requested":
      state.rentals.set(p.rental.id, p.rental);
      break;
    case "carrier_arrived":
      state.arrivals.push(p.arrival);
      break;
    case "device_message_received":
      state.ingestRecords.push(p.record);
      if (p.record.eventId) state.ingestEventIds.add(p.record.eventId);
      if (p.record.messageId) state.messageIds.add(p.record.messageId);
      break;
    case "reading_ingested":
      state.readings.push(p.reading);
      break;
    case "alarm_raised":
      state.alarms.set(p.alarm.id, p.alarm);
      break;
    case "alarm_occurrence": {
      const a = state.alarms.get(p.alarmId);
      if (a) {
        a.occurrences += 1;
        a.lastAt = p.at;
        if (p.readingId && !a.readingIds.includes(p.readingId)) a.readingIds.push(p.readingId);
      }
      break;
    }
    case "alarm_acknowledged": {
      const a = state.alarms.get(p.alarmId);
      if (a && a.status === "OPEN") {
        a.status = "ACKNOWLEDGED";
        a.acknowledgedAt = p.at;
        a.acknowledgedBy = p.actor;
        a.ackNote = p.note;
      }
      break;
    }
    case "alarm_resolved":
    case "alarm_auto_resolved": {
      const a = state.alarms.get(p.alarmId);
      if (a) {
        a.status = "RESOLVED";
        a.resolvedAt = p.at;
        a.resolvedBy = p.actor ?? "system";
        a.resolutionNote = p.note ?? null;
      }
      break;
    }
    case "probe_generation_changed": {
      const box = state.boxes.get(p.boxId);
      if (p.closedGenerationId) {
        const old = state.generations.get(p.closedGenerationId);
        if (old && old.closedAt === null) {
          old.closedAt = p.at;
          old.closedAtMs = parseTime(p.at);
        }
      }
      if (p.probe) {
        const existing = state.probes.get(p.generation.probeId);
        if (!existing) state.probes.set(p.generation.probeId, { id: p.generation.probeId, serial: p.probe.serial ?? p.generation.probeId, model: p.probe.model ?? "PT100", boxId: p.boxId, installedAt: p.at, generationSeq: p.generation.seq });
        else existing.generationSeq = p.generation.seq;
      }
      state.generations.set(p.generation.id, p.generation);
      if (box) {
        box.currentProbeId = p.generation.probeId;
        box.currentGenerationId = p.generation.id;
      }
      break;
    }
    case "connection_changed": {
      const box = state.boxes.get(p.boxId);
      if (box) {
        box.online = !!p.online;
        box.lastSeenAt = p.at;
        if (p.online) box.offlineSince = null;
        else box.offlineSince = p.at;
      }
      break;
    }
    case "config_deployment_published":
      state.deployments.set(p.deployment.id, p.deployment);
      break;
    case "config_deployment_applied": {
      const d = state.deployments.get(p.deploymentId);
      if (d) {
        d.status = "APPLIED";
        d.deliveredAt = p.ack.at;
        d.appliedAt = p.ack.at;
        d.ack = p.ack;
      }
      const box = state.boxes.get(d?.boxId);
      if (box && p.ack) {
        box.controllerAdoption = {
          taskId: p.ack.adoptedTaskId ?? d?.taskId,
          deploymentId: p.deploymentId,
          configHash: p.ack.configHash ?? d?.configHash,
          generationId: p.ack.generationId,
          mode: p.ack.mode,
          setpointC: p.ack.setpointC,
          reportedAt: p.ack.at,
        };
      }
      break;
    }
    case "config_deployment_rejected": {
      const d = state.deployments.get(p.deploymentId);
      if (d) {
        d.status = "REJECTED";
        d.ack = { ...p.payload, at: p.at };
      }
      break;
    }
    case "controller_adoption_recorded":
      state.adoptionRecords.push(p.adoption);
      {
        const box = state.boxes.get(p.adoption.boxId);
        if (box) box.controllerAdoption = { ...p.adoption, reportedAt: p.adoption.at };
      }
      break;
    case "conflict_opened":
      state.conflicts.set(p.conflict.id, p.conflict);
      break;
    case "conflict_resolved": {
      const c = state.conflicts.get(p.conflictId);
      if (c) {
        c.decision = p.decision;
        c.decisionAt = event.at;
        c.decisionBy = p.actor;
        c.note = p.note;
      }
      break;
    }
    case "task_quarantined": {
      const task = state.tasks.get(p.taskId);
      if (task) {
        task.quarantined = true;
        task.quarantine = { since: p.since, conflictId: p.conflictId, reason: p.reason };
      }
      break;
    }
    case "isolation_lifted": {
      const task = state.tasks.get(p.taskId);
      if (task) {
        task.quarantined = false;
        task.quarantine = null;
      }
      break;
    }
    case "control_command_issued":
      state.commands.set(p.command.id, p.command);
      break;
    case "handover_created":
      state.handovers.set(p.handover.id, p.handover);
      break;
    case "handover_confirmed": {
      const h = state.handovers.get(p.handoverId);
      if (h) {
        h.confirmations[p.party] = p.confirmation;
        h.status = p.status;
      }
      break;
    }
    case "physical_custody_taken": {
      const h = state.handovers.get(p.handoverId);
      if (h) {
        h.physicalPickup = p.pickup;
        h.status = p.status;
        h.custodyState = p.custodyState;
      }
      applyIntervalPlan(p.intervalPlan, event.at);
      break;
    }
    case "field_proof_recorded": {
      const h = state.handovers.get(p.handoverId);
      if (h) {
        h.fieldProof = p.proof;
        h.status = p.status;
      }
      break;
    }
    case "handover_transferred": {
      const h = state.handovers.get(p.handoverId);
      if (h) {
        h.status = p.status;
        h.transfer = p.transfer;
        h.custodyState = h.mode === "DIRECT" ? "WITH_TO" : h.custodyState === "WITH_FROM" ? "WITH_TO" : h.custodyState;
        h.returnRequired = false;
      }
      const task = state.tasks.get(h?.taskId);
      if (task) task.currentSegmentIndex = h.segmentIndex;
      applyIntervalPlan(p.intervalPlan, event.at);
      break;
    }
    case "handover_withdrawn": {
      const h = state.handovers.get(p.handoverId);
      if (h) {
        h.status = p.status;
        h.withdrawal = p.withdrawal;
        h.returnRequired = p.returnRequired;
        h.custodyState = p.custodyState;
      }
      break;
    }
    case "physical_returned": {
      const h = state.handovers.get(p.handoverId);
      if (h) {
        h.custodyState = p.custodyState;
        h.returnRequired = p.returnRequired;
      }
      applyIntervalPlan(p.intervalPlan, event.at);
      break;
    }
    case "hold_accepted":
      state.holdArrangements.set(p.arrangement.id, p.arrangement);
      break;
    case "box_unloaded":
      state.unloads.push(p.unload);
      break;
    case "hold_receipt_recorded": {
      if (p.holdId) {
        const hold = state.holdArrangements.get(p.holdId);
        if (hold) Object.assign(hold, p.patch);
      } else {
        for (const h of state.holdArrangements.values()) {
          if (h.taskId === p.taskId && h.status === "ARRANGED") Object.assign(h, p.patch);
        }
      }
      const task = state.tasks.get(p.taskId);
      if (task) {
        task.status = "HELD";
        task.hold = { location: p.location, since: event.at, ...p.patch };
      }
      const box = state.boxes.get(p.boxId);
      if (box) box.occupancy = { state: p.patch.releasesBox ? "AT_HOLD" : "HELD", taskId: p.taskId, site: p.location, at: event.at };
      applyIntervalPlan(p.intervalPlan, event.at);
      break;
    }
    case "handover_marked_missed": {
      const h = state.handovers.get(p.handoverId);
      if (h) h.status = p.status;
      state.missedHandoffs.push(p.missed);
      break;
    }
    case "handoff_missed_recorded":
      state.missedHandoffs.push(p.missed);
      break;
    case "segment_requested":
      state.segmentRequests.set(p.request.id, p.request);
      break;
    case "task_delivered": {
      const task = state.tasks.get(p.taskId);
      if (task) {
        task.status = "DELIVERED";
        task.delivery = p.delivery;
      }
      applyIntervalPlan(p.intervalPlan, event.at);
      break;
    }
    case "box_returned": {
      const box = state.boxes.get(p.boxId);
      if (box) box.occupancy = { state: p.to ?? "POOL", taskId: null, at: event.at, note: p.note };
      applyIntervalPlan(p.intervalPlan, event.at);
      break;
    }
    case "telemetry_reconciled":
      state.reconciliations.push(p.summary);
      break;
    default:
      // 未知事件类型保留在日志中，投影无需变化。
      break;
  }
  return state;
}

// handover-scenario.json 演练脚本 → 平台入口的适配器。
// 演练时钟为统一整数 tick（单位：分钟），起点 DRILL_BASE；抽象 kind 是“观测事实/操作意图”，
// 适配器把它们落到 register/ingest/ops 等可复用入口，并为时间线补入确定性的伴随温度读数
// （这些读数在脚本中未给出数值，属于演练具体化数据，trace 中以 concretized 显式标注）。

import { tickISO, parseTime } from "../domain/time.mjs";

export const DRILL_BASE = "2026-12-04T08:00:00.000Z";
export const dT = (tick, second = 0) => tickISO(DRILL_BASE, tick, second);

export const DRILL_IDS = {
  taskA: "JOB-A",
  taskB: "JOB-B",
  boxVerified: "cold-3",
  boxSpare: "cold-8",
  carrierFrom: "C1",
  carrierTo: "C2",
  carrierB: "C3",
  site: "dock-coldroom",
  policyR1: "R1",
  policyR2: "R2",
  oldProbe: "P-old",
  newProbe: "new-P",
  handoverA: "HO-JOBA-C1-C2",
  tpl: "TPL-BIO",
};

/** 静态资料播种：承运段、暂存点、两只箱体、旧探头代际、R1 模板。 */
export function seedDrill(platform) {
  const I = DRILL_IDS;
  platform.registerCarrier({ id: I.carrierFrom, name: "承运段 C1（A 任务原段）", at: dT(24) });
  platform.registerCarrier({ id: I.carrierTo, name: "承运段 C2（A 任务接驳段）", at: dT(24) });
  platform.registerCarrier({ id: I.carrierB, name: "承运段 C3（B 任务）", at: dT(24) });
  platform.registerSite({ id: I.site, name: "码头冷库暂存点", location: I.site, temperatureProof: "dock-signed", at: dT(24) });
  platform.registerBox({ id: I.boxVerified, kind: "cold_chain_box", hardwareEpoch: "hw-cold3", at: dT(24) });
  platform.registerBox({ id: I.boxSpare, kind: "cold_chain_box", hardwareEpoch: "hw-cold8", at: dT(24) });
  platform.registerProbe({ id: I.oldProbe, serial: "SN-POLD-0001", boxId: I.boxVerified, model: "PT100", installedAt: dT(20), calibration: { offsetC: 0, certificate: "CAL-POLD-001" }, at: dT(24) });
  platform.publishTemplateVersion({
    templateId: I.tpl,
    version: I.policyR1,
    issuedAt: dT(24),
    at: dT(24),
    constraints: { minC: 2, maxC: 8 },
    control: { mode: "COOL", setpointC: 5 },
  });
}

function ingestReading(platform, { eventId, messageId, tick, second = 0, receiveTick = null, receiveSecond = 3, valueC, probeId = DRILL_IDS.oldProbe, generationId = null, origin = "device", extra = {} }) {
  const res = platform.ingestDeviceMessage({
    boxId: DRILL_IDS.boxVerified,
    at: dT(tick, second),
    message: {
      eventId,
      messageId,
      deviceId: DRILL_IDS.boxVerified,
      type: "temperature_sampled",
      observedAt: dT(tick, second),
      receivedAt: receiveTick === null ? dT(tick, receiveSecond) : dT(receiveTick, receiveSecond),
      payload: { valueC, unit: "C", probeId, ...(generationId ? { generationId } : {}), origin, ...extra },
    },
  });
  return res.readings[0];
}

/** 处理单条演练事件，返回 trace 步骤。 */
export function handleDrillEvent(platform, ev, ctx = {}) {
  const I = DRILL_IDS;
  const tick = ev.at;
  const mapped = [];
  const concretized = [];
  const step = { phase: ctx.phase ?? "before", tick, kind: ev.kind, mapped, concretized };

  const resolveR2Conflict = (note) => {
    const cf = [...platform.state.conflicts.values()].find((c) => c.taskId === I.taskA && !c.decision);
    if (cf) {
      platform.resolveConflict({ conflictId: cf.id, decision: "RESTRICTED_RUN", actor: "dock-dispatch", at: dT(tick, 5), note });
      mapped.push(`resolveConflict(${cf.id}=RESTRICTED_RUN)`);
      return cf;
    }
    return null;
  };

  const ackR2 = (branchTag) => {
    const dep = [...platform.state.deployments.values()].find((d) => d.boxId === I.boxVerified && d.sourceRestrictionIds.includes(I.policyR2));
    const res = platform.ingestDeviceMessage({
      boxId: I.boxVerified,
      at: dT(31),
      message: {
        eventId: `drill-${branchTag}-ack-r2`,
        messageId: `msg-ack-r2-${branchTag}`,
        deviceId: I.boxVerified,
        type: "config_ack",
        sequence: 901,
        observedAt: dT(31),
        receivedAt: dT(31, 5),
        payload: {
          policyId: I.policyR2,
          policyVersion: "v1",
          deploymentId: dep?.id ?? null,
          configHash: dep?.configHash ?? null,
          result: "applied",
          adoptedTaskId: I.taskA,
          generationId: `GEN-${I.newProbe}-1`,
          mode: "COOL",
          setpointC: 5,
        },
      },
    });
    mapped.push(`ingest(config_ack R2) → ${res.effects[0]?.status ?? "?"}`);
    return res;
  };

  switch (ev.kind) {
    case "in-transit": {
      platform.createTask({
        id: I.taskA,
        code: "演练任务 A（合成生物样本）",
        boxId: I.boxVerified,
        sample: { type: "biological_specimen", desc: "合成生物样本，允许 2–8°C" },
        templateId: I.tpl,
        templateVersion: I.policyR1,
        at: dT(tick),
        segments: [
          { index: 0, carrierId: I.carrierFrom, role: "首段承运 C1", plannedFrom: dT(25), plannedTo: dT(31), location: "出发冷库" },
          { index: 1, carrierId: I.carrierTo, role: "接驳段 C2", plannedFrom: dT(28), plannedTo: dT(34), location: I.site },
        ],
      });
      platform.confirmPacking({ taskId: I.taskA, at: dT(tick), actorCarrierId: I.carrierFrom, note: "装箱确认，冻结 R1 范围与 C1/C2 责任段" });
      mapped.push("createTask(JOB-A) + confirmPacking(freeze R1)");
      // 确定性伴随温度序列（具体化）。
      const series = [
        { t: 25.2, v: 4.8 }, { t: 26.0, v: 5.1 }, { t: 27.0, v: 4.6 }, { t: 28.0, v: 5.0 },
      ];
      for (const s of series) {
        const rd = ingestReading(platform, { eventId: `drill-base-${s.t}`, messageId: `msg-base-${s.t}`, tick: Math.floor(s.t), second: Math.round((s.t % 1) * 60), valueC: s.v });
        concretized.push(`基线读数 ${rd.observedAt}=${s.v}°C`);
      }
      mapped.push(`注入 ${series.length} 条 R1 在域基线读数`);
      break;
    }

    case "carrier-at-dock": {
      platform.recordCarrierArrival({ carrierId: I.carrierTo, taskId: I.taskA, at: dT(tick), location: I.site });
      platform.createHandover({
        id: I.handoverA,
        taskId: I.taskA,
        fromCarrierId: I.carrierFrom,
        toCarrierId: I.carrierTo,
        mode: "CUSTODY_STAGED",
        at: dT(tick),
        deadlineAt: dT(31),
        plannedAt: dT(30),
        location: I.site,
        segmentIndex: 1,
        requiresRestrictionAck: true,
        note: "C2 已到装载点；箱离线，采用实物先行、控制暂留的 staged 交接",
      });
      mapped.push("recordCarrierArrival(C2@28) + createHandover(HO-JOBA-C1-C2, CUSTODY_STAGED, deadline=31)");
      break;
    }

    case "urgent-rule-effective": {
      platform.publishEmergencyRestriction({
        restrictionId: I.policyR2,
        version: "v1",
        title: "紧急温控限制 R2（演练收紧到 2–6°C）",
        at: dT(tick),
        issuedAt: dT(tick),
        validFrom: dT(tick),
        validTo: dT(45),
        scope: { type: "box", id: I.boxVerified },
        envelope: { minC: 2, maxC: 6 },
        control: { mode: "COOL", setpointC: 5 },
        severity: "HIGH",
      });
      mapped.push("publishEmergencyRestriction(R2, 29→45, [2,6], scope=cold-3) → 自动建冲突单+部署单(PUBLISHED)");
      break;
    }

    case "box-offline": {
      platform.ingestDeviceMessage({
        boxId: I.boxVerified,
        at: dT(tick),
        message: { eventId: "drill-before-offline", messageId: "msg-conn-offline", deviceId: I.boxVerified, type: "connection_status", sequence: 1, observedAt: dT(tick), receivedAt: dT(tick, 2), payload: { status: "offline", reason: "drill-offline" } },
      });
      mapped.push("ingest(connection_status=offline)");
      break;
    }

    case "waiting-for-box": {
      platform.createTask({
        id: I.taskB,
        code: "演练任务 B（等待箱体）",
        boxId: null,
        requestedBoxId: I.boxVerified,
        sample: { type: "biological_specimen" },
        templateId: I.tpl,
        templateVersion: I.policyR1,
        at: dT(tick),
        requireRestrictionAck: true,
        segments: [{ index: 0, carrierId: I.carrierB, role: "承运段 C3", plannedFrom: dT(27), plannedTo: dT(32), location: I.site }],
        note: "B 窗口 [27,32]，要求新限制 R2 有箱端回执后才能接 cold-3",
      });
      mapped.push("createTask(JOB-B, WAITING_BOX, requested=cold-3, requireRestrictionAck)");
      break;
    }

    case "physical-probe-matched": {
      const r = platform.replaceProbe({
        boxId: I.boxVerified,
        newProbeId: I.newProbe,
        serial: "SN-NEWP-0002",
        model: "PT100",
        calibration: { offsetC: 0, certificate: "CAL-NEWP-30" },
        at: dT(tick),
        reason: "replaced",
      });
      mapped.push(`replaceProbe(P-old → new-P) → ${r.generation.id}（旧代际 ${I.oldProbe} 闭合于 tick30）`);
      // 旧探头缓存读数在更换后才上传：一批迟到的旧代际数据。
      const batch = platform.ingestDeviceMessage({
        boxId: I.boxVerified,
        at: dT(tick),
        message: {
          eventId: "drill-late-old-cache",
          messageId: "msg-late-old-cache",
          deviceId: I.boxVerified,
          type: "temperature_batch",
          sequence: 88,
          observedAt: dT(30),
          receivedAt: dT(30, 10),
          payload: {
            origin: "cached_batch",
            readings: [
              { observedAt: dT(26, 30), valueC: 7.4, probeId: I.oldProbe, generationId: `GEN-${I.oldProbe}-1` },
              { observedAt: dT(27, 30), valueC: 5.6, probeId: I.oldProbe },
            ],
          },
        },
      });
      concretized.push(`旧探头迟到缓存 ${batch.readings.length} 点（observed 26:30/27:30，received 30:10）`);
      mapped.push(`ingest(temperature_batch 旧缓存) → ${batch.readings.map((r) => r.generationId).join(",")}`);
      break;
    }

    case "valid-hold-location-confirmed": {
      platform.confirmHoldLocation({
        location: ev.location ?? I.site,
        siteId: I.site,
        taskId: I.taskA,
        spanFrom: dT(ev.span?.[0] ?? tick),
        spanTo: dT(ev.span?.[1] ?? tick + 5),
        temperatureProof: ev.temperatureProof ?? "dock-signed",
        proofRef: "DOCK-SIGNED-CONFIRM-30",
        at: dT(tick),
      });
      mapped.push(`confirmHoldLocation(${ev.location}, span=${ev.span?.join("-")}, proof=${ev.temperatureProof})`);
      break;
    }

    // ---------- 分支一：实物先行 → 回执 → 正式转接 → B 改配冷箱 ----------
    case "custody-only-accepted": {
      resolveR2Conflict("分支1：站点办理仅接走实物；后台按 R2 交集受限运行，等待箱端回执");
      platform.recordPhysicalPickup({
        handoverId: I.handoverA,
        at: dT(tick, 10),
        siteActorId: "dock-site-operator",
        location: I.site,
        acceptedByCarrierId: ev.carrier ?? I.carrierTo,
        note: "站点实际办理：C2 仅接走实物，温控控制权暂留 C1",
      });
      mapped.push("recordPhysicalPickup(HO-A, custody→C2, control 仍 C1)");
      break;
    }

    case "local-reading-confirmed": {
      const rd = ingestReading(platform, {
        eventId: "drill-b1-local-30",
        messageId: "msg-b1-local-30",
        tick: 30,
        second: 30,
        receiveTick: 30,
        receiveSecond: 40,
        valueC: 4.2,
        probeId: I.newProbe,
        origin: "field_local",
        extra: { confirmedBy: "dock-site", controlCarrier: ev.controlCarrier ?? I.carrierFrom, policy: ev.policy ?? I.policyR1, source: "local-reading" },
      });
      concretized.push("现场本地读数 4.2°C（新探头 new-P）");
      const h = platform.submitFieldProof({
        handoverId: I.handoverA,
        at: dT(30, 45),
        readingIds: [rd.id],
        evidence: { type: "local_reading", documentRef: "DOCK-LOCAL-30", note: "现场实测 4.2°C，处于 R1 冻结范围与 R2 有效包络内" },
        note: "现场证明箱体当前能承接收紧后的限制",
      });
      mapped.push(`submitFieldProof → ${h.status}（linked ${h.fieldProof.readingIds.length} 点，passed=${h.fieldProof.passed}）`);
      break;
    }

    case "new-policy-ack": {
      const tag = ctx.phase.includes("branch1") ? "b1" : "b2";
      ackR2(tag);
      break;
    }

    case "control-handoff-accepted": {
      const h = platform.completeHandover({
        handoverId: I.handoverA,
        at: dT(tick),
        actorUserId: "c2-dispatcher",
        note: "R2 箱端回执已到、现场证明通过、接收清单全部满足，按截止时刻 tick31 正式转接",
      });
      mapped.push(`completeHandover → ${h.status} @ ${h.transfer?.at ?? "?"}（C1→C2，截止 tick31）`);
      break;
    }

    case "reschedule-accepted": {
      platform.rescheduleTaskBox({ taskId: I.taskB, toBoxId: ev.box ?? I.boxSpare, at: dT(tick), reason: "cold-3 随 JOB-A/C2 保持占用到 34 实收，B 改配备用箱 cold-8" });
      mapped.push(`rescheduleTaskBox(JOB-B → ${ev.box ?? I.boxSpare})`);
      break;
    }

    case "job-received": {
      platform.deliverTask({ taskId: I.taskA, at: dT(tick), actorCarrierId: ev.carrier ?? I.carrierTo, proof: "POD-C2-34", note: "C2 完成 A 任务实收" });
      mapped.push("deliverTask(JOB-A, C2, @34, POD-C2-34)");
      break;
    }

    case "physical-box-return": {
      platform.returnBox({ boxId: ev.box ?? I.boxVerified, at: dT(tick, 5), to: "POOL", note: "A 实收后 cold-3 归还设备池" });
      mapped.push(`returnBox(${ev.box ?? I.boxVerified} → POOL @34)`);
      break;
    }

    case "new-rental-asked": {
      platform.requestRental({ boxId: ev.box ?? I.boxSpare, taskId: I.taskB, at: dT(tick), readyAt: dT(34), provider: "rental-pool", note: "备用箱 cold-8 于 tick34 就绪，B 提出租赁" });
      mapped.push(`requestRental(${ev.box ?? I.boxSpare}, JOB-B, readyAt=34)`);
      break;
    }

    // ---------- 分支二：C1 选择暂存 → 实卸入有独立证明的暂存点 → B 租 cold-3 → C2 错过 → A 重新安排 ----------
    case "hold-accepted": {
      resolveR2Conflict("分支2：C1 接受在 dock-coldroom 暂存；后台按 R2 交集受限运行并等待回执");
      platform.acceptHold({
        taskId: I.taskA,
        handoverId: I.handoverA,
        at: dT(tick, 5),
        carrierId: ev.carrier ?? I.carrierFrom,
        location: I.site,
        spanFrom: dT(30),
        spanTo: dT(35),
        temperatureProof: "dock-signed",
        proofRef: "DOCK-SIGNED-HOLD-30",
        note: "C1 选择把箱放入已有独立温度证明的暂存点，而非交给 C2",
      });
      mapped.push("acceptHold(C1@30, dock-coldroom [30,35], dock-signed) → 撤回 HO-A");
      break;
    }

    case "physical-unload": {
      platform.recordUnload({ taskId: I.taskA, boxId: ev.box ?? I.boxVerified, at: dT(tick), location: I.site });
      mapped.push("recordUnload(cold-3 @31, dock-coldroom)");
      break;
    }

    case "physical-hold-received": {
      platform.recordHoldReceipt({
        taskId: I.taskA,
        boxId: ev.box ?? I.boxVerified,
        at: dT(tick, 20),
        location: ev.location ?? I.site,
        spanFrom: dT(30),
        spanTo: dT(35),
        temperatureProof: "dock-signed",
        proofRef: "DOCK-HOLD-RECEIPT-31",
        releasesBox: ev.releases === I.boxVerified || ev.releases === undefined ? true : true,
        note: `暂存点实收并承担温控责任；事件声明 releases=${ev.releases ?? "?"}（A 不再占用 cold-3）`,
      });
      mapped.push(`recordHoldReceipt(${ev.location}, releases=${ev.releases ?? I.boxVerified}) → 责任转 SITE:${I.site}，箱体 AT_HOLD`);
      break;
    }

    case "new-box-lease-accepted": {
      platform.acceptBoxLease({ taskId: I.taskB, boxId: ev.box ?? I.boxVerified, carrierId: I.carrierB, at: dT(tick), note: "B 从暂存点租赁 cold-3；R2 已于 31 取得箱端回执" });
      platform.confirmPacking({ taskId: I.taskB, at: dT(tick, 10), actorCarrierId: I.carrierB, note: "B 装箱/起运确认，冻结 B 的范围与 C3 段" });
      mapped.push(`acceptBoxLease(JOB-B ← ${ev.box ?? I.boxVerified}) + confirmPacking(C3 @32)`);
      break;
    }

    case "handoff-missed": {
      platform.markHandoverMissed({ taskId: I.taskA, handoverId: I.handoverA, carrierId: ev.carrier ?? I.carrierTo, at: dT(tick), deadlineAt: dT(31), reason: "C1 改为暂存，C2 在截止 31 前未完成转接" });
      mapped.push(`markHandoverMissed(C2 @32, deadline=31)`);
      break;
    }

    case "new-transport-asked": {
      platform.requestNewSegment({ taskId: I.taskA, at: dT(tick), location: ev.location ?? I.site, reason: "A 仍须从暂存点办理新的承运窗口，不能记成已交给 C2" });
      mapped.push(`requestNewSegment(JOB-A @33, ${ev.location ?? I.site})`);
      break;
    }

    default:
      mapped.push(`未映射的演练 kind（仅记录）：${ev.kind}`);
  }

  step.mapped = mapped;
  step.concretized = concretized;
  return step;
}

export { parseTime };

// 把结构化报告渲染为可在终端阅读的中文运输档案。

import { formatClock } from "../domain/time.mjs";

const SEV_ICON = { critical: "⛔", high: "🔺", warning: "⚠️", info: "ℹ️", success: "✅" };
const SEV_LABEL = { critical: "严重", high: "高", warning: "警告", info: "信息", success: "通过" };

function pad(s, n) {
  const str = String(s ?? "");
  return str.length >= n ? str.slice(0, n) : str + " ".repeat(n - str.length);
}

function sparkline(values, min, max) {
  const blocks = "▁▂▃▄▅▆▇█";
  if (!values.length) return "";
  const lo = min ?? Math.min(...values);
  const hi = max ?? Math.max(...values);
  const span = hi - lo || 1;
  return values.map((v) => blocks[Math.max(0, Math.min(7, Math.round(((v - lo) / span) * 7)))]).join("");
}

export function formatTaskReport(r) {
  const out = [];
  const t = r.task;
  out.push("");
  out.push("=".repeat(78));
  out.push(`运输任务 ${t.id}（${t.code}）  状态：${t.statusLabel}`);
  out.push(`箱体：${t.boxId ?? "未绑定"}　样本：${t.sample?.type ?? "-"}${t.sample?.desc ? `（${t.sample.desc}）` : ""}`);
  if (t.frozen) {
    out.push(
      `装箱冻结 @ ${formatClock(t.frozen.frozenAt)}：模板 ${t.frozen.templateId}@${t.frozen.templateVersion}　` +
        `允许范围 [${t.frozen.allowed.minC}, ${t.frozen.allowed.maxC}]°C　控制 ${t.frozen.control.mode ?? ""} ` +
        `${t.frozen.control.setpointC ?? ""}°C`,
    );
    out.push("  （通用模板后续修订不会改写此冻结承诺；紧急限制以独立有效期叠加）");
  } else {
    out.push(`尚未装箱冻结（模板 ${t.templateId}@${t.templateVersion}）`);
  }
  out.push("=".repeat(78));

  // 下一步
  const na = r.nextAction;
  out.push("");
  out.push(`【下一步】${SEV_ICON[na.severity] ?? "•"} [${na.code}] ${na.title}`);
  out.push(`  ${na.detail}`);
  if (na.options?.length) out.push(`  调度可选处置：${na.options.map((o) => `${o.code}（${o.label}）`).join(" / ")}`);
  if (na.fromGuidance || na.toGuidance) {
    if (na.fromGuidance) out.push(`  原段 ${na.fromGuidance.carrierId}：仍承担责任 —— ${na.fromGuidance.action}`);
    if (na.toGuidance) out.push(`  接驳段 ${na.toGuidance.carrierId}：${na.toGuidance.custodyOnly ? "仅持有实物" : ""} —— ${na.toGuidance.action}`);
  }

  // 责任段
  out.push("");
  out.push(`【责任段台账】（半开区间，按观察时刻归因）`);
  if (!r.responsibility.length) out.push("  （无）");
  for (const iv of r.responsibility) {
    const tag = iv.current ? "▶ 当前" : "  历史";
    const party = iv.partyType === "HOLD_SITE" ? `暂存点 ${iv.partyId.replace("SITE:", "")}` : iv.partyId;
    out.push(
      `  ${tag} ${pad(iv.axisLabel, 6)} ${pad(party, 14)} ${formatClock(iv.from)} → ${iv.to ? formatClock(iv.to) : "至今"}　依据：${iv.basis}${iv.handoverId ? `（${iv.handoverId}）` : ""}`,
    );
  }

  // 温度时间线（按代际分组，显式断裂）
  out.push("");
  out.push(`【可解释温度时间线】共 ${r.summary.readingCount} 点 / ${r.curves.length} 个测量代际${r.curveBreaks ? `，存在 ${r.curveBreaks} 处代际断裂（不拼接连续曲线）` : ""}`);
  for (const c of r.curves) {
    const vals = c.points.map((p) => p.valueC);
    const rng = c.points.length ? `[${Math.min(...vals)}..${Math.max(...vals)}]` : "-";
    out.push(
      `  ─ 代际 ${c.generationId}（探头 ${c.probeId}#${c.seq}，${c.reason}，校准偏移 ${c.calibrationOffsetC}°C） ` +
        `${c.openedAt ? `开启 ${formatClock(c.openedAt)}` : ""}${c.closedAt ? `，闭合 ${formatClock(c.closedAt)}` : "，开放中"}`,
    );
    out.push(`    ${sparkline(vals, t.frozen?.allowed?.minC, t.frozen?.allowed?.maxC)}  取值区间 ${rng}　迟到归代 ${c.lateCount}　异常标记 ${c.anomalyCount}`);
    for (const p of c.points) {
      const tags = [];
      if (p.lateAcrossGeneration) tags.push("跨代迟到已归旧代");
      else if (p.lateUpload) tags.push("迟到");
      if (p.flags?.length) tags.push(p.flags.join("|"));
      if (p.withinTask === false) tags.push("⛔超出任务范围");
      else if (p.withinEnvelope === false) tags.push("🔺超出紧急包络");
      out.push(
        `    ${formatClock(p.at)}  ${pad(`${p.valueC}°C`, 8)}（原始 ${p.rawC}） 归因 ${pad(p.carrierId ?? "未分配", 12)} ${tags.length ? `【${tags.join("；")}】` : ""}`,
      );
    }
  }

  // 配置与校准谱系
  out.push("");
  out.push("【配置与校准代际谱系】");
  for (const g of r.generations) {
    out.push(
      `  探头 ${g.probeId} 代际 ${g.id} #${g.seq}（${g.reasonLabel ?? g.reason}）${g.calibration?.certificate ? ` 证书 ${g.calibration.certificate}` : ""} ` +
        `偏移 ${g.calibration?.offsetC ?? 0}°C　${formatClock(g.openedAt)} → ${g.closedAt ? formatClock(g.closedAt) : "开放"}　测点 ${g.pointCount}（迟到 ${g.lateCount}）`,
    );
  }
  for (const d of r.configLineage) {
    out.push(`  配置单 ${d.id} [${d.status}] ${d.configShort}　发布 ${formatClock(d.publishedAt)}${d.appliedAt ? `　应用回执 ${formatClock(d.appliedAt)}（任务 ${d.ackTaskId ?? "?"} / 代际 ${d.ackGenerationId ?? "?"}）` : "　⚠ 尚无箱端回执，不得视为已执行"}`);
    out.push(`    控制器目标：包络 [${d.config?.envelope?.minC}, ${d.config?.envelope?.maxC}]°C，${d.config?.control?.mode ?? ""} 设定 ${d.config?.control?.setpointC ?? "-"}°C；来源：${d.sourceRefs.map((s) => `${s.kind}${s.templateId ? ` ${s.templateId}@${s.version}` : ""}${s.restrictionId ? ` ${s.restrictionId}@${s.version}` : ""}`).join(" + ")}`);
  }
  if (r.adoptionHistory.length) {
    out.push("  控制器采用记录（最近）：");
    for (const a of r.adoptionHistory.slice(0, 5)) {
      out.push(`    ${formatClock(a.at)} 采用任务 ${a.taskId ?? "?"} / 配置 ${a.configHash ? a.configHash.slice(0, 12) : "?"} / 代际 ${a.generationId ?? "?"} / ${a.mode ?? ""} ${a.setpointC ?? ""}°C（${a.source}）`);
    }
  }

  // 告警
  out.push("");
  out.push(`【未闭合告警】${r.openAlarms.length} 条（严重 ${r.summary.criticalOpenCount}）`);
  if (!r.openAlarms.length) out.push("  无未闭合告警。");
  for (const a of r.openAlarms) {
    out.push(`  ${SEV_ICON[a.severity] ?? "•"} [${a.id}] ${pad(SEV_LABEL[a.severity] ?? a.severity, 4)} ${a.title}（${a.status === "ACKNOWLEDGED" ? "已确认未闭合" : "未确认"}，发生 ${a.occurrences ?? 1} 次）`);
    out.push(`    ${a.detail}`);
  }

  // 冲突处置
  if (r.conflicts.length) {
    out.push("");
    out.push("【紧急限制冲突与处置】");
    for (const c of r.conflicts) {
      const kindLabel = { DISJOINT: "范围不相交（无可行交集）", TIGHTENED_FEASIBLE: "收紧后仍可行", NO_CHANGE: "无变化" }[c.assessment.kind] ?? c.assessment.kind;
      out.push(`  ${c.id} ${kindLabel} @ ${formatClock(c.openedAt)}　有效包络 [${c.assessment.envelope.minC}, ${c.assessment.envelope.maxC}]°C`);
      out.push(`    处置：${c.decision ? `${c.decision}（${c.decisionBy ?? "?"} @ ${formatClock(c.decisionAt)}）${c.note ? `；${c.note}` : ""}` : "尚未选择 —— 待确认 / 受限运行 / 隔离"}`);
    }
  }

  // 交接档案
  if (r.handovers.length) {
    out.push("");
    out.push("【交接档案】");
    for (const h of r.handovers) {
      out.push(`  ${h.id} [${h.statusLabel}] ${h.fromCarrierId} → ${h.toCarrierId}（${h.mode === "CUSTODY_STAGED" ? "实物先行/控制暂留" : "直接交接"}）${h.deadlineAt ? `　截止 ${formatClock(h.deadlineAt)}` : ""}`);
      if (h.physicalPickup?.at) out.push(`    实物接收：${formatClock(h.physicalPickup.at)} 由 ${h.physicalPickup.acceptedByCarrierId} 接收 @ ${h.physicalPickup.location ?? "-"}`);
      if (h.fieldProof?.at) out.push(`    现场证明：${h.fieldProof.type} 通过=${h.fieldProof.passed} @ ${formatClock(h.fieldProof.at)}${h.fieldProof.documentRef ? `（${h.fieldProof.documentRef}）` : ""}`);
      if (h.transfer?.at) out.push(`    正式转接：${formatClock(h.transfer.at)}`);
      if (h.withdrawal?.at) out.push(`    撤回：${formatClock(h.withdrawal.at)} ${h.withdrawal.reason}${h.returnRequired ? "；实物退回待办" : ""}`);
    }
  }

  out.push("");
  out.push("-".repeat(78));
  return out.join("\n");
}

export function formatDrillResult(r) {
  const out = [];
  out.push("");
  out.push("#".repeat(78));
  out.push(`# 演练分支 ${r.branch}：${r.branchName}`);
  out.push("#".repeat(78));
  out.push("");
  out.push("【事件映射 trace】");
  for (const s of r.trace) {
    out.push(`  tick ${pad(String(s.tick), 3)} [${pad(s.phase, 10)}] ${s.kind}`);
    for (const m of s.mapped) out.push(`      → ${m}`);
    for (const c of s.concretized) out.push(`      · 具体化伴随数据：${c}`);
  }
  out.push("");
  out.push(`【业务结论核对】${r.checks.filter((c) => c.passed).length}/${r.checks.length} 通过`);
  for (const c of r.checks) {
    out.push(`  ${c.passed ? "✅" : "❌"} ${pad(c.id, 42)} ${c.label}`);
    if (!c.passed) out.push(`       实际：${c.detail}`);
  }
  out.push("");
  out.push(formatTaskReport(r.reportA));
  if (r.reportB) {
    out.push(formatTaskReport(r.reportB));
  }
  return out.join("\n");
}

export function formatReplaySummary(results) {
  const out = ["", "=".repeat(78), "【批次重放结果】", "=".repeat(78)];
  for (const { entry, report } of results) {
    out.push(`\n批次 ${entry.batchId}：${entry.description ?? ""}`);
    for (const taskId of entry.taskIds ?? []) {
      const r = report[taskId];
      if (!r) continue;
      out.push(`  任务 ${taskId} [${r.task.statusLabel}] 读数 ${r.summary.readingCount} / 代际 ${r.summary.generationCount} / 时间线 ${r.timeline.length} 条 / 未闭合告警 ${r.summary.openAlarmCount}`);
      out.push(`    下一步：[${r.nextAction.code}] ${r.nextAction.title}`);
    }
  }
  return out.join("\n");
}

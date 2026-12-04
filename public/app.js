/* 冷链运输交接核对台前端：只调用本地 JSON API，无外部依赖。 */
const $ = (sel) => document.querySelector(sel);

function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function clock(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}Z`;
}
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}
async function api(path, options) {
  const res = await fetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
  return data;
}

const SEV_TAG = { critical: ["crit", "严重"], high: ["warn", "高"], warning: ["warn", "警告"], info: ["info", "信息"], success: ["ok", "通过"] };
const KIND_LABEL = {
  temperature: "温度", generation_boundary: "代际开启", generation_closed: "代际闭合",
  template_version: "模板版本", emergency_restriction: "紧急限制", config_published: "配置发布",
  config_applied: "配置回执应用", config_rejected: "配置被拒", handover_created: "交接发起",
  handover_confirmed: "交接确认", physical_pickup: "实物接走", field_proof: "现场证明",
  handover_transferred: "正式转接", handover_withdrawn: "交接撤回", alarm: "告警",
  alarm_resolved: "告警闭合", control_command: "控制指令", carrier_arrival: "到达装载点",
  physical_unload: "实卸", hold_arranged: "暂存安排", hold_received: "暂存签收",
  handoff_missed: "窗口错过", segment_requested: "新段申请", delivered: "签收", box_returned: "箱体归还",
};

function renderCurve(curve, frozen) {
  const wrap = el("div", "curve");
  const head = el("div", "curve-head");
  head.innerHTML = `<span>代际 ${esc(curve.generationId)} <span class="sub">探头 ${esc(curve.probeId)} #${curve.seq} · ${esc(curve.reason)} · 偏移 ${curve.calibrationOffsetC}°C</span></span>
    <span class="sub">${curve.points.length} 点 · 迟到归代 ${curve.lateCount} · 异常 ${curve.anomalyCount} · ${esc(clock(curve.openedAt))}${curve.closedAt ? ` → ${esc(clock(curve.closedAt))}` : " → 开放"}</span>`;
  wrap.appendChild(head);
  if (!curve.points.length) {
    wrap.appendChild(el("div", "muted", "该代际暂无温度点"));
    return wrap;
  }
  const W = 780, H = 190, L = 46, R = 14, T = 14, B = 26;
  const vals = curve.points.map((p) => p.valueC);
  const fMin = frozen?.allowed?.minC;
  const fMax = frozen?.allowed?.maxC;
  let lo = Math.min(...vals, fMin ?? Infinity);
  let hi = Math.max(...vals, fMax ?? -Infinity);
  const pad = Math.max(0.4, (hi - lo) * 0.15);
  lo -= pad; hi += pad;
  const t0 = new Date(curve.points[0].at).getTime();
  const t1 = new Date(curve.points[curve.points.length - 1].at).getTime();
  const xOf = (p, i) => {
    const t = new Date(p.at).getTime();
    if (t1 === t0) return L + ((W - L - R) * (i + 0.5)) / curve.points.length;
    return L + ((t - t0) / (t1 - t0)) * (W - L - R);
  };
  const yOf = (v) => T + ((hi - v) / (hi - lo)) * (H - T - B);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  // 冻结范围带
  if (fMin !== undefined && fMax !== undefined) {
    const band = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    band.setAttribute("x", L); band.setAttribute("width", W - L - R);
    band.setAttribute("y", yOf(fMax)); band.setAttribute("height", Math.max(1, yOf(fMin) - yOf(fMax)));
    band.setAttribute("fill", "#e2f5ec"); band.setAttribute("stroke", "#9bd8bd"); band.setAttribute("stroke-dasharray", "4 3");
    svg.appendChild(band);
  }
  // 网格与 Y 标签
  for (let i = 0; i <= 4; i += 1) {
    const v = lo + ((hi - lo) * i) / 4;
    const y = yOf(v);
    const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
    line.setAttribute("x1", L); line.setAttribute("x2", W - R); line.setAttribute("y1", y); line.setAttribute("y2", y);
    line.setAttribute("stroke", "#e6eef4");
    svg.appendChild(line);
    const txt = document.createElementNS("http://www.w3.org/2000/svg", "text");
    txt.setAttribute("x", 6); txt.setAttribute("y", y + 3); txt.setAttribute("font-size", "10"); txt.setAttribute("fill", "#5d7183");
    txt.textContent = v.toFixed(1);
    svg.appendChild(txt);
  }
  const path = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
  path.setAttribute("fill", "none"); path.setAttribute("stroke", "#0b6e8c"); path.setAttribute("stroke-width", "2");
  path.setAttribute("points", curve.points.map((p, i) => `${xOf(p, i).toFixed(1)},${yOf(p.valueC).toFixed(1)}`).join(" "));
  svg.appendChild(path);
  curve.points.forEach((p, i) => {
    const c = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    c.setAttribute("cx", xOf(p, i)); c.setAttribute("cy", yOf(p.valueC)); c.setAttribute("r", 3.6);
    const badTask = p.withinTask === false;
    const badEnv = p.withinEnvelope === false;
    c.setAttribute("fill", badTask ? "#c0392b" : badEnv ? "#b9770e" : "#12a5b8");
    const title = document.createElementNS("http://www.w3.org/2000/svg", "title");
    title.textContent = `${clock(p.at)} ${p.valueC}°C（原始 ${p.rawC}）归因 ${p.carrierId ?? "未分配"}${p.lateAcrossGeneration ? "；跨代迟到已归旧代" : ""}`;
    c.appendChild(title);
    svg.appendChild(c);
  });
  const x0 = document.createElementNS("http://www.w3.org/2000/svg", "text");
  x0.setAttribute("x", L); x0.setAttribute("y", H - 6); x0.setAttribute("font-size", "10"); x0.setAttribute("fill", "#5d7183"); x0.textContent = clock(curve.points[0].at);
  svg.appendChild(x0);
  const x1 = document.createElementNS("http://www.w3.org/2000/svg", "text");
  x1.setAttribute("x", W - R - 70); x1.setAttribute("y", H - 6); x1.setAttribute("font-size", "10"); x1.setAttribute("fill", "#5d7183"); x1.textContent = clock(curve.points.at(-1).at);
  svg.appendChild(x1);
  wrap.appendChild(svg);
  const legend = el("div", "muted", "绿色带＝装箱冻结允许范围；红点＝超出任务范围；橙点＝超出紧急包络；每条曲线按测量代际独立绘制，代际之间不连线。");
  wrap.appendChild(legend);
  return wrap;
}

function renderReport(r) {
  const frag = document.createDocumentFragment();

  // 下一步横幅
  const na = r.nextAction;
  const banner = el("div", `banner ${na.severity === "success" ? "success" : na.severity === "critical" ? "critical" : na.severity === "warning" ? "warning" : "info"}`);
  banner.innerHTML = `<div class="code">NEXT · ${esc(na.code)}</div><h3>${esc(na.title)}</h3><p>${esc(na.detail)}</p>`;
  if (na.options?.length) banner.appendChild(el("div", "options", `调度可选：${na.options.map((o) => `${o.label}（${o.code}）`).join(" / ")}`));
  if (na.fromGuidance || na.toGuidance) {
    const g = el("div", "guidance");
    if (na.fromGuidance) g.innerHTML = `<div><b>原段 ${esc(na.fromGuidance.carrierId)}</b>：仍承担温控责任<br>${esc(na.fromGuidance.action)}</div>`;
    if (na.toGuidance) g.innerHTML += `<div><b>接驳段 ${esc(na.toGuidance.carrierId)}</b>：${na.toGuidance.custodyOnly ? "仅持有实物、无控制权" : ""}<br>${esc(na.toGuidance.action)}</div>`;
    banner.appendChild(g);
  }
  frag.appendChild(banner);

  // 任务头卡片
  const head = el("section", "card");
  const t = r.task;
  head.innerHTML = `<h2>${esc(t.id)} · ${esc(t.code)} <span class="tag ${t.status === "DELIVERED" ? "ok" : t.status === "HELD" ? "warn" : "info"}">${esc(t.statusLabel)}</span></h2>
    <p class="muted">箱体 <b>${esc(t.boxId ?? "未绑定")}</b>｜样本 ${esc(t.sample?.type ?? "-")}${t.sample?.desc ? `（${esc(t.sample.desc)}）` : ""}｜
    冻结模板 <b>${esc(t.templateId)}@${esc(t.templateVersion)}</b>${t.frozen ? `｜冻结于 ${clock(t.frozen.frozenAt)}｜允许范围 [${t.frozen.allowed.minC}, ${t.frozen.allowed.maxC}]°C｜控制 ${esc(t.frozen.control.mode ?? "")} ${t.frozen.control.setpointC ?? ""}°C` : "（未冻结）"}</p>
    <p class="muted">汇总：温度点 ${r.summary.readingCount}｜测量代际 ${r.summary.generationCount}（断裂 ${r.curveBreaks}）｜未闭合告警 ${r.summary.openAlarmCount}（严重 ${r.summary.criticalOpenCount}）｜交接 ${r.summary.handoverCount} 次${r.summary.transferred ? "｜已完成正式转接" : ""}</p>`;
  frag.appendChild(head);

  // 责任台账
  const respCard = el("section", "card");
  respCard.appendChild(el("h2", null, "责任段台账（半开区间 · 按观察时刻归因）"));
  const rt = el("table");
  rt.innerHTML = `<thead><tr><th>状态</th><th>轴</th><th>责任方</th><th>区间（UTC）</th><th>依据</th><th>交接</th></tr></thead>`;
  const tbody = el("tbody");
  for (const iv of r.responsibility) {
    const tr = el("tr", iv.current ? "current" : "");
    const party = iv.partyType === "HOLD_SITE" ? `暂存点 ${iv.partyId.replace("SITE:", "")}` : iv.partyId;
    tr.innerHTML = `<td>${iv.current ? '<span class="tag ok">当前</span>' : '<span class="tag gray">历史</span>'}</td>
      <td>${esc(iv.axisLabel)}</td><td>${esc(party)}${iv.partyType === "HOLD_SITE" ? "（独立温控证明）" : ""}</td>
      <td>${clock(iv.from)} → ${iv.to ? clock(iv.to) : "至今"}</td><td>${esc(iv.basis)}</td><td>${esc(iv.handoverId ?? "")}</td>`;
    tbody.appendChild(tr);
  }
  rt.appendChild(tbody); respCard.appendChild(rt); frag.appendChild(respCard);

  // 曲线
  const curveCard = el("section", "card");
  curveCard.appendChild(el("h2", null, "可解释温度曲线（按测量代际分组，代际间断裂不拼接）"));
  if (!r.curves.length) curveCard.appendChild(el("p", "muted", "暂无温度读数。"));
  for (const c of r.curves) curveCard.appendChild(renderCurve(c, r.task.frozen));
  frag.appendChild(curveCard);

  // 两列：代际/配置谱系 + 告警
  const grid = el("div", "grid2");
  const lineage = el("section", "card");
  lineage.appendChild(el("h2", null, "探头代际与配置同步谱系"));
  const gt = el("table");
  gt.innerHTML = `<thead><tr><th>代际</th><th>探头</th><th>原因</th><th>校准偏移</th><th>区间</th><th>测点/迟到</th></tr></thead>`;
  const gtb = el("tbody");
  for (const g of r.generations) {
    const tr = el("tr");
    tr.innerHTML = `<td><code>${esc(g.id)}</code></td><td>${esc(g.probeId)}#${g.seq}</td><td>${esc({ initial: "初始", replaced: "更换", recalibrated: "校准" }[g.reason] ?? g.reason)}</td>
      <td>${g.calibration?.offsetC ?? 0}°C${g.calibration?.certificate ? `<br><span class="muted">${esc(g.calibration.certificate)}</span>` : ""}</td>
      <td>${clock(g.openedAt)}<br>→ ${g.closedAt ? clock(g.closedAt) : "开放"}</td><td>${g.pointCount} / ${g.lateCount}</td>`;
    gtb.appendChild(tr);
  }
  gt.appendChild(gtb); lineage.appendChild(gt);
  for (const d of r.configLineage) {
    const div = el("div", "alarm-item " + (d.status === "APPLIED" ? "" : "critical"));
    div.innerHTML = `<b>配置单 ${esc(d.id)}</b> <span class="tag ${d.status === "APPLIED" ? "ok" : d.status === "REJECTED" ? "crit" : "warn"}">${esc(d.status)}</span> <code>${esc(d.configShort)}</code>
      <div class="meta">发布 ${clock(d.publishedAt)}${d.appliedAt ? `｜箱端应用回执 ${clock(d.appliedAt)}（任务 ${esc(d.ackTaskId ?? "?")} / 代际 ${esc(d.ackGenerationId ?? "?")}）` : "｜尚无箱端回执，不得视为已执行"}</div>
      <div class="meta">目标包络 [${d.config?.envelope?.minC}, ${d.config?.envelope?.maxC}]°C，${esc(d.config?.control?.mode ?? "")} ${d.config?.control?.setpointC ?? "-"}°C；来源：${esc(d.sourceRefs.map((s) => `${s.kind}${s.restrictionId ? " " + s.restrictionId : " " + s.templateId + "@" + s.version}`).join(" + "))}</div>`;
    lineage.appendChild(div);
  }
  grid.appendChild(lineage);

  const alarmCard = el("section", "card");
  alarmCard.appendChild(el("h2", null, `未闭合告警（${r.openAlarms.length}）`));
  if (!r.openAlarms.length) alarmCard.appendChild(el("p", "muted", "无未闭合告警。"));
  for (const a of r.openAlarms) {
    const [cls, label] = SEV_TAG[a.severity] ?? ["gray", a.severity];
    const div = el("div", `alarm-item ${a.severity === "critical" ? "critical" : ""} ${a.status === "ACKNOWLEDGED" ? "ack" : ""}`);
    div.innerHTML = `<b>[${esc(a.id)}]</b> <span class="tag ${cls}">${label}</span> ${esc(a.title)} <span class="tag gray">${esc(a.status === "ACKNOWLEDGED" ? "已确认" : "未确认")} · 发生 ${a.occurrences ?? 1} 次</span><div>${esc(a.detail)}</div>
      <div class="meta">首次 ${clock(a.raisedAt)}${a.lastAt && a.lastAt !== a.raisedAt ? `｜最近 ${clock(a.lastAt)}` : ""}</div>`;
    alarmCard.appendChild(div);
  }
  if (r.conflicts.length) {
    alarmCard.appendChild(el("h3", null, "紧急限制冲突与处置"));
    for (const c of r.conflicts) {
      const div = el("div", "alarm-item " + (c.assessment.kind === "DISJOINT" ? "critical" : ""));
      div.innerHTML = `<b>${esc(c.id)}</b> ${esc(c.assessment.kind === "DISJOINT" ? "范围不相交（无可行交集）" : c.assessment.kind === "TIGHTENED_FEASIBLE" ? "收紧后可行" : "无变化")}
        包络 [${c.assessment.envelope.minC}, ${c.assessment.envelope.maxC}]°C<div class="meta">处置：${c.decision ? `<span class="tag info">${esc(c.decision)}</span> ${esc(c.decisionBy ?? "")} @ ${clock(c.decisionAt)}${c.note ? `｜${esc(c.note)}` : ""}` : '<span class="tag warn">待选择：PENDING_CONFIRMATION / RESTRICTED_RUN / ISOLATE</span>'}</div>`;
      alarmCard.appendChild(div);
    }
  }
  grid.appendChild(alarmCard);
  frag.appendChild(grid);

  // 交接档案
  if (r.handovers.length) {
    const hc = el("section", "card");
    hc.appendChild(el("h2", null, "交接档案与接收条件"));
    const ht = el("table");
    ht.innerHTML = `<thead><tr><th>交接</th><th>模式/状态</th><th>方向</th><th>关键节点（UTC）</th></tr></thead>`;
    const hb = el("tbody");
    for (const h of r.handovers) {
      const tr = el("tr");
      const nodes = [];
      nodes.push(`发起 ${clock(h.createdAt)}`);
      if (h.physicalPickup?.at) nodes.push(`实物接走 ${clock(h.physicalPickup.at)}（${esc(h.physicalPickup.acceptedByCarrierId)}）`);
      if (h.fieldProof?.at) nodes.push(`现场证明 ${clock(h.fieldProof.at)} 通过=${h.fieldProof.passed}`);
      if (h.transfer?.at) nodes.push(`<b>正式转接 ${clock(h.transfer.at)}</b>`);
      if (h.withdrawal?.at) nodes.push(`撤回 ${clock(h.withdrawal.at)}（${esc(h.withdrawal.reason)}${h.returnRequired ? "，实物退回待办" : ""}）`);
      tr.innerHTML = `<td><code>${esc(h.id)}</code></td>
        <td>${esc(h.mode === "CUSTODY_STAGED" ? "实物先行" : "直接")} <span class="tag ${h.status === "TRANSFERRED" ? "ok" : h.status === "WITHDRAWN" || h.status === "MISSED" ? "crit" : "warn"}">${esc(h.statusLabel)}</span></td>
        <td>${esc(h.fromCarrierId)} → ${esc(h.toCarrierId)}</td><td>${nodes.join("<br>")}</td>`;
      hb.appendChild(tr);
    }
    ht.appendChild(hb); hc.appendChild(ht); frag.appendChild(hc);
  }

  // 完整时间线
  const tc = el("section", "card");
  tc.appendChild(el("h2", null, `解释时间线（${r.timeline.length} 个事件，含归因与核对说明）`));
  const ul = el("ul", "timeline");
  for (const e of r.timeline) {
    const li = el("li");
    const time = el("span", "t-time", clock(e.at));
    const body = el("div");
    const dot = `<span class="kind-dot kind-${esc(e.kind)}"></span>`;
    body.innerHTML = `<div class="t-title">${dot}${esc(KIND_LABEL[e.kind] ?? e.kind)}｜${esc(e.title)}</div>`;
    if (e.detail) {
      const det = el("details");
      det.appendChild(el("summary", null, "核对说明"));
      det.appendChild(el("div", "muted", e.detail));
      body.appendChild(det);
    }
    li.appendChild(time); li.appendChild(body); ul.appendChild(li);
  }
  tc.appendChild(ul); frag.appendChild(tc);
  return frag;
}

async function loadTasks() {
  const data = await api("/api/tasks");
  const sel = $("#task-select");
  const current = sel.value;
  sel.innerHTML = '<option value="">— 请选择任务 —</option>';
  for (const t of data.tasks) {
    const opt = el("option", null, `${t.id}（${t.status}）`);
    opt.value = t.id;
    sel.appendChild(opt);
  }
  if (current) sel.value = current;
  return data.tasks;
}

async function queryTask(taskId) {
  if (!taskId) return;
  $("#report").innerHTML = '<div class="card empty">正在加载档案…</div>';
  try {
    const r = await api(`/api/tasks/${encodeURIComponent(taskId)}/report`);
    const host = $("#report");
    host.innerHTML = "";
    host.appendChild(renderReport(r));
    $("#view-context").textContent = `当前档案：${taskId}（as-of ${clock(r.generatedAt)}）`;
  } catch (err) {
    $("#report").innerHTML = `<div class="card empty"><h2>查询失败</h2><p>${esc(err.message)}</p></div>`;
  }
}

async function loadHealth() {
  try {
    const h = await api("/api/health");
    const badge = $("#health");
    badge.className = "health ok";
    badge.textContent = `服务正常 · 事件 ${h.counts.events} · 读数 ${h.counts.readings} · 未闭合告警 ${h.counts.openAlarms}`;
  } catch {
    const badge = $("#health");
    badge.className = "health bad";
    badge.textContent = "服务不可用";
  }
}

async function runDrill(branch) {
  const panel = $("#drill-panel");
  panel.classList.remove("hidden");
  $("#drill-title").textContent = `仓库双分支演练 · 分支 ${branch}（运行中…）`;
  $("#drill-checks").innerHTML = "";
  $("#drill-report").innerHTML = "";
  try {
    const d = await api(`/api/drill?branch=${branch}`);
    $("#drill-title").textContent = `${d.branchName} — 核对 ${d.checks.filter((c) => c.passed).length}/${d.checks.length} 通过 ${d.ok ? "✅" : "❌"}`;
    const box = $("#drill-checks");
    for (const c of d.checks) {
      const node = el("div", `check ${c.passed ? "pass" : "fail"}`);
      node.innerHTML = `<span class="mark">${c.passed ? "✓" : "✕"}</span><div><div>${esc(c.label)}</div>${!c.passed ? `<div class="detail">${esc(c.detail)}</div>` : ""}</div>`;
      box.appendChild(node);
    }
    const repWrap = el("div");
    repWrap.appendChild(renderReport(d.reportA));
    const details = el("details", null);
    details.appendChild(el("summary", null, `查看 JOB-B 报告（${d.reportB.task.statusLabel}）`));
    details.appendChild(renderReport(d.reportB));
    repWrap.appendChild(details);
    $("#drill-report").appendChild(repWrap);
    panel.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (err) {
    $("#drill-title").textContent = "演练失败：" + err.message;
  }
}

$("#btn-query").addEventListener("click", () => queryTask($("#task-id-input").value.trim() || $("#task-select").value));
$("#task-select").addEventListener("change", (e) => { $("#task-id-input").value = ""; queryTask(e.target.value); });
$("#btn-refresh").addEventListener("click", async () => { await loadTasks(); await loadHealth(); });
$("#btn-seed").addEventListener("click", async () => {
  const btn = $("#btn-seed"); btn.disabled = true; btn.textContent = "正在载入…";
  try {
    await api("/api/seed/demo", { method: "POST" });
    await loadTasks();
    $("#task-select").value = "TASK-DEMO-1";
    await queryTask("TASK-DEMO-1");
    await loadHealth();
  } catch (err) {
    alert("载入演示失败：" + err.message);
  } finally {
    btn.disabled = false; btn.textContent = "载入内置演示批次";
  }
});
$("#btn-drill1").addEventListener("click", () => runDrill(1));
$("#btn-drill2").addEventListener("click", () => runDrill(2));
$("#btn-drill-close").addEventListener("click", () => $("#drill-panel").classList.add("hidden"));

loadHealth();
loadTasks();

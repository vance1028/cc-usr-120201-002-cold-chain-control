#!/usr/bin/env node
// 本地命令行入口：
//   node src/cli.mjs demo                     运行内置端到端演示并打印运输档案
//   node src/cli.mjs drill [--branch 1|2]     执行 handover-scenario 双分支演练与核对
//   node src/cli.mjs drill --json             输出结构化结果
//   node src/cli.mjs replay <scenario.json>   重放另一批箱体/任务/交接
//   node src/cli.mjs query <taskId> [--store data/platform-events.jsonl]
import process from "node:process";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Platform } from "./domain/Platform.mjs";
import { EventStore } from "./store/EventStore.mjs";
import { runRichDemo } from "./demo/rich-demo.mjs";
import { runDrillBranch, runAllDrills, DRILL_SCENARIO_PATH } from "./drill/run-drill.mjs";
import { replayFile } from "./replay.mjs";
import { replayContractFixture } from "./fixture-replay.mjs";
import { formatTaskReport, formatDrillResult, formatReplaySummary } from "./query/format.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = { _: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      flags._.push(a);
    }
  }
  return { command, flags };
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function cmdDemo() {
  const result = runRichDemo();
  process.stdout.write("认知冷链运输交接平台 · 内置端到端演示（合成数据，时钟 2026-12-04）\n");
  process.stdout.write(`越权控制被入口拒绝并记录：${result.rejections.map((r) => r.code).join(", ") || "无"}；南段指令状态：${result.commandStatus}\n`);
  process.stdout.write(formatTaskReport(result.reports["TASK-DEMO-1"]));
  process.stdout.write(formatTaskReport(result.reports["TASK-DEMO-2"]));
  process.stdout.write("\n演示完成：可运行 `npm run drill` 查看仓库自带双分支演练，或 `npm start` 打开本地查询台。\n");
}

function cmdDrill(flags) {
  const json = !!flags.json;
  if (flags.branch) {
    const idx = Number(flags.branch) - 1;
    const r = runDrillBranch(idx);
    if (json) {
      printJson({ branch: r.branch, branchName: r.branchName, ok: r.ok, checks: r.checks, trace: r.trace, reportA: r.reportA, reportB: r.reportB });
    } else {
      process.stdout.write(formatDrillResult(r));
      process.stdout.write(`\n演练分支 ${r.branch} 核对结果：${r.ok ? "全部通过 ✅" : "存在失败 ❌"}\n`);
      if (!r.ok) process.exitCode = 1;
    }
    return;
  }
  const results = runAllDrills();
  if (json) {
    printJson(results.map((r) => ({ branch: r.branch, branchName: r.branchName, ok: r.ok, checks: r.checks, trace: r.trace, reportA: r.reportA, reportB: r.reportB })));
    if (!results.every((r) => r.ok)) process.exitCode = 1;
    return;
  }
  for (const r of results) {
    process.stdout.write(formatDrillResult(r));
    process.stdout.write(`\n演练分支 ${r.branch} 核对结果：${r.ok ? "全部通过 ✅" : "存在失败 ❌"}\n\n`);
  }
  if (!results.every((r) => r.ok)) process.exitCode = 1;
}

async function cmdReplay(flags) {
  const file = flags._[0];
  if (!file) {
    process.stderr.write("用法：node src/cli.mjs replay <scenario.json> [--json] [--task taskId]\n");
    process.exit(2);
  }
  const abs = path.resolve(process.cwd(), file);
  const result = await replayFile(abs);
  if (flags.json) {
    printJson({ batchId: result.batch.batchId, expectedErrors: result.expectedErrors, reports: result.reports, trace: result.trace });
    return;
  }
  process.stdout.write(formatReplaySummary([{ entry: result.batch, report: result.reports }]));
  if (!flags.summary) {
    const taskFilter = flags.task ? [flags.task] : Object.keys(result.reports);
    for (const taskId of taskFilter) {
      if (result.reports[taskId]) process.stdout.write(formatTaskReport(result.reports[taskId]));
    }
  }
  process.stdout.write(`\n重放完成：${result.batch.entries.length} 条入口事件，预期拒绝 ${result.expectedErrors.length} 条。\n`);
}

function cmdQuery(flags) {
  const taskId = flags._[0];
  if (!taskId) {
    process.stderr.write("用法：node src/cli.mjs query <taskId> [--store data/platform-events.jsonl] [--json]\n");
    process.exit(2);
  }
  const storeFile = flags.store ?? path.resolve(__dirname, "../data/platform-events.jsonl");
  const store = new EventStore({ file: storeFile });
  const p = new Platform({ store });
  const report = p.getTaskReport(taskId);
  if (flags.json) printJson(report);
  else process.stdout.write(formatTaskReport(report));
}

function cmdFixture(flags) {
  const file = flags._[0] ?? path.resolve(__dirname, "../fixtures/scenario.json");
  const fixture = JSON.parse(fs.readFileSync(file, "utf8"));
  const result = replayContractFixture(fixture);
  process.stdout.write(`契约资料重放：${file}\n`);
  process.stdout.write(`设备 ${fixture.devices.length}｜策略 ${fixture.policies.length}｜事件 ${fixture.events.length}｜平台事件 ${result.snapshot.counts.events}\n`);
  for (const item of result.ingested) {
    const note = item.duplicateReceive
      ? "（重复接收记录，幂等）"
      : item.duplicateMessage
        ? "（同 messageId 重复转发，业务去重）"
        : (item.effects?.[0]?.type ?? "");
    process.stdout.write(`  ${item.eventId} ${item.type} → readings=${item.readings?.length ?? 0} ${note}\n`);
  }
  for (const [boxId, rec] of Object.entries(result.reconciliation)) {
    process.stdout.write(`  核对 ${boxId}：测点 ${rec.totalPoints}，代际组 ${rec.generationGroups.length}，迟到归代 ${rec.lateReconciled}，异常 ${rec.anomalies}，责任缺口 ${rec.responsibilityGaps}\n`);
  }
  if (flags.json) printJson({ snapshot: result.snapshot, ingested: result.ingested, reconciliation: result.reconciliation });
}

function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  switch (command) {
    case "demo":
      cmdDemo();
      break;
    case "drill":
      cmdDrill(flags);
      break;
    case "replay":
      cmdReplay(flags).catch((err) => {
        console.error(err);
        process.exit(1);
      });
      break;
    case "fixture":
      cmdFixture(flags);
      break;
    case "query":
      cmdQuery(flags);
      break;
    default:
      process.stdout.write(`冷链温控箱交接平台\n\n可用命令：\n  demo                         内置端到端演示\n  drill [--branch 1|2] [--json]  双分支交接演练\n  replay <scenario.json> [--summary] [--json]  重放另一批次\n  fixture [fixture.json] [--json]  重放 docs 契约资料包\n  query <taskId> [--store <jsonl>] [--json]  查询运输档案\n  validate（npm run validate）   校验资料结构契约\n\n演练脚本：${DRILL_SCENARIO_PATH}\n`);
  }
}

main();

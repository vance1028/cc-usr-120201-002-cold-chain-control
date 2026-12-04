// 库用法示例：把平台作为可复用入口嵌入你自己的 Node.js 程序。
// 运行：node examples/quickstart.mjs
// 不依赖任何第三方包。

import { Platform, runDrillBranch, replayFile, formatTaskReport } from "../src/index.mjs";

// 1) 直接使用平台入口：注册箱体 → 装箱冻结 → 接收设备消息 → 查询报告。
const p = new Platform();
p.registerCarrier({ id: "CARR-DEMO", name: "示例承运段", at: "2026-12-04T08:00:00Z" });
p.registerBox({ id: "BOX-EXAMPLE", at: "2026-12-04T08:00:00Z" });
p.registerProbe({ id: "PROBE-EX", boxId: "BOX-EXAMPLE", at: "2026-12-04T08:00:00Z" });
p.publishTemplateVersion({
  templateId: "TPL-EX", version: "v1", at: "2026-12-04T07:30:00Z",
  constraints: { minC: 2, maxC: 8 }, control: { mode: "COOL", setpointC: 5 },
});
p.createTask({
  id: "TASK-EX", boxId: "BOX-EXAMPLE", templateId: "TPL-EX", templateVersion: "v1",
  at: "2026-12-04T08:05:00Z",
  segments: [{ index: 0, carrierId: "CARR-DEMO", plannedFrom: "2026-12-04T08:00:00Z", plannedTo: "2026-12-04T12:00:00Z" }],
});
p.confirmPacking({ taskId: "TASK-EX", at: "2026-12-04T08:10:00Z" });
p.ingestDeviceMessage({
  boxId: "BOX-EXAMPLE",
  message: {
    eventId: "ex-1", messageId: "ex-m-1", type: "temperature_sampled",
    observedAt: "2026-12-04T09:00:00Z", receivedAt: "2026-12-04T09:00:05Z",
    payload: { valueC: 5.2, unit: "C", probeId: "PROBE-EX" },
  },
});
const report = p.getTaskReport("TASK-EX");
console.log("[自定义流程] 下一步：", report.nextAction.code, "| 温度点：", report.summary.readingCount);

// 2) 重放仓库自带的双分支交接演练（业务结论自动核对）。
const branch1 = runDrillBranch(0);
console.log("[演练分支一] 核对通过：", branch1.checks.filter((c) => c.passed).length, "/", branch1.checks.length);

// 3) 重放另一批箱体/探头/任务/交接的 JSON 脚本。
const batch = await replayFile(new URL("../scenarios/batch-replay.json", import.meta.url));
console.log("[批次重放]", batch.batch.batchId, "入口", batch.batch.entries.length, "条；预期拒绝", batch.expectedErrors.length, "条");

// 需要终端可读档案时使用格式化器：
process.stdout.write(formatTaskReport(report).split("\n").slice(0, 12).join("\n") + "\n");

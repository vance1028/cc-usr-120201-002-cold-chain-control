// 批次重放入口：读取一个“另一批箱体、探头、任务与交接事件”的脚本，
// 逐条通过 Platform 的可复用入口重放完整过程。脚本格式：
// {
//   batchId, description, taskIds: [...],
//   entries: [ { at: ISO, call: "registerBox"|"ingestDeviceMessage"|... , args: {...}, expectError?: CODE } ]
// }
// 所有入口与 CLI/HTTP/测试使用同一个 Platform 类，保证重放的就是生产入口。

import fs from "node:fs";
import { Platform } from "./domain/Platform.mjs";
import { DomainError } from "./domain/errors.mjs";

export async function replayBatch(batch, { platform = null } = {}) {
  const p = platform ?? new Platform();
  const trace = [];
  const expectedErrors = [];
  for (let i = 0; i < batch.entries.length; i += 1) {
    const entry = batch.entries[i];
    const { at, call, args = {}, expectError = null } = entry;
    const method = p[call];
    if (typeof method !== "function") {
      throw new Error(`批次 ${batch.batchId} 第 ${i + 1} 条入口不存在：${call}`);
    }
    try {
      const result = await method.call(p, { at, ...args });
      trace.push({ index: i, at, call, ok: true });
      if (expectError) {
        throw new Error(`第 ${i + 1} 条 ${call} 预期抛出 ${expectError}，但实际成功`);
      }
      void result;
    } catch (err) {
      if (expectError && err instanceof DomainError && err.code === expectError) {
        expectedErrors.push({ index: i, call, code: err.code, message: err.message });
        trace.push({ index: i, at, call, ok: "expected-error", code: err.code });
      } else {
        throw err;
      }
    }
  }
  const reports = {};
  for (const taskId of batch.taskIds ?? []) {
    reports[taskId] = p.getTaskReport(taskId);
  }
  return { batch, platform: p, trace, reports, expectedErrors };
}

export async function replayFile(file) {
  const batch = JSON.parse(fs.readFileSync(file, "utf8"));
  return replayBatch(batch);
}

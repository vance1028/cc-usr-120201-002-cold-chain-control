import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { createRequestHandler } from "../src/server.mjs";
import { Platform } from "../src/domain/Platform.mjs";
import { EventStore } from "../src/store/EventStore.mjs";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

async function getJson(port, url) {
  const res = await fetch(`http://127.0.0.1:${port}${url}`);
  return { status: res.status, body: await res.json() };
}
async function postJson(port, url, body) {
  const res = await fetch(`http://127.0.0.1:${port}${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

test("HTTP API：健康检查、操作入口、演示种子、报告与演练", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-server-"));
  const store = new EventStore({ file: path.join(dir, "events.jsonl") });
  const platform = new Platform({ store });
  const server = http.createServer(createRequestHandler(platform));
  const port = await listen(server);
  after(() => server.close());

  const health = await getJson(port, "/api/health");
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);

  const reg = await postJson(port, "/api/ops/registerBox", { id: "HTTP-BOX", at: "2026-12-04T08:00:00Z" });
  assert.equal(reg.status, 200);
  assert.equal(reg.body.action, "registerBox");

  const ingest = await postJson(port, "/api/ingest", {
    boxId: "HTTP-BOX",
    message: { eventId: "h-e1", messageId: "h-m1", type: "temperature_sampled", observedAt: "2026-12-04T09:00:00Z", receivedAt: "2026-12-04T09:00:05Z", payload: { valueC: 5 } },
  });
  assert.equal(ingest.status, 200);
  assert.equal(ingest.body.readings.length, 1);

  const seed = await postJson(port, "/api/seed/demo", {});
  assert.equal(seed.status, 200);
  assert.equal(seed.body.seeded, true);
  assert.ok(seed.body.reports["TASK-DEMO-1"]);

  const tasks = await getJson(port, "/api/tasks");
  assert.ok(tasks.body.tasks.some((t) => t.id === "TASK-DEMO-1"));

  const report = await getJson(port, "/api/tasks/TASK-DEMO-1/report");
  assert.equal(report.status, 200);
  assert.ok(report.body.timeline.length > 10);
  assert.equal(report.body.nextAction.code, "TASK_COMPLETE");

  const drill = await getJson(port, "/api/drill?branch=2");
  assert.equal(drill.status, 200);
  assert.equal(drill.body.ok, true);

  // 错误入口返回结构化 409。
  const bad = await postJson(port, "/api/ops/sendControlCommand", { taskId: "TASK-DEMO-1", carrierId: "GHOST", at: "2026-12-04T09:00:00Z", command: { type: "set_setpoint" } });
  assert.equal(bad.status, 409);
  assert.equal(bad.body.error, "FORBIDDEN_NOT_RESPONSIBLE");

  // 静态查询台。
  const page = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /冷链温控箱运输交接核对台/);

  server.close();
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { replayContractFixture } from "../src/fixture-replay.mjs";

const fixturePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/scenario.json");

test("原有契约资料包可经平台入口重放：保留接收记录并对重复转发去重", async () => {
  const fixture = JSON.parse(await readFile(fixturePath, "utf8"));
  const result = replayContractFixture(fixture);
  const p = result.platform;

  assert.equal(p.state.boxes.size, fixture.devices.length);
  assert.equal(p.state.ingestRecords.length, fixture.events.length); // 每条接收记录都保留
  assert.equal(result.ingested.length, fixture.events.length);

  // evt-002 与 evt-004 共用 messageId msg-002（不同 eventId/链路转发）→ 业务读数只入一条。
  const dup = result.ingested.find((i) => i.eventId === "evt-004");
  assert.equal(dup.duplicateMessage, true);
  const tempReadings = p.state.readings.filter((r) => r.type === undefined && r.messageId === "msg-002");
  assert.equal(tempReadings.length, 1);

  // 换探头事件产生新代际；控制器/回执类消息不导致崩溃。
  assert.ok(p.state.generations.size >= 1);
  // 每条事件都有核对摘要。
  for (const rec of Object.values(result.reconciliation)) {
    assert.ok(typeof rec.totalPoints === "number");
  }
});

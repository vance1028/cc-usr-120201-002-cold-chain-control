// 把 docs/message-contract.md 描述的资料包（fixtures/scenario.json 形态：
// devices + policies + 契约事件） best-effort 接入 Platform 重放。
// 资料本身是合成观测、字段偏抽象（如 unit=synthetic、limit 为通用阈值），
// 这里只做结构映射并保留全部原始接收记录；业务结论以平台投影/核对结果为准。

import { Platform } from "./domain/Platform.mjs";

export function replayContractFixture(fixture, { platform = null } = {}) {
  const p = platform ?? new Platform();

  for (const device of fixture.devices ?? []) {
    p.registerBox({ id: device.id, kind: device.kind ?? "cold_chain_box", hardwareEpoch: device.hardwareEpoch ?? null, registeredAt: device.registeredAt });
  }

  for (const pol of fixture.policies ?? []) {
    const payload = pol.payload ?? {};
    if (pol.kind === "shipment_profile" && Number.isFinite(payload.limit)) {
      // 资料中的 limit 是通用控制阈值；映射为以 0 为下界、limit 为上界的模板，仅用于跑通链路。
      p.publishTemplateVersion({
        templateId: pol.policyId,
        version: pol.version,
        issuedAt: pol.issuedAt,
        at: pol.issuedAt,
        constraints: { minC: 0, maxC: payload.limit },
        control: { mode: payload.mode ?? "normal", setpointC: payload.limit / 2 },
      });
    } else if (pol.kind === "emergency_limit" && Number.isFinite(payload.limit)) {
      p.publishEmergencyRestriction({
        restrictionId: pol.policyId,
        version: pol.version,
        title: `资料紧急策略 ${pol.policyId}`,
        at: pol.issuedAt,
        issuedAt: pol.issuedAt,
        validFrom: pol.issuedAt,
        validTo: "2099-01-01T00:00:00.000Z",
        scope: { type: "global" },
        envelope: { maxC: payload.limit },
        control: { mode: payload.mode ?? "restricted" },
        severity: "HIGH",
      });
    } else if (pol.kind === "probe_calibration" && pol.target && p.state.boxes.has(pol.target)) {
      const probeId = `PROBE-${pol.target}-${pol.policyId}`;
      p.registerProbe({ id: probeId, boxId: pol.target, at: pol.issuedAt, calibration: { offsetC: 0, certificate: pol.policyId } });
      p.calibrateProbe({ probeId, boxId: pol.target, at: pol.issuedAt, offsetC: 0, certificate: pol.policyId });
    }
  }

  const ingested = [];
  for (const event of fixture.events ?? []) {
    const result = p.ingestDeviceMessage({ boxId: event.deviceId, message: event });
    ingested.push({ eventId: event.eventId, messageId: event.messageId, type: event.type, ...result });
  }

  const reconciliation = {};
  for (const device of fixture.devices ?? []) {
    reconciliation[device.id] = p.reconcileTelemetry({ boxId: device.id, at: fixture.capturedAt });
  }

  return { platform: p, ingested, reconciliation, snapshot: p.snapshot() };
}

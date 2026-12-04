// 本地 HTTP 服务：把 Platform 的设备消息入口与承运操作入口暴露为 JSON API，
// 并托管 public/ 下的运输人员查询台。零第三方依赖。
//   npm start                → http://127.0.0.1:3000
//   PORT=8080 npm start
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Platform } from "./domain/Platform.mjs";
import { EventStore } from "./store/EventStore.mjs";
import { DomainError } from "./domain/errors.mjs";
import { runRichDemo } from "./demo/rich-demo.mjs";
import { runDrillBranch, runAllDrills } from "./drill/run-drill.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PUBLIC_DIR = path.resolve(__dirname, "../public");

const OPS_ACTIONS = new Set([
  "registerCarrier", "registerSite", "registerBox", "registerProbe",
  "publishTemplateVersion", "publishEmergencyRestriction", "confirmHoldLocation",
  "createTask", "confirmPacking", "assignBox", "rescheduleTaskBox", "acceptBoxLease",
  "requestRental", "recordCarrierArrival", "replaceProbe", "calibrateProbe",
  "syncConfig", "resolveConflict", "liftIsolation",
  "createHandover", "confirmHandover", "recordPhysicalPickup", "submitFieldProof",
  "completeHandover", "withdrawHandover", "recordPhysicalReturn",
  "acceptHold", "recordUnload", "recordHoldReceipt", "markHandoverMissed",
  "requestNewSegment", "sendControlCommand", "ackAlarm", "resolveAlarm",
  "deliverTask", "returnBox", "reconcileTelemetry",
]);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 4 * 1024 * 1024) {
        reject(new Error("请求体过大"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (err) {
        reject(new Error("JSON 解析失败：" + err.message));
      }
    });
    req.on("error", reject);
  });
}

function drillSerializable(r) {
  return { branch: r.branch, branchName: r.branchName, ok: r.ok, checks: r.checks, trace: r.trace, reportA: r.reportA, reportB: r.reportB };
}

export function createRequestHandler(platform) {
  return async function handler(req, res) {
    const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
    const { pathname } = url;
    try {
      if (req.method === "GET" && pathname === "/api/health") {
        return sendJson(res, 200, { ok: true, service: "cc-cold-chain-control", ...platform.snapshot() });
      }

      if (req.method === "GET" && pathname === "/api/tasks") {
        return sendJson(res, 200, {
          tasks: [...platform.state.tasks.values()].map((t) => ({ id: t.id, code: t.code, status: t.status, boxId: t.boxId, template: `${t.templateId}@${t.templateVersion}`, createdAt: t.createdAt })),
        });
      }

      let m = pathname.match(/^\/api\/tasks\/([^/]+)\/report$/);
      if (req.method === "GET" && m) {
        const at = url.searchParams.get("at") ?? undefined;
        return sendJson(res, 200, platform.getTaskReport(decodeURIComponent(m[1]), at ? { at } : {}));
      }

      m = pathname.match(/^\/api\/boxes\/([^/]+)$/);
      if (req.method === "GET" && m) {
        return sendJson(res, 200, platform.getBoxStatus(decodeURIComponent(m[1])));
      }

      m = pathname.match(/^\/api\/handovers\/([^/]+)$/);
      if (req.method === "GET" && m) {
        const h = platform.state.handovers.get(decodeURIComponent(m[1]));
        if (!h) return sendJson(res, 404, { error: "HANDOVER_NOT_FOUND" });
        return sendJson(res, 200, h);
      }

      m = pathname.match(/^\/api\/carriers\/([^/]+)\/view$/);
      if (req.method === "GET" && m) {
        const at = url.searchParams.get("at") ?? undefined;
        return sendJson(res, 200, platform.getCarrierView(decodeURIComponent(m[1]), at ? { at } : {}));
      }

      if (req.method === "POST" && pathname === "/api/ingest") {
        const body = await readBody(req);
        const result = platform.ingestDeviceMessage({ boxId: body.boxId, message: body.message, at: body.at });
        return sendJson(res, 200, { ok: true, ...result });
      }

      m = pathname.match(/^\/api\/ops\/([^/]+)$/);
      if (req.method === "POST" && m) {
        const action = decodeURIComponent(m[1]);
        if (!OPS_ACTIONS.has(action)) return sendJson(res, 404, { error: "UNKNOWN_ACTION", message: `未知承运操作：${action}` });
        const body = await readBody(req);
        const result = platform[action](body);
        return sendJson(res, 200, { ok: true, action, result });
      }

      if (req.method === "POST" && pathname === "/api/seed/demo") {
        if (platform.state.tasks.has("TASK-DEMO-1")) {
          return sendJson(res, 200, { ok: true, seeded: true, reused: true, reports: { "TASK-DEMO-1": platform.getTaskReport("TASK-DEMO-1"), "TASK-DEMO-2": platform.getTaskReport("TASK-DEMO-2") } });
        }
        const demo = runRichDemo(platform);
        return sendJson(res, 200, { ok: true, seeded: true, rejections: demo.rejections, commandStatus: demo.commandStatus, reports: demo.reports });
      }

      if (req.method === "GET" && pathname === "/api/drill") {
        const branch = url.searchParams.get("branch");
        if (branch === null) return sendJson(res, 200, { branches: runAllDrills().map(drillSerializable) });
        const idx = Number(branch) - 1;
        if (idx < 0 || idx > 1) return sendJson(res, 400, { error: "BAD_BRANCH", message: "branch 只能是 1 或 2" });
        return sendJson(res, 200, drillSerializable(runDrillBranch(idx)));
      }

      // 静态资源
      if (req.method === "GET") {
        let rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        const filePath = path.resolve(PUBLIC_DIR, rel);
        if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
          return sendJson(res, 404, { error: "NOT_FOUND", path: pathname });
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { "content-type": MIME[ext] ?? "application/octet-stream" });
        return res.end(fs.readFileSync(filePath));
      }

      return sendJson(res, 405, { error: "METHOD_NOT_ALLOWED" });
    } catch (err) {
      if (err instanceof DomainError) {
        const status = ["NOT_FOUND", "TASK_NOT_FOUND", "BOX_NOT_FOUND", "HANDOVER_NOT_FOUND", "ALARM_NOT_FOUND", "PROBE_NOT_FOUND", "TEMPLATE_NOT_FOUND", "CONFLICT_NOT_FOUND"].includes(err.code) ? 404 : 409;
        return sendJson(res, status, { error: err.code, message: err.message, details: err.details ?? {} });
      }
      return sendJson(res, 400, { error: "BAD_REQUEST", message: err.message });
    }
  };
}

export function startServer({ port = Number(process.env.PORT ?? 3000), host = process.env.HOST ?? "127.0.0.1", storeFile } = {}) {
  const file = storeFile ?? path.resolve(__dirname, "../data/platform-events.jsonl");
  const store = new EventStore({ file });
  const platform = new Platform({ store });
  const server = http.createServer(createRequestHandler(platform));
  server.listen(port, host, () => {
    process.stdout.write(`冷链温控箱交接平台已启动：http://${host}:${port}\n`);
    process.stdout.write(`查询台：http://${host}:${port}/　API 健康检查：/api/health\n`);
    process.stdout.write(`事件日志：${file}（${store.events.length} 条已重放）\n`);
  });
  return { server, platform };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("server.mjs")) {
  startServer();
}

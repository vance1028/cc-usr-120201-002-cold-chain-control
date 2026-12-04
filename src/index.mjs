// 可复用库入口：其他批次/系统可直接 import { Platform, replayBatch, runDrillBranch } ...
export { Platform, createInitialState, reduceEvent } from "./domain/Platform.mjs";
export { EventStore } from "./store/EventStore.mjs";
export { DomainError, assert } from "./domain/errors.mjs";
export { parseTime, toISO, tickISO, containsHalfOpen, intervalsOverlap, formatClock } from "./domain/time.mjs";
export {
  activeRestrictions,
  effectiveEnvelope,
  assessConflict,
  evaluateAcceptance,
  findInterval,
  intervalsForTask,
  scopeMatches,
} from "./domain/rules.mjs";
export { buildTaskReport, deriveNextAction } from "./query/report.mjs";
export { formatTaskReport, formatDrillResult, formatReplaySummary } from "./query/format.mjs";
export { runDrillBranch, runAllDrills, loadDrillScenario, DRILL_SCENARIO_PATH } from "./drill/run-drill.mjs";
export { seedDrill, handleDrillEvent, DRILL_BASE, dT, DRILL_IDS } from "./drill/adapter.mjs";
export { replayBatch, replayFile } from "./replay.mjs";
export { runRichDemo } from "./demo/rich-demo.mjs";
export { createRequestHandler, startServer, PUBLIC_DIR } from "./server.mjs";

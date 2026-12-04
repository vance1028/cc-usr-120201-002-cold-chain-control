# 冷链温控箱运输交接核对平台（Node.js，零第三方依赖）

生物样本运输团队把温控箱交给不同承运段时，温度范围、探头校准与箱体控制配置往往不在同一时刻切换。
本仓库用纯 Node.js（≥20，仅内置模块）实现了一套可本地运行、可回放、可查询的交接核对能力：

- **箱体接入**：箱体、承运段、暂存点、探头序列号与测量代际登记；设备消息入口（遥测批次、换探头、校准、配置回执、控制器心跳、连接状态）。
- **运输任务交接**：装箱确认即冻结样本允许范围与责任段快照；交接申请、双方先后确认、**实物保管与温控控制权双轴分离**的 staged 交接、现场证明、接收条件闸门、撤回/退回/错过/重新安排。
- **温控配置同步**：通用模板版本化（修订不改写在途承诺）；安全部门发布带有效期的紧急限制；按“冻结范围 ∩ 紧急包络”计算目标配置与哈希；部署单 `PUBLISHED → DELIVERED → APPLIED/REJECTED`，**没有箱端回执绝不写成已执行**；断网期间控制器按仍有效的任务约束运行并记录采用的任务/配置/探头身份。
- **遥测核对**：每条读数按 `observedAt` 归入当时有效的**探头测量代际**与**责任段**；旧探头缓存的迟到读数留在旧代际，绝不拼成连续曲线；重复消息去重；越界/冲突/代际异常生成可聚合、可确认、可闭合的告警。
- **运输人员查询**：每段责任台账、可解释温度时间线、分代 SVG 曲线、配置与校准谱系、未闭合告警、冲突处置状态，以及明确的“下一步能否继续 / 必须复核”。

所有数据均为本地合成数据，不连接真实设备、企业账号或外部服务。

## 快速开始

```bash
npm test            # 16 个 node:test 用例（领域规则 + 双分支演练 + 批次重放 + HTTP）
npm run validate    # 校验 fixtures/scenario.json 资料契约（原有能力保留）
npm run demo        # 内置端到端演示：两个任务走完全部关键路径，打印中文运输档案
npm run drill       # 执行 handover-scenario.json 的两个分支并逐项核对业务结论
npm run drill -- --branch 1        # 只跑分支一；--json 输出结构化结果
npm run replay -- scenarios/batch-replay.json          # 重放“另一批”箱体/探头/任务/交接
npm run replay -- scenarios/batch-replay.json --summary
npm start           # 启动本地查询台 http://127.0.0.1:3000 （PORT=8080 可改端口）
node examples/quickstart.mjs       # 库用法示例
```

`npm start` 提供：

- 查询台页面 `/`（任务选择、下一步横幅、责任台账、分代曲线、告警、交接档案、完整解释时间线；可一键载入演示批次、运行演练分支）。
- JSON API（见下文）。事件以 JSONL 追加到 `data/platform-events.jsonl`（已 gitignore），重启自动重放重建投影；`node src/cli.mjs query <taskId>` 可直接查询该日志。

## 核心规则（实现要点）

1. **冻结优先**：`confirmPacking` 把 `templateId@version` 的允许范围、控制参数与责任段复制进任务 `frozen`。之后 `publishTemplateVersion` 发布的新版本只影响新任务；报告同时展示模板谱系与任务实际绑定版本。
2. **紧急限制只做交集，永不放宽**：有效包络 = 装箱冻结范围与所有在 `[validFrom, validTo)` 内且范围匹配（global/box/task/carrier）的紧急限制的交集。交集仍可行但收紧 → `TIGHTENED_FEASIBLE`（可 `RESTRICTED_RUN`）；交集为空 → `DISJOINT`，系统保留 `PENDING_CONFIRMATION / RESTRICTED_RUN / ISOLATE` 三种明确处置供调度选择，隔离后任务标记 `quarantined`，解除需安全复核。
3. **配置送达与执行分离**：发布限制/同步配置只产生 `PUBLISHED` 部署单和 `CONFIG_DELIVERY_PENDING` 告警；只有 `config_ack`（或携带匹配哈希的控制器心跳）到达才置 `APPLIED`，并记录 `ack.generationId / adoptedTaskId`。离线箱继续运行最近一次已应用配置，其 `controller_state.adoption` 会被归档为“断网期间实际采用”的证据。
4. **测量代际独立于箱体**：探头是独立序列号；首次安装、重新校准、更换探头都开启新代际 `GEN-<probeId>-<seq>`，旧代际在事件 `observedAt` 闭合。读数按观察时间落在哪个代际区间就归哪个代际（携带的 generationId 只做一致性校验，不符则标记 `GENERATION_CLAIM_MISMATCH`）；`receivedAt` 晚于旧代际闭合即标记 `lateAcrossGeneration`。曲线按代际分组绘制，代际间显式断裂。
5. **责任双轴与半开区间**：台账中每条区间区分 `TEMP_CONTROL`（温控责任/控制权限）与 `CUSTODY`（实物保管），区间为半开 `[from, to)`。遥测、告警、控制指令、签收都按事件时间查区间归因。
6. **交接是状态机，不是点击计数**：
   - `DIRECT`：双方确认（`BOTH_CONFIRMED`）后还必须 `completeHandover` 通过接收清单才转移；确认本身不改变权限。
   - `CUSTODY_STAGED`（对应仓库演练的核心场景）：站点先 `recordPhysicalPickup` 办理“仅接走实物”——`CUSTODY` 归接驳段、`TEMP_CONTROL` 仍归原段；随后 `submitFieldProof`（现场读数/冷链证明）与新限制箱端回执齐备，`completeHandover` 才把控制权与全量查看/控制权限切给新段。
   - 接收清单包含：交接状态、实物/双方确认、现场证明、探头代际已知、生效紧急限制的箱端回执、窗口内在域温度证据、无未闭合严重告警（高优先级告警只警告并随交接告知）。不满足时抛 `ACCEPTANCE_NOT_MET` 并返回逐项清单。
   - 任一方可 `withdrawHandover`；若实物已接走则 `returnRequired`，需 `recordPhysicalReturn` 退回原段，之后才能 `createHandover` 再次安排；错过截止可用 `markHandoverMissed`，暂存点签收（`recordHoldReceipt`，带独立温度证明与 `releasesBox`）后可 `requestNewSegment` 重排。
7. **权限在转移后才生效**：`authorize({carrierId, taskId, at})` 返回 `full / handover_dossier / none`。交接相关方与当前实物保管方在窗口内只有交接档案视角；`sendControlCommand` 对非当前温控责任方抛 `FORBIDDEN_NOT_RESPONSIBLE`（批次重放中有一条预期被拒的脚本并被测试断言）。

## 仓库自带的双分支演练

[`handover-scenario.json`](./handover-scenario.json) 用统一演练时钟（整数 tick，单位分钟；适配器映射到 `2026-12-04T08:00Z + tick 分钟`）描述两支共享 `before` 的未来：

- 共享来件：tick25 A 任务由 C1 持 R1（2–8°C）在途；tick28 C2 到装载点；tick29 紧急限制 R2（收紧 2–6°C）生效且 cold-3 离线；tick29 B 任务等待 cold-3 且要求 R2 回执；tick30 新探头 new-P 物理匹配；tick30 码头冷库暂存点 `dock-coldroom` 确认有 `dock-signed` 独立温度证明、窗口 [30,35]。
- **分支一（实物先行→正式转接）**：tick30 站点办理 C2 仅接实物（控制仍 C1，后台按 R2 受限运行）→ tick30 现场本地读数 4.2°C（控制方 C1/R1）→ tick31 R2 箱端回执 → tick31（截止 `handoffDeadline=31`）正式转接 C2 → tick32 B 改配备用箱 cold-8 → tick34 C2 实收 A、cold-3 回池、就储的 cold-8 提出租赁。
- **分支二（暂存→错过→重排）**：tick30 C1 选择在有独立证明的暂存点接收 → tick31 R2 回执；tick31 实卸并由暂存点签收（`releases: cold-3`，A 不再占用该箱）→ tick32 B 租赁 cold-3、C2 接驳窗口记为错过（`handoff-missed`）→ tick33 A 在暂存点提出新承运窗口需求（不能记成已交给 C2）。

`src/drill/run-drill.mjs` 把抽象 `kind` 映射为平台入口，并对 39 项业务结论自动核对（责任方时点、权限切换、回执前后部署状态、代际归因、设备占用、下一步建议等）；`npm run drill` 与 `test/drill.test.mjs` 都会执行。适配器为时间线补入的伴随温度读数在 trace 中以 `concretized` 显式标注（脚本本身只给观测事实）。

[`scenarios/batch-replay.json`](./scenarios/batch-replay.json) 是**另一批**完整事件脚本（58 条入口、两个任务、三只探头/三代际、两种冲突处置、撤回退回重排、越权指令），通过 `src/replay.mjs` 经同一套 Platform 入口重放；`test/replay.test.mjs` 断言关键结论与两次重放报告的确定性一致。

## HTTP API（`npm start`）

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/health` | 服务与投影计数 |
| `GET /api/tasks` | 任务列表 |
| `GET /api/tasks/:id/report?at=<ISO>` | 运输人员完整档案（责任/时间线/曲线/谱系/告警/下一步） |
| `GET /api/boxes/:id` | 箱体状态、代际、最近读数、部署、采用历史、告警 |
| `GET /api/handovers/:id` | 交接聚合状态 |
| `GET /api/carriers/:id/view?at=` | 承运段视角与各任务授权 |
| `POST /api/ingest` | 设备消息入口，body `{boxId, message, at?}`（message 遵循 `docs/message-contract.md`） |
| `POST /api/ops/<action>` | 承运操作入口，body 即操作参数（含可选 `at`）；action 为 Platform 的公开方法白名单 |
| `POST /api/seed/demo` | 在当前服务上运行内置演示（幂等复用） |
| `GET /api/drill?branch=1\|2` | 无状态执行演练分支并返回核对结果与报告 |

错误返回 `{error: CODE, message, details}`，领域错误码包括 `ACCEPTANCE_NOT_MET`、`FORBIDDEN_NOT_RESPONSIBLE`、`ACTIVE_HANDOVER_EXISTS`、`TASK_WAITING_BOX`、`TEMPLATE_NOT_FOUND` 等。

## 作为库复用

```js
import { Platform, replayFile, runDrillBranch } from "./src/index.mjs";

const platform = new Platform();                 // 内存投影；或 new Platform({ store: new EventStore({ file }) })
platform.registerBox({ id: "BOX-X", at: "..." });
platform.ingestDeviceMessage({ boxId: "BOX-X", message: { /* 契约消息 */ } });
platform.createHandover({ /* ... */ });
const report = platform.getTaskReport("TASK-X");  // 纯数据报告，可接你自己的 UI
```

全部入口见 [`src/index.mjs`](./src/index.mjs)；事件日志是仅追加 JSONL，`EventStore` 启动重放即可重建投影，便于审计与二次回放。

## 目录结构

```
src/
  domain/
    Platform.mjs      # 命令/消息入口 + 事件归约（事件溯源投影）
    rules.mjs        # 包络交集、冲突评估、责任区间、交接接收清单
    report.mjs       # 运输档案与下一步引擎
    errors.mjs / time.mjs / hash.mjs
  store/EventStore.mjs
  ingest 语义内置于 Platform.ingestDeviceMessage（消息类型见 docs/message-contract.md）
  drill/adapter.mjs, run-drill.mjs   # handover-scenario 适配器与双分支核对
  demo/rich-demo.mjs                 # 内置端到端演示
  query/format.mjs                   # 终端中文报告
  replay.mjs                         # 批次脚本重放
  cli.mjs / server.mjs / index.mjs
public/                              # 运输人员查询台（原生 HTML/CSS/JS + SVG）
scenarios/batch-replay.json          # 另一批次重放脚本
examples/quickstart.mjs
fixtures/scenario.json               # 原有资料契约样例（校验器与测试保留）
handover-scenario.json               # 双分支交接演练脚本
docs/message-contract.md             # 消息字段与运行时类型约定
test/                                # node:test 套件（16 个用例）
```

## 测试

`npm test` 使用 Node 内置测试运行器，覆盖：冻结不可变与模板修订隔离、紧急包络合并与部署状态机、三种冲突处置、探头代际/迟到归代/去重/声明不符、交接闸门与权限切换、撤回退回重排、JSONL 持久化、双分支 39 项业务核对、批次重放与确定性、HTTP API 冒烟。

本项目不包含任何真实设备或个人数据；所有标识、时间、温度与事件均为合成数据。

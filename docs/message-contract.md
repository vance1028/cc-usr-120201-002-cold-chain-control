# 消息资料约定

## 适用范围

这份资料描述冷链温控箱运输资料包的本地输入边界。设备类型为 `cold_chain_box`。探头序列号和校准代际独立于箱体；运输段使用半开时间区间。

## 公共字段

- 时间使用带时区的 ISO 8601 字符串。`observedAt` 是设备声明的观察时间，`receivedAt` 是资料入口收到消息的时间，两者不得互相替代。
- `eventId` 标识一条接收记录，`messageId` 标识设备原始消息；同一原始消息可以由不同链路重复转发。
- `sequence` 仅在同一设备及其当前硬件代际内有意义。设备更换、计量重置或身份轮换由场景中的业务事件说明。
- `payload` 保存对应事件的原始合成字段。资料校验只保证它是对象，不声明业务处理顺序。

## 策略资料

场景中的策略类型包括：`shipment_profile`, `emergency_limit`, `probe_calibration`。`issuedAt` 表示资料发布时刻，不能据此推断设备已经应用；设备事实以事件中可核对的回执为准。

## 事件资料

样例事件类型包括：`segment_confirmed`, `temperature_sampled`, `control_applied`, `probe_replaced`, `handover_withdrawn`。输入允许迟到和重复转发，调用方应保留原始记录以便复核。

## 运行时接入入口（src/domain/Platform.mjs）

`Platform.ingestDeviceMessage({ boxId, message, at })` 接收符合上述公共字段的消息；`message.eventId` 标识接收记录（重复 eventId 幂等），业务数据按 `messageId` 去重，时间归因一律使用 `observedAt` 而非 `receivedAt`。运行时识别的 `type`：

| type | payload 关键字段 | 平台效果 |
| --- | --- | --- |
| `temperature_sampled` | `valueC`（或 `value`+`unit`）、`probeId`、`generationId?`、`origin?` | 按 `observedAt` 归入当时有效的探头代际与责任段，做范围/包络核对 |
| `temperature_batch` / `telemetry.batch` | `readings[]: {observedAt, valueC, probeId?, generationId?}` | 缓存批次（含旧探头迟到读数）逐条归代，不跨代拼接 |
| `probe_replaced` | `newProbeId`、`serial?`、`calibration?` | 闭合旧代际、开启新测量代际 `GEN-<probeId>-<seq>` |
| `probe_calibrated` / `probe_calibration` | `probeId`、`offsetC`、`certificate?` | 重新校准同样开启新代际，校正值 = 原始值 + 该代际偏移 |
| `config_ack` / `config.ack` | `policyId?`、`deploymentId?`、`configHash?`、`result: applied|rejected`、`adoptedTaskId?`、`generationId?` | 匹配配置部署单；只有回执到达才把 `PUBLISHED` 推进到 `APPLIED`，并记录控制器采用身份 |
| `control_applied` | `policyId/policyVersion`、`result`、`hash?` | 兼容资料包中的设备控制回执，按策略/哈希匹配部署单 |
| `controller_state` / `heartbeat` | `online`、`adoption:{taskId,configHash?,generationId,mode,setpointC}` | 记录断网期间/重连后控制器实际采用的任务、配置哈希与探头代际 |
| `connection_status` / `box_status` | `status: online|offline` | 更新箱体在线状态与离线起点 |
| 其他（如 `segment_confirmed`） | 任意对象 | 原始记录保留在接收台账与解释时间线，不臆造业务结论 |

承运操作（`registerBox`、`createTask`、`confirmPacking`、`publishTemplateVersion`、`publishEmergencyRestriction`、`createHandover`、`confirmHandover`、`recordPhysicalPickup`、`submitFieldProof`、`completeHandover`、`withdrawHandover`、`recordPhysicalReturn`、`acceptHold`、`recordHoldReceipt`、`requestNewSegment`、`resolveConflict`、`syncConfig`、`sendControlCommand`、`deliverTask`、`returnBox` 等）与设备消息共用同一个 `Platform`，全部接受 `{ at, ... }` 单参数对象，CLI、HTTP、回放脚本与测试走的是同一套入口。

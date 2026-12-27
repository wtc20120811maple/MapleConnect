# 枫连 v0.3 第一优先级三项功能：协议与实施方案设计

> 状态：设计契约（Design Contract），未改任何业务代码。
> 适用仓库：MapleConnect `main`（当前版本 v0.2.1，控制协议 `proto=1`，媒体面 `transport.proto=fengli-rtp` / `version=1`）。
> 本文是 Windows、Android、ClassIsland 三端的实现依据；任何偏离都需要先在本文更新并同步另一端。
> 范围：连接码安全增强、连接质量面板、诊断包。**不含** .NET 10 迁移、iOS/macOS、CLI 功能本体、服务端/中继/托管。

---

## 0. 结论摘要

| 功能 | 现有能力 | 本次新增 | 主要风险 |
| --- | --- | --- | --- |
| 连接码安全增强 | 单一 6 位码、固定 300s、内存态、按 IP 5 次失败锁 60s、无记录/无绑定/无权限 | 多码注册表 + 4 档有效期 + 单次使用 + 设备绑定 + 手动作废 + 审计记录 + 临时权限（被控端二次校验） | 单次使用与并发配对存在「先校验后弹窗」竞态，必须引入 claim 抢占 |
| 连接质量面板 | 仅 `screen.stats` 四字段 + `cast-stats.log` 文本；无面板、无历史 | 统一指标模型（null=不可用）、历史环形缓冲、网络类型/出口网卡/网段识别、诊断分类、ABR 手动恢复 | 部分指标当前**无法测量**（可用带宽、渲染耗时），必须显示「不可用」而不是 0 |
| 诊断包 | Android 有 `cast-log.txt`（无上限），Windows 只有 `cast-stats.log`/`cast-sdp.log`，无导出 | 一键 ZIP（三端一致结构）、字段级脱敏、日志轮转、可选上传 | 崩溃转储可能含用户内容，默认只收索引，不收 .dmp |

不改动的安全边界（硬约束）：

- 设备身份 ECDSA P-256、临时 ECDH P-256、HKDF-SHA256、AES-256-GCM 信封（AAD=`fengli-ctl`）与文件帧（AAD=`fengli-data`）；
- 公钥固定（M1）与 `deviceId = sha256(SPKI).hex[0..16]` 自洽校验；
- RTP/UDP 媒体面格式、64 位 token、`transport.version=1`、NACK/关键帧恢复/ABR 现有算法参数；
- 已建立的加密会话不会因为连接码失效而中断（单次使用只影响"新连接"）；
- 不引入任何服务端依赖；诊断上传是**用户显式配置的可选项**。

---

## 1. 现状盘点（以代码为准）

### 1.1 配对与连接码

| 位置 | 事实 | 缺口 |
| --- | --- | --- |
| `windows/src/shared/types.ts:9-12` | `PROTO_VERSION=1`、`CODE_TTL_SECONDS=300`、`CODE_LOCK_SECONDS=60`、`CODE_MAX_FAILURES=5` | 只有一档有效期，常量被 UI 直接用于进度条 |
| `windows/src/main/pairing.ts:10-33` | 单个 `code` + `expiresAt`；`tick()` 到期即 `rotate()` 生成新码 | 无多码、无状态机、无持久化、重启即失效（"今天内"无法成立） |
| `pairing.ts:62-94` | 校验顺序：锁定 → 过期（顺手轮换）→ 比对；按 IP 计失败 | 无单次使用、无绑定、无并发抢占；过期还轮换会打断"今天内"语义 |
| `windows/src/main/controlServer.ts:244-307` | `onHello`：已绑定且公钥一致 → `hello.ok` 直接 ready；否则 `need_code` 发 32 hex challenge | 重连路径不携带任何权限/记录信息 |
| `controlServer.ts:309-372` | `onPairRequest`：验签 → `pairing.validate(ip, code)` → `askPair` 弹窗 → 派生密钥 → `upsertDevice` | 校验与弹窗之间是异步窗口（两台手机可同时通过同一单次码）；不记录来源/耗时/结果 |
| `controlServer.ts:363-371` | `DeviceRecord` 仅 `deviceId/name/platform/publicKey/pairedAt/lastSeenAt` | 没有权限字段，导致"受限配对后重连即全权"的越权风险 |

失败的 `reason` 目前只会出现 `bad_code|locked|expired|denied|busy|signature|bad_state`（`controlServer.ts:71,311,321,325,342`），Android 只取 `message`（`ControlClient.kt:193-201`），因此**新增 reason 对旧客户端安全**（有兜底文案）。

### 1.2 会话鉴权（SessionGuard）

`windows/src/main/sessionGuard.ts` 已有三点强约束：

1. `bind/unbind(kind, taskId, deviceId)` 任务归属绑定（`cast` / `transfer`）；
2. `authorize(peer, msg)` 默认拒绝；`STRICT_COMMANDS`（`input.event`、`annotate.*`、`file.*`、`rtc.*`、`screen.stop/state`）必须命中任务且归属一致；`CREATE_COMMANDS`（`screen.start`、`file.offer`）不得抢占他人 id；`BROADCAST_COMMANDS`（`ping/pong/device.update/session.ready/session.kick`）放行；
3. 违规累计 strike，达到阈值 `control.kick(deviceId,'security_violation')`。

缺口：**只有"任务归属"维度，没有"能力/权限"维度**；未知指令直接拒绝但不区分"未实现能力"与"协议差异"；本地 IPC（连接码创建/作废/诊断导出）完全没有经过它。

### 1.3 质量与诊断现状

| 数据源 | 现有字段 | 说明 |
| --- | --- | --- |
| `windows/src/main/rtpReceiverCore.ts:33-44` `ReceiverStats` | `delayMs`、`lossPermille`、`jitterMs`、`nackSent`、`recvKbps`、`framesCompleted`、`framesDropped`、`keyframeRequests`、`highestSeq`、`lastReportAtMs` | 可直接作为质量面板接收侧数据；**缺分片/帧级计数** |
| `windows/src/main/cast.ts:700-780` `handleStats` | 组装 `CastNetStats`，每 2s 发 `screen.stats`（width/height/fps/kbps/rttMs/jitterMs/bufferMs/lossPermille/nack） | **未下发 `decodeMs`/`renderMs`**；`rttMs` 来自渲染进程上报固定 0（`projection.tsx:147-156`） |
| `windows/src/renderer/src/h264Player.ts:18-29` `PlayerStats` | `width/height/fps/decodeMs/codec/hardwareAcceleration/decodeErrors/droppedFrames/pixelFormat` | 有解码耗时，无渲染耗时 |
| `android/.../cast/CastSender.kt:58-73` `SenderStats` | width/height/fps/kbps/rttMs/lossPermille/jitterMs/bufferDelayMs/targetKbps/scalePercent/encoderName/hardware/nacksReceived/resends | `encodeMs` 只写日志（`CastSender.kt:366-368`），未进 `SenderStats` |
| `android/.../cast/UdpCastTransport.kt:28-37` `NetSnapshot` | reportSeq/report/rttMs/reportsReceived/nacksReceived/resends/bytesSent/packetsSent | 无分片数/帧数 |
| `windows/src/main/controller.ts:34-57` `lanAddresses()` | 按网卡名打分，惩罚 `tailscale/zerotier/vpn/tun/tap`，剔除 172.16/12 | 只用于本机地址提示，**不识别对端网络类型/出口网卡/虚拟网段** |
| 日志 | Android `Diag` 追加 `cast-log.txt`（`Diag.kt:21-27`，无上限）；Windows `cast.ts:40-60` 追加 `cast-stats.log`、`cast.ts:30-38` 追加 `cast-sdp.log`（含 ICE 候选与 IP） | 无轮转、无脱敏、无应用日志文件、无崩溃收集 |

### 1.4 LocalBridge 与 ClassIsland

- `windows/src/main/localBridge.ts`：仅 `127.0.0.1`，Bearer token + 拒绝带 `Origin`，`/v1/status`、`/v1/pairing-code`（30s CSRF nonce）、`/v1/pairing-code/refresh`、`/v1/events`（SSE 10s）、`/v1/component-manifest`。
- `statusJson()` 固定输出 `pairingCode/expiresAt/connectedDevices/deviceName`，**没有码状态、权限、失败原因**。
- `classisland-plugin/LocalBridgeClient.cs`：`BridgeState{Offline,Unauthorized,Disabled,Waiting,Connected}`，只解析上述字段；`FengliCodeComponent.cs` 显示「连接码 CCC CCC 剩余N分钟有效期」，**当前没有进度条**（要求保持）。
- 插件 `FengliClassIsland.csproj` 为 `net8.0`、SDK 2.0.0.1，`manifest.yml` 版本 0.1.1.0。本次**不升级 .NET**。

### 1.5 明确不存在的功能（不能假装已实现）

| 需求项 | 代码事实 | 设计处理 |
| --- | --- | --- |
| 剪贴板同步 | 全仓库无 `clipboard/剪贴板` 相关实现 | 保留能力 ID `clipboard`，可配置但标记「当前版本未实现」，被控端永远拒绝相关指令（现在也没有指令） |
| CLI | 全仓库无 CLI 通道 | 同上，能力 ID `cli` |
| 本机双实例 | `index.ts:23-27` 全局单实例锁；端口 47651/47652/47653/47655/47672 硬编码 | 增加**仅开发/测试**的多实例开关 + 端口偏移，见 §10.3 |

---

## 2. 总体设计原则

1. **被控端是唯一裁决者**：任何权限、绑定、有效期判断都由 Windows 主进程在**加密会话内**完成；Android 的 UI 隐藏只是体验，不是安全边界。
2. **旧客户端只增字段、不改语义**：`proto` 保持 1，新增字段全部可选；缺失时按 §9 的"安全默认值"表处理，绝不因字段缺失放宽限制。
3. **码不落日志、密钥不出进程**：审计与诊断只存 `codeId`/指纹/哈希，绝不存完整码、二维码、私钥、会话密钥、token。
4. **不可用 ≠ 0**：所有质量指标用 `null` 表达未测量，UI 统一渲染「不可用」。
5. **改动最小、可回滚**：新增独立模块（`accessStore/quality/diagnostics/netInfo`），对既有文件只做挂接点修改；每个功能可单独回退，不影响配对/加密/RTP。

---

## 3. 功能一：连接码安全增强

### 3.1 数据模型（Windows 为权威端）

新增 `windows/src/shared/accessTypes.ts`（类型同时被主进程与渲染进程引用）：

```ts
export type CodeTtlMode = '5m' | '10m' | '20m' | 'today'
export type CodeState = 'pending' | 'claiming' | 'used' | 'expired' | 'revoked'
export type Capability =
  | 'status.view'    // 基线能力：握手、心跳、只读状态
  | 'screen.cast'    // 投屏（双向）
  | 'remote.input'   // 远程输入 / 批注
  | 'file.transfer'  // 文件收发
  | 'clipboard'      // 预留：当前版本未实现
  | 'cli'            // 预留：当前版本未实现

export interface BindingRule {
  /** sha256(SPKI) 全量 hex（强校验） */
  fingerprint?: string
  /** 客户端自报，弱校验（仅防误连，不作为安全边界） */
  name?: string
  platform?: string
  /** lan | tailscale | zerotier | easytier | wireguard | routed | unknown */
  netType?: string
  /** a.b.c.0/24（服务端由源地址+本机接口推导，可校验） */
  subnet?: string
}

export interface PairingCode {
  codeId: string          // 随机 16 hex，审计主键
  codeHash: string        // HMAC-SHA256(installSalt, code) 前 16 hex，仅用于匹配
  codeHint: string        // 固定 "••••••"，不存任何码位
  ttlMode: CodeTtlMode
  createdAt: number
  expiresAt: number
  state: CodeState
  claim?: { claimId: string; deviceId: string; at: number; expiresAt: number }
  usedAt?: number
  usedByDeviceId?: string
  revokedAt?: number
  revokedBy?: 'operator' | 'auto'
  binding?: BindingRule
  permRequested: Capability[]   // 创建时勾选
  permEffective: Capability[]   // 与 IMPLEMENTED 求交，真正下发
  auditId: string
}

export interface AccessRecord {
  auditId: string
  codeId?: string
  deviceId?: string
  deviceName?: string
  platform?: string
  fingerprint?: string
  sourceIp?: string           // 本机审计可存全量；导出时必须掩码
  netType?: string
  subnet?: string
  result:
    | 'success' | 'bad_code' | 'locked' | 'expired' | 'revoked' | 'used'
    | 'binding_mismatch' | 'denied' | 'busy' | 'rate_limited'
    | 'signature' | 'identity' | 'proto' | 'network'
  failReason?: string         // 细粒度，如 binding_platform_mismatch
  timings: {
    acceptedAt: number
    helloAt?: number
    challengeAt?: number
    pairRequestAt?: number
    validateMs?: number
    operatorMs?: number
    resultAt?: number
    readyAt?: number
    totalMs?: number
    firstFrameMs?: number
  }
  startedAt: number
  finishedAt?: number
}
```

`Capability` 的**实现状态**集中登记，避免各处私自判断：

```ts
export const IMPLEMENTED_CAPABILITIES: Capability[] =
  ['status.view', 'screen.cast', 'remote.input', 'file.transfer']
export const RESERVED_CAPABILITIES: Capability[] = ['clipboard', 'cli']
```

> 结论：`permEffective = permRequested ∩ IMPLEMENTED_CAPABILITIES`。预留能力可勾选、会写入记录并回显 `requested`，但**永远不生效**，UI 明确标注「当前版本未实现，授予后不会生效；未来启用需重新授权」。这样既不欺骗用户，也避免未来版本被旧授权静默提权。

### 3.2 状态机

```
                 ┌──────────── claim(120s) ────────────┐
                 ▼                                     │
  create ──▶ pending ──validate ok──▶ claiming ──success──▶ used（终态）
                 │  ▲                    │
                 │  └──release(拒绝/超时)─┘
                 ├── 到期 ──▶ expired（终态）
                 └── 手动作废 ──▶ revoked（终态，可携带 kick 标记）
```

- `pending`：可被任意匹配码的设备校验；
- `claiming`：已通过码校验，正在等待操作员确认（弹窗）。**同一时刻只允许一个 claim**，第二个请求返回 `busy`；
- `used`：`pair.result.ok` 已发出且密钥已派生后立刻置位（在 `session.ready` 之前）；
- `expired`：`tick()` 只置状态、**不再轮换主码**（保持"今天内"语义）；只有 `pending` 集合为空且 UI 需要展示时才生成新码；
- `revoked`：终态；已建立会话不受影响（除非操作员选择断开）。

并发正确性：`validate→claim` 必须是同步临界区（Node 事件循环内无 await），`askPair` 弹窗在 claim 之后进行。若弹窗拒绝/超时（`dialogs.ts` 90s），`release()` 回到 `pending`，避免码被"吃掉"。

### 3.3 有效期

| 模式 | 计算 | UI 文案 |
| --- | --- | --- |
| `5m` | `createdAt + 5*60_000` | 5 分钟内有效 |
| `10m` | `createdAt + 10*60_000` | 10 分钟内有效 |
| `20m` | `createdAt + 20*60_000` | 20 分钟内有效 |
| `today` | **本地时区当天 23:59:59.999** | 今日 23:59 前有效 |

实现：`endOfLocalDay(ts)` 用 `new Date(ts)` 的本地年月日构造 `23:59:59.999`，不依赖 UTC；创建时固化为绝对时间戳，之后**不随时区/夏令时变化重算**（文档写明）。系统休眠唤醒后由 `tick()` 统一判定，不做补偿。

兼容：`CODE_TTL_SECONDS` 保留为"默认值（5m）"，渲染进程 `CODE_TTL_MS` 改为读取每条码的 `ttlMs`，进度条仅在 Windows 主界面显示（ClassIsland 不显示，见 §7）。

### 3.4 单次使用

- 成功路径：`pair.result.ok` 构造完成 → `consume(codeId, deviceId)` → 原子 `claiming→used` → 再 `sendPlain(pair.result.ok)` → `state='ready'`。
- 若 `consume` 失败（例如 claim 过期）：立即改发 `pair.result{ok:false,reason:'expired'}` 并断开，**不下发会话密钥**。
- 已建立会话：完全不受影响（会话由 `peer.sessionKey` + 信任记录维持）。
- 重连（`hello.ok`）不消耗任何码；但如果该设备的授权已被撤销，见 §3.6 的拒绝逻辑。
- 单次使用只对"新配对"生效；`used` 码不会再参与任何匹配（从索引移除，仅保留在记录中）。

### 3.5 设备绑定

创建码时可勾选任意组合；校验发生在 `pair.request` 验签之后、弹窗之前：

| 约束 | 取值来源 | 强度 | 不匹配 reason |
| --- | --- | --- | --- |
| `fingerprint` | `sha256(unb64(hello.pub))` 全量 hex（服务端计算） | 强（签名已证明持钥） | `binding_fingerprint_mismatch` |
| `subnet` | 源 IP + 本机接口表推导（§5.3） | 强（网络层，但漫游/换网会变） | `binding_subnet_mismatch` |
| `netType` | 同上（lan/tailscale/…） | 中 | `binding_nettype_mismatch` |
| `platform` | `hello.platform`（客户端自报） | 弱 | `binding_platform_mismatch` |
| `name` | `hello.name`（客户端自报，≤40 字符） | 弱 | `binding_name_mismatch` |

判定顺序与报告：按强度从高到低依次判定，**第一条不满足即拒绝**，`pair.result` 返回：

```json
{"t":"pair.result","ok":false,"reason":"binding_mismatch",
 "detail":{"constraint":"platform","expected":"android","actual":"windows","strength":"weak"},
 "message":"该连接码仅允许 Android 设备使用，本次设备平台为 windows，已拒绝。"}
```

- 不匹配**不消耗码**（保持 `pending`），但计入失败次数并写记录；同一码连续 10 次不匹配 → 锁定 5 分钟（`locked`）。
- 明确说明理由：`message` 必须包含"哪一条约束、期望值与实际值（非敏感）"。名称/平台是弱约束，文案需提示"名称/平台由设备自报，仅用于防误连"。
- 强约束失败时额外写 `Diag.warn`/安全日志（Android 端在 `ControlClient.rejectUntrusted` 同类路径记录，避免把连接码写进日志）。

### 3.6 手动作废与撤销临时授权

| 操作 | 语义 | 会话影响 |
| --- | --- | --- |
| 作废某个码 `revokeCode(codeId)` | `pending|claiming → revoked`，之后任何匹配都返回 `revoked` | 不影响已建立会话（码与会话解耦） |
| 撤销设备的临时授权 `revokeGrant(deviceId, {disconnect})` | 授权 `revokedAt=now`，`peer.perm` 立即置空 | `disconnect=true` 时 `session.kick(reason='perm_revoked')`；`false` 时保留会话但所有需要能力的指令被拒 |
| 撤销并删除设备 | 现有 `forgetDevice` + `kick` | 已实现，保持 |
| 恢复授权 | 重新生成受限码并让设备重新配对，或操作员直接改 grant | 发送 `perm.update` 生效 |

UI 必须二次确认断开选项，并在记录里写 `auditId`。

### 3.7 使用记录与审计字段

每条记录覆盖需求列出的全部字段：

| 需求字段 | 落地字段 | 说明 |
| --- | --- | --- |
| 创建时间 | `PairingCode.createdAt` + 记录 `startedAt` | |
| 有效期 | `ttlMode` / `expiresAt` | |
| 使用状态 | `PairingCode.state` | 6 态与 UI 映射见 §7 |
| 绑定条件 | `binding` | 原样存规则，不存码 |
| 设备信息 | `deviceId/deviceName/platform/fingerprint` | `fingerprint` 为 sha256 全量 hex |
| 来源 IP | `sourceIp` | 本机审计存全量，导出掩码 |
| 网络类型 | `netType` + `subnet` | |
| 连接结果 | `result` | 枚举见 §3.1 |
| 失败原因 | `failReason` | 细粒度 reason |
| 各阶段耗时 | `timings.*` | 见下 |
| 审计 ID | `auditId` | 每次尝试一个，关联码与记录 |

阶段耗时定义（全部由 `ControlServer` 打点，单调时钟 `performance.now()` 差值）：

`acceptedAt`（TCP 连接）→ `helloAt`（收到合法 hello）→ `challengeAt`（发出 need_code）→ `pairRequestAt` → `validateMs`（码+绑定校验）→ `operatorMs`（弹窗往返）→ `resultAt`（发出 pair.result）→ `readyAt`（收到 session.ready）→ `totalMs`；`firstFrameMs` 由 `CastManager` 在首帧回填。

日志红线（实现时用结构化日志，不做自由文本拼接）：

- 禁止出现：完整连接码、二维码字符串、私钥、SPKI 原文、会话密钥、`transport.token`、文件数据密钥、TURN 凭证、CSRF nonce、文件内容、剪贴板内容；
- 允许出现：`codeId`、`auditId`、`deviceId`、`fingerprint`（sha256 前 16 或全量 hex，二选一，建议全量便于比对但需在导出时按"公钥指纹"保留——它不是公钥原文）、计数器、耗时。

### 3.8 临时权限模型

能力定义见 §3.1。组合规则：

| 预设 | 展开 | 说明 |
| --- | --- | --- |
| 仅查看状态 | `status.view` | 基线；可握手、心跳、读状态，不能投屏/传文件/远控 |
| 仅投屏 | `status.view + screen.cast` | 手机→电脑投屏；电脑→手机也受此控制 |
| 仅远控 | `status.view + screen.cast + remote.input` | `remote.input` 依赖画面上下文，自动补齐 `screen.cast` |
| 仅文件 | `status.view + file.transfer` | |
| 仅剪贴板 | `status.view + clipboard`（预留） | 当前无实现，`permEffective` 仅含 `status.view`，UI 标注未实现 |
| 仅 CLI | `status.view + cli`（预留） | 同上 |
| 完整权限 | 全部 `IMPLEMENTED_CAPABILITIES` | 等价旧版行为 |
| 自定义 | 任意子集 | 空集视为非法，最小化为 `status.view` |

不变量：

- `status.view` 永远包含（连接本身即已证明配对，无此能力会导致会话无法建立）；
- `remote.input ⇒ screen.cast`（UI 自动勾选并提示）；
- `file.transfer` 与 `screen.cast` 相互独立；
- 预留能力不生效（§3.1）。

被控端二次校验的落点（**只列真实存在的代码位置**）：

| 指令 | 校验点 | 需要的 capability |
| --- | --- | --- |
| `screen.start`（`dir=phone_to_pc`） | `Controller.dispatchControl` → `SessionGuard.authorize` → `CastManager.onScreenStart` | `screen.cast` |
| `screen.start`（`dir=pc_to_phone`）/ `rtc.*` | 同上 | `screen.cast` |
| `input.event` / `annotate.stroke` / `annotate.clear` | 同上（`STRICT_COMMANDS` 之后再判能力） | `remote.input` |
| `file.offer` / `file.accept` / `file.finish` / `file.verified` / `file.progress` / `file.cancel` | 同上 → `TransferManager.handle*` | `file.transfer` |
| `ping` / `pong` / `session.ready` / `device.update` | `SessionGuard.authorize` 放行 | `status.view` |
| `clipboard.*` / `cli.*` | 无处理器 → `unknown_command` 拒绝 | 保留 |
| 本地 IPC `code.*` / `record.list` / `grant.*` / `diag.*` | 新增 `SessionGuard.authorizeLocal`（§8.2） | 操作员身份 / 集控 `diag.export` |

Android 侧二次校验（被控端是 Android 的场景）：

- `handleInputEvent`（`AppSession.kt:1216`，当前仅在"手机→电脑投屏进行中"时注入）在调用无障碍注入前，必须同时满足：① 本地设置允许"电脑远程控制本机"；② 本机授予该电脑的 `peerGrants[deviceId]` 含 `remote.input`；③ `FengliAccessibilityService.instance != null`。任一不满足 → 丢弃并 `Diag.warn`，不回执错误细节。
- `screen.start(dir=pc_to_phone)` 需要本机授予 `screen.cast`，否则回 `screen.start_result{ok:false,reason:'perm_denied'}`。
- 文件接收（`handleFileOffer`）需要本机授予 `file.transfer`，否则 `denyOffer(reason='perm_denied')`。
- 本机授予集合默认 = `IMPLEMENTED_CAPABILITIES`（保持现状），可在「我的 → 本机安全」逐项关闭；这是独立于 Windows 连接码的另一层开关。

> 重要：Android 的本地授权不持久化到 Windows 的 `PairingCode`；它是被控端自己的策略，二者是"双重校验"关系，任一方拒绝即拒绝。

### 3.9 协议字段与版本协商

`proto` 保持 `1`（`controlServer.ts:252` 是严格相等判断，改 2 会直接踢掉旧客户端）。能力协商使用新增可选字段 `caps`：

**hello（手机 → 电脑）新增可选字段**

```json
{
  "caps": ["code-meta-v1", "perm-v1", "quality-v1", "diag-v1"],
  "client": { "os": "Android 15", "model": "PJZ110", "appVersion": "0.3.0" },
  "net": { "type": "wifi", "subnet": "192.168.1.0/24" }
}
```

- `net` 为**自报**，只用于 UI 提示，服务端绑定判定只信自己推导的值；
- 未知 `caps` 一律忽略；不认识的字段不得导致拒绝（现有 `onHello` 已只取白名单字段，满足）。

**hello.ok / pair.result（电脑 → 手机）新增可选字段**

```json
{
  "hostCaps": ["perm-v1", "quality-v1", "code-meta-v1"],
  "session": {
    "perm": ["status.view", "screen.cast"],
    "permRequested": ["status.view", "screen.cast"],
    "grantId": "g_7f3c...",
    "codeId": "c_91ab...",
    "expiresAt": null
  },
  "warn": { "reason": "perm_limited", "message": "本次连接仅允许投屏。" }
}
```

**新增/扩展消息类型（全部在加密信封内，`seq` 规则不变）**

| t | 方向 | 载荷 | 兼容策略 |
| --- | --- | --- | --- |
| `perm.update` | 电脑 → 手机 | `perm[]`、`grantId`、`reason:"operator_change"\|"revoked"`、`effectiveAt` | 旧手机 `routeControl` 的 `else -> {}` 会直接丢弃未知 t（`AppSession.kt:1211`），因此新增出站消息对旧端安全；电脑端 `SessionGuard` 的默认拒绝只约束**入站**，不影响出站 |
| `sender.stats` | 手机 → 电脑 | `castId, encodeMs, targetKbps, scalePercent, encoder, hardware, fps, fragSent` | 电脑不认识则丢弃（`SessionGuard` 会拒绝未知入站并告警——需将 `sender.stats` 加入 `BROADCAST_COMMANDS` 白名单或按能力校验，见 §8.1） |
| `cast.abr_restore` | 电脑 → 手机 | `castId` | 手机旧版忽略（默认分支丢弃） |
| `screen.stats`（扩展） | 电脑 → 手机 | 追加可选 `decodeMs, renderMs, connectMs, reconnects, fragRecv, netType, subnet, diagCode` | 旧手机只读已知字段 |
| `session.kick`（扩展） | 电脑 → 手机 | 追加 `code:"perm_revoked"\|"code_revoked"\|"security_violation"` | 旧手机只读 `reason` |
| `pair.result`（扩展） | 电脑 → 手机 | 新增 reason：`revoked`、`used`、`binding_mismatch`、`perm_denied`、`rate_limited`；追加 `detail{constraint,expected,actual,strength}` | 旧手机走 `message` 兜底 |
| `reject`（扩展） | 电脑 → 手机 | 追加 `detail`，用于"授权已撤销的重连" | 旧手机走 `message` |

**旧客户端缺失字段的安全默认值**

| 缺失内容 | 默认值 | 理由 |
| --- | --- | --- |
| `hello.caps` | `[]`（视为 legacy） | 服务端只降级"新功能提示"，**不降级任何校验** |
| `session.perm`（手机侧） | `IMPLEMENTED_CAPABILITIES`（全权） | 旧电脑没有权限模型，等价于旧版"配对即全权"；不回退为"全禁"以免破坏既有用户 |
| `permRequested` 缺失 | 等于 `perm` | |
| `pair.result.detail` | 不展示细节，仅展示 `message` | |
| `screen.stats.decodeMs/renderMs/...` | `null` → UI「不可用」 | 不得填 0 |
| 连接码无 `ttlMode`（旧记录） | `5m` | 与旧常量一致 |
| 设备记录无 `grantId/perm` | 视为 legacy 全权，并写 `grantSource='legacy'` | 迁移不降权，避免旧用户断连 |
| LocalBridge 无新字段 | 回退旧渲染（显示码 + 剩余分钟） | 插件向后兼容 |

### 3.10 LocalBridge 扩展（供 ClassIsland）

保持 v1 端点与鉴权方式不变，新增/扩展**只读**字段，`localbridge.json` 的 `version` 升为 2（插件按字段存在性判断，不硬依赖版本号）：

`GET /v1/status` 追加：

```json
{
  "bridgeVersion": 2,
  "codeState": "pending|used|expired|revoked|binding_mismatch|failed|disabled|none",
  "codeHint": "••••••",
  "codeExpiresAt": "2026-12-27T15:59:59.999Z",
  "activeCodes": 1,
  "lastPairResult": { "result": "binding_mismatch", "at": "…", "deviceNameMasked": "小*的手机" },
  "permSummary": ["status.view", "screen.cast"]
}
```

- `pairingCode` 仅在存在 `pending` 主码时返回码值；`used/expired/revoked` 时返回 `null`，避免插件显示已失效码；
- 不新增写操作（作废/改权限只在 Windows 主界面），降低插件面攻击面；
- 可选新增只读 `GET /v1/access/records?limit=20`（不含 IP/指纹全量），供未来插件展示"上次连接失败原因"。

---

## 4. 数据库与迁移

### 4.1 Windows（JSON 文件存储，不引入 SQLite）

现状是 `Store` 直接读写 `settings.json/devices.json/transfers.json/resume-tasks.json`（`store.ts:50-85`）。新增独立文件，避免触碰既有结构：

`%APPDATA%\fengli-desktop\access-control.json`

```json
{
  "schemaVersion": 1,
  "installSalt": "<32B hex>",
  "codes": [],
  "grants": [],
  "records": [],
  "meta": { "lastPruneAt": 0, "createdAt": 0 }
}
```

`grants` 结构：

```json
{ "grantId":"g_…", "deviceId":"…", "perm":["status.view","screen.cast"],
  "permRequested":[…], "source":"code|operator|legacy", "codeId":"c_…",
  "grantedAt":0, "revokedAt":null, "auditId":"a_…" }
```

**索引（内存 Map，加载时构建）**：`codeId→code`、`codeHash→code`、`deviceId→grant`、`auditId→record`；`records` 按 `createdAt` 倒序维护（插入即 unshift），查询取前 N 无需全量排序。

**迁移步骤（启动时，`Store` 构造之后、服务启动之前）**：

1. 文件不存在：创建空结构（`schemaVersion=1`、生成 `installSalt`），不写盘直到首次变更。
2. 存在且 `schemaVersion<1` 或缺失：`copy access-control.json → access-control.v1.bak`，补齐字段（`codes/grants/records` 缺失→`[]`，`installSalt` 缺失→生成），原子写回，日志记 `migrated from <ver>`。
3. 解析失败：`rename → access-control.corrupt-<ts>.json`，以空结构继续并 `emit('log','error')`；**绝不阻塞配对**（退化为"无历史记录"，旧 `devices.json` 仍可重连）。
4. `devices.json` 迁移：仅**读时**补默认（`perm` 缺失 → 全权 + `grantSource='legacy'`），不改写旧文件；下一次 `upsertDevice` 时自然带上新字段。旧版本读新文件时多余字段被忽略（`upsertDevice` 使用扩展合并），可回滚。
5. 首次启动为已配对设备补建 `grant` 记录（`source='legacy'`），保证"受限配对后重连"逻辑有据可依。

**清理策略**：

- `records`：保留 90 天且最多 5000 条（每次启动 + 每日 03:00 清理，取两者先到）；删除时只删记录，不删码与授权；
- `codes`：终态（`used/expired/revoked`）保留 30 天用于 UI 历史，之后删除（记录里仍有 `codeId`）；
- `grants`：仅保留每个 `deviceId` 最新一条，历史进 `records`（`grant.update` 审计）；
- 文件体积上限 5 MB，超过时按上述策略强制裁剪并写一条 `meta.pruneForced`。

**备份**：每次 schema 升级前 `.bak`；另提供设置项「导出访问记录（JSON，脱敏）」与「恢复自备份」（仅接受 `schemaVersion<=1`、校验 `installSalt` 存在、二次确认）。

### 4.2 Android（SharedPreferences + JSON 文件）

现状：`Prefs` 用 SharedPreferences `"fengli"`，`trusted` 为 JSON 字符串数组（`Prefs.kt:94-158`）；无数据库。设计不引入 Room（避免为一张表引入 KSP/Room 依赖），采用：

| 存储 | 内容 | 迁移 |
| --- | --- | --- |
| SharedPreferences `"fengli"` 新增 `schemaVersion` | 整型，当前 1 | 读取时若 `<1`：写 `.bak` 副本到 `filesDir/backup/fengli-prefs-v0.xml`（尽力），补 `schemaVersion=1` |
| `trusted` 记录新增字段 | `perm`、`grantId`、`grantedAt`、`revokedAt` | 反序列化缺失字段 → `perm=IMPLEMENTED`、`grantSource="legacy"`；`listTrusted()` 兼容旧 JSON；`upsertTrusted` 写全字段 |
| `filesDir/access-records.json` 新增 | 与 Windows 同构的 `records`（请求方视角）+ `attempts` | 不存在则创建；损坏则重命名 `.corrupt-<ts>` 并空启动 |
| `filesDir/diag/` | 诊断包临时目录（导出后清理，保留最近 3 个） | 启动清理 >7 天 |

索引：Android 记录量小（≤1000），直接 `List` + `firstOrNull`，无需 Map；分页由 UI 取前 50。清理：90 天 / 1000 条 / 200 KB，三者任一触发。

备份：`filesDir/backup/` 保留 `access-records.v1.bak`、`fengli-prefs-v0.xml`；「我的 → 诊断」提供「导出访问记录」。

回滚兼容：新版本写入的 `trusted` 字段，旧版本 JSON 解析时 `optString` 忽略未知键，安全。

---

## 5. 功能二：连接质量面板

### 5.1 指标采集点（逐项对应需求）

> 方向约定：`phone_to_pc` 为当前主链路（Android 发送 / Windows 接收）；`pc_to_phone` 为实验性 WebRTC 链路，本次只做"不可用/降级展示"，不改造其内核。

| 指标 | 采集点（现有 → 新增） | 单位/口径 | 何时"不可用" |
| --- | --- | --- | --- |
| 延迟 | 手机：`UdpCastTransport.rttMs`（探针 ECHO EWMA，`UdpCastTransport.kt:209-215`）；电脑：`peer.rttMs`（控制面 ping/pong，`controlServer.ts:219-221`） | ms | 未收到任何 ECHO/pong；>3s 未更新 |
| 抖动 | 电脑：`ReceiverStats.jitterMs`（到达间隔 EWMA）；手机：`REPORT.jitterUs/1000` | ms | 报告周期未到/无 REPORT |
| 丢包 | 电脑：`ReceiverStats.lossPermille`；手机：`(packetsLost/(received+lost))*1000`（`CastSender.kt:300-301`） | ‰ | 无统计周期（首个 250ms 内） |
| 带宽 | 电脑：`recvKbps`（RTP 字节含重传）；手机：`bytesSent` 差分（含重传） | kbps | 首秒无差分样本；**"链路可用带宽/带宽上限"不测量 → 永远不可用** |
| 帧率 | 电脑：`PlayerStats.fps`（解码输出）；手机：`encodedWindowCount`（`CastSender.kt:364`） | fps | 未出帧/窗口为 0 且未到统计点 |
| 码率 | 手机：`targetKbps`（目标）与实际发送差分（含重传，需标注）；电脑：`recvKbps` | kbps | 同上 |
| 分辨率 | 手机：`FormatPlan.width/height`；电脑：`PlayerStats.width/height`（SPS 解析后） | px | 首帧前 |
| 编码耗时 | 手机：`encodeMs`（已有采样，`CastSender.kt:366-368`），**新增进 `SenderStats`** | ms | 无采样（`samples=0` 时当前为 -1） |
| 解码耗时 | 电脑：`PlayerStats.decodeMs`（入队→输出平均） | ms | 未解码 |
| 渲染耗时 | **新增**：`projection.tsx` 在 `drawArrays` 前后 `performance.now()` 采样（每帧/每 30 帧平均） | ms | 未采样（WebGL 未启用） |
| UDP 重传 | 手机：`resends`、`nacksReceived`；电脑：`nackSent`、`keyframeRequests` | 次 | 无 |
| UDP 分片 | **新增**：手机 `fragSent/framesSent`（`sendFrame` 累加）；电脑 `fragRecv/framesCompleted`（核心按 `fragCount` 累加） | 片/帧 | 无 |
| 连接耗时 | **新增**：手机 `connect()→onReady`；电脑 `TCP accept→ready`；投屏首帧 `→firstFrameMs` | ms | 首帧前仅显示"握手耗时" |
| 重连次数 | **新增**：本进程内同 `deviceId` 成功重连计数（`Controller`/`AppSession`） | 次 | 无（0 是有效值，需与"不可用"区分） |
| 断开原因 | **新增**：结构化枚举（§5.5），既有字符串保留 | 枚举 | 会话进行中 → 不可用 |
| 网络类型 | **新增**：`netInfo`（§5.3） | 枚举 | 无法判定 → unknown |
| 出口网卡 / 路由 / 虚拟网段 | **新增**：`resolveRoute(peerIp)` 返回本机出口地址→接口→CIDR，同网段=直连，否则=经网关 | 文本 | 无法判定 → 不可用 |

> 实现要点：把 `Metric` 定义为 `{v:number, src:string, at:number} | {v:null, reason:'not_measured'|'not_supported'|'stale'}`，所有 UI 只消费该类型，从类型层面杜绝 `?? 0`。

### 5.2 数据模型与语义

```ts
export type Metric = { v: number; src: string; at: number }
                  | { v: null; reason: 'not_measured' | 'not_supported' | 'stale' }

export interface QualitySample {
  t: number
  dir: 'phone_to_pc' | 'pc_to_phone'
  latency: { controlRttMs: Metric; mediaRttMs: Metric }
  jitterMs: Metric
  lossPermille: Metric
  bandwidth: { recvKbps: Metric; sentKbps: Metric; targetKbps: Metric; capacityKbps: Metric }
  fps: { decoded: Metric; encoded: Metric }
  resolution: { width: number; height: number; src: 'sps' | 'plan' } | null
  encodeMs: Metric; decodeMs: Metric; renderMs: Metric
  udp: { nackSent: Metric; resends: Metric; framesDropped: Metric; fragSent: Metric; fragRecv: Metric }
  connectMs: Metric; reconnects: Metric; disconnectReason: string | null
  net: { type: string; iface: string | null; subnet: string | null; routed: boolean }
  health: 'good' | 'degraded' | 'bad' | 'unknown'
  diagCode: string | null
}
```

规则：

1. **0 只有在"确有样本"时才允许**；`null` 一律渲染「不可用」，tooltip 给出原因（未测量/不支持/超时）。
2. 样本超过 3s 未更新 → 自动降级为 `stale`，显示「不可用（最后更新 3.2s 前）」而不是保留旧数字。
3. 历史：内存环形缓冲 120 点（约 2 分钟 @1s）；导出诊断时打包全部（≤300 点）。持久化"最近 3 个会话摘要"到 `quality-history.json`（仅均值/峰值/异常计数，不含 IP）。
4. 异常提示阈值（与 ABR 对齐，避免两个口径打架）：丢包 >4%、RTT >90ms、抖动 >40ms、`bufferMs >60ms`、`fps < 目标×0.7`、`decodeMs >16ms`、`renderMs >16ms`、10 分钟内重连 ≥3 次。命中即横幅提示 + 一键"网络诊断"。

### 5.3 网络类型、出口网卡、路由、虚拟网段

新增 `windows/src/main/netInfo.ts`（纯逻辑 + 注入接口表，可单测）：

```ts
export interface IfaceInfo { name: string; address: string; netmask: string; cidr: string; virtual: boolean; kind: NetKind }
export type NetKind = 'lan' | 'tailscale' | 'zerotier' | 'easytier' | 'wireguard' | 'routed' | 'unknown'

export function classifyInterface(name: string, address: string): { kind: NetKind; virtual: boolean }
export function resolveRoute(peerIp: string, ifaces: IfaceInfo[], egressProbe?: (ip: string) => string | null): RouteInfo
export function peerSubnet(peerIp: string, route: RouteInfo): string | null
```

- 分类：名称正则 `tailscale` / `zerotier` / `easytier` / `wireguard|^wg\d` / `tun|tap|vpn`；地址段辅助（Tailscale 常见 `100.64.0.0/10`，ZeroTier 常见 10/172 私有段）。名称与地址不一致时 `virtual=true`、`kind='unknown'` 并降低置信度。
- 路由：`dgram.createSocket('udp4')` 执行 `connect(peerPort, peerIp)` 后读 `socket.address().address` 得到**出口本地地址**（UDP connect 不发包），再匹配接口 CIDR → 得到出口网卡、网段、是否同网段（`routed=false` 表示直连）。失败则回退"逐接口最长前缀匹配"。
- 虚拟网段：`route.subnet`（如 `100.101.0.0/16`）；同网段且 `virtual` → 显示「虚拟局域网 · Tailscale」。
- Android：`ConnectivityManager.getNetworkCapabilities` + `LinkProperties.interfaceName/linkAddresses` 判断 Wi-Fi/蜂窝/VPN/以太网；`TRANSPORT_VPN` 时进一步读取 `NetworkCapabilities` 无法区分 Tailscale/ZeroTier → 显示「VPN/虚拟网卡（类型未知）」，不猜测品牌。
- 三处用途必须一致：质量面板展示、连接码绑定判定、诊断分类；统一由 `netInfo` 产出，禁止各自猜。

### 5.4 自动降级与手动恢复

- 自动降级：**沿用现有 ABR**（`AbrController` + `CastSender.tickAbr`），不新增算法；本次只新增"可观测性"与"手动恢复入口"。
- 新增 `AbrController.restoreToPeak()`：

```kotlin
/** 手动恢复：分辨率回到 100%（若允许），码率回到峰值；返回是否发生变化 */
fun restoreToPeak(nowMs: Long): Action?
```

  - `allowResolutionChanges=false`（Android 14+）：只把 `targetKbps` 提到 `peakKbps`，`scaleIndex` 保持 0，**不得重建 VirtualDisplay**（遵守 `streaming.md` 的 MediaProjection 约束）；
  - `allowResolutionChanges=true`：`scaleIndex=0` 且 `targetKbps=peakKbps`，由 `CastSender` 按既有流程重建会话；
  - 调用后 3s 内屏蔽 ABR 新动作（`lastActionAtMs=now`），避免"恢复→立即再次降档"抖动。
- UI：`CastScreen` 在 `scalePercent<100` 或 `targetKbps<峰值` 时显示徽标「已自动降档（分辨率 75% / 码率 6000kbps）· 恢复」；点击 → `session.restoreQuality()`。
- 电脑侧入口（可选）：`cast.abr_restore` 控制消息，让教师在 Windows 上点一下恢复；手机收到后执行同一逻辑。
- 手动模式（`castBitrateMode=manual`）：ABR 不动作，UI 不显示降档徽标，只显示"手动模式"。

### 5.5 网络诊断分类

统一枚举（两端文案一致）：

| code | 判定条件（首个命中） | 提示（面向用户） |
| --- | --- | --- |
| `pairing_invalid` | `pair.result.reason ∈ {bad_code, expired, used, revoked, locked, binding_mismatch, bad_state}` | 连接码已失效/不匹配，请刷新后重新配对 |
| `auth_failed` | `reject.reason ∈ {signature, identity, proto}`、`session.kick.code ∈ {security_violation, perm_revoked}`、`peer.state` 未 ready 却被拒 | 身份/权限校验失败，请检查设备绑定与授权 |
| `network_unreachable` | TCP `ECONNREFUSED/ENETUNREACH/EHOSTUNREACH`，或 12s 握手超时且从未收到任何字节 | 网络不可达：确认同一网络、电脑已启动 |
| `port_blocked` | TCP 超时（非 refused）但 mDNS/beacon 能发现；或控制面正常但 `screen.start_result.ok=true` 后 >3s 无任何 UDP 数据报 | 端口可能被防火墙拦截：放行 TCP 47651/47653、UDP 47655 |
| `virtual_nic_anomaly` | 出口接口 `virtual=true` 且（丢包 >10% 或 3s 无 UDP）；或存在多出口且路由指向虚拟网卡但媒体不通 | 虚拟网卡/异地组网异常：检查 Tailscale/ZeroTier/EasyTier/WireGuard 状态与 MTU |
| `media_negotiation_failed` | `transport` proto/version 不匹配；`screen.start_result.reason ∈ {window_failed, turn_config, udp_bind_failed}`；有 RTP 但 5s 内无关键帧；`transport` 校验失败 | 媒体协商失败：更新两端版本、检查编码器与端口占用 |
| `degraded` | 有媒体但命中 §5.2 异常阈值 | 网络质量差：已自动降档，可稍后恢复 |
| `healthy` | 以上均不命中且已出帧 | 网络正常 |

实现位置：`windows/src/main/diagnostics.ts` 导出 `classifyNetwork(ctx): Diagnosis`（纯函数）；`CastManager` 在 `screen.start_result`、首帧、每 5s 统计时调用，结果写入 `quality.diagCode` 并通过 `screen.stats` 可选字段下发给手机；Android `session/NetDiagnosis.kt` 用同一枚举做本地判定（TCP/UDP/transport 校验失败），合并展示。

---

## 6. 功能三：诊断包

### 6.1 ZIP 目录结构（三端一致）

```
fengli-diag-<windows|android>-<yyyyMMdd-HHmmss>.zip
└─ fengli-diag/
   ├─ manifest.json          # schemaVersion、平台、版本、生成时间、脱敏档位、文件清单+sha256+大小
   ├─ README.txt             # 如何阅读、脱敏说明、不含哪些内容
   ├─ summary.txt            # 人类可读摘要（可复制）
   ├─ system.json            # 版本、OS、CPU/内存、屏幕、时区、locale
   ├─ network.json           # 接口列表（IP 掩码）、出口网卡、路由、虚拟网段、netType
   ├─ pairing.json           # 码列表（无码值）、授权、最近 50 条访问记录（IP 掩码）
   ├─ sessions.json          # 会话列表：castId、方向、起止、断开原因码、重连次数
   ├─ quality.json           # 质量样本（≤300 点）+ 聚合（均值/p95/峰值）+ 诊断结论
   ├─ config.json            # 设置摘要（TURN 凭证已剔除、路径已脱敏）
   ├─ logs/app.log           # 轮转后的当前 + 历史（tail）
   ├─ logs/cast-stats.log    # 同上
   ├─ logs/cast-log.txt      # Android 专用（Windows 平台可缺省）
   ├─ crash/crash-index.json # 崩溃条目（时间、类型、大小、hash）；默认不含 .dmp
   └─ checksums.sha256       # 全部文件校验和
```

约束：单包 ≤20 MB；单个日志 tail ≤4 MB；`manifest.files[]` 与实际文件一一对应；生成后立刻回读校验（大小 + sha256），失败则删除临时目录并报错，**不产出半成品**。

### 6.2 每个文件的内容来源

| 文件 | 来源（代码位置） |
| --- | --- |
| `system.json` | `app.getVersion()`、`process.platform/arch`、`os.release()/cpus()/totalmem()`、`screen.getPrimaryDisplay()`、系统时区；Android：`Build.*`、`Runtime`、`DisplayMetrics` |
| `network.json` | `netInfo` 接口表 + `resolveRoute` + `lanAddresses()`（`controller.ts:34`）；Android `ConnectivityManager/LinkProperties` |
| `pairing.json` | `access-control.json` 的 `codes/grants/records`（经 `redact()`）+ `devices.json` 设备清单（`deviceId`、名称脱敏、平台、`pubKeyFingerprint`、`pairedAt/lastSeenAt`、当前权限）；Android `AccessStore` + `trusted` |
| `sessions.json` | `Controller` 会话表（新增内存结构：deviceId、connectAt、disconnectReason、reconnects）+ `CastManager.active/历史` |
| `quality.json` | 质量环形缓冲 + 聚合 + `classifyNetwork()` 结果 |
| `config.json` | `store.settings` 白名单字段（`deviceName`、`castFps/Width/Codec/BitrateMode/BitrateKbps`、`receiveDir` 脱敏、`autoAccept*`、`classIslandEnabled`、`diagUploadUrl` 仅域名）；**排除** `turnCredential/turnUsername` |
| `logs/app.log` | 新增 `logSink`（§6.5） |
| `logs/cast-stats.log` | `cast.ts:40-60` 输出（按行做 IP/token 兜底脱敏） |
| `logs/cast-log.txt` | Android `Diag`（轮转后 tail） |
| `crash/crash-index.json` | Windows：`app.getPath('crashDumps')` 目录列表（文件名、大小、mtime、sha256 前 8）；Android：`Thread.setDefaultUncaughtExceptionHandler` 记录的摘要（不含堆栈中的路径） |

### 6.3 脱敏规则（强制，逐项对应需求）

| 对象 | 处理 | 示例 |
| --- | --- | --- |
| 完整连接码 | **从不写入任何文件**；记录只有 `codeId`/`codeHash`/`codeHint="••••••"` | `"codeHint":"••••••"` |
| 二维码内容 | 从不持久化；诊断只输出 `"qr": "not_collected"` | |
| 私钥 | 从不读取 `identity.json`；`config.json` 不含密钥字段 | |
| 公钥原始值 | 替换为指纹：`sha256(SPKI)` 全量 hex（保留可比对性，不含原文） | `"pubKeyFingerprint":"ab12…"` |
| 会话密钥 / 文件密钥 | 不采集；仅长度占位 | `"sessionKey":"<redacted:32B>"` |
| `transport.token` / LocalBridge token / CSRF nonce | 仅长度或 `sha256` 前 8 | `"token":"<redacted:8B>"` |
| 密码 / TURN 凭证 / 验证码 / class token | 键名匹配 `credential|password|secret|token|nonce|code` → `<redacted>`；TURN 账号只保留"是否配置" | `"turn":"enabled"` |
| 文件路径 | 只保留 `<dir>/<file>.<ext>` 与大小，去掉用户名/盘符/中间目录；接收目录 → `"receiveDir":"<redacted:path>"` | `"<dir>/课件.<ext> 12.3MB"` |
| 剪贴板 | 不采集、不导出（当前无该功能） | `"clipboard":"not_collected"` |
| 用户文件内容 | 从不读取；文件传输只记录数量/总大小/扩展名 | |
| IP 地址 | **默认掩码**：IPv4 → `a.b.*.*`；IPv6 → 前 48 位 + `::/48`；IPv4 网段 → `a.b.0.0/16`；mDNS 主机名保留（不含 IP） | `"192.168.*.*"` |
| 设备名 | 保留前 1 字 + `*`（"小*的手机"）；可在设置中关闭 | |
| 崩溃转储 | 默认**不含 `.dmp`**（可能含堆内存敏感数据），仅索引；用户可在确认风险后勾选"包含崩溃转储"（仍做哈希与大小限制） | |

实现：`windows/src/main/redact.ts` 提供 `redactObject`（结构化、按 key 白名单）与 `scrubText`（正则兜底：`fengli://pair?...c=\d{6}`、`[0-9a-f]{16}` token、`Bearer\s+\S+`、`-----BEGIN [A-Z ]*PRIVATE KEY-----`、`MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcD` 前缀）。日志落盘前先 `scrubText`；诊断再对结构化数据做 `redactObject`。Android 对应 `util/Redact.kt`。

### 6.4 保存 / 分享 / 复制摘要 / 可选上传

| 动作 | Windows | Android |
| --- | --- | --- |
| 本地保存 | `dialog.showSaveDialog` 默认 `下载/枫连诊断`，写 ZIP（原子：`.tmp` → rename） | SAF `ACTION_CREATE_DOCUMENT`（`application/zip`）；默认 `Download/枫连诊断` |
| 分享 | 生成后"在文件夹中显示"（`shell.showItemInFolder`）；Windows 无通用分享 API，注明"可拖入聊天窗口" | `FileProvider` + `ACTION_SEND`（`application/zip`）+ `FLAG_GRANT_READ_URI_PERMISSION`；`res/xml/file_paths.xml` 只暴露 `diag/` 目录 |
| 复制摘要 | 写系统剪贴板（仅 `summary.txt` 文本，≤8 KB） | `ClipboardManager`，同样只复制摘要 |
| 可选上传 | `diagUploadUrl` 为空 → 按钮隐藏；非空 → 确认框列出将上传的文件、大小、脱敏档位；`POST` multipart，**仅 https**、证书校验不可关闭、15s 超时、≤25 MB、失败可重试 | 同上，`HttpsURLConnection`/OkHttp，明文 http 直接拒绝保存配置 |

摘要内容（不含敏感信息）：版本、平台、会话数、最近一次失败原因、质量聚合（丢包/延迟/重连）、诊断结论、`auditId` 列表前 5 条、生成时间。

### 6.5 日志轮转与大小上限

Windows 新增 `windows/src/main/logSink.ts`：

- `logs/app.log`：8 MB × 5（`.1`…`.5`），所有 `Controller.emitLog` 同时写文件；
- `logs/cast-stats.log`：8 MB × 5（沿用现有格式，改为经 `logSink` 写）；
- `logs/cast-sdp.log`：4 MB × 2；导出时对 SDP 做 IP 掩码；
- 轮转策略：写入前检查 `size+len>max` → 依次 rename `.n→.n+1`、删除最旧；追加用 `a` 模式 + `fs.statSync` 缓存；
- 进程启动时打印日志目录与当前大小。

Android `Diag`：

- `cast-log.txt`：2 MB × 3；写入前 `length()` 判断；
- 新增 `logs/diag-export.log` 记录导出行为（不含内容）；
- 崩溃：`FengliApp` 注册 `UncaughtExceptionHandler`，写 `crash-summary.txt`（时间/异常类型/线程，不写消息原文以免含路径），最多 5 条。

---

## 7. UI 状态映射

### 7.1 六种状态的定义与优先级

`state` 由码状态 + 最近一次尝试结果合成（优先级从上到下，命中即止）：

| UI 状态 | 派生条件 | 颜色 |
| --- | --- | --- |
| 待使用 | `code.state='pending' \|\| 'claiming'` 且未过期 | 绿/蓝 |
| 已使用 | `code.state='used'` | 灰 |
| 已过期 | `code.state='expired'` | 橙 |
| 已作废 | `code.state='revoked'` | 红 |
| 绑定不匹配 | 最近记录 `result='binding_mismatch'` 且码仍 `pending` | 橙红 |
| 连接失败 | 最近记录 `result ∈ {bad_code,locked,denied,busy,rate_limited,signature,identity,proto,network}` | 红 |

### 7.2 Windows（权威端）

- `PairCard`（`App.tsx:229`）改造：
  - 顶部有效期分段控件 5/10/20/今日，默认取 `settings.codeDefaultTtl`；
  - "高级设置"折叠区：绑定（指纹/名称/平台/网络类型/网段）+ 权限预设与自定义勾选；
  - 主码仍保留二维码 + 6 位数字（仅 `pending` 显示；`used/expired/revoked` 显示状态卡 + "生成新码"）；
  - 底部"连接码记录"列表（最近 20 条）：状态徽标 + 设备名/平台/网段 + 耗时 + 结果；行内操作"作废 / 复制摘要 / 查看详情"。
- `DevicesCard`（`App.tsx:340`）每台设备增加权限摘要 + "修改权限" + "撤销临时授权（□同时断开）"。
- 新增质量面板：投屏时 `CastBanner` 下方"连接质量"卡（实时数值 + 4 条 sparkline + 状态徽标 + "网络诊断"按钮）；会话结束保留只读摘要。
- 设置页新增"诊断与日志"：日志大小/清理、导出诊断包、复制摘要、可选上传配置、访问记录导出/恢复。

### 7.3 Android（请求端 + 部分被控场景）

- `ConnectScreen`：新增"连接记录"分组（`AccessStore.attempts` 最近 20 条），六态徽标 + `reason` 对应的中文解释；权限受限时顶部横幅「本次连接仅允许投屏：文件与远控已禁用」。
- `CastScreen`：
  - 质量面板（可折叠）：延迟（控制面/媒体面分列）、抖动、丢包、带宽（接收/发送/目标，**可用带宽显示不可用**）、帧率、码率、分辨率、编码/解码/渲染耗时、UDP 重传/分片、连接耗时、重连次数、断开原因、网络类型（手机/电脑两侧）；
  - 每个指标右侧统一"不可用"灰色标签（带原因 tooltip）；
  - 异常横幅 + "网络诊断"卡片（按 §5.5 分类给出建议）；
  - ABR 降档徽标 + "恢复"按钮；手动模式显示"手动"。
- `MeScreen`：新增"本机安全"（允许电脑远控/文件/投屏的开关）、"诊断与日志"（导出/分享/复制摘要/上传/日志大小）。

### 7.4 ClassIsland 插件

`FengliCodeComponent` 渲染规则（**不出现进度条**，保持现状）：

| 状态 | 文案 |
| --- | --- |
| 待使用 | `连接码 482 916 · 剩余3分钟` / `连接码 482 916 · 今日有效`（`today` 模式不逐分钟倒数） |
| 已使用 | `连接码 已使用（小*的手机）`，tooltip：点击生成新码 |
| 已过期 | `连接码 已过期 · 点击刷新` |
| 已作废 | `连接码 已作废 · 点击刷新` |
| 绑定不匹配 | `连接码 绑定不匹配 · 点击查看`（tooltip 给出约束名，不含敏感值） |
| 连接失败 | `上次连接失败 · 点击刷新`（tooltip 给 reason 中文） |
| 未启用/未运行/授权失败 | 沿用现有文案 |

`FengliStatusComponent`：状态点颜色沿用；新增"权限受限"tooltip（`permSummary` 不含 `file.transfer` 时提示）。插件**只读**，不提供作废/改权限入口。

`LocalBridgeClient.FromStatus` 需容错：字段缺失时退化为旧逻辑（`codeState` 缺失 → 用 `pairingCode` 是否为空推断 pending/none）。

---

## 8. 安全与 SessionGuard 接入

### 8.1 远程序列（现有 authorize 扩展能力维度）

`Peer` 增加：

```ts
caps: string[]
perm: Set<Capability>
permRequested: Set<Capability>
grantId?: string
codeId?: string
net?: { type: NetKind; iface: string | null; subnet: string | null }
```

`authorize()` 在既有"任务归属"判定**之后**追加能力判定（顺序不可颠倒，先归属后能力，避免把越权探测当成权限不足）：

```ts
if (!this.capabilityAllows(peer, msg)) {
  this.alarm(peer, command, kind, taskId, owner ?? '', 'perm_denied', false) // 不计数、不踢
  return { ok: false, reason: 'perm_denied' }
}
```

`capabilityAllows` 映射：

| 指令 | 能力 |
| --- | --- |
| `screen.start/stop/state`、`rtc.*` | `screen.cast` |
| `input.event`、`annotate.*` | `remote.input` |
| `file.*` | `file.transfer` |
| `sender.stats` | `screen.cast`（加入 `BROADCAST_COMMANDS` 亦可，但建议按能力） |
| `ping/pong/session.ready/device.update` | `status.view` |
| 其他 | 不放行（落到 `unknown_command`） |

- `perm_denied` 的告警 `countable=false`：旧客户端可能因 UI 未同步而重试，不应被踢；但会写日志（含 `auditId`）。
- 授权变更：`revokeGrant` → 更新 `peer.perm` → 发 `perm.update` → 若 `disconnect` 则 `kick(reason='perm_revoked', code='perm_revoked')`。
- **不能绕过**：不得通过"先 bind 再补权限"、也不得因为 `peer.trusted=true` 跳过能力检查；`trusted` 只影响是否需要连接码。

### 8.2 本地特权操作（新增 authorizeLocal）

新增：

```ts
type LocalAction =
  | 'code.create' | 'code.revoke' | 'code.list' | 'record.list'
  | 'grant.update' | 'grant.revoke'
  | 'diag.export' | 'diag.upload' | 'log.clear' | 'quality.read'

authorizeLocal(action: LocalAction, ctx: {
  webContentsId: number
  frameUrl: string
  isMainWindow: boolean
  devToolsOpened: boolean
  managed: boolean          // classService 已绑定
  operatorCap: Set<Capability> // 集控模式下由服务器下发；个人模式为全权
}): AuthVerdict
```

规则（fail-closed）：

1. 必须来自**主窗口顶层 frame**（`event.senderFrame === mainWindow.webContents.mainFrame`）；投影窗口/采集窗口/子 frame 一律拒绝（防止被测画面内的恶意页面调用 IPC）；
2. 若 DevTools 打开，`diag.export/diag.upload/code.revoke` 降级为需二次确认（返回 `{ok:false,reason:'confirm_required'}`，由 UI 弹确认后再带 `confirmToken` 调用）；
3. `managed=true`（集控）时：`grant.update/grant.revoke/code.create` 需要 `operatorCap` 含对应能力（默认集控只给 `quality.read/diag.export`）；
4. 所有调用写审计记录（`auditId`、动作、结果），不写敏感参数。

接入点：`controller.wireIpc` 中新增的 `ipcMain.handle('access:*'|'diag:*'|'quality:*')` 全部先调用 `authorizeLocal`，失败直接返回 `{ok:false}`，**不进入业务**。

### 8.3 不变式自检（实现时必须加单测）

- 任意 `peer.perm` 为空集的 ready 会话：`screen.start`、`file.offer`、`input.event` 均被拒；
- `perm` 只含 `status.view`：投屏/文件/输入全拒，但 `ping/pong` 正常；
- `perm` 含 `screen.cast` 不含 `remote.input`：`input.event` 被拒（不能靠"投屏中"绕过）；
- 撤销授权后旧 `castId` 的 `screen.stop` 仍允许（避免会话无法收尾），但 `screen.start` 新会话被拒——**特殊白名单**：`screen.stop` 在 `perm_denied` 时仍放行（仅限 owner 一致），防止"拒绝后无法停止"死锁；
- 旧客户端（无 caps）配对后默认全权，行为与 v0.2.1 完全一致。

---

## 9. 兼容与版本协商汇总

| 维度 | 策略 |
| --- | --- |
| 控制协议 | `proto=1` 不变；能力用 `caps` 数组协商；新字段只增不改 |
| 加密 | 算法/参数/AAD/seq 规则零改动；新消息同样走 `sealJson` |
| 媒体面 | RTP 头、token、`transport.version=1`、NACK/缓冲/ABR 参数零改动 |
| 旧 Windows + 新 Android | 新 Android 发送 `caps/client/net`（被忽略）；缺少 `session.perm` → 全权；质量面板部分指标「不可用」；诊断包只在 Android 生成 |
| 新 Windows + 旧 Android | 新 Windows 对无 `caps` 的对端按旧语义全权；`sender.stats` 不会到达（旧端不发）→ 编码耗时「不可用」；`screen.stats` 新字段被忽略 |
| 旧 ClassIsland 插件 + 新 LocalBridge | 新字段被忽略，显示逻辑不变；`pairingCode` 在码失效时返回 `null` → 显示「未运行」可能不准确，因此**插件随 Windows 同版本发布**，并在 `manifest.yml` 升版本 |
| 旧数据库 | `access-control.json` 不存在即新建；`devices.json` 只读兼容；Android `trusted` 缺失字段补默认 |
| 回滚 | 删除/忽略 `access-control.json` 即可回到旧行为（旧代码不读该文件）；Android 回滚会丢弃新字段，但旧字段完好 |

---

## 10. 兼容缺口与需额外改动（不绕过安全校验）

### 10.1 架构缺口（必须显式处理）

1. **无剪贴板/CLI 功能**：能力 ID 保留但 `permEffective` 不含；UI 标注未实现；不新增假消息类型。若未来实现，必须新增 `clipboard.*`/`cli.*` 处理器 + 走同一 `SessionGuard`，并要求**重新授权**（旧码不自动生效）。
2. **无 SQLite**：用 JSON + 内存索引替代；不引入原生依赖（避免 `npm ci`/NDK 复杂度）。代价是无事务，用"原子写 + `.bak` + 损坏重建"保证可用性。
3. **连接码"今天内"跨重启**：需要持久化码值才能重新展示二维码。方案：Windows 用 `safeStorage` 加密后存 `codeCipher`（仅本机可解）；`safeStorage.isEncryptionAvailable()===false` 时**不持久化**，并 UI 提示"重启后连接码失效"。Android 从不存码值（它只输入码）。
4. **本机双实例**：现有单实例锁 + 固定端口。新增仅开发构建可用的 `FENGLI_DEV_MULTI=1` + `--port-offset=N`（所有端口 +N，LocalBridge 自动顺延）；打包版忽略该环境变量（`app.isPackaged` 判断），避免用户误开第二实例造成端口/注册表冲突。
5. **Windows 无应用日志文件**：新增 `logSink`；不改 `emitLog` 调用点签名。
6. **`cast-sdp.log` 含 IP**：导出时按 §6.3 掩码；本地保留（不影响）。
7. **无结构化断开原因**：新增 `DisconnectReason` 枚举与映射表，旧字符串保留为 `message`；不改 `screen.stop.reason` 的传输格式（仍是字符串）。
8. **旧 `PairingCodeManager.validate` 过期即轮换**：改为"标记过期 + 必要时补码"，会影响 `LocalBridge` 刷新语义（`refreshCode()` 仍生成新码），需同步更新 `controller.ts:225-228` 的 `rotated` 监听。
9. **Android 无 FileProvider**：新增 `res/xml/file_paths.xml` + Manifest `provider`，仅暴露 `diag/`。
10. **ClassIsland 组件尺寸/刷新**：`FengliCodeComponent` 文案变长（"今日有效"/"绑定不匹配"），需在 `manifest.yml` 的组件尺寸建议内验证不换行；保持 `TextWrapping.NoWrap` 并省略设备名。

### 10.2 安全红线（实现时禁止）

- 不得为了"兼容旧客户端"而跳过绑定/权限/单次使用校验；
- 不得把连接码、token、私钥写入任何日志、记录、诊断包；
- 不得让 Android 的 UI 状态决定是否放行（Windows 端必须再判一次）；
- 不得复用 `transport.token` 或媒体面传递权限信息；
- 不得关闭 TLS 校验或默认启用上传。

### 10.3 双实例测试方案（不改变发布行为）

```
set FENGLI_DEV_MULTI=1
start "" "枫连.exe" --user-data-dir=%TEMP%\fengli-a --port-offset=0
start "" "枫连.exe" --user-data-dir=%TEMP%\fengli-b --port-offset=1000
```

- `--port-offset` 同时作用于 control/beacon/data/castUdp/localBridge（并做 `<=65535` 校验）；
- 仅 `!app.isPackaged || process.env.FENGLI_DEV_MULTI==='1'` 生效；
- 测试机需允许 127.0.0.1 上两组端口；手机分别连 A/B 验证"两台电脑"场景。

---

## 11. 文件级实施清单

### 11.1 Windows / ClassIsland

依赖顺序：**P0 类型 → P1 存取与校验 → P2 协议挂接 → P3 质量 → P4 诊断 → P5 插件 → P6 文档**。

| # | 文件 | 类型 | 改动内容 | 依赖 |
| --- | --- | --- | --- | --- |
| 1 | `windows/src/shared/accessTypes.ts` | 新增 | `Capability`、`PairingCode`、`BindingRule`、`AccessRecord`、`CodeState`、`IMPLEMENTED/RESERVED` | — |
| 2 | `windows/src/shared/types.ts` | 修改 | `AppState` 增 `pairingCodes: CodeView[]`、`accessRecords`、`quality?`；`Settings` 增 `codeDefaultTtl`、`diagUploadUrl`、`diagIncludeFullIp`(默认 false)、`logMaxMb`；`CastNetStats` 增可选字段；`RendererApi` 增 `codeCreate/codeRevoke/recordsList/grantUpdate/grantRevoke/diagExport/diagCopySummary/diagUpload/qualityGet/qualityRestore` | 1 |
| 3 | `windows/src/main/accessStore.ts` | 新增 | 加载/保存/迁移/备份/清理；Map 索引；`installSalt`；`codeCipher`（safeStorage） | 1,2 |
| 4 | `windows/src/main/binding.ts` | 新增 | `evaluateBinding(rule, ctx)` 纯函数，按强度顺序返回首个失败 | 1 |
| 5 | `windows/src/main/permissions.ts` | 新增 | 能力展开/校验/预设、`requiredCapability(msg)`、`expandPreset()` | 1 |
| 6 | `windows/src/main/pairing.ts` | 修改 | 多码注册表；`create/validateAndClaim/consume/release/revoke/list/current/rotate`；`codeHash` 常量时间比较；过期不轮换；事件 `codes-changed` | 3,4,5 |
| 7 | `windows/src/main/controlServer.ts` | 修改 | `Peer` 增 `caps/perm/grantId/codeId/net`；`onHello` 读 `caps/net`、按 grant 装载权限、撤销则 `reject`；`onPairRequest` 用 `validateAndClaim`、`detail`、`consume`、写 `AccessRecord`、打点耗时；`hello.ok/pair.result` 下发 `session/hostCaps` | 6 |
| 8 | `windows/src/main/sessionGuard.ts` | 修改 | `capabilityAllows` + `authorize` 扩展；`authorizeLocal`；`security-alert` 增 `capability/reason`；`screen.stop` 例外白名单 | 1,7 |
| 9 | `windows/src/main/controller.ts` | 修改 | IPC 新增 `access:*`/`diag:*`/`quality:*` 并全部先 `authorizeLocal`；会话表（连接/断开/重连计数）；`buildState` 输出码与记录；`emitLog` 接 `logSink`；`rotated` 监听适配 | 3,7,8 |
| 10 | `windows/src/main/netInfo.ts` | 新增 | 接口分类、`resolveRoute`、`peerSubnet`（纯逻辑） | — |
| 11 | `windows/src/main/quality.ts` | 新增 | `Metric`/`QualitySample`、环形缓冲、聚合、异常判定、历史摘要落盘 | 10 |
| 12 | `windows/src/main/diagnostics.ts` | 新增 | `classifyNetwork`、收集器、`buildDiagnostics`、上传、摘要生成 | 3,10,11 |
| 13 | `windows/src/main/zip.ts` | 新增 | 依赖 `node:zlib` 的最小 ZIP 写入（store/deflate + CRC32 + 中央目录），无新依赖 | — |
| 14 | `windows/src/main/redact.ts` | 新增 | `redactObject`/`scrubText`/IP 掩码/路径与设备名脱敏 | — |
| 15 | `windows/src/main/logSink.ts` | 新增 | 轮转写盘（8MB×5 / 4MB×2），写前 `scrubText` | 14 |
| 16 | `windows/src/main/cast.ts` | 修改 | `handleStats` 增 `decodeMs/renderMs/connectMs/reconnects/fragRecv/netType/subnet/diagCode`；首帧回填 `firstFrameMs`；`cast.abr_restore` 发送；`logPerf` 走 `logSink` | 11,12,15 |
| 17 | `windows/src/main/localBridge.ts` | 修改 | `statusJson` 追加 §3.10 字段；`bridgeVersion=2`；可选 `/v1/access/records` | 6,9 |
| 18 | `windows/src/renderer/src/App.tsx` | 修改 | `PairCard` 有效期/绑定/权限/记录列表；`DevicesCard` 权限与撤销；设置页诊断区；新增 IPC 调用 | 2,9 |
| 19 | `windows/src/renderer/src/QualityPanel.tsx` | 新增 | 实时指标 + sparkline + 不可用语义 + 诊断卡 + 恢复按钮 | 2,11 |
| 20 | `windows/src/renderer/src/projection.tsx` | 修改 | 渲染耗时采样（`drawArrays` 前后），随 `castStats` 上报 | — |
| 21 | `windows/src/renderer/src/styles.css` | 修改 | 状态徽标、指标卡、sparkline、诊断列表样式 | 18,19 |
| 22 | `windows/src/preload/index.ts` | 修改 | 新增 IPC 桥接与订阅（`quality:*`、`access:*`、`diag:*`） | 2,9 |
| 23 | `windows/src/main/__tests__/access.test.ts` | 新增 | 有效期/单次/并发 claim/绑定/撤销/迁移/清理 | 3-7 |
| 24 | `windows/src/main/__tests__/quality.test.ts` | 新增 | `Metric` 语义、聚合、异常阈值、诊断判定树、netInfo | 10-12 |
| 25 | `windows/src/main/__tests__/diag.test.ts` | 新增 | ZIP 结构与 CRC/回读、脱敏断言（无 6 位码/密钥/token/路径）、大小上限、manifest 校验 | 12-15 |
| 26 | `windows/package.json` | 修改 | `test` 脚本加入新测试文件；版本 0.3.0 | — |
| 27 | `classisland-plugin/LocalBridgeClient.cs` | 修改 | `BridgeSnapshot` 扩展 + 容错解析 + `CodeState` 枚举 | — |
| 28 | `classisland-plugin/BridgeVisuals.cs` | 修改 | 六态 label/brush | 27 |
| 29 | `classisland-plugin/FengliCodeComponent.cs` | 修改 | 按状态渲染（无进度条）、tooltip 原因 | 27,28 |
| 30 | `classisland-plugin/FengliStatusComponent.cs` | 修改 | 权限受限 tooltip | 27 |
| 31 | `classisland-plugin/manifest.yml` + `.csproj` | 修改 | 版本 0.1.2.0（仍 net8.0） | 27-30 |

### 11.2 Android

| # | 文件 | 类型 | 改动内容 | 依赖 |
| --- | --- | --- | --- | --- |
| 1 | `net/PairingModels.kt` | 新增 | `CodeState`/`PairFailReason`/`Capability`/`ConnectionAttempt`/`PermSet` | — |
| 2 | `data/AccessStore.kt` | 新增 | `access-records.json` 读写、`schemaVersion`、备份、清理、attempts | 1 |
| 3 | `data/Prefs.kt` | 修改 | `schemaVersion` + 迁移；`trusted` 增 `perm/grantId/grantedAt`；`listTrusted` 兼容旧 JSON；新增 `peerGrants` 读写 | 1,2 |
| 4 | `net/ControlClient.kt` | 修改 | `hello` 发 `caps/client/net`；解析 `hostCaps/session/perm`；`pair.result.detail`；`perm.update` 回调；连接耗时打点；`reason` 映射 | 1,3 |
| 5 | `session/Models.kt` | 修改 | `ConnectionUi` 增 `permissions/attempts`；`CastUi` 增质量字段与 `Metric` 语义；`QualityUi` | 1 |
| 6 | `session/AppSession.kt` | 修改 | 权限状态流与 `can(cap)`；`handleInputEvent`/`handleFileOffer`/`screen.start` 二次校验；`sender.stats` 上报；`restoreQuality()`；重连计数；断开原因枚举；写 `AccessStore` | 4,5 |
| 7 | `cast/CastSender.kt` | 修改 | `SenderStats` 增 `encodeMs/fragSent/framesSent`；`restoreToPeak` 执行；失败原因结构化 | — |
| 8 | `cast/AbrController.kt` | 修改 | `restoreToPeak(nowMs)`；恢复后 3s 静默 | — |
| 9 | `cast/UdpCastTransport.kt` | 修改 | 累加 `fragSent/framesSent` 并进 `NetSnapshot` | — |
| 10 | `session/NetDiagnosis.kt` | 新增 | §5.5 判定（Android 侧输入） | 1 |
| 11 | `util/Redact.kt` | 新增 | 路径/设备名/IP/密钥/token 脱敏 | — |
| 12 | `Diag.kt` | 修改 | 轮转 2MB×3；`crash-summary`；`scrub`；导出时读取 | 11 |
| 13 | `diag/DiagnosticsExporter.kt` | 新增 | 组装 JSON + `ZipOutputStream` + manifest/checksums + 回读校验 | 2,10,11,12 |
| 14 | `ui/ConnectScreen.kt` | 修改 | 连接记录六态 + 权限受限横幅 | 5,6 |
| 15 | `ui/CastScreen.kt` | 修改 | 质量面板（不可用语义）+ sparkline + 诊断卡 + ABR 恢复 | 5,6,10 |
| 16 | `ui/MeScreen.kt` | 修改 | 本机安全开关 + 诊断与日志入口 | 6,13 |
| 17 | `ui/AppRoot.kt` | 修改 | 状态 pill 权限提示；诊断入口（如放在"我的"则仅此一项） | 6 |
| 18 | `MainActivity.kt` | 修改 | SAF 创建/分享 Intent、`FileProvider` 授权 | 13 |
| 19 | `AndroidManifest.xml` | 修改 | `provider`（`androidx.core.content.FileProvider`，`exported=false`，`grantUriPermissions=true`） | 18 |
| 20 | `res/xml/file_paths.xml` | 新增 | 仅 `files-path name="diag" path="diag/"` | 19 |
| 21 | `app/build.gradle.kts` | 修改 | `versionCode=6`、`versionName=0.3.0` | — |
| 22 | `app/src/test/.../PairingModelsTest.kt` | 新增 | 权限展开/预设/非法规避/失败原因映射 | 1 |
| 23 | `app/src/test/.../AccessStoreTest.kt` | 新增 | 迁移/清理/损坏恢复/旧 JSON 兼容 | 2,3 |
| 24 | `app/src/test/.../QualityTest.kt` | 新增 | 不可用语义、聚合、诊断判定 | 5,10 |
| 25 | `app/src/test/.../RedactTest.kt` | 新增 | 脱敏断言 | 11 |

### 11.3 文档（实现阶段同步）

| 文档 | 改动 |
| --- | --- |
| `docs/protocol.md` | 新增 §9「访问控制与能力协商」、§10「质量统计扩展」、§11「诊断包」；更新 §2 连接码（有效期/单次/绑定/权限）、§4 消息表（`perm.update`/`sender.stats`/`cast.abr_restore`/扩展字段）、§7 LocalBridge 字段 |
| `docs/streaming.md` | 新增「质量指标与采集点」表、ABR 手动恢复、诊断判定；§9 日志体系更新轮转与脱敏 |
| `docs/test-checklist.md` | 第 12 节新增三项功能用例（见 §12） |
| `docs/access-control.md` | 新增：码生命周期、绑定强度、权限矩阵、审计字段、迁移 |
| `docs/diagnostics.md` | 新增：ZIP 结构、脱敏清单、上传策略 |
| `README.md` | 特性、版本 0.3.0、隐私说明链接 |
| `docs/packaging.md` | 版本号同步；NSIS 产物名 |
| `CHANGELOG`（README 内或新文件） | v0.3.0 条目 |

---

## 12. 测试矩阵

> 自动化命令沿用现有门禁：`cd windows && npm run typecheck && npm test && npm run test:renderer`（无头用 `xvfb-run`）、`cd android && ./gradlew testDebugUnitTest compileDebugKotlin`。新增用例必须能在**无真机**环境跑纯逻辑部分。

| ID | 场景 | 层级 | 方法 | 通过标准 |
| --- | --- | --- | --- | --- |
| T-C01 | 5/10/20/今日 有效期 | 单元 | `access.test.ts` 注入 `now` | `expiresAt` 精确；`today` 为本地 23:59:59.999 |
| T-C02 | 跨午夜/时区变化 | 单元 | 构造 `today` 码后改 TZ/跨日 | 码按绝对时间过期，不复活 |
| T-C03 | 单次使用 | 单元 | 连续两次 `validateAndClaim/consume` | 第二次 `used`；会话对象不受影响 |
| T-C04 | 并发同一码（两台手机） | 单元 + 集成 | 同时触发 `onPairRequest`（Promise.all） | 仅一个 `claim` 成功，另一个 `busy` |
| T-C05 | 绑定：指纹 | 单元/集成 | 构造 `BindingRule.fingerprint` 不匹配 | `binding_mismatch` + `detail.constraint=fingerprint`；码仍 pending |
| T-C06 | 绑定：名称/平台/网段/网络类型 | 单元 | 参数化 4 组 | 各自 reason 与文案正确；弱约束文案提示"自报" |
| T-C07 | 手动作废 | 单元/集成 | `revokeCode` 后提交 | `revoked`；已建立会话仍可 `screen.stop` |
| T-C08 | 撤销临时授权 + 断开 | 集成 | `revokeGrant(disconnect=true)` | 收到 `session.kick{code:perm_revoked}`；重连被 `reject{reason:revoked}` |
| T-C09 | 撤销但不断开 | 集成 | `disconnect=false` | 会话在，`file.offer`/`screen.start` 被 `perm_denied` |
| T-C10 | 权限拒绝（仅投屏） | 集成 | 受限码配对后发 `file.offer`、`input.event` | 均 `perm_denied`，无文件/无输入副作用 |
| T-C11 | 被控端二次校验（Android） | 集成/真机 | Windows 发 `input.event`，Android 关闭本机授权 | Android 丢弃并 `Diag.warn`，电脑无回执 |
| T-C12 | 旧客户端兼容 | 集成 | 用 v0.2.1 APK 对新 Windows | 配对成功、全权、无崩溃；新字段被忽略 |
| T-C13 | 重连提权防护 | 集成 | 受限码配对 → 断开 → 重连 | 仍为受限权限（来自持久 grant） |
| T-C14 | 记录完整性 | 单元 | 触发全部分支 | 每条记录含 §3.7 全字段，`auditId` 唯一 |
| T-C15 | 码不落日志 | 单元/CI | 生成码 → 导出诊断/读日志 → 正则扫描 | 无 6 位连续数字码、无私钥/token/`fengli://pair` |
| T-C16 | 数据库升级 | 单元 | 构造 v0 文件/损坏 JSON | 生成 `.bak`、损坏重命名、服务可用 |
| T-C17 | 记录清理 | 单元 | 注入 6000 条/100 天前 | 保留 ≤5000 且 ≤90 天；不删授权 |
| T-Q01 | 指标不可用语义 | 单元 | 缺失字段 | 序列化后 `v:null,reason`，UI 文案「不可用」 |
| T-Q02 | 0 与不可用区分 | 单元 | 有效 0 样本 vs 无样本 | 前者显示 0，后者不可用 |
| T-Q03 | 网络类型识别 | 单元 | 注入 Tailscale/ZeroTier/EasyTier/WireGuard/物理接口表 | `kind/virtual/subnet` 正确；未知→unknown |
| T-Q04 | 导出网卡/路由 | 单元 | 同网段/跨网段 | `routed=false/true`，出口地址匹配 |
| T-Q05 | 自动降级 + 手动恢复（Android 14+） | 单元 | `AbrController.restoreToPeak` | 只升码率、`scaleIndex=0`、无 `resolutionChanged` |
| T-Q06 | 自动降级 + 手动恢复（≤13） | 单元 | 同上 | 先码率后分辨率，`resolutionChanged=true` |
| T-Q07 | 弱网指标 | 真机/模拟 | 1/3/5/10% 丢包、50/100/150ms | 面板数值与 `cast-stats.log`/手机统计一致，异常提示触发 |
| T-Q08 | 断网恢复 | 真机 | 断 Wi-Fi 10s 再恢复 | 重连计数+1；质量面板恢复；不断言 0 |
| T-Q09 | 诊断分类 | 单元 | 构造 8 类输入 | 命中正确 `code`，文案固定 |
| T-Q10 | 真实虚拟局域网 | 跨机 | Tailscale/ZeroTier/EasyTier/WireGuard 各 1 次 | 识别类型；投屏可用或给出 `virtual_nic_anomaly` 证据 |
| T-D01 | ZIP 完整性 | 单元 | 生成后回读 | 文件清单一致、sha256 匹配、CRC 正确、可解压 |
| T-D02 | 脱敏 | 单元/CI | 注入含敏感字段的 fixture | 全表 §6.3 规则通过（IP 掩码、路径、指纹替代公钥） |
| T-D03 | 大小上限 | 单元 | 注入 30MB 日志 | 截断 tail，总包 ≤20MB |
| T-D04 | 日志轮转 | 单元 | 连续写入 3×上限 | 文件数/大小符合；最旧被删 |
| T-D05 | 导出/分享/复制（Windows） | 手工 | 三按钮 | 保存成功、Explorer 定位、剪贴板仅摘要 |
| T-D06 | 导出/分享/复制（Android） | 真机 | SAF/SEND/剪贴板 | 可被其他应用打开 ZIP；无权限异常 |
| T-D07 | 可选上传 | 手工 | 未配置 / 配置 https / 配置 http | 隐藏 / 成功带确认 / 拒绝保存 |
| T-I01 | Windows 本机双实例 | 集成 | `FENGLI_DEV_MULTI=1 --port-offset` | 两实例并行；手机可分别配对；互不串话 |
| T-I02 | Android 手机/平板/折叠屏 | 真机 | 三类设备 | 布局不截断；折叠展开后质量面板正常；无重建 VirtualDisplay 崩溃 |
| T-I03 | ClassIsland 插件 | 手工 | 六态 + 无进度条 | 文案/颜色正确；无进度条；点击刷新/启动可用 |
| T-I04 | 跨机网络回归 | 手工 | 同 Wi-Fi、2.4G、热点、异地组网 | 投屏/文件/远控不回归；诊断结论合理 |
| T-I05 | 并发连接 | 集成 | 两手机同时连不同码/同码 | 不同码各自成功；同码仅一成功 |
| T-I06 | 会话中作废/撤销 | 集成 | 投屏中作废码/撤销授权 | 作废不影响当前；撤销按选项断开 |

---

## 13. 验收标准

### 13.1 连接码安全增强

- [ ] AC-C1 可创建 5/10/20/今日 四档码，`today` 在本地 23:59:59 失效；界面与 LocalBridge 的 `expiresAt` 一致。
- [ ] AC-C2 单次码在成功配对后立即变为「已使用」，再次使用返回 `used`；已建立会话的投屏/文件不中断。
- [ ] AC-C3 可配置指纹/名称/平台/网络类型/网段绑定；任一不匹配时 `pair.result.ok=false` 且 `message` 指明约束与期望/实际值；码不被消耗。
- [ ] AC-C4 作废后新连接全部被拒（`revoked`）；"撤销授权并断开"会立即踢出且重连被拒；"不断开"保留会话但能力指令被拒。
- [ ] AC-C5 每条记录包含创建时间、有效期、状态、绑定条件、设备信息、来源 IP、网络类型、结果、失败原因、阶段耗时、`auditId`；任何日志/记录中不存在完整码、密钥、token、二维码。
- [ ] AC-C6 七种权限预设与自定义组合可保存并下发；`clipboard/cli` 明确标注未实现且不生效；被控端对所有能力指令二次校验（关闭 UI 仍拒绝）。
- [ ] AC-C7 旧版 Android 可正常配对与使用（全权），无崩溃、无协议错误；旧 `devices.json` 可平滑加载。
- [ ] AC-C8 Windows、Android、ClassIsland 均正确展示 待使用/已使用/已过期/已作废/绑定不匹配/连接失败；插件无倒计时进度条。

### 13.2 连接质量面板

- [ ] AC-Q1 需求列出的 13 类指标全部有展示位；未测量项显示「不可用」且不可被误读为 0。
- [ ] AC-Q2 正确标识局域网/Tailscale/ZeroTier/EasyTier/WireGuard/出口网卡/路由/虚拟网段；未知时显示「不可用/未知」而非猜测。
- [ ] AC-Q3 实时值 + ≥2 分钟历史趋势 + 异常横幅可用；异常阈值与 ABR 判定同口径。
- [ ] AC-Q4 网络变差时 ABR 自动降档，界面显示降档状态；提供手动恢复入口且 Android 14+ 不重建 VirtualDisplay。
- [ ] AC-Q5 网络诊断可区分 §5.5 的 8 类结论，文案固定且不含敏感信息。

### 13.3 诊断包

- [ ] AC-D1 两端一键导出 ZIP，包含版本、系统、设备、网络、配对、会话、日志、崩溃索引、质量、配置摘要、导出时间。
- [ ] AC-D2 §6.3 全部脱敏项通过自动断言；IP 默认掩码。
- [ ] AC-D3 支持本地保存、分享、复制摘要；上传默认关闭，开启后必须显式确认且仅限 https。
- [ ] AC-D4 日志自动轮转且不超过上限；导出包 ≤20 MB 且 `manifest` 校验通过。

### 13.4 安全、兼容与交付

- [ ] AC-G1 新接口全部经 `SessionGuard.authorize`/`authorizeLocal`；未通过鉴权的调用不产生副作用。
- [ ] AC-G2 ECDSA/ECDH/AES-GCM/公钥固定/媒体面参数无改动；差分审查确认无新增明文通道。
- [ ] AC-G3 `npm run typecheck`、`npm test`、`npm run test:renderer`、`./gradlew testDebugUnitTest compileDebugKotlin` 全部通过。
- [ ] AC-G4 测试矩阵 T-C/T-Q/T-D/T-I 全部执行并归档（真机项附日志与拓扑）。
- [ ] AC-G5 交付协议、迁移、UI、测试、更新日志、隐私说明、验收记录；`docs/*` 与 README 版本号一致。

---

## 14. 交付物清单（实现阶段）

1. 协议：`docs/protocol.md` 新增章节 + 本文 §3.9 字段表；
2. 迁移：`docs/access-control.md`（含 Windows/Android 迁移脚本步骤与回滚）；
3. UI：Windows/Android/插件三端状态映射与截图；
4. 测试：`docs/test-checklist.md` 新增用例 + 执行记录（§11 模板扩展）；
5. 更新日志：README/CHANGELOG 写入 v0.3.0（连接码安全、质量面板、诊断包；不兼容项为空）；
6. 隐私说明：新增 `docs/privacy.md`，逐项对应 §6.3，说明"本地保存/分享/可选上传/不采集内容"；
7. 验收结果：AC 表逐条勾选 + 证据链接（日志/诊断包/测试输出）。

---

## 15. 风险与回滚

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| claim 竞态导致单次码被两台设备用掉 | 安全语义失效 | 同步临界区 + `claiming` 状态 + 单测 T-C04 |
| 权限模型误伤旧客户端 | 旧手机无法投屏/传文件 | 缺失字段默认全权；灰度开关 `accessControlEnabled`（默认 true，可降级为 legacy 行为，仅作回滚用） |
| 沉睡/时区导致"今天内"提前或延后 | 用户体验 | 绝对时间戳 + 文档说明 + UI 显示具体时间 |
| JSON 文件损坏 | 记录丢失 | 原子写 + `.bak` + 损坏重命名 + 不阻塞配对 |
| 诊断包泄露 | 隐私事故 | 白名单收集 + 双重脱敏 + 单测 T-D02 + 默认不含 dmp/剪贴板 |
| 双实例测试开关被滥用 | 本机端口冲突 | 仅 `!app.isPackaged` 生效；打包版忽略 |
| 新增 ZIP/日志代码引入依赖 | 供应链风险 | ZIP 用 `node:zlib` 自实现（无新依赖）；日志仅用 `node:fs` |

回滚路径（按功能独立）：

- 连接码：删除 `access-control.json`、把 `accessControlEnabled=false`，`PairingCodeManager` 回退旧单码逻辑（保留 300s）；
- 质量面板：UI 隐藏入口即可，采集为纯增量，不影响投屏；
- 诊断包：移除导出入口，日志轮转可保留（无害）。

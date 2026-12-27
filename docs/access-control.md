# 连接码安全增强（Windows 被控端 / ClassIsland 只读展示）

> 适用版本：Windows 客户端 v0.3.0，ClassIsland 插件 0.1.2.0。
> 控制协议 `proto` 仍为 `1`，本文新增字段全部为**可选字段**；旧 Android 客户端缺失字段时按本文「安全默认值」处理。
> 实现依据：[three-features-design.md](three-features-design.md) 第 3/7/8/9 章。

---

## 1. 存储与数据模型

Windows 主进程新增 `userData/access-control.json`（与 `settings.json`、`devices.json` 分离，删除该文件即可回滚到 v0.2.1 行为）。

| 字段 | 说明 |
| --- | --- |
| `schemaVersion` | 当前 `1`；缺失/为 0 时迁移并写 `access-control.v1.bak` |
| `installSalt` | 本机随机 32 字节 hex，仅用于连接码 HMAC 匹配，不参与任何网络协议 |
| `codes[]` | 连接码记录：`codeId`、`codeHash`（HMAC 前 16 hex）、`codeHint`（固定 `••••••`）、`codeCipher`（safeStorage 密文，可选）、`ttlMode`、`createdAt/expiresAt`、`state`、`claim`、`binding`、`permRequested/permEffective`、`auditId` |
| `grants[]` | 每设备一条授权：`deviceId`、`perm`、`permRequested`、`source(code/operator/legacy)`、`codeId`、`grantedAt/revokedAt` |
| `records[]` | 连接尝试审计：结果、失败原因、来源 IP、网络类型/网段、指纹、各阶段耗时、`auditId` |
| `meta` | `createdAt`、`lastPruneAt`、`migratedFrom`、`pruneForced` |

设计约束：

1. **不落明文码**：磁盘只有哈希与（可选的）safeStorage 密文；safeStorage 不可用时不写 `codeCipher`，重启后该码无法再展示，但哈希校验仍有效。
2. **不落密钥/token/二维码**：二维码内容由 UI 现场拼装，从不持久化；审计只保留 `codeId`/指纹。
3. **迁移**：读取时补默认值（缺 `ttlMode` → `5m`；缺权限 → 仅 `status.view` 生效），写回前备份；JSON 损坏时重命名为 `access-control.corrupt-<ts>.json` 并以空结构启动，不阻塞配对。
4. **清理**：记录保留 90 天且最多 5000 条；终态连接码保留 30 天；`pending/claiming` 永不自动删除；文件超过 5MB 时继续裁剪最旧记录。

---

## 2. 状态机与并发

```
                 ┌──────────── claim(120s) ────────────┐
                 ▼                                     │
  create ──▶ pending ──校验通过──▶ claiming ──成功──▶ used（终态）
                 │  ▲                    │
                 │  └──release(拒绝/超时)─┘
                 ├── 到期 ──▶ expired（终态）
                 └── 手动作废 ──▶ revoked（终态）
```

- `pending`：可被任意匹配码的设备校验；
- `claiming`：已通过校验，等待电脑端人工确认；同一码同一时刻只允许一个 claim，第二个请求返回 `busy`；
- `used`：在 `consume()` 成功后立即置位，**先置位再下发会话密钥**；`consume` 失败时改发 `pair.result{ok:false,reason:'expired'}`，绝不下发密钥；
- `expired`：`tick()` 每秒只置状态，**不再自动轮换**；UI 显式「生成新码」才会创建新码；
- `revoked`：已建立会话不受影响（除非操作员选择「撤销并断开」）。

校验与 claim 在同一个同步临界区内完成（Node 事件循环内无 `await`），人工确认弹窗在 claim 之后进行；拒绝或 90 秒超时通过 `release()` 回到 `pending`，避免码被"吃掉"。

---

## 3. 有效期

| 档位 | 计算 | 文案 |
| --- | --- | --- |
| `5m` | `createdAt + 5min` | 5 分钟内有效 |
| `10m` | `createdAt + 10min` | 10 分钟内有效 |
| `20m` | `createdAt + 20min` | 20 分钟内有效 |
| `today` | 本地时区当天 `23:59:59.999` | 今日 23:59 前有效 |

- 「今天内」在创建时固化为绝对时间戳，之后不随时区/夏令时变化重算；
- 系统休眠唤醒后由 `tick()` 统一判定为 `expired`，不做补偿；
- Windows 主界面保留倒计时进度条；**ClassIsland 插件只显示状态文本与剩余分钟数，不显示进度条**；
- 默认档位由设置项 `codeDefaultTtl` 决定（默认 `5m`）。

---

## 4. 设备绑定

创建时可勾选任意组合，校验发生在 `pair.request` 验签之后、弹窗之前：

| 约束 | 取值来源 | 强度 | 失败 `failReason` |
| --- | --- | --- | --- |
| `fingerprint` | Windows 对 `hello.pub` 计算 SHA-256 | 强 | `fingerprint_mismatch` |
| `subnet` | Windows 由 `remoteAddress` + 本机接口推导 | 强 | `subnet_mismatch` |
| `netType` | 本机接口分类（lan/tailscale/zerotier/easytier/wireguard/unknown） | 中 | `netType_mismatch` |
| `platform` | 客户端自报 | 弱（防误连） | `platform_mismatch` |
| `name` | 客户端自报 | 弱（防误连） | `name_mismatch` |

- 按强度从高到低判定，第一条不满足即拒绝，`pair.result` 返回 `reason:'binding_mismatch'` 与 `detail{constraint,expected,actual,strength}`；
- 拒绝后连接码保持 `pending`，可被其他符合条件设备使用；
- 同一来源连续 10 次绑定不匹配 → 锁定 5 分钟，返回 `rate_limited`；
- 明文 `message` 会直接展示在手机端（旧客户端只读 `message`），因此文案中不含期望值以外的敏感信息。

---

## 5. 权限模型与二次校验

能力枚举：`status.view`、`screen.cast`、`remote.input`、`file.transfer`（已实现），`clipboard`、`cli`（预留、永不生效）。

- `permRequested` = 创建时勾选；`permEffective = permRequested ∩ IMPLEMENTED_CAPABILITIES`；
- 预设：仅查看状态 / 仅投屏 / 仅远控（含投屏）/ 仅文件 / 仅剪贴板 / 仅 CLI / 完整权限 / 自定义；
- `status.view` 始终包含；`remote.input` 自动补齐 `screen.cast`；
- 配对成功创建 `grant`（`source:'code'`），重连时权限来自 `grant`，**不会"重连即全权"**；
- 旧数据首次重连补建 `source:'legacy'` 的完整授权，保持 v0.2.1 行为；
- 操作员可在设备卡片修改权限（`grant.update`）或撤销授权（`grant.revoke`）。

### SessionGuard 接入点

`windows/src/main/sessionGuard.ts` 由「任务归属」扩展为「任务归属 + 能力」两层，顺序不可颠倒：

1. `session.ready` 后才有 `peer.deviceId`，未握手的指令直接拒绝；
2. 广播指令（`ping/pong/device.update/session.ready/session.kick`）需 `status.view`；
3. `sender.stats` 归入遥测指令，需 `screen.cast`，不绑定任务；
4. 创建类（`screen.start`、`file.offer`）先查 `castId/taskId` 是否被他人占用，再查能力；
5. 强绑定类（`input.event`、`annotate.*`、`file.*`、`rtc.*`、`screen.stop/state`）必须命中任务且归属一致，再查能力；
6. `screen.stop` 为收尾例外：归属正确即可停止，避免"权限被撤后无法停止投屏"；
7. 未知指令仍默认拒绝，但**不计违规**（避免协议版本差异误踢）；能力不足只记录不下发，不累计 strike。

权限变更后向在线设备发送 `perm.update`；授权撤销时：

- `disconnect=true` → `session.kick{reason:'临时授权已撤销', code:'perm_revoked'}` 并断开；
- `disconnect=false` → 仅下发 `perm.update{perm:[]}`，会话保留但后续能力指令全部被拒绝。

### 本地 IPC 鉴权

所有 v0.3 特权 IPC（`access:*`、`quality:restore`、`diag:*`、`log:clear`）先经 `SessionGuard.authorizeLocal(action, ctx)`：

| 检查 | 规则 |
| --- | --- |
| 来源窗口 | 必须是主窗口 **顶层 frame** |
| 来源 URL | `file://` 或 `http://localhost`/`127.0.0.1`（开发态） |
| 集控模式 | 仅允许 `code.list`/`record.list`/`diag.export`/`quality.read` |
| DevTools 打开 | 敏感动作（作废、授权变更、导出、上传、清日志）弹出系统确认框 |

---

## 6. 协议字段（`proto=1`，可选字段）

### 6.1 手机 → 电脑 `hello` 新增可选字段

| 字段 | 类型 | 缺失时 |
| --- | --- | --- |
| `caps` | `string[]` | 视为旧客户端，只走 `proto` 校验 |

Windows 只把它当作展示用能力标签，不参与任何安全判定。

### 6.2 电脑 → 手机 `hello.ok` / `pair.result{ok:true}` 新增字段

| 字段 | 说明 |
| --- | --- |
| `hostCaps` | `['perm-v1','quality-v1','code-meta-v1','diag-v1']` |
| `sessionInfo` | `{perm, permRequested, grantId, codeId, expiresAt, warn?}`；`warn.reason='perm_limited'` 表示部分预留权限未生效 |

> 既有 `session` 字段仍是会话 ID，权限对象使用 `sessionInfo`，避免字段冲突。

### 6.3 `pair.result{ok:false}`

新增 `reason`：`revoked`、`used`、`binding_mismatch`、`rate_limited`（原有 `bad_code/locked/expired/denied/busy/signature/bad_state` 保持不变）；新增 `detail{constraint,expected,actual,strength}`。

旧客户端只读 `message`，新 reason 不会导致解析失败；Android 侧建议补充状态文案（见设计文档 §7）。

### 6.4 新增加密消息

| 消息 | 方向 | 载荷 | 说明 |
| --- | --- | --- | --- |
| `perm.update` | Windows → 手机 | `{perm, permRequested?, grantId, reason:'operator_change'\|'revoked', effectiveAt}` | 旧客户端忽略；新客户端据此刷新 UI 并停止被撤销的能力 |
| `cast.abr_restore` | Windows → 手机 | `{castId}` | 请求按既有 ABR 逻辑恢复分辨率/码率，不改算法参数 |
| `sender.stats` | 手机 → Windows | `{castId, fps, kbps, targetKbps, encodeMs?, resends, nacksReceived, scalePercent, encoder, hardware, framesSent, fragSent}` | Android 每 2s 上报；`encodeMs` 无采样时缺席，缺失显示「不可用」 |

`session.kick` 新增可选 `code`：`perm_revoked`、`code_revoked`、`security_violation`。

### 6.5 重连拒绝

已配对设备但授权被撤销时，`hello` 返回 `{t:'reject', reason:'revoked', message}` 并断开；手机端需提示"请在电脑端重新生成连接码并重新配对"。

---

## 7. 使用记录与审计

每次 `hello/pair.request` 尝试都会写一条 `AccessRecord`（成功与失败都写）：

- 结果枚举：`success|bad_code|locked|expired|revoked|used|binding_mismatch|denied|busy|rate_limited|signature|identity|proto|network`；
- 耗时：`acceptedAt/helloAt/challengeAt/pairRequestAt/validateMs/operatorMs/resultAt/readyAt/totalMs`；
- 来源：`sourceIp`、`netType`、`subnet`、`platform`、`deviceName`、`fingerprint`；
- 不含：连接码明文、二维码、私钥、会话密钥、token、文件内容。

本机 UI 显示完整 IP 便于排查；诊断包导出时统一掩码（见 [diagnostics.md](diagnostics.md)）。

---

## 8. ClassIsland / LocalBridge

`/v1/status` 升级为 v2（保留全部旧字段）：

| 字段 | 说明 |
| --- | --- |
| `codeState` | `pending/used/expired/revoked/binding_mismatch/failed/disabled/none` |
| `codeHint` | 固定 `••••••`（码值为空时占位） |
| `codeExpiresAt` | 主码到期时间 |
| `activeCodes` | 当前可用码数量 |
| `lastPairResult` | `{result, at, deviceNameMasked, failReason}`，设备名已掩码 |
| `permSummary` | 当前在线设备的能力 ID 数组 |
| `lastKick` | 最近一次 `session.kick`：`{code, reason, at, deviceNameMasked}`，`code` ∈ `perm_revoked/code_revoked/security_violation` |

新增只读端点 `GET /v1/access/records?limit=20`，返回 `{auditId,codeId,deviceNameMasked,platform,netType,result,failReason,at}`，不含 IP/指纹/码值。

插件展示规则：

| 状态 | 连接码组件文案 |
| --- | --- |
| 待使用 | `连接码 CCC CCC 剩余N分钟有效期` |
| 已使用 | `连接码 已使用 · 点击生成新码` |
| 已过期 | `连接码 已过期 · 点击生成新码` |
| 已作废 | `连接码 已作废 · 点击生成新码` |
| 绑定不匹配 | `连接码 绑定不匹配 · 点击重试` |
| 连接失败 | `连接码 连接失败 · 点击重试` |
| 被电脑断开 | 按 `lastKick.code`：`临时授权已撤销`/`连接码已作废`/`安全校验失败`（10 分钟内） |
| 未启用/未运行/授权失败 | 保持原有文案 |

插件点击连接码调用 `/v1/pairing-code/refresh`（Bearer + CSRF nonce），生成一张默认档位、完整权限的新码；**插件不显示倒计时进度条**。

---

## 9. 安全默认值

| 缺失内容 | 默认行为 |
| --- | --- |
| `grant` 不存在（旧数据） | 补建 `legacy` 完整授权，保持 v0.2.1 行为 |
| `sessionInfo` 缺失（旧电脑端） | 手机端视为完整权限，仅隐藏 UI 无意义 |
| `perm` 缺失 | Windows 侧视为完整权限（仅旧客户端） |
| `perm` 为空数组 | 除 `status.view` 外全部拒绝（fail-closed） |
| `codeState` 缺失 | `pairingCode` 非空 → `pending`，否则 `none` |
| `lastPairResult` 缺失 | 插件不显示最近失败原因 |

---

## 10. 限制与后续

- `clipboard`、`cli` 当前**没有任何实现**：可勾选、会记录、会回显"未实现"，但被控端永远拒绝相关指令；未来启用必须重新授权，避免旧授权静默提权。
- 连接码创建/作废/授权变更目前只由 Windows 主界面与 LocalBridge 触发；Android 端 v0.3 未实现"创建码"（仍由电脑端生成）。
- 本功能不改变 ECDSA/ECDH/AES-256-GCM、公钥固定与媒体面安全边界。

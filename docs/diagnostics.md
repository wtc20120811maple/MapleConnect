# 诊断包与连接质量（Windows 桌面端 v0.3）

> 适用版本：Windows 客户端 v0.3.0。
> 相关：连接质量面板复用投屏内核既有指标（[streaming.md](streaming.md) §3/§5/§6），连接码状态见 [access-control.md](access-control.md)。
> 隐私边界见 [privacy.md](privacy.md)。

---

## 1. 一键导出与入口

| 入口 | 说明 |
| --- | --- |
| 设置 → 诊断与日志 → 导出 ZIP | `dialog.showSaveDialog` 选择路径，默认 `下载/fengli-diag-windows-YYYYMMDD-HHmmss.zip` |
| 设置 → 复制摘要 | 生成同一份数据并把 `summary.txt` 写入剪贴板（≤8KB） |
| 设置 → 上传诊断包 | 仅当配置了 `https://` 地址时可用，上传前二次确认 |
| 质量面板 → 恢复画质 | 发送 `cast.abr_restore`，不重建会话 |

所有入口先经 `SessionGuard.authorizeLocal`；DevTools 打开时弹出系统确认框。

---

## 2. ZIP 目录结构

```
fengli-diag/
├── manifest.json           # schemaVersion、平台、版本、导出时间、脱敏开关、文件清单（名称/大小/SHA-256）
├── README.txt              # 给接收方的脱敏说明
├── summary.txt             # 可复制的中文摘要
├── system.json             # 版本、OS、CPU/内存、时区、语言、主显示器
├── network.json            # 本机接口、网段、虚拟网卡分类、出口网卡、对端 IP（掩码）
├── pairing.json            # 码状态、绑定规则、授权、连接记录、设备指纹
├── sessions.json           # 会话起止、重连次数、断开原因、权限
├── quality.json            # 质量样本（最近 300 条）、聚合、历史会话摘要、诊断结论
├── config.json             # 设置白名单摘要（TURN 凭证只保留"是否配置"布尔值）
├── logs/
│   ├── app.log             # 应用日志（含轮转历史）
│   ├── cast-stats.log      # 投屏性能日志
│   └── cast-sdp.log        # SDP 日志（含 ICE 候选，导出时 IP 掩码）
├── crash/
│   └── crash-index.json    # 崩溃转储索引（名称/大小/时间/哈希前缀），默认不含 .dmp
└── checksums.sha256        # 除自身外所有文件的 SHA-256
```

> 每个日志文件在包内最多 4MB（保留尾部）；整包上限 20MB，超限优先裁剪日志，仍超限则拒绝导出，不产出半成品。

---

## 3. 内容来源

| 文件 | 来源 |
| --- | --- |
| `system.json` | `app.getVersion()`、`process.versions`、`os.*`、`screen.getPrimaryDisplay()` |
| `network.json` | `netInfo.listInterfaces()` / `resolveRoute()`（与质量面板同一套分类） |
| `pairing.json` | `AccessStore.snapshot()` + `store.devices` + `ControlServer` 会话 |
| `sessions.json` | `Controller.sessionStats`（连接耗时、重连、断开原因、权限） |
| `quality.json` | `QualityStore.history()/aggregate()/sessionHistory()` + `classifyNetwork()` |
| `config.json` | `redactSettings()` 白名单 |
| `logs/*` | `LogSink.collect()`（自动轮转文件） |
| `crash/*` | `app.getPath('crashDumps')` 目录索引；大于 20MB 的转储只记录 `<skipped:large>` |

---

## 4. 脱敏规则

| 内容 | 处理 |
| --- | --- |
| 完整连接码 | 从不采集；日志文本命中 `连接码 123 456` / `?c=123456` 时替换为 `连接码 <redacted>` |
| 二维码内容 | 从不采集（`qr: "not_collected"`） |
| 私钥 / 会话密钥 / 文件密钥 / token / 密码 / 验证码 | 敏感 key 直接替换 `"<redacted>"`；PEM 私钥块整体替换 |
| 公钥原文 | 替换为 `pubKeyFingerprint`（SHA-256 全量 hex），保留可比对性 |
| 设备名称 | 只保留首字符，如 `小*…` |
| 文件路径 | `<dir>/文件名.<ext>`，去掉盘符与用户名 |
| 剪贴板 / 用户文件内容 | 从不采集（`clipboard: "not_collected"`） |
| IP 地址 | 默认 `a.b.*.*`；网段 `a.b.0.0/前缀`；可在设置中显式开启"包含完整 IP" |
| TURN 凭证 / 用户名 | 不导出值，仅导出 `turnCredentialConfigured: true/false` |

自由文本同时处理：`Bearer xxx`、32 位以上 hex（设备 ID/哈希除外仍按规则处理）、MAC、`C:\Users\<user>`、`/home/<user>`。

---

## 5. 完整性与可复现

1. `manifest.json` 为每个数据文件记录大小与 SHA-256；
2. `checksums.sha256` 覆盖除自身外全部文件；
3. 生成后立即用内置 ZIP 解析器回读全部条目，逐条校验 CRC 与内容，不一致直接报错；
4. 导出成功后在资源管理器中定位文件；失败通过 snackbar 提示，不留下半成品。

ZIP 由 `node:zlib` 自行实现（deflate/store + 中央目录），不新增原生依赖。

---

## 6. 可选上传

- 地址为空 → 隐藏上传按钮；
- 只接受 `https://`（保存设置时即校验，http 直接拒绝）；
- `multipart/form-data` POST，15 秒超时，包体 ≤25MB；
- 上传前 `window.confirm` 明确告知目标地址与"已脱敏、不含码/密钥/文件内容"；
- 上传失败可重试；不会自动上传，也不会在后台重试。

---

## 7. 日志轮转与脱敏

`LogSink`（`userData/logs/`）：

| 流 | 文件 | 默认上限 | 历史份数 |
| --- | --- | --- | --- |
| app | `app.log` | 8MB（设置可调 1–64MB） | 5 |
| cast-stats | `cast-stats.log` | 8MB（同上） | 5 |
| cast-sdp | `cast-sdp.log` | 4MB | 2 |

- 单文件超限时 `.1`…`.n` 顺延并删除最旧；
- 写入前按正则脱敏（码/token/私钥/公钥原文/用户目录），本地日志**保留 IP** 便于排查；导出时才掩码；
- 设置页显示日志总占用，可一键清空；日志写入失败不影响配对/投屏。

---

## 8. 连接质量面板

### 8.1 指标与采集点

| 指标 | 来源 | 不可用时 |
| --- | --- | --- |
| 控制面延迟 | 加密通道 `ping/pong` 的 `peer.rttMs` | `null` |
| 媒体面延迟 | RTP 统计 `delayMs` / FLPB 报告 | `null` |
| 抖动 | `ReceiverStats.jitterMs` | `null` |
| 丢包 | `ReceiverStats.lossPermille` | `null` |
| 接收带宽 | `ReceiverStats.recvKbps` | `null` |
| 发送带宽 / 目标码率 / 编码耗时 / 编码帧率 / 发送分片 / 重传 / 收到 NACK | 手机端 `sender.stats`（Android 每 2s 上报；`encodeMs` 无采样时字段缺席） | `null` |
| 链路可用带宽 | 当前架构无法测量 | **永远不可用**（`not_supported`） |
| 解码帧率 / 解码耗时 | WebCodecs `PlayerStats` | `null` |
| 渲染耗时 | WebGL 纹理上传 + 绘制采样 | `null` |
| 分辨率 | SPS 解析 | 首帧前 `null` |
| NACK / 丢帧 / 接收分片 | `ReceiverStats`（新增 `fragsReceived`） | `null` |
| 连接耗时 | 首帧时间 − TCP 接入时间 | 首帧前 `null` |
| 重连次数 | 控制器会话表 | `null` |
| 断开原因 | `session.kick.code` / `peer_closed` / `perm_revoked` | 会话中 `null` |
| 网络类型 / 出口网卡 / 网段 | `netInfo`（Tailscale/ZeroTier/EasyTier/WireGuard/局域网） | `unknown`，不做猜测 |

`Metric = {v:number,src,at} | {v:null,reason}`，超过 3 秒未更新降级为 `stale`；UI 对 `null` 一律显示「不可用」。

### 8.2 健康度与异常

| 级别 | 条件 |
| --- | --- |
| 较差 | 丢包 ≥30‰ 或延迟 ≥120ms 或抖动 ≥60ms 或解码帧率 <10 |
| 一般 | 丢包 >40‰、延迟 >90ms、抖动 >40ms、解码 >16ms、渲染 >16ms、重连 ≥3 次、帧率 <20 |
| 良好 | 以上均不满足且有有效样本 |
| 未知 | 全部指标不可用 |

异常提示以中文标签展示（丢包/延迟/抖动/帧率），并提供「恢复画质」按钮。

### 8.3 自动降档与手动恢复

- 自动降档完全复用现有 ABR（分辨率 → 帧率 → 码率），本次**不修改算法参数**；
- 手动恢复：Windows 发送 `cast.abr_restore`，手机端按既有恢复顺序（优先码率）执行；旧客户端忽略该消息，面板会提示"请求已发送"但无法验证。

### 8.4 网络诊断判定树

顺序判定，首个命中即返回：

1. `pair.result.reason ∈ {bad_code,expired,used,revoked,locked,binding_mismatch,rate_limited,bad_state}` → **配对失效**
2. `reject.reason ∈ {signature,identity,proto}` 或 `session.kick.code ∈ {security_violation,perm_revoked}` → **鉴权失败**
3. TCP `refused/unreachable` → **网络不可达**
4. 握手超时：能发现电脑（mDNS/beacon）→ **端口拦截**；否则 → **网络不可达**
5. `screen.start_result.reason ∈ {window_failed,turn_config,udp_bind_failed,codec}` 或媒体面校验失败 → **媒体协商失败**
6. 已开始但 3 秒无 UDP：出口为虚拟网卡 → **虚拟网卡异常**，否则 → **端口拦截**
7. 丢包 >100‰ 或虚拟网卡无数据 → **虚拟网卡异常**
8. 丢包/延迟/抖动/帧率超阈值 → **网络质量差**
9. 有帧或控制面正常 → **网络正常**

---

## 9. 已知限制

- 崩溃转储（.dmp）默认**不入包**，只收索引；如需深入分析，需用户单独提供。
- 链路可用带宽无法测量，面板固定显示「不可用」，不使用推测值。
- 媒体面为明文 RTP（见 README 遗留风险），诊断包中的 `cast-sdp.log` 会暴露内网候选地址，导出时已掩码，但完整 IP 模式请谨慎分享。
- 诊断包不含 Android 端日志；跨端排查需两端各导出一份（Android 侧字段映射见设计文档 §11.2）。

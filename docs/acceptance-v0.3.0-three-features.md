# MapleConnect v0.3.0 三项第一优先级功能 集成与回归验收报告

> 验收人：测试发布工程师（Team Agent `agv2_5dc2a64d6ecb3d97075355c6e8eb1425d16c397e`）
> 验收日期：2026-12-27（Asia/Shanghai）
> 验收对象：连接码安全增强、连接质量面板、诊断包（设计契约 `docs/three-features-design.md`）
> 集成分支：`integration/three-features`（基线 `main` 809c760）
> 合并补丁：`/home/trae/mapleconnect/three-features-combined.patch`
> 结论：**有条件不通过** —— 自动化门禁全部通过，但存在 1 项高优先级跨端字段契约缺陷（D1）与 2 项中优先级指标缺失（D2/D3），需桌面端/安卓端修复后复验；真机与打包项未覆盖。

---

## 1. 集成过程

| 步骤 | 命令/操作 | 结果 |
| --- | --- | --- |
| 建分支 | `git checkout -b integration/three-features main` | 成功，基线 809c760 |
| 应用 Windows 补丁 | `git am windows-impl.patch` | **无冲突**，生成提交 98656d1（docs）、06e9779（windows/plugin） |
| 应用 Android 补丁 | `git apply android-impl.patch` + 手工提交 01fa991 | **无冲突**（`git apply --check` 全 31 文件通过） |
| 设计文档一致性 | `diff docs/three-features-design.md <交付设计文档>` | 完全一致（Windows 补丁内已包含该文档） |
| 工作树状态 | `git status` | 干净；构建产物均被 `.gitignore` 覆盖 |

冲突处理说明：两个补丁改动集合互不重叠（Windows 侧 `windows/|classisland-plugin/|docs/`，Android 侧仅 `android/`），因此无需保守取舍；未做任何业务代码改写。

提交记录：

```
01fa991 feat(android): 连接码安全增强、连接质量面板与诊断包（v0.3.0）
06e9779 feat(windows,plugin): 连接码安全增强、连接质量面板与诊断包（v0.3.0）
98656d1 feat: update workspace   # 新增 docs/three-features-design.md
809c760 fix: remove git conflict markers in README   # 基线 main
```

合并补丁：`git diff --binary 809c760 HEAD`，83 个文件、+11850/−281；已在干净克隆（`/tmp/verify-main`，检出 809c760）上 `git apply` 复验成功，结果 diff 统计与集成分支一致。

---

## 2. 环境

| 项 | 值 |
| --- | --- |
| OS | Linux 容器（无图形桌面会话，`DISPLAY=:99` 但无真实 GPU/桌面） |
| Node / npm | v22.23.4 / 10.9.9 |
| JDK | Temurin 17.0.21.1（`/home/trae/tools/jdk`） |
| Android SDK | platform android-35（`/home/trae/tools/android-sdk`），Gradle 8.9（wrapper） |
| 网络 | 受限：npm 直连内部镜像可用，Electron 二进制下载域名超时 |
| 其他 | 未安装 `wine`、`dotnet`；无 Android 真机/模拟器；无 USB 设备 |

依赖安装说明：首次 `npm ci` 在 Electron `postinstall`（`node install.js`）阶段因 `connect ETIMEDOUT 57.155.223.240:443` 失败；改用 `ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci` 后成功（502 包，6s）。因此**未安装 Electron 运行时二进制**，本次不涉及 Electron 进程启动。

---

## 3. 自动化门禁执行结果

| # | 命令 | 退出码 | 结果 |
| --- | --- | --- | --- |
| 1 | `cd windows && npm run typecheck` | 0 | 通过（node + web 两个 tsconfig 均无错误） |
| 2 | `cd windows && npm test` | 0 | **58/58 通过**（core 29 + access 9 + quality 7 + diag 6 + guard 7） |
| 3 | `cd windows && npm run build` | 0 | 通过（main 257.49 kB / preload 4.59 kB / renderer 3 入口） |
| 4 | `cd windows && npm run test:renderer` | 0 | **未覆盖**：脚本自述 `renderer smoke test skipped: this project targets Windows/Electron only` |
| 5 | `cd android && sh gradlew testDebugUnitTest` | 0 | **71/71 通过**，0 失败 0 跳过 |
| 6 | `cd android && sh gradlew assembleDebug` | 0 | 通过，产物 `app/build/outputs/apk/debug/app-debug.apk`（98 MB，含 WebRTC so） |

Android 新增用例分布：`PairingModelsTest` 9、`AccessStoreTest` 8、`QualityTest` 8、`RedactTest` 10、`DiagPackageTest` 5、`AbrControllerTest` 9（共 49 项新增，全部通过）。

命令可执行性说明（非本次补丁引入）：仓库内 `android/gradlew` 权限为 `100644`，类 Unix 环境直接 `./gradlew` 会报 `权限不够`，本次统一使用 `sh gradlew`。

Wine/dotnet 缺失，`npm run dist:installer`（NSIS）与 `dotnet build classisland-plugin` 均未执行。

---

## 4. 跨端一致性核对

### 4.1 协议字段与消息

| 检查项 | Windows 侧 | Android 侧 | 判定 |
| --- | --- | --- | --- |
| `hello.caps` | 读取、白名单过滤、最多 16 项（controlServer.ts:373-376） | 发送 `code-meta-v1/perm-v1/quality-v1/diag-v1`（ControlClient.kt:165-172） | 通过（Windows 仅保存，未用于降级校验，符合"不降级校验"） |
| `hello.net` | **不读取**客户端 `net`，改用 `netContext(peer.ip)` 本地推导（controlServer.ts:377-386） | 发送 `net{type,subnet}`（ControlClient.kt:189） | 通过（设计明确服务端只信自推导值） |
| `hostCaps` | 发送 4 项（controlServer.ts:421、581） | 解析为 `Set<String>`（ControlClient.kt:400-406） | 通过 |
| `sessionInfo` | 发送 `{perm,permRequested,grantId,codeId,expiresAt,warn?}`（controlServer.ts:422-430、582-590） | **读取的是 `session` 对象**（ControlClient.kt:407） | **失败（D1）** |
| `pair.result.reason` | 新增 `used/revoked/binding_mismatch/rate_limited/busy`（pairing.ts:79-88） | 枚举映射含全部值（PairingModels.kt:96-137） | 通过 |
| `pair.result.detail` | `{constraint,expected,actual,strength}`（controlServer.ts:499-510） | 解析并生成中文说明（ControlClient.kt:231-252、PairingModels.kt:163-175） | 通过 |
| `perm.update` | 顶层 `perm/permRequested/grantId/reason/effectiveAt`（controller.ts:989-995、1014-1019） | 顶层读 `perm/grantId/reason`（PermGuard.kt:73-86） | 通过（`permRequested` 未消费，属可接受的可选字段） |
| `cast.abr_restore` | 发送 `{castId}`（cast.ts:839-845） | 路由到 `handleAbrRestore` 并校验 castId（AppSession.kt:1619） | 通过 |
| `sender.stats` | 消费 `kbps/targetKbps/fps/encodeMs/fragSent/resends`（controller.ts:690-716） | 发送 `fps/kbps/targetKbps/scalePercent/encoder/hardware/fragSent/framesSent/encodeMs`（AppSession.kt:1299-1309） | **部分失败（D3：缺 `resends`/`nacksReceived`）** |
| `screen.stats` 扩展字段 | 仅发送 `castId/width/height/fps/kbps/rttMs/jitterMs/bufferMs/lossPermille/nack`（cast.ts:814-831） | 解析 `decodeMs/renderMs/connectMs/reconnects/fragRecv/netType/subnet/diagCode`（AppSession.kt:1502-1518） | **失败（D2）** |
| 分片/重传指标 | 接收分片 `fragsReceived`→`fragRecv`；重传取 `sender.resends`（cast.ts:755、controller.ts:713） | 发送分片 `fragSent/framesSent`（UdpCastTransport.kt:37-38、91-92） | 部分（接收分片通、重传断，见 D3） |
| `session.kick.code` | 发送 `code="perm_revoked|code_revoked|security_violation"`（controlServer.ts:217） | 只读 `reason`，忽略 `code`（AppSession.kt:1620） | 部分（D6，可选扩展未消费） |

### 4.2 版本号三处一致（发布硬门禁）

| 位置 | 值 | 判定 |
| --- | --- | --- |
| `windows/package.json` `version` | 0.3.0 | 一致 |
| `windows/package-lock.json` 顶层 + `packages[""]` | 0.3.0 / 0.3.0 | 一致 |
| `android/app/build.gradle.kts` `versionName` / `versionCode` | 0.3.0 / 6 | 一致 |
| `android/.../AppSession.kt` `VERSION` | 0.3.0 | 一致 |
| `classisland-plugin/FengliClassIsland.csproj` / `manifest.yml` | 0.1.2.0 / 0.1.2.0 | 一致 |
| `docs/packaging.md` 版本表 | Android 写 `0.2.1 / 5`、`AppSession.VERSION` 写 `0.2.1` | **不一致（D5）** |

三处代码版本号（package.json / build.gradle.kts / AppSession.VERSION）**通过**；发布文档仍停留在"Android 本次未改"的旧描述，属于集成后文档缺陷。

---

## 5. 需求验收（对照设计契约 §13）

状态口径：**通过**＝自动化用例或可复核证据成立；**部分通过**＝主逻辑成立但有明确缺口；**代码审查通过**＝实现存在但当前环境无法运行验证；**未验证**＝需真机/图形/打包环境。

### 5.1 连接码安全增强（§13.1）

| 项 | 状态 | 依据与说明 |
| --- | --- | --- |
| AC-C1 四档有效期 + 今日 23:59:59 + LocalBridge `expiresAt` 一致 | 通过 | `pairing.ts:29-54`（`ttlMsOf`/`endOfLocalDay` 本地时区 23:59:59.999）；单测「有效期：5/10/20 分钟精确，today 为本地 23:59:59.999」；`controller.bridgeStatus()` 与 UI 共用 `expiresAt` 单一来源 |
| AC-C2 单次使用、已建会话不中断 | 通过 | 单测「单次使用：成功后立即失效，二次校验返回 used」；`controlServer.ts:535-545` 先 `consume` 再下发密钥；单次使用只影响新配对 |
| AC-C3 五类绑定与 `detail` 文案、不消耗码 | 通过 | 单测「设备绑定：指纹/网段/网络类型/平台/名称不匹配均明确拒绝且不消耗码」；`binding.ts` 按强→弱顺序首个失败返回，弱约束文案含"由设备自报" |
| AC-C4 作废 / 撤销授权（断开与不断开） | 通过 | 单测「作废与撤销：作废后禁止新连接，活动 claim 被回收」；`controller.ts:1001-1032`（`perm.update{[]}` / `kick('perm_revoked')`）；`onHello` 对已撤销授权回 `reject{reason:'revoked'}` |
| AC-C5 记录字段完整 + 日志/记录无码无密钥 | 部分通过 | Windows：`AccessRecord` 含全部字段（accessTypes.ts:129-145），脱敏单测通过；Android：记录结构齐全，但 `codeId/grantId` 因 D1 恒为空 |
| AC-C6 七种预设/自定义、预留能力不生效、被控端二次校验 | 部分通过 | `permissions.ts` 预设与交集规则、`guard.test` 7 项不变式通过；**Android 因 D1 把受限权限当全权**（本机 UI 不拦截、不显示受限横幅），服务端仍强制拒绝 |
| AC-C7 旧客户端/旧数据兼容 | 部分通过 | 服务端默认全权有单测（`旧客户端（perm 未设置）按完整权限处理`）、Android 旧 `trusted` JSON 补全有单测；**未用 v0.2.1 APK 真机复验** |
| AC-C8 三端六态展示、插件无倒计时进度条 | 代码审查通过 | Windows `App.tsx:246-262`、`BridgeVisuals.CodeStateLabel`、Android `PairingModels.CodeState`；插件 `FengliCodeComponent.FormatLine` 仅文本、全文件无 `Progress*` 控件 |

### 5.2 连接质量面板（§13.2）

| 项 | 状态 | 依据与说明 |
| --- | --- | --- |
| AC-Q1 13 类指标齐全、不可用≠0 | 部分通过 | Windows `QualityPanel.tsx:157-190` 覆盖全部；`v:null`→「不可用」有单测。Android 面板同构（CastScreen.kt:1050-1070），但"电脑网络/电脑网段/诊断结论"因 D2 恒不可用；Windows"UDP 重传"因 D3 恒不可用 |
| AC-Q2 网络类型/出口网卡/路由/虚拟网段 | 通过（单元） | `netInfo.ts` 分类与 `resolveRoute`；单测「网络接口分类」「CIDR 与路由」；真实 Tailscale/ZeroTier/EasyTier/WireGuard 未联测 |
| AC-Q3 实时值 + ≥2 分钟历史 + 异常横幅 | 代码审查通过 | `quality.ts` 环形缓冲 120 点、`withStaleness` 3s 降级、阈值与 ABR 同口径；`QualityPanel` sparkline 与横幅存在；未实机观察 2 分钟 |
| AC-Q4 ABR 降档与手动恢复（Android 14+ 不重建 VirtualDisplay） | 通过（单元） | `AbrControllerTest` 9 项，含 `restoreToPeakOnAndroid14OnlyRaisesBitrate`、`restoreToPeakSilencesAbrForThreeSeconds`、`manualModeRestoreDoesNothing` |
| AC-Q5 网络诊断 8 类结论 | 部分通过 | Windows `classifyNetwork` 单测「诊断判定树：8 类结论，首个命中即返回」；Android `NetDiagnosis` 单测覆盖配对/鉴权/端口/虚拟网卡/媒体；但电脑结论无法经 `screen.stats.diagCode` 到达手机（D2） |

### 5.3 诊断包（§13.3）

| 项 | 状态 | 依据与说明 |
| --- | --- | --- |
| AC-D1 一键导出、目录完整 | 通过（单元） | Windows 单测「诊断包：目录完整、manifest/checksums 自洽、回读校验通过」；Android `DiagPackageTest` 5 项；`diagnostics.ts:300-380` 与 `DiagnosticsExporter.kt:113-126` 结构一致（manifest/README/summary/system/network/pairing/sessions/quality/config/logs/crash/checksums） |
| AC-D2 脱敏（含 IP 默认掩码） | 通过（单元） | Windows 单测「诊断包脱敏：无连接码/密钥/token/公钥原文/路径，IP 掩码」；Android `RedactTest` 10 项（IPv4 两段、IPv6 /48、CIDR、设备名、pair URL、私钥/SPKI、长 hex、Bearer） |
| AC-D3 保存/分享/复制摘要/可选 https 上传 | 代码审查通过 | Windows：保存对话框 + `shell.showItemInFolder` + 剪贴板仅摘要 + `https` 强制（`diagnostics.ts:399-402`）；Android：SAF + `FileProvider`（仅暴露 `diag/`）+ `ACTION_SEND`；均未实机执行 |
| AC-D4 日志轮转、包 ≤20MB、manifest 校验 | 部分通过 | Windows：`logSink.ts` 8MB×5 / 4MB×2，单测「日志轮转」「超大日志截断」；Android `Diag.kt` 2MB×3 已实现但**无单元测试**；实际导出未执行 |

### 5.4 安全、兼容与交付（§13.4）

| 项 | 状态 | 依据与说明 |
| --- | --- | --- |
| AC-G1 新接口经 `authorize`/`authorizeLocal` | 通过 | `dispatchControl` 首行统一 `guard.authorize`（controller.ts:426-430）；`access:*`/`diag:*`/`quality:*` 全部 `guardLocal`（controller.ts:930-1080）；单测「本地 IPC 鉴权：窗口/来源/集控/DevTools 四道检查」 |
| AC-G2 加密与媒体面零改动 | 通过 | diff 未触及 `crypto*`/`rtp*` 原语；`rtpReceiverCore.ts` 仅 +5 行计数；新增消息均走既有 `sealJson` 信封；无新增明文通道 |
| AC-G3 门禁命令全绿 | 部分通过 | typecheck/test/build、`testDebugUnitTest`、`assembleDebug` 通过；`test:renderer` 被脚本按平台跳过；`dist:installer` 未执行 |
| AC-G4 测试矩阵全执行 | 未通过（环境限制） | T-C/T-Q/T-D 纯逻辑项已由单测覆盖；T-I 真机项、T-D05/06/07 手工项未执行（见 §6） |
| AC-G5 文档与版本一致 | 部分通过 | `docs/protocol.md`（sessionInfo/hostCaps/perm.update/sender.stats/abr_restore 已记录）、`access-control.md`、`diagnostics.md`、`privacy.md`、`test-checklist.md` §12-15 均新增；`packaging.md` 版本表过期（D5） |

---

## 6. 未验证项（环境缺失，如实标注）

| 类别 | 未覆盖项 | 原因 |
| --- | --- | --- |
| Android 真机 | 手机/平板/折叠屏布局、MediaProjection 授权与 VirtualDisplay 重建、无障碍注入、SAF 导出/分享、Keystore 身份、跨设备配对 | 无真机/模拟器，无图形显示 |
| Android 真机网络 | 丢包/延迟注入下的面板数值与 `cast-stats.log` 一致性、断网重连计数、Tailscale/ZeroTier/EasyTier/WireGuard 实测 | 需多机与网络环境 |
| Windows 图形 | 质量面板/连接码/设备卡/设置页实际渲染、剪贴板与保存对话框、Electron 主进程启动、`test:renderer` | 无图形会话，且 Electron 二进制未能下载 |
| Windows 打包 | `npm run dist:installer`（NSIS）、安装包产物校验、Electron 签名 | 需 Windows 或 Wine |
| 插件 | `dotnet build`、`FengliClassIsland.cipx` 打包、ClassIsland 宿主内六态渲染与尺寸 | 无 dotnet / ClassIsland |
| 旧客户端联调 | v0.2.1 APK 对 v0.3.0 Windows 的实际配对与全权行为 | 需真机与旧版安装包 |
| 手工隐私核对 | 真实导出 ZIP 后逐文件人工检查（自动断言已通过） | 需运行 GUI/真机导出 |

---

## 7. 缺陷清单

> 仅记录，未修改任何业务代码。严重度：高＝影响功能正确性或安全语义；中＝功能可用但数据/体验明显缺失；低＝文档、可选扩展或工具链。

### D1【高】Android 读取 `session` 而非 `sessionInfo`，受限权限永远被当作全权

- 位置：`android/app/src/main/java/tech/fengli/app/net/ControlClient.kt:407`（`msg.optJSONObject("session")`）
- 对端：`windows/src/main/controlServer.ts:422`、`:582`（权限对象键名为 `sessionInfo`；`session` 是会话 ID 字符串）
- 影响：
  1. `pc.perm` 恒为 `Capabilities.IMPLEMENTED`（全权），`permLimited=false`、`permWarn=null`；
  2. Android「本次连接仅允许投屏」横幅永不出现（`ConnectScreen` 受限提示失效），本机 `allowedBySession()` 不拦截投屏/文件/远控，用户会持续触发 `perm_denied`；
  3. `grantId/codeId` 恒为 `null`，Android 使用记录缺 `codeId/grantId`，无法与 Windows 审计对齐；
  4. 安全边界未破（Windows `SessionGuard` 仍强制拒绝），但"被控端二次校验"的产品语义在手机侧未生效，且会污染安全告警日志。
- 复现步骤：
  1. Windows 用「仅投屏」预设生成连接码（`access:codeCreate`，`preset:'cast'`）；
  2. Android 用该码配对成功；
  3. 观察手机端无受限横幅，`PcSession.perm` 为 4 项全权；手机发送 `file.offer` 被电脑 `perm_denied`。
- 复现证据（用 org.json 20240303 直接回放 Windows 实际报文）：

  ```
  optJSONObject("session") = null
  session is string = true
  optJSONObject("sessionInfo") = {"perm":["status.view","screen.cast"],...}
  => Android 读出 perm = 缺省 IMPLEMENTED(全权)
  ```

- 建议责任方：安卓端（按 `docs/protocol.md:56/88` 改读 `sessionInfo`；旧电脑缺失时保持全权默认）。

### D2【中】Windows `screen.stats` 未下发扩展字段，手机端"电脑网络/诊断结论/连接耗时/接收分片"恒为不可用

- 位置：`windows/src/main/cast.ts:814-831`（payload 仅基础 7 字段）
- 对端：`android/.../session/AppSession.kt:1483-1494`（phone→pc 只合并 `netType/diagCode`）、`:1502-1518`（pc→phone 读 `decodeMs/renderMs/connectMs/reconnects/fragRecv/subnet/netType/diagCode`）
- 影响：`CastScreen.kt:1068-1072` 显示"不可用（电脑未上报）"；手机侧拿不到电脑的 8 类诊断结论（AC-Q5 跨端闭环失败）；设计 §3.9 约定的 `decodeMs/renderMs/connectMs/reconnects/fragRecv/netType/subnet/diagCode` 全部未实现。
- 复现步骤：`phone_to_pc` 投屏 10s → 手机质量面板「电脑网络类型/电脑网段/网络诊断」为不可用；抓取控制通道 `screen.stats` 仅 7 字段。
- 建议责任方：桌面端（在 `handleStats` 中补齐可选字段，值取自 `quality`/`sessionStats`/`classifyNetwork`，不可测量时**不填 0**）。

### D3【中】Android `sender.stats` 缺 `resends`/`nacksReceived`，Windows「UDP 重传」恒不可用

- 位置：`android/.../session/AppSession.kt:1299-1309`（未 put `resends`、`nacksReceived`）
- 对端：`windows/src/main/controller.ts:713`（`resends: num(sender.resends)`）；字段源 `CastSender.kt:74-75` 已存在
- 影响：Windows 质量面板「UDP 重传」永远显示「不可用」，弱网排障缺少关键指标；与设计 §5.1"手机 resends/nacksReceived"不符。
- 复现步骤：投屏中查看 Windows 质量面板 → 「UDP 重传」为不可用；同时手机端本地 `resends` 有数值。
- 建议责任方：安卓端（补两个字段即可，属向后兼容的可选字段）。

### D4【低】Windows `senderStats` 未按 `castId` 校验、会话切换不清空

- 位置：`windows/src/main/controller.ts:131`（全局单变量）、`:472`（收到即覆盖）、`:690`（直接使用）
- 影响：新会话最初 2s 内（收到新 `sender.stats` 之前）可能显示上一会话/上一设备的编码耗时、目标码率、发送分片，且 `metric()` 每次采样都刷新 `at`，`stale` 判定无法发现，属于"旧数字冒充新样本"。
- 复现步骤：设备 A 投屏 → 断开 → 设备 B 立即投屏，观察 B 会话前 1-2 秒的质量面板编码耗时/分片为 A 的数值。
- 建议责任方：桌面端（按 `castId` 过滤；`screen.start/stop` 时清空）。

### D5【中】`docs/packaging.md` 版本表与集成后代码冲突

- 位置：`docs/packaging.md:16-17`（Android `0.2.1 / 5`、`AppSession.VERSION` `0.2.1`）
- 实际：`build.gradle.kts` `0.3.0 / 6`、`AppSession.VERSION = "0.3.0"`
- 影响：发布前版本核对表失真，容易被误判为"Android 未随版"；发布检查项 AC-G5 失败。
- 复现步骤：`grep -n "0.2.1 / 5" docs/packaging.md` 与 `grep versionName android/app/build.gradle.kts` 对比。
- 建议责任方：桌面端/文档负责人（Android 补丁未同步 docs，属跨补丁集成缺口）。

### D6【低】Android 未消费 `session.kick.code`，无法区分撤销/安全违规

- 位置：`android/.../session/AppSession.kt:1620`（仅取 `reason`）
- 影响：`perm_revoked/code_revoked/security_violation` 对用户不可区分，`NetDiagnosis.auth_failed` 判定缺少该信号（设计 §5.5 将其列为输入）。
- 建议责任方：安卓端（可选扩展，不影响安全）。

### D7【低】`docs/protocol.md` 的 `sender.stats` 字段清单不完整

- 位置：`docs/protocol.md:125`（列 `fps/kbps/targetKbps/encodeMs/resends/fragSent`）
- 实际发送：另含 `scalePercent/encoder/hardware/framesSent`（AppSession.kt:1299-1308）
- 影响：协议文档与实现漂移，第三方/后续维护易误判字段可用性。
- 建议责任方：文档负责人。

### D8【低/工具链】`android/gradlew` 无执行位（既有问题）

- 位置：仓库索引 `100644`；`ls -l` 为 `-rw-r--r--`
- 影响：Linux/CI 上按文档执行 `./gradlew ...` 直接失败（`权限不够`），需 `sh gradlew`。
- 说明：main 基线即如此，非本次补丁引入；建议后续单独修正可执行位。

---

## 8. 遗留风险复核（团队既有清单）

| 风险 | 本次状态 |
| --- | --- |
| 文件数据连接缺源 IP 比对 | **未修复**（不在三项功能范围）；数据通道代码未改动，风险延续 |
| 媒体面明文（RTP/UDP 不加密） | **未变**，`transport.version=1` 与算法参数零改动（符合本次硬约束，仍属既有风险） |
| Windows 私钥明文回退 | **未变**；本补丁未新增私钥落盘路径，诊断包不含私钥（脱敏单测通过） |
| M2 校验无单测 | **已补齐**：`guard.test.ts` 7 项（能力/归属顺序、未知指令、空权限 fail-closed、旧客户端全权、本地 IPC 四道检查） |

新增风险提示：

- D1 会让 Android 持续发起被服务端拒绝的指令，长期可能产生大量 `perm_denied` 告警与日志噪音（不计 strike、不踢连接，但会掩盖真实攻击信号）。
- D2/D3 使"质量面板"在跨端场景下缺失关键指标，弱网排障结论只能单侧自证。

---

## 9. 复验建议（缺陷修复后的最小回归集）

1. `cd windows && npm run typecheck && npm test && npm run build`（58 项保持全绿）。
2. `cd android && sh gradlew testDebugUnitTest assembleDebug`（71 项保持全绿）。
3. D1 复验：新增 Android 单测，用 Windows 实际 `pair.result`/`hello.ok` JSON 断言 `PcSession.perm/permLimited/grantId/codeId/permWarn`；并人工确认「仅投屏」码配对后手机显示受限横幅。
4. D2 复验：抓取 `screen.stats` 断言含 `netType/subnet/diagCode`（以及 pc→phone 的 `decodeMs/renderMs/connectMs/reconnects/fragRecv`）。
5. D3 复验：抓取 `sender.stats` 断言含 `resends/nacksReceived`，Windows 面板「UDP 重传」显示数值。
6. 修复 D5 后重新核对 `docs/packaging.md` 三点版本号；补 D7 文档字段。
7. 真机与打包项按 `docs/test-checklist.md` §12-15 在 Windows/Android 真机环境执行后补录证据。

---

## 10. 附件与产物

| 产物 | 路径 |
| --- | --- |
| 集成分支 | `integration/three-features`（HEAD 含本报告提交；代码提交 98656d1/06e9779/01fa991） |
| 合并补丁 | `/home/trae/mapleconnect/three-features-combined.patch`（809c760→01fa991，83 文件） |
| 补丁可应用性复验 | `/tmp/verify-main`（干净克隆 + `git apply` 成功） |
| 门禁日志 | `/tmp/win-typecheck.log`、`/tmp/win-test.log`、`/tmp/win-build.log`、`/tmp/android-test.log`、`/tmp/android-assemble.log`、`/tmp/win-renderer.log` |
| Android 测试报告 | `android/app/build/test-results/testDebugUnitTest/*.xml`（71 通过） |
| APK | `android/app/build/outputs/apk/debug/app-debug.apk` |

> 合并补丁仅包含三项功能的代码/文档改动（不含本验收报告）；本报告作为集成分支的附加提交保留，便于追溯。

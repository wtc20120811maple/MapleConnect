# 枫连 v0.2 打包与发布注意事项

> 适用范围：Windows 客户端（Electron 33）、Android 客户端（Kotlin 2.0 / compileSdk 35）与 ClassIsland 插件（C#）。  
> 2026-12-27：Windows v0.3.0（三项功能）与 ClassIsland 插件 0.1.2.0 已就绪；Windows 安装包仍需在 Windows/Wine 环境生成并完成真机验收。
> 2026-12-17：v0.2.1 修复版的 Windows 安装包与 Android debug APK 已重新生成并放入 release/（旧版 v0.2.0 归档到 release/archive-0.2.0/）；Windows 安装包未签名，Android 为 debug 签名。

## 1. 版本一致性与发布前检查

v0.3.0 发布前，下列位置必须一致：

| 位置 | 当前值 |
| ---- | ---- |
| windows/package.json version | 0.3.0 |
| windows/package-lock.json 顶层 version 与 packages[""] version | 0.3.0 |
| classisland-plugin/FengliClassIsland.csproj Version 与 manifest.yml version | 0.1.2.0 |
| android/app/build.gradle.kts versionName / versionCode | 0.2.1 / 5（Android 端本次未改） |
| AppSession.VERSION（Android 控制通道版本与更新日志判断） | 0.2.1（仅 Windows 端发版时保持不变） |
| Android 更新日志（ClassModeScreens.kt）与 Windows 更新日志（App.tsx） | Windows 侧新增 v0.3.0 三项功能说明 |
| README 标题与限制说明 | v0.3.0 |

同时确认：

- 投屏媒体协议版本为 transport.version=1（协议布局改变必须递增）。
- 控制协议 `proto=1`；v0.3 新字段全部可选，旧 Android 客户端可继续连接。
- 两端必须同版本发布；新手机 + 旧 Windows 或旧手机 + 新 Windows 都不能完成手机 → 电脑投屏。
- 更新日志在首次打开新版本时弹出一次，之后记录 lastSeenVersion；不要手工写死旧版本号。
- v0.3 新增 `access-control.json` 与 `logs/`、`quality-history.json`：升级时旧数据目录保留，`access-control.json` 损坏会自动重命名并重建；卸载默认不删除用户数据。

## 2. Windows 打包

### 2.1 构建前置

- Node.js 20+，Electron 33（devDependencies）。
- npm install 后执行：

~~~bash
cd windows
npm run typecheck
npm run test
npm run test:renderer
npm run build
~~~

- 生产配置在 package.json 的 build 字段：appId=tech.fengli.windows、productName=枫连、NSIS x64、artifactName=Fengli-${version}-setup.${ext}。当前 files 只包含 out/**，不要把测试目录或 node_modules 打进 asar。
- electron-vite 构建会生成 out/main、out/preload、out/renderer；确认 projection 页面与其 assets 存在。
- package.json 的 build.electronDist 指向 node_modules/electron/dist，electron-builder 直接复制本地 Electron 包，不会从 GitHub 下载 Electron。若构建机无法访问 GitHub，只需确保 npm install 已装好 Electron，并已缓存 winCodeSign/NSIS（或配置镜像）；不要删除该配置以免在受限网络下打包失败。
- 2026-12-17 实际构建：npm run dist:installer 通过（electron-builder 25.1.8 + Electron 33.4.11），生成 windows/dist/Fengli-0.2.1-setup.exe；未配置证书，因此未签名。构建时不要设置全局 ELECTRON_RUN_AS_NODE=1（某些 IDE/终端注入该变量会导致 Electron 以 Node 模式启动）。

### 2.2 安装包与签名

- npm run dist:installer 生成 NSIS 安装包（默认输出到 windows/dist/）。
- 正式发布建议配置代码签名，避免 SmartScreen 警告：

~~~powershell
$env:CSC_LINK = "C:\path\to\cert.pfx"        # 或 base64 证书
$env:CSC_KEY_PASSWORD = "********"
npm run dist:installer
~~~

证书与密码不要提交到仓库；在 CI 中用机密变量注入。
- 若设置 perMachine=false（当前配置），安装目录默认位于用户目录（本机旧版实测为 %LOCALAPPDATA%\Programs\fengli-desktop\枫连.exe，不同版本可能不同）。防火墙规则按程序路径放行时需使用实际安装路径。
- 构建后检查安装包能覆盖安装旧版（0.1.1），且卸载不会删除用户数据目录中的配对/设置/日志（按 Electron userData 默认行为）。

### 2.3 防火墙与端口

投屏媒体面 UDP 47655 是入站新端口；Windows 防火墙未放行时配对/文件可能正常，但手机 → 电脑投屏会停在等待首帧。安装后首次启动若出现 Windows 防火墙提示，必须勾选专用网络并允许访问；若用户已拒绝，可让用户手动添加规则，或以管理员身份执行：

~~~powershell
$exe = "$env:LOCALAPPDATA\Programs\fengli-desktop\枫连.exe"   # 以实际安装路径为准
New-NetFirewallRule -DisplayName "枫连 - 投屏媒体 UDP 47655" -Direction Inbound -Action Allow -Protocol UDP -LocalPort 47655 -Program $exe -Profile Private
New-NetFirewallRule -DisplayName "枫连 - 控制通道 TCP 47651" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 47651 -Program $exe -Profile Private
New-NetFirewallRule -DisplayName "枫连 - 文件接收 TCP 47653" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 47653 -Program $exe -Profile Private
New-NetFirewallRule -DisplayName "枫连 - 发现 UDP 47652,5353" -Direction Inbound -Action Allow -Protocol UDP -LocalPort 47652,5353 -Program $exe -Profile Private
~~~

- 当前安装器不会自动创建这些规则；如需要“开箱即用”，应在 NSIS 脚本（electron-builder 的 nsis.include）中增加带管理员权限的防火墙规则添加/卸载清理步骤，并在干净机器上验证。
- 端口 47655 为固定端口；若被占用，投屏失败并提示 udp_bind_failed，不会自动改端口。不要在同一台机器同时运行多个占用该端口的枫连实例（应用本身有单实例锁）。
- 确认 Electron/Chromium 的 H.264 解码未被禁用。不要设置 --disable-features=MediaFoundation... 或移除 electron 的专有编解码支持；WebGL2 不可用会导致投影窗口报错退出。

### 2.4 Windows 冒烟测试

在干净 Windows 10/11 机器上：

1. 安装新版 → 启动 → 能显示配对码，ClassIsland 连接码可用。
2. Windows 防火墙允许专用网络后，手机（v0.2.1）配对并发起投屏 → 出现投影窗口首帧。
3. 查看 %LOCALAPPDATA% 对应的 app data 目录下 cast-stats.log 是否每秒产生 phone->pc 行（注意实际目录为 %APPDATA%\fengli-desktop 或 Electron userData 对应目录）。
4. 验证 README 限制中列出的旧版电脑 → 手机 WebRTC 仍能启动（若保留该功能）。

已完成的本地验证：dist/win-unpacked/枫连.exe 在隔离 user-data-dir 下可启动并保持运行（主进程日志出现 LocalBridge 已启动；因本机已有旧实例运行，mDNS 服务名冲突属预期）。未执行全新机器安装/卸载测试，也未执行与真实手机的联调；注意清理测试环境中的 ELECTRON_RUN_AS_NODE 变量后再启动 Electron。

## 3. Android 打包

### 3.1 构建前置

- JDK 17+（Gradle 8.9；建议 JDK 17 或 21 的 LTS；本机验证使用 JDK 22 也可构建）。
- Android SDK Platform 35 与 Build-Tools 34/35（AGP 8.7.3 可能自动安装 Build-Tools 34）。在 android/local.properties 写入 sdk.dir=...（该文件不提交）。
- Gradle 缓存与镜像在 settings.gradle.kts 已配置（阿里云优先、官方回退）。

~~~bash
cd android
./gradlew testDebugUnitTest
./gradlew assembleDebug
~~~

- 调试 APK 输出到 android/app/build/outputs/apk/debug/app-debug.apk，使用本机 debug.keystore 签名，只适合内部测试，不能作为商店/长期分发版本。

### 3.2 发布签名

app/build.gradle.kts 当前没有配置 release 签名。2026-12-17 的 :app:assembleRelease 已通过编译，产物为 app-release-unsigned.apk（不能直接分发）；release/ 中交付的是 debug 签名 APK。发布前需：

- 新建发布用 keystore（jks），并在本机/CI 机密中保存别名与密码；
- 在 android/app/build.gradle.kts 增加 signingConfigs.create("release") 与 buildTypes.release.signingConfig，从环境变量或仓库外 gradle.properties 读取，不要把 keystore/密码提交到仓库；
- ./gradlew assembleRelease 后，用 apksigner verify --verbose 检查签名，再在真机安装验证。
- 当前构建产物检查：debug APK 经 apksigner 校验为 v2 签名（Android Debug 证书），aapt 显示 versionName=0.2.1 / versionCode=5 / targetSdk=35；zipalign -c -P 16 4 对 release/Fengli-0.2.1.apk 通过（16KB 页对齐）；AndroidManifest 中 ScreenCastService 的 foregroundServiceType=0x20（mediaProjection）。

### 3.3 R8 / 资源压缩与依赖

- 当前 release 的 isMinifyEnabled=false。若打开 R8，旧版电脑 → 手机功能依赖 org.webrtc.**，需要保留 WebRTC 类与 native 方法；ClassIsland/文件/网络相关类也应有对应 keep 规则。必须在开启 R8 后完整回归所有功能。
- APK 体积主要来自 WebRTC Android native 库（当前 debug 包约 100MB）。v0.2.0 起 phone_to_pc 已不再使用 WebRTC 采集，若确认可以放弃实验性的电脑 → 手机功能，可移除 io.github.webrtc-sdk:android 依赖、WebRtcEngine 与 KeyFrameVideoEncoderFactory 等旧代码，大幅减小包体；**本版本暂未移除**，以保留旧功能。
- WebRTC 依赖当前为 125.6422.07；不要随意升级到未验证的新版本（旧记录显示较新的 150 构建在部分 Android 15 设备存在 libc++ 崩溃）。若升级需重新跑完整测试矩阵。
- Android 15+ / Android 17 发布前，用 zipalign -c -P 16 4 检查 native 库 16KB 页对齐，并检查 Google Play 目标 API 要求；若商店要求更高 targetSdk，需要同时复审 MediaProjection 前台服务/录屏规则。

### 3.4 权限与清单

- 必须保留：INTERNET、ACCESS_NETWORK_STATE、ACCESS_WIFI_STATE、FOREGROUND_SERVICE、FOREGROUND_SERVICE_MEDIA_PROJECTION、POST_NOTIFICATIONS（Android 13+ 通知）、WAKE_LOCK（现有）。
- ScreenCastService 必须保持 foregroundServiceType="mediaProjection"，且应用代码在 startForeground 之后才调用 getMediaProjection。
- Android 17/ColorOS 真机需额外检查：后台启动限制、电池优化、自启动管理、悬浮窗/无障碍权限；这些是系统设置项，不是代码能完全规避的。

### 3.5 Android 冒烟测试

1. 全新安装 debug/release APK → 配对 → 录屏授权 → 电脑出现画面。
2. 旋转屏幕、切后台、锁屏解锁、拒绝授权、系统停止录屏各一次，确认无 Crash。
3. 拉取 cast-log.txt（adb shell run-as tech.fengli.app 或 adb pull 外部文件目录），确认「发送统计」含 codes 与 PTS 转换后的编码尺寸/帧率/码率/RTT/丢包/ABR。
4. 关闭网络/切换 Wi-Fi 后重连并再次投屏。

## 4. 发布产物与版本管理

- 2026-12-17 完成后 release/ 目录结构：

| 文件 | 说明 |
| ---- | ---- |
| Fengli-0.2.1.apk | Android debug 签名 APK，可用于安装测试（非发布签名） |
| Fengli-0.2.1-setup.exe | Windows NSIS 安装包（未签名） |
| FengliClassIsland-0.1.1.cipx | 插件包（版本未变，与 v0.2.1 客户端兼容） |
| SHA256SUMS.txt | 上述产物的 SHA-256 |
| archive-0.2.0/ | v0.2.0 APK 与 Windows 安装包归档 |
| archive-0.1.1/ | 旧版 Fengli-0.1.1.apk 与 Fengli-0.1.1-setup.exe 归档 |

- Android 签名发布版（app-release.apk）尚未提供；补齐 keystore 后请重新运行 assembleRelease、apksigner 校验并替换 release 中的 debug APK。
- Windows 安装包因未配置证书而未签名；在对外发布前建议配置证书并重新运行 dist:installer。旧版 app 已归档到 archive-0.2.0/ 与 archive-0.1.1/，避免与 0.2.1 混淆。
- 发布说明应明确：两端必须同时升级；媒体面为可信局域网明文 UDP；电脑 → 手机仍为实验性；Android 17/ColorOS 真机验证尚未完成。

## 5. 打包前最小门禁清单

- [x] Windows：npm run typecheck、npm test、npm run test:renderer、npm run build 全通过
- [x] Android：./gradlew testDebugUnitTest、./gradlew assembleDebug 通过；assembleRelease 编译通过（产物未签名，发布签名待配置）
- [x] Windows 安装包 Fengli 0.2.1 构建成功；win-unpacked 隔离 user-data 启动冒烟通过
- [x] versions 一致、release/ 产物、SHA256SUMS 与 README/test-checklist 状态更新
- [x] 更新日志、README、协议版本号与产物一致
- [ ] 真机清单（见 test-checklist.md）：至少一台 ColorOS/Android 15+ 与一台 Windows 11 完成手机 → 电脑 1080p60 基线、弱网 ABR、旋转、停止路径、日志核对
- [ ] Windows 安装器在干净机器安装/卸载，UDP 47655 防火墙规则可用
- [ ] Android 17/ColorOS 后台限制下前台服务可持续 10 分钟
- [ ] 配置 Windows 代码签名与 Android 发布 keystore；如开启 R8，回归电脑 → 手机旧功能、文件、集控与 ClassIsland

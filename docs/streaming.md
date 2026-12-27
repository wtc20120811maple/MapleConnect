# 枫连投屏内核架构（v0.2：自研 RTP/UDP + MediaCodec + WebCodecs/WebGL）

> 目标场景：教室演示无线投屏——优先低延迟，同时兼顾画质与弱网可用性。
> 主链路：Android 手机发送 → Windows 接收。电脑 → 手机仍是实验性遗留链路，见第 12 节。

## 1. 总体分层

~~~
┌──────────────────────────── Android 手机（发送端） ────────────────────────────┐
│                                                                              │
│  MediaProjection ──▶ VirtualDisplay(AUTO_MIRROR) ──▶ MediaCodec InputSurface │
│   (前台服务持有)          (镜像默认屏幕)                 │ H.264 硬编优先/软编降级  │
│                                                          │ SPS/PPS + IDR 每 1s    │
│                                                          ▼                       │
│                         AvcSupport 参数/分辨率校验 + ScreenAvcEncoder 出队       │
│                                                          │ Annex-B 访问单元       │
│                                                          ▼                       │
│  UdpCastTransport：RTP 分片/UDP 发送 + 2048 包重传环 + FLPB 探针 + FLFB 接收        │
│         ▲  NACK/重传、REPORT、ECHO、KEYFRAME_REQ                │                 │
│         └────────────────────────────────────────────── ABR/关键帧请求            │
└──────────────────────────────────────────────────────────────────────────────┘
                                    │ UDP 47655（局域网 IPv4）
                                    ▼
┌──────────────────────────── Windows（接收端） ────────────────────────────────┐
│  CastUdpReceiver（主进程）：绑定 47655、校验 token、只接受合法源地址               │
│         │ RTP 媒体包                                     ▲ 发送反馈/重传请求/回显     │
│         ▼                                                │                      │
│  RtpReceiverCore（纯逻辑，可单测）：分片重组 → NACK → 关键帧恢复 → 动态抖动缓冲      │
│         │ 完整 Annex-B 帧（IPC cast:frame）                                      │
│         ▼                                                                       │
│  投影窗口渲染进程：H264GlPlayer                                                  │
│    WebCodecs VideoDecoder（prefer-hardware → 自动 → software；prefer-low-latency） │
│         │ VideoFrame                                                             │
│         ▼                                                                       │
│    WebGL2：texImage2D(VideoFrame) → 全屏四边形 → Canvas（GPU 合成，不排队）          │
└──────────────────────────────────────────────────────────────────────────────┘

控制面（未改动）：WebSocket 47651 + AES-256-GCM；配对/文件/集控/LocalBridge 保持 v0.1。
~~~

设计原则：

1. **媒体与控制分离**：媒体走 UDP，丢包由 NACK 与关键帧恢复兜底，绝不阻塞控制信令；控制面只负责会话建立、传输参数（token/端口）和状态。
2. **采集零拷贝**：Android 不再让 WebRTC 创建 SurfaceTexture/ScreenCapturer；VirtualDisplay 直接把画面合成到编码器输入 Surface。
3. **接收端最小缓冲**：Windows 不做通用拥塞控制/大缓冲，只保留一个可解释、可测试、动态调整的小抖动缓冲。
4. **可恢复优先于完整性**：H.264 丢参考帧后无法继续解 P 帧，接收端直接丢到下一个 IDR，并立即请求关键帧；不做“等齐所有包”的无限重试。
5. **两端能力校验**：编码器参数以 MediaCodec 能力为准，不支持的项拒绝/降级并记录日志。

## 2. Android 采集与编码

核心文件：

| 文件 | 职责 |
| ---- | ---- |
| [ScreenCastService.kt](../android/app/src/main/java/tech/fengli/app/cast/ScreenCastService.kt) | 前台服务；先 startForeground，再把 resultCode/data 交给 AppSession |
| [CastSender.kt](../android/app/src/main/java/tech/fengli/app/cast/CastSender.kt) | 发送端编排：MediaProjection、编码器候选循环、UDP、ABR、统计、Android 版本差异与安全降级/提示 |
| [AvcSupport.kt](../android/app/src/main/java/tech/fengli/app/cast/AvcSupport.kt) | H.264 编码器枚举、能力校验、尺寸/帧率/码率规划、MediaFormat 配置回退 |
| [ScreenAvcEncoder.kt](../android/app/src/main/java/tech/fengli/app/cast/ScreenAvcEncoder.kt) | 单次编码会话：VirtualDisplay + MediaCodec 输入 Surface + 出队线程 + SPS/PPS 缓存 |
| [AvcUtils.kt](../android/app/src/main/java/tech/fengli/app/cast/AvcUtils.kt) | Annex-B 起始码、SPS/PPS、IDR 检测与拼接 |
| [UdpCastTransport.kt](../android/app/src/main/java/tech/fengli/app/cast/UdpCastTransport.kt) | RTP 分包发送、重传环、探针、FLFB 反馈接收与 NACK 重传 |
| [AbrController.kt](../android/app/src/main/java/tech/fengli/app/cast/AbrController.kt) | ABR 决策（纯逻辑，可 JVM 单测） |

### 2.1 MediaProjection 与前台服务

- 手机发起投屏后，Windows 先创建投影窗口、绑定 UDP 47655，再发含 transport 的 screen.start_result；手机此时才请求录屏权限，并在 ScreenCastService 中先调用 startForeground（类型 mediaProjection）再创建 MediaProjection。
- MediaProjection 的 resultCode 与 data 只能使用一次（Android 14+）。CastSender 内部调用 getMediaProjection(resultCode, data) 一次；在 createVirtualDisplay 之前注册 MediaProjection.Callback（Android 14+ 要求），系统停止录屏时走统一失败清理。
- **Android 14+ 的单个 MediaProjection 实例只能调用一次 createVirtualDisplay()**（目标 SDK ≥ 34 时重复调用会抛 SecurityException）。因此投屏期间不能为了切 ABR 分辨率、降级编码器或旋转屏幕而重建 VirtualDisplay。CastSender 通过 canRebuildSession 区分：Android 13 及以下保留按当前 ABR 比例/目标码率重建会话的能力；Android 14+ 只做运行时码率调整，屏幕方向/尺寸变化或编码器异常时安全结束本次投屏并向用户提示重新发起，绝不复用投影令牌再次创建 VirtualDisplay。
- VirtualDisplay 使用 DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR，尺寸/DPI 来自默认屏幕真实尺寸和编码规划；屏幕旋转或折叠屏尺寸变化通过 DisplayManager.DisplayListener 感知，具体处理见上一条。
- 停止顺序：标记停止 → 取消调度 → 停止编码会话（释放 VirtualDisplay、停止/释放 MediaCodec、释放 Surface）→ 关闭 UDP → 注销 MediaProjection 回调并停止投影 → 回调失败/清理完成。MediaProjection 令牌不复用。
- AppSession 停止投屏时会等待 CastSender 清理完成（最多 1.5 秒）再停止 ScreenCastService 的前台状态，避免 Android 14+ 出现“前台服务已停但录屏仍存活”的竞态窗口。

### 2.2 编码器选择与参数校验（AvcSupport）

候选枚举：

- 只考虑 MediaCodecList.ALL_CODECS 中 isEncoder=true 且支持 video/avc 的编码器。
- 分类：API 29+ 用 isHardwareAccelerated / isSoftwareOnly；旧版本与缺省情况按名称判断。硬件编码器排在前面；同优先级下 c2 前缀编码器优先；去重。
- 必须同时支持 COLOR_FormatSurface，否则排除（本内核不实现 YUV 缓冲输入回退）。

格式规划（planFormat）：

1. 从默认屏幕真实尺寸出发，最长边不超过用户选择（1080P=1920 / 2K=2560），再乘以 ABR 分辨率比例。
2. 按编码器 widthAlignment / heightAlignment 向下对齐，并保证为偶数；最小 64×64。
3. 第一轮保持目标帧率，用 areSizeAndRateSupported 检查；不支持则每步缩小 10% 重试，优先用分辨率换帧率。
4. 若降到最小仍不支持目标帧率，再按 getSupportedFrameRatesFor 夹紧帧率，从基准尺寸重新校验并缩小。
5. 码率按 bitrateRange 夹紧；返回实际 width/height/fps/bitrateKbps，写入日志与界面。

非法/不支持的输入（过小尺寸、奇数尺寸、超码率、超帧率、缺少 Surface 支持）在进入 MediaCodec.configure 前被拒绝或修正；每个编码器候选都必须先得到有效 FormatPlan 才会启动。

MediaFormat 配置（configure）：

- 必要项：video/avc、width、height、COLOR_FormatSurface、biteRate、frame-rate、i-frame-interval=1s。
- 可选项按优先级依次加入：max-b-frames=0（禁 B 帧）→ profile=AVCProfileBaseline（编码器支持时）→ bitrate-mode=CBR（不支持 CBR 则 VBR）→ repeat-previous-frame-after=250000us → latency=0 → low-latency=1（API 30+）→ priority=0。
- 任一可选参数导致 configure 失败，就释放该 MediaCodec 并从尾部丢弃可选参数重试，直至必要项。日志会记录成功的可选参数数量、是否成功禁 B 帧/强制 Baseline。极端情况下厂商编码器拒绝全部可选参数时仍会尝试基础配置，并记录警告。
- 禁止静默接受非法值：所有尺寸/帧率/码率在 planFormat 中已经过能力校验。

### 2.3 编码会话与关键帧

ScreenAvcEncoder：

- 每个会话拥有自己的 MediaCodec、输入 Surface、VirtualDisplay 与出队线程；Android 14+ 在一次投屏中只创建一次 VirtualDisplay，不支持通过重建会话切换分辨率/编码器；Android 13 及以下会在分辨率变化或运行时故障时重建单个会话。
- 出队线程实时读取编码输出，CODEC_CONFIG 缓冲或输出格式中的 csd-0/csd-1 会规范化成 Annex-B 后缓存。
- 关键帧识别：优先 BUFFER_FLAG_KEY_FRAME；厂商不设置标志时用 NAL 类型 5（IDR）兜底识别。
- 关键帧发送前检查 SPS(7)/PPS(8)：缺失时把缓存的参数集拼在访问单元前。接收端解码器不设置 description，按 Annex B 解析，因此每个关键帧都必须自带参数集。
- 每 1 秒定时调用 PARAMETER_KEY_REQUEST_SYNC_FRAME，并设置 KEY_I_FRAME_INTERVAL=1；网络层的 KEYFRAME_REQ 也会触发同步帧请求（80ms 节流）。
- repeat-previous-frame-after=250000 使静止画面也至少约 4fps 输出上一帧，保证关键帧请求、ABR 与统计不会因画面无变化而长期无帧可发；如果厂商拒绝该可选参数，则只在画面变化时输出。
- 运行时码率调整走 PARAMETER_KEY_VIDEO_BITRATE，并再次按编码器 bitrateRange 夹紧；Android 14+ 码率更新失败时回滚 ABR 目标值、保持当前码率，不重建会话；Android 13 及以下切换分辨率或码率更新失败时才重建会话。

编码器降级：

- 启动时按候选顺序依次尝试；configure 失败、start 失败、VirtualDisplay 创建失败都会尝试下一个候选。
- Android 13 及以下运行时 MediaCodec 异常/出队失败/意外 EOS：停止当前会话，继续尝试候选列表中的后续编码器（通常最终落到软编）；成功时通知 UI 编码器变更；全部失败才终止投屏。
- Android 14+ 运行时编码器异常：系统不允许重建 VirtualDisplay，停止投屏并明确提示「编码器运行异常，请重新发起投屏」，不尝试复用投影令牌。
- 硬件编码器不可用/异常时以界面提示告知已降级软件编码（仅 Android 13 及以下可在线降级）。

## 3. 媒体传输（UDP 47655）

二进制格式见 [protocol.md 第 5 节](protocol.md)。

- 发送端（手机）从任意临时 UDP 端口向 Windows 的 47655 发送 RTP 分片与 FLPB 探针，并从同一端口接收 FLFB。接收端（Windows）只向最近一次携带正确 token 的源地址回发反馈。
- 一帧 H.264 Annex-B 访问单元按 1200B 切成若干分片；RTP 序列号每片加一，Frame ID 每帧递增，Flags 标明关键帧与最后分片。
- 环形重传缓存保留最近 2048 个已发 RTP 包。NACK 中的序列号命中缓存则原样重发（不重新计入新包序号）；最多 3 轮。
- 每 500ms 发送 FLPB，接收端立即回 ECHO；手机用回显的 Sender Time 估算 RTT 并 EWMA 平滑（旧样本权重 3/4）。
- Windows 每 250ms 发 REPORT；其 NACK/关键帧请求独立于 REPORT，可随时发送。
- NACK 是唯一的重传机制，不做 FEC，不做应用层可靠重排。UDP 47655 仅 IPv4、固定端口，被占用时 Windows 端直接回 udp_bind_failed。

### 3.1 Windows 接收核心

RtpReceiverCore（无 Electron/网络依赖，纯逻辑）负责：

- 按 token 校验 RTP；解析分片，按 Frame ID 聚合，重复分片丢弃。
- 根据分片序列的连续性推断缺失分片，首轮约 3ms 后发 NACK，之后每约 8ms 重试，最多 3 轮；每包最多 64 个序列号。
- 帧级缺口：若下一期望帧尚未重组但更高帧已到，先立刻发 KEYFRAME_REQ 缩短恢复延迟；等待 32ms 宽限仍不齐则进入关键帧恢复。下一帧的残缺组装超过 max(60, min(200, buffer+45))ms 也进入恢复。
- 进入恢复后清空残缺帧与已排队帧，等待新的关键帧；只接受关键帧作为新的起点。
- 由任意分片反推分片 0 序列号，使分片 0 丢失也可发 NACK。
- 维护首个到达去重序列集合，统计周期内 received/lost/NACK 数、接收码率、到达间隔抖动；通过 sendFeedback 回调发 FLFB。v0.3 起 `getStats()` 额外暴露 `fragsReceived`（累计接收分片数），供质量面板的「UDP 分片」指标使用，不改变 NACK/缓冲算法。
- 抖动缓冲到期输出完整帧；每帧只输出一次，帧完成后才释放；传递给 onFrame 的帧由上层（webContents.send）序列化，不保留引用。

CastUdpReceiver（网络壳）：

- dgram udp4 绑定 47655，启动 4ms tick 定时器，接收消息后把合法 RTP/探针交给核心；记录最近的合法发送端；关闭时清理定时器、socket 与缓存。
- 通过 EventEmitter 暴露 frame/recovery/socket-error；resolve 的监听者在 CastManager 中只做窗口校验、phase 更新和 IPC 转发。

## 4. 动态抖动缓冲

目的：在内网几乎不增加延迟；发生抖动、乱序或 NACK 恢复时自动多等一点；平稳后缓慢回到低延迟。实现位于 [rtpReceiverCore.ts](../windows/src/main/rtpReceiverCore.ts) 的 adjustDelay / completeAssembly / enterRecovery。

- 范围：最小 12ms，最大 160ms；实际值通过 getStats().delayMs 暴露，并随每 250ms REPORT 的 bufferDelayMs 字段回传手机。
- 目标值：desired = clamp(8 + jitterMs × 1.5, 12, 160)，其中 jitterMs 是 RTP 到达时间间隔的 EWMA 抖动。
- 每 250ms 调整一次：
  - 最近 1.5 秒内发生过丢帧恢复：暂不下调，避免在弱网中振荡。
  - desired 大于当前值 + 2ms：当前值上调 max(1, 差值 × 0.5)，以 250ms 级快速跟随。
  - desired 小于当前值 − 0.5ms 且平稳超过 1.5 秒：每次下调 1ms，即约 4ms/s 缓慢回落。
- 进入关键帧恢复时立即在当前值上 +8ms（不超过 160ms），随后等待下一次调整。
- 帧到期时间 = max(完成重组时刻, 首片到达时刻 + 当前缓冲延迟)，因此：
  - 正常情况下完整帧在收到首片后延迟约 12ms 输出，而非等到“下一帧到来”。
  - 通过 NACK 重传补齐的帧，如果已经晚于缓冲期限，会在重组完成后立即输出（不再人为加延迟）。
- 关键帧恢复时丢弃队列中帧并重新请求 IDR；只有新的关键帧能重新开始播放。恢复时间通常是一次关键帧请求往返加编码器出帧时间，最长约 1 秒（周期性 IDR 兜底）。

## 5. ABR 策略

实现：[AbrController.kt](../android/app/src/main/java/tech/fengli/app/cast/AbrController.kt)；执行：[CastSender.kt](../android/app/src/main/java/tech/fengli/app/cast/CastSender.kt) tickAbr。每收到一个新的 REPORT（约 250ms 一次）评估一次；手动模式直接返回，不做调整。

### 5.1 坏网络判定

满足任一条件即记为坏报告：

- 丢包率 > 4%（lossPermille > 40；由 REPORT 的 received/lost 计算）
- RTT > 90ms（来自探针 ECHO 的 EWMA；尚未取得 RTT 时为 0，不触发）
- 抖动 > 40ms（REPORT.jitterUs / 1000）
- NACK 请求数 ≥ 4 且 NACK 请求数 / 接收包数 > 3%

连续 2 份坏报告，且距上次 ABR 动作至少 800ms，才执行一次降档。

### 5.2 降档顺序

AbrController 的 allowResolutionChanges 决定是否允许改变分辨率（CastSender 在 Android 14+ 传 false，Android 13 及以下传 true）：

1. **允许改分辨率（Android 13 及以下）**：先走分辨率阶梯（按最长边等比）100% → 75% → 56.25% → 42.2% → 31.6%；每档重建编码会话（VirtualDisplay + MediaCodec），首帧为新的关键帧。分辨率已在最低档时，才继续将目标码率乘以 0.8。
2. **不允许改分辨率（Android 14+，当前隐私/录制权限模型下唯一安全路径）**：不重建 VirtualDisplay，直接把目标码率乘以 0.8，通过 MediaCodec PARAMETER_KEY_VIDEO_BITRATE 动态生效；缩放比例始终保持 100%。
3. 码率下限为 max(600kbps, 峰值码率 × 30%)；码率已在最低时不再变化。

### 5.3 恢复顺序（优先码率）

好报告条件（全部满足）：丢包率 < 1.5%、RTT 在 1–60ms、抖动 < 20ms、NACK 比例 < 1%。

连续 6 份好报告（约 1.5 秒），且距上次动作至少 1000ms：

1. 若目标码率低于峰值：先每次增加 max(600kbps, 距峰值 × 30%)，直到回到峰值。
2. 码率回到峰值后，仅在允许改分辨率（Android 13 及以下）时才逐档恢复分辨率（31.6% → 42.2% → 56.25% → 75% → 100% 方向）；Android 14+ 到此结束，全程不重建采集会话。

这样避免网络刚恢复时分辨率/码率同时猛涨导致二次拥塞，也保证一次短暂抖动后不会长期锁在低码率。

### 5.4 与编码器的交互

- 仅码率变化：ScreenAvcEncoder.updateBitrate（再按 bitrateRange 夹紧）。Android 13 及以下失败时 CastSender 会用新码率重建会话；Android 14+ 失败时回滚 ABR 目标码率（AbrController.revertBitrate），继续使用当前编码码率，不重新创建 VirtualDisplay。
- 分辨率变化：仅 Android 13 及以下允许；按当前码率与比例重新 planFormat 后重建会话。Android 14+ AbrController 不会产生 resolutionChanged 动作。
- 手动模式：启动时的目标码率即峰值，不随时间变化；Android 13 及以下分辨率会因屏幕旋转/尺寸变化而重建，Android 14+ 旋转/尺寸变化会安全结束投屏并提示重新发起。
- 每次动作都写一条「ABR ...」日志，包含目标码率、缩放、丢包、RTT、NACK、重传计数，便于离线复盘。Android 14+ 的缩放字段固定为 100%，只应在码率维度变化。

### 5.5 手动恢复画质（v0.3）

- Windows 质量面板的「恢复画质」发送 `cast.abr_restore{castId}`（加密控制通道）。
- 手机端收到后按 §5.3 的既有恢复顺序执行（优先码率，其次分辨率），不改变 ABR 阈值、步长或频率，也不重建采集会话。
- 旧客户端忽略该消息；Windows 仍提示"请求已发送"，但面板需以实际码率/分辨率判断是否生效。
- 自动降档路径完全不变：弱网时仍由 §5.1/§5.2 触发，本次不新增自动策略。

## 6. Windows 解码与 GPU 渲染

核心文件：[h264Player.ts](../windows/src/renderer/src/h264Player.ts)、[projection.tsx](../windows/src/renderer/src/projection.tsx)、[avc.ts](../windows/src/shared/avc.ts)。

### 6.1 解码器（WebCodecs）

- 渲染进程收到完整 Annex-B 帧后交给 H264GlPlayer。关键帧会解析 SPS（profile/compat/level、画面裁剪后的宽高），生成 avc1.PPCCLL codec 字符串并设置 codedWidth/codedHeight。
- 解码器配置不传 description；按 W3C AVC 注册，这表示码流是 Annex B。关键帧必须自带 SPS/PPS，与 Android 发送端约定一致。
- hardwareAcceleration 按 prefer-hardware → no-preference → prefer-software 依次做 isConfigSupported，并保留 optimizeForLatency=true。第一条路径实际是否走硬件由 Chromium/GPU 驱动决定；日志/统计记录选择的偏好。
- 首帧或解码器被重置后只接受关键帧起播；配置期间到达的后续帧最多缓存 12 帧，超过则丢弃并等新关键帧，避免把不连续帧送给解码器。
- decodeQueueSize 超过 24 时主动丢弃引用链：重置解码器、请求关键帧，而不是让延迟无限增长。
- 解码器错误时重置并请求关键帧；解码成功输出的 VideoFrame 在渲染后立即 close，不跨帧持有。
- 分辨率变化（SPS 宽高改变）会重新配置解码器。

### 6.2 GPU 渲染（WebGL2）

- 渲染进程创建 WebGL2 上下文（antialias=false、desynchronized=true、high-performance、preserveDrawingBuffer=true），在一次纹理上传后直接 drawArrays(TRIANGLE_STRIP) 绘制全屏四边形。
- 纹理来源是 VideoFrame：Chromium 将解码输出上传/转换成纹理，YUV→RGB 与合成在 GPU 侧完成；绘制后立即关闭 VideoFrame，不再排队。
- 纹理坐标做上下翻转，画布宽高跟随 frame.displayWidth/displayHeight；CSS object-fit: contain 保持比例。
- v0.3 起在 `texImage2D + drawArrays` 前后采样 `performance.now()`，按 1 秒窗口平均为 `PlayerStats.renderMs`（GPU 异步完成，属于下界估计）；无样本时为 `null`，质量面板显示「不可用」而不是 0。
- preserveDrawingBuffer=true 使批注截图、冻结显示、2× 放大镜采样当前 WebGL 画布稳定可用。
- 冻结按钮只停止把新解码帧画到画布，UDP 接收、NACK、抖动缓冲与解码继续；解冻后显示下一帧。批注/放大镜/截图/远程输入仍沿用原有叠加层。
- WebGL 上下文丢失会上报为播放器错误并终止本次投屏，避免黑屏挂起。

### 6.3 渲染侧验证

- npm run test:renderer 会在隐藏的 Electron 窗口中用 WebCodecs VideoEncoder 生成 H.264 Annex-B 码流，喂给生产 H264GlPlayer，校验首帧、320×180 尺寸、顶部红色/底部绿色方向、中心蓝色像素、GL 错误为 0、解码错误为 0。该测试同时验证 WebCodecs 解码与 WebGL2 上传绘制链路。

### 6.4 投影窗口侧边栏与触控批注（projection.tsx / projection.css）

- 顶部只保留「手机画面」标题与实时统计；指针/画笔/橡皮/聚光/放大、颜色、清屏、冻结、截图全部收纳到右侧「工具」侧边抽屉。
- 侧边栏默认收起，只保留 50px 宽的「工具」把手；展开后悬浮在画面上（不挤压、不重排 canvas），内容超出窗口高度时在面板内滚动；窗口缩到最小 320×260 时把手、面板与底部全屏/停止按钮不重叠。把手在 UI 自动隐藏后仍保留，触控场景无需先移动鼠标即可点开。
- UI 在鼠标/触控活动后 3.2 秒无操作自动隐藏顶部与底部控件；侧边栏展开期间保持常显，窗口 pointermove/pointerdown/wheel 都会重新唤出。
- 画布使用 Pointer Events，不区分鼠标、触控和触控笔：pointerdown 记录唯一活动指针并 setPointerCapture；绘制时读取 getCoalescedEvents 追加触控/手写笔高频采样点；第二根手指按下、移动或抬起都不会串线或提前结束第一笔。
- 点击画布即保存单点圆点笔画；指针/聚光/放大/橡皮同样只跟踪第一根手指。画布 touch-action:none 防止触控滚动，侧边栏按钮 min-height 44px 并使用 touch-action:manipulation。
- 批注坐标仍按 contentBox 归一化到实际画面内容区（object-fit: contain 后的区域），留黑边时不偏移；绘制/远程输入/截图/冻结走原有协议。

## 7. 控制面接入与生命周期

- 配对与握手、信令通道、文件传输、Class/ClassIsland 均沿用 v0.2 之前实现；改动只在投屏会话的启动参数与统计字段（见 [protocol.md](protocol.md)）。
- AppSession 在收到带 transport 的 screen.start_result 后保存传输信息；录屏授权通过后创建 CastSender。CastSender 启动成功后发 screen.state(streaming)；首帧发送完成时通知界面。
- Windows CastManager：
  - 确认允许后创建投影窗口，等待渲染进程 WebGL/WebCodecs 初始化的 cast:ready。
  - 绑定 UDP 47655（随机 token），把 transport 放进 start_result；发送失败或端口占用直接拒绝并清理窗口。
  - 把接收核输出帧通过 IPC 发送给投影窗口（cast:frame）；把接收核统计（cast:netstats）与渲染统计合并写入 cast-stats.log，并约每 2s 把 screen.stats 发回手机。
  - 与旧投屏一致，支持窗口关闭、Esc/安全键、托盘、连接断开、系统录屏被取消等停止路径；清理顺序先停止接收器，再关窗口并释放会话。
  - 渲染进程在解码失败/积压时通过 cast:keyframe-request 请求关键帧；播放器初始化失败通过 cast:player-error 终止投屏。
- 旧版 WebRTC 分支：仅当 dir=pc_to_phone 时保留 rtc.offer/answer/ice 转发；phone_to_pc 的 rtc.offer 被忽略并记录警告日志。

## 8. Android 17 / ColorOS 兼容性处理

| 问题类型 | 处理 |
| ---- | ---- |
| MediaProjection 令牌只能使用一次（Android 14+） | 授权数据交给前台服务后的 CastSender 统一获取一次；不复用 resultData |
| 同一 MediaProjection 只能 createVirtualDisplay() 一次（Android 14+） | canRebuildSession 按系统版本区分：Android 14+ 整个投屏生命周期只创建一个 VirtualDisplay，ABR 只走 setParameters 调码率；禁止旋转/故障/分辨率切换时重建采集会话，必要时安全结束并提示重新发起 |
| 必须先注册 MediaProjection.Callback | 获取投影后、createVirtualDisplay 前立即 registerCallback；系统停止时统一失败清理 |
| 前台服务类型要求 | ScreenCastService 在获取投屏前调用 startForeground，类型为 mediaProjection；Manifest 声明 FOREGROUND_SERVICE_MEDIA_PROJECTION |
| 厂商编码器拒绝可选参数 | configure 逐级丢弃可选参数重试；失败则换下一个编码器；基础项无法配置时降级软编 |
| 编码器分辨率/帧率/码率差异 | planFormat 以 MediaCodecInfo 能力为准，对齐、缩放、夹紧；非法值不进入 configure |
| 部分编码器不置 KEY_FRAME 标志 | 使用 NAL 类型 5（IDR）兜底识别关键帧 |
| 编码器输出看似静止或无帧 | 设置 repeat-previous-frame-after（可选项）+ 每秒同步帧请求；若厂商拒绝该可选参数则退回按需输出 |
| 输出格式/CODEC_CONFIG 缺少起始码 | AvcUtils.ensureAnnexB 规范化为 Annex B |
| 运行时编码器异常（ColorOS 某些机型） | Android 13 及以下：停止会话并按候选顺序降级（通常转为软编）；通知 UI 编码器变更；全失败才终止。Android 14+：不复用投影令牌，停止并提示重新发起投屏 |
| 运行时低延迟参数不生效 | 也尝试 bundle 中 latency/low-latency/priority 等可选键；不支持不影响主流程 |
| 旋转/折叠屏尺寸变化 | DisplayListener 监听默认显示：Android 13 及以下按当前 ABR 比例重建会话；Android 14+ 结束本次投屏并提示重新发起，避免重复 createVirtualDisplay 触发 SecurityException |
| 设备只给 30fps 上限 | 先缩分辨率保帧率；仍不行则夹紧帧率并记录，避免 configure 失败 |

说明：当前项目 compileSdk/targetSdk 为 35（Android 15 行为基线），没有在本环境中升级到 Android 17 的 targetSdk。上述代码使用公开稳定 API 并做运行时能力校验，但 Android 17/ColorOS 具体机型仍需按 [test-checklist.md](test-checklist.md) 做真机验证；若未来升级 compileSdk/targetSdk，应重新跑完整清单。

## 9. 日志体系

| 位置 | 文件 | 内容 |
| ---- | ---- | ---- |
| Android | Android/data/tech.fengli.app/files/cast-log.txt | 录屏授权、编码器选择/配置、关键帧/SPS/PPS、UDP 就绪、ABR 动作、失败与降级、每秒「发送统计」 |
| Windows | %APPDATA%\fengli-desktop\logs\app.log | 应用日志：配对/授权/连接码/诊断/安全告警（v0.3 起统一走 LogSink） |
| Windows | %APPDATA%\fengli-desktop\logs\cast-stats.log | 每秒 phone->pc：width/height/fps/kbps/rttMs/decodeMs/renderMs/jitterMs/bufferMs/lossPermille/nack/recvFrames/frags/drops；pc->phone 旧链路发送统计 |
| Windows | %APPDATA%\fengli-desktop\logs\cast-sdp.log | 仅旧版 WebRTC 链路（电脑→手机）的 SDP 记录 |
| Windows | 控制台 | 接收就绪、UDP 绑定/异常、关键帧恢复（仅原因）、播放器错误、投屏停止 |
| Android 界面 | 投屏卡片 | 分辨率、实际发送 fps、码率、RTT、硬编/软编、编码器名、ABR 缩放比例、丢包率 |

v0.3 日志策略：

- `LogSink` 负责写入与轮转：`app.log`/`cast-stats.log` 默认 8MB×5（设置可调 1–64MB），`cast-sdp.log` 4MB×2；
- 写入前脱敏连接码、token、私钥、公钥原文与用户目录；本地日志保留 IP 便于排查，诊断包导出时才掩码；
- 旧路径 `%APPDATA%\fengli-desktop\cast-stats.log` / `cast-sdp.log` 不再新增，历史文件可手动删除；诊断包只收集 `logs/` 目录。

Android 发送统计（每秒一条）示例字段：

~~~
发送统计 编码尺寸=1920x1080@60fps 发送fps=60 关键帧=1 码率=8120kbps 目标码率=8000kbps 编码耗时=6.2ms RTT=4ms 丢包=0‰ 抖动=0ms 缓冲=14ms NACK=0 重传=0 NACK发送=0 缩放=100% 编码器=c2.qti.avc.encoder(硬编)
~~~

Windows phone->pc（每秒一条）示例字段：

~~~
phone->pc width=1920 height=1080 fps=60 kbps=8050 decodeMs=3.4 renderMs=1.2 jitterMs=0.8 bufferMs=14 lossPermille=0 nack=0 recvFrames=60 frags=1820 drops=0
~~~

排查建议：

- 手机无画面/首帧等待：看能否触发录屏授权、编码器是否启动、UDP 是否就绪、Windows 是否收到第一帧；两端的 UDP 端口/防火墙/token 是否匹配。
- 延迟高：先看 Android 编码耗时与 RTT，再看 Windows bufferMs/decodeMs；bufferMs 持续上升说明无线抖动或丢包严重。
- 画质糊/码率低：看 ABR 动作日志与缩放比例；若未触发 ABR 而码率低，检查手动模式与编码器上限。
- 花屏/卡住：搜索「接收端关键帧恢复」「KEYFRAME」「ABR」「重建编码器」；若频繁恢复，多为 Wi-Fi 丢包或 AP 隔离。

## 10. 为什么不再触发 Android SurfaceTexture 引用计数崩溃

旧手机 → 电脑链路使用 WebRTC ScreenCapturerAndroid，通过 SurfaceTextureHelper 和纹理回调把屏幕内容送入编码器；多一层 VideoSink/纹理帧所有权，在 Android 17/ColorOS 上容易因为回调时序或引用释放产生 TextureBufferImpl refcount 崩溃。

v0.2 的 phone_to_pc 链路完全移除这条路径：

- 采集：MediaProjection → VirtualDisplay → MediaCodec 输入 Surface，没有 SurfaceTextureHelper、没有自建 VideoSink、没有 WebRTC VideoFrame 引用计数。
- 编码：MediaCodec 输入 Surface 直接出 H.264 Annex-B，只读取 MediaCodec.BufferInfo 与 ByteBuffer。
- 解码显示：Windows 使用 WebCodecs VideoFrame（消费后立即 close）与 WebGL 纹理，不涉及 Android 图形缓冲区。
- 代码中仅剩的 WebRTC 用于 PC → 手机时 Android 作为接收端（SurfaceViewRenderer 显示），不经过手机视频采集链路。

## 11. 测试与验证现状

自动化测试（详见 [test-checklist.md](test-checklist.md)）：

- Windows：npm test（17 项通过：RTP/反馈协议、分片重组、NACK 重传、丢帧恢复、抖动缓冲、UDP 真实套接字、SPS 解析，以及既有 8 项核心测试）。
- Windows：npm run test:renderer（通过：真实 WebCodecs H.264 编解码 + WebGL2 渲染烟雾测试，校验画面方向与像素）。
- Android：./gradlew testDebugUnitTest（通过：ABR 4 项、RTP 协议 3 项、Annex-B 3 项）。
- 构建：Windows typecheck、electron-vite build 与 NSIS 安装包生成通过（Fengli-0.2.1-setup.exe，未签名）；Android testDebugUnitTest 与 assembleDebug 通过（debug APK 为 debug 签名，release 变体未签名）。debug APK 的 16KB zipalign 校验通过。
- Windows 打包产物冒烟：win-unpacked/枫连.exe 在隔离 user-data-dir 下启动并保持运行，主进程日志出现 LocalBridge 启动信息；未做全新机器安装/卸载测试。
- 尚未执行：真实 Android 手机 ↔ Windows 的端到端投屏延迟/弱网/厂商编码器测试（当前构建环境未连接 Android 真机或模拟器，见测试清单与环境限制）。

## 12. 遗留：电脑 → 手机（实验性 WebRTC）与隐私黑屏

- 方向：Windows 采集桌面/窗口 → WebRTC → 手机 WebRtcEngine 接收并用 SurfaceViewRenderer 显示；仍是实验性功能，不建议生产。
- 隐私黑屏：仅用于该方向。逻辑在 CastManager 与 monitorPower 中，依赖“熄屏兼容模式 + 看门狗 + 自动恢复”，没有 IddCx 虚拟显示器驱动时会自动禁用；关闭物理显示器后若采集连续约 3 秒无帧，恢复显示并禁用黑屏保护。旧版架构中关于 WebRTC 发送参数、playoutDelayHint、隐私黑屏状态机的说明仅对该遗留方向有效。
- 我们未在该方向引入新 RTP 内核；若未来把它也改成自研媒体面，应以新的协议版本与测试清单单独评估。
- 可选中继：该方向仍使用 WebRTC ICE。默认不配置 TURN（只直连/打洞）；Windows「设置 → TURN 中继」与 Android「我的 → TURN 中继」可填写用户自备的地址、账号、凭证后启用，本项目不提供官方中继。配置为空时跳过中继分支；部分填写/地址非法会在投屏启动前被拒绝。打洞失败固定提示「无内置官方中继，可选：异地组网 / 自建 TURN / IPv6 直连」。详见 [turn-relay.md](turn-relay.md)。

## 13. 核心代码索引

| 模块 | 手机端 | Windows 端 |
| ---- | ---- | ---- |
| 媒体协议 | [RtpProtocol.kt](../android/app/src/main/java/tech/fengli/app/cast/RtpProtocol.kt) | [rtpProtocol.ts](../windows/src/main/rtpProtocol.ts) |
| 发送/接收编排 | [CastSender.kt](../android/app/src/main/java/tech/fengli/app/cast/CastSender.kt)、[UdpCastTransport.kt](../android/app/src/main/java/tech/fengli/app/cast/UdpCastTransport.kt) | [castReceiver.ts](../windows/src/main/castReceiver.ts)、[rtpReceiverCore.ts](../windows/src/main/rtpReceiverCore.ts) |
| 采集/编码 | [ScreenAvcEncoder.kt](../android/app/src/main/java/tech/fengli/app/cast/ScreenAvcEncoder.kt)、[AvcSupport.kt](../android/app/src/main/java/tech/fengli/app/cast/AvcSupport.kt) | —（接收端不需要编码） |
| ABR/缓冲 | [AbrController.kt](../android/app/src/main/java/tech/fengli/app/cast/AbrController.kt) | 抖动缓冲在 [rtpReceiverCore.ts](../windows/src/main/rtpReceiverCore.ts) |
| 解码/渲染 | — | [h264Player.ts](../windows/src/renderer/src/h264Player.ts)、[projection.tsx](../windows/src/renderer/src/projection.tsx)、[avc.ts](../windows/src/shared/avc.ts) |
| 信令/生命周期 | [AppSession.kt](../android/app/src/main/java/tech/fengli/app/session/AppSession.kt)、[ScreenCastService.kt](../android/app/src/main/java/tech/fengli/app/cast/ScreenCastService.kt) | [cast.ts](../windows/src/main/cast.ts)、[controller.ts](../windows/src/main/controller.ts)、[preload/index.ts](../windows/src/preload/index.ts) |
| 测试 | [AbrControllerTest.kt](../android/app/src/test/java/tech/fengli/app/cast/AbrControllerTest.kt)、[RtpProtocolTest.kt](../android/app/src/test/java/tech/fengli/app/cast/RtpProtocolTest.kt)、[AvcUtilsTest.kt](../android/app/src/test/java/tech/fengli/app/cast/AvcUtilsTest.kt) | [cast.test.ts](../windows/src/main/__tests__/cast.test.ts)、[core.test.ts](../windows/src/main/__tests__/core.test.ts)、[turn.test.ts](../windows/src/main/__tests__/turn.test.ts)、[renderer-smoke](../windows/test/renderer-smoke/run.mjs) |

## 14. 已知限制

- 媒体面明文 + 64 位会话 token；无媒体加密、无身份认证握手（依赖控制面的加密通道下发 token）。
- 无 FEC；弱网严重丢包时依赖 NACK 与关键帧恢复，可能出现短暂卡顿/跳帧；无 TCP 回退。
- 仅 H.264；2K 60fps 是否能达到取决于手机编码器与 Wi-Fi 环境；编码器达不到时会自动降分辨率或帧率。
- UDP 47655 固定端口、IPv4；AP 隔离/访客网络下不可用。
- 尚未在真实 Android 17/ColorOS 硬件上验证，需按测试清单执行。
- 电脑 → 手机链路仍为旧 WebRTC 实现，不在本次重构范围内。

# 枫连 v0.2 通信协议

> 端口为默认值，需双方保持一致。
> 支持 Windows（接收端/主控端）与 Android。v0.2 起手机 → 电脑投屏使用自研 RTP/UDP 媒体面；其余控制、配对、文件、LocalBridge 协议保持 v0.1 兼容。
> v0.3 新增连接码状态/绑定/权限、质量遥测与诊断相关字段，**全部为可选字段**，`proto` 仍为 1；缺失时按第 8 节安全默认值处理。详见 [access-control.md](access-control.md)、[diagnostics.md](diagnostics.md)。

## 1. 端口

| 端口 | 协议 | 用途 |
| ---- | ---- | ---- |
| 47651 | TCP/WebSocket | 控制通道（握手、配对、投屏信令、文件协商） |
| 47652 | UDP 广播 | 发现兜底：电脑每 3s 广播 {"t":"fengli-beacon","v":1,"name":"<设备名>","port":47651} 到 255.255.255.255:47652，手机以报文源地址连接；手机可发送 {"t":"pair.probe","v":1}，电脑收到后单播回应 beacon |
| 47653 | TCP | Windows 文件数据服务（接收手机发送的文件） |
| 47654 | TCP | Android 文件数据服务（接收电脑发送的文件） |
| **47655** | **UDP** | **手机 → 电脑投屏媒体面（仅 IPv4）；RTP 媒体包、FLPB 探针、FLFB 反馈共用该端口，详见第 5 节** |
| 47672–47676 | HTTP/1.1 (回环) | LocalBridge，供 ClassIsland 组件读取 |

- mDNS 服务类型：_fengli._tcp.local，TXT：v=1,name=<设备别名>,caps=screen_rx,screen_tx,file,ci。
- 二维码：fengli://pair?v=1&h=<ip>:47651&c=<6位连接码>&n=<url-encoded 设备名>；只包含临时连接码与地址，不含长期密钥。
- 文件数据端口由对端在握手中通过 dataPort 告知：手机 hello.dataPort 恒为 47654，电脑在 hello.ok / pair.result 中返回 47653；发送方连接接收方的该端口。
- 投屏媒体面不单独做发现：Windows 端先绑定 UDP 47655，再在 screen.start_result 中把 transport 发给手机；手机从自己的临时 UDP 端口向 Windows 的该端口发送媒体包与探针，Windows 将 NACK/反馈回发到最近一次合法媒体包或探针的源地址端口。

## 2. 加密与身份

- 设备身份：ECDSA P-256 长期密钥对。公钥以 SPKI(base64) 传输，设备 ID = sha256(SPKI).hex[0..16]。
- 握手阶段交换临时 ECDH P-256 公钥，双方计算共享秘密：
  sessionKey = HKDF-SHA256(ikm=ECDH, salt=utf8("fengli-v1:"+sessionId), info="fengli-control", 32B)
- 会话内所有控制消息为 AES-256-GCM 信封（文本帧）：
  {"e":1,"n":"<12B nonce b64>","d":"<密文 b64>"}，AAD=fengli-ctl。明文为 JSON 消息，必须携带单调递增 seq。
- 文件数据密钥：HKDF-SHA256(sessionKey, salt=utf8("fengli-v1:"+sessionId), info="fengli-file|"+taskId, 32B)（每任务一把，帧头携带 fileIdx）。
- 连接码：6 位数字；v0.3 起支持 5/10/20 分钟与「今天内（本地 23:59:59）」四档有效期、单次使用、设备绑定、手动作废与临时权限。同一来源 5 次错误后锁定 60 秒，绑定条件连续 10 次不匹配锁定 5 分钟。码值只存哈希，详见 [access-control.md](access-control.md)。
- **投屏媒体面不加密**：RTP、探针与反馈为 UDP 明文，只校验 64 位随机会话令牌（见第 5 节）。媒体面的机密性/完整性不在当前版本保证范围内，只应用于可信局域网。

## 3. 握手（明文 JSON 文本帧）

手机 → 电脑：

~~~json
{"t":"hello","proto":1,"deviceId":"<16hex>","name":"我的手机","platform":"android",
 "pub":"<SPKI b64>","eph":"<ECDH 公钥 SPKI b64>","dataPort":47654,
 "caps":["perm-v1","quality-v1"],
 "ts":1733900000000,"sig":"<ECDSA(phoneKey, 'fengli-hello|'+deviceId+'|'+eph+'|'+ts) b64>"}
~~~

`caps` 为 v0.3 可选能力标签，仅用于展示与日志，**不参与任何安全判定**；旧客户端缺失时忽略。

ts 为毫秒级 Unix 时间戳，双方允许 ±5 分钟时钟偏差；超出范围电脑将拒绝连接。

电脑 → 手机（已信任设备直接放行）：

~~~json
{"t":"hello.ok","proto":1,"session":"<sid>","name":"书房电脑","platform":"windows",
 "deviceId":"<16hex>","pub":"<SPKI b64>","eph":"<ECDH 公钥 SPKI b64>","dataPort":47653,
 "sig":"<ECDSA(pcKey, 'fengli-ok|'+sid+'|'+eph+'|'+phoneEph) b64>",
 "hostCaps":["perm-v1","quality-v1","code-meta-v1","diag-v1"],
 "sessionInfo":{"perm":["status.view","screen.cast"],"permRequested":["status.view","screen.cast"],
   "grantId":"<id>","codeId":"<id>","expiresAt":"2026-12-12T12:05:00Z"}}
~~~

未知设备：{"t":"need_code","challenge":"<16B b64>"}

已配对但授权被撤销（v0.3）：`{"t":"reject","reason":"revoked","message":"该设备的授权已被撤销，请在电脑端重新生成连接码并重新配对。"}`，随后断开；手机不得自动重试配对。

手机提交连接码：

~~~json
{"t":"pair.request","code":"482916",
 "sig":"<ECDSA(phoneKey, 'fengli-pair|'+challenge+'|'+eph) b64>",
 "eph":"<ECDH 公钥 SPKI b64>"}
~~~

电脑返回：

~~~json
{"t":"pair.result","ok":true,"session":"<sid>","name":"书房电脑","platform":"windows",
 "deviceId":"<16hex>","pub":"<SPKI b64>","eph":"<ECDH 公钥 SPKI b64>","dataPort":47653,
 "sig":"<ECDSA(pcKey, 'fengli-ok|'+sid+'|'+eph+'|'+phoneEph) b64>"}
~~~

失败：
~~~json
{"t":"pair.result","ok":false,"reason":"bad_code|locked|denied|expired|busy|revoked|used|binding_mismatch|rate_limited|signature|bad_state",
 "message":"用户可读文案",
 "detail":{"constraint":"fingerprint|subnet|netType|platform|name","expected":"<期望>","actual":"<实际>","strength":"strong|medium|weak"}}
~~~
`detail` 仅 `binding_mismatch` / `rate_limited` 携带。旧客户端只读 `message`，新增 `reason` 不会导致解析失败。

成功时 `pair.result` 与 `hello.ok` 一样携带 `hostCaps` 与 `sessionInfo`：
`sessionInfo.perm` 为**实际生效**能力（预留的 `clipboard`/`cli` 不会出现），`sessionInfo.warn={reason:"perm_limited"}` 表示部分请求权限当前版本未实现。

握手完成后所有消息为加密信封。hello.ok / pair.result 中的公钥必须与手机记录一致，否则断开。

> **信任固定（M1）**
> - 手机收到 `hello.ok`（普通重连）时，必须用 `deviceId` 查找本地已绑定记录并严格比对 `pub`；
>   没有记录或公钥不一致时立即断开，禁止自动新增或覆盖信任记录。
> - 只有手机发出 `pair.request` 后收到的 `pair.result.ok` 才视为新配对（6 位连接码 + 电脑确认），
>   允许新增/更新绑定；手机未发出 `pair.request` 却收到的 `pair.result.ok` 一律拒绝。
> - 签名校验通过只证明对方持有对应私钥，不能替代本地公钥绑定校验。

## 4. 加密消息

| t | 方向 | 载荷 |
| - | ---- | ---- |
| ping / pong | 双向 | to（可选，对应 seq）；5s 心跳，15s 未响应判离线 |
| session.ready | 双向 | name, platform, version |
| device.update | 双向 | name（重命名） |
| screen.start | 手机 → 电脑 | castId, dir:"phone_to_pc"\|"pc_to_phone"（手机→电脑不再携带 SDP 参数） |
| screen.start_result | 电脑 → 手机 | castId, ok, reason?, message?, blackout?；ok=true 且 dir=phone_to_pc 时必须携带 transport 对象 |
| screen.blackout | 电脑 → 手机 | castId, state:"active"\|"failed"\|"" , reason? |
| screen.stop | 双向 | castId, reason |
| screen.state | 双向 | castId, state:"streaming"\|"ended"；手机→电脑在发送端首帧发出后发 streaming |
| screen.stats | 电脑 → 手机 | 约每 2s：castId, width, height, fps, kbps, rttMs, decodeMs, renderMs, connectMs, reconnects, jitterMs?, bufferMs?, lossPermille?, nack?, fragRecv?, netType, subnet, diagCode（不可测量字段显式 `null`，接收端显示「不可用」；v0.3 新增字段对旧客户端可忽略） |
| input.event | 双向 | 远程操控，坐标均为画面归一化值 0..1：kind:"tap",x,y、kind:"swipe",x1,y1,x2,y2,duration、kind:"scroll",x,y,dy、kind:"key",action:"back"\|"home"\|"recents" |
| rtc.offer / rtc.answer | 双向 | 仅电脑→手机（实验性）使用：castId, sdp（SDP 为纯字符串） |
| rtc.ice | 双向 | 仅电脑→手机使用：castId, candidate:{candidate,sdpMid,sdpMLineIndex} |
| file.offer | 发送方 → 接收方 | taskId, files:[{idx,name,size,mime,relPath?}], totalSize |
| file.accept | 接收方 → 发送方 | taskId, ok, reason?, message?, files?:[{idx, chunks:[已收块序号]}] |
| file.progress | 接收方 → 发送方 | taskId, received, total, speed |
| file.finish | 发送方 → 接收方 | taskId, shas:[{idx, sha256}]（每文件一条） |
| file.verified | 接收方 → 发送方 | taskId, ok, message? |
| file.cancel | 双向 | taskId, reason |
| session.kick | 电脑 → 手机 | reason, code?（`perm_revoked`\|`code_revoked`\|`security_violation`） |
| perm.update | 电脑 → 手机 | perm, permRequested?, grantId, reason:"operator_change"\|"revoked", effectiveAt（v0.3；旧客户端忽略） |
| cast.abr_restore | 电脑 → 手机 | castId（请求按既有 ABR 逻辑恢复画质，不改变算法参数） |
| sender.stats | 手机 → 电脑 | 编码/发送遥测，字段见下方「sender.stats 字段」；Android 每 2s 上报一次，Windows 已实现消费，缺失字段显示「不可用」 |

#### sender.stats 字段（手机 → 电脑，可选遥测）

| 字段 | 类型 | 含义 | Android 现状（`CastSender.SenderStats` / `statsMessage`） | Windows 消费 |
| --- | --- | --- | --- | --- |
| `castId` | string | 所属投屏会话 | 有；`statsMessage(castId, …)` 每次必带 | 必须等于当前 castId，且来源设备必须是会话归属设备 |
| `fps` | number | 编码/发送帧率 | 有 `fps`，每次发送 | 质量面板「编码帧率」 |
| `kbps` | number | 实际发送码率 | 有 `kbps`，每次发送 | 「发送带宽」 |
| `targetKbps` | number | ABR 目标码率 | 有 `targetKbps`，每次发送 | 「目标码率」 |
| `encodeMs` | number? | 单帧编码耗时 | 有 `encodeMs`（新增默认 -1）；`statsMessage` 仅在 `>=0` 时写入，无采样时字段缺席 | 「编码耗时」；缺席为「不可用」 |
| `nacksReceived` | number | 发送端累计收到的 NACK 次数 | 有 `nacksReceived`，每次发送 | 质量面板「收到 NACK」 |
| `resends` | number | 发送端累计重传次数 | 有 `resends`，每次发送 | 「UDP 重传」 |
| `scalePercent` | number | ABR 当前分辨率缩放百分比 | 有 `scalePercent`，每次发送 | 仅保留原始遥测，面板不展示（面板以接收侧分辨率/码率为准） |
| `encoder` | string | 编码器名称 | 有 `encoderName`，报文键名已映射为 `encoder` | 仅保留原始遥测，面板不展示（手机端 UI/日志展示） |
| `hardware` | boolean | 是否硬编 | 有 `hardware`，每次发送 | 仅保留原始遥测，不参与安全/降档判定 |
| `framesSent` | number | 累计发送帧数（Long） | 有 `framesSent`，每次发送 | 未展示；面板使用接收侧 `recvFrames`，避免两端口径混淆 |
| `fragSent` | number | 累计发送分片数（Long） | 有 `fragSent`，每次发送 | 「发送分片」 |

说明：

- Android 端每 2s 调用 `maybeSendSenderStats` 发送一次；`encodeMs` 未采到样本时不写该键，而不是写 0/-1。
- `framesSent`/`fragSent`/`nacksReceived`/`resends` 为**累计值**；缺失或旧客户端不发送时，Windows 面板显示「不可用」，不得用 0 代替。
- 旧 Android 客户端（v0.2.1）不发送该消息：Windows 不报错、不断开连接，只把对应指标标为「不可用」。

seq 为每条加密消息的单调序号（接收方丢弃重复/回退消息）。

### 4.1 手机 → 电脑投屏启动时序

1. 手机发送 screen.start（dir=phone_to_pc），进入等待确认。
2. Windows 完成弹窗/自动允许后创建投影窗口；渲染进程完成 WebGL/WebCodecs 准备并回调 cast:ready。
3. Windows 绑定 UDP 47655（失败则回 ok=false, reason=udp_bind_failed），成功则发送：

~~~json
{"t":"screen.start_result","castId":"<id>","ok":true,
 "transport":{"proto":"fengli-rtp","version":1,"port":47655,"token":"<16位hex>"}}
~~~

4. 手机收到后校验 proto/version/port/16 位十六进制 token，失败则发送 screen.stop 并提示升级；通过后请求 MediaProjection 录屏权限。
5. 手机启动前台服务并创建 MediaProjection、VirtualDisplay、MediaCodec、UDP 传输与 ABR。
6. 发送端首帧从 UDP 发出后，手机发送 screen.state(streaming)；Windows 收到首帧转发给渲染进程后也会把本地 phase 置为 streaming。
7. 任一时刻，Windows 可发 screen.stop 停止；手机也可发 screen.stop 主动停止。

### 4.2 screen.start_result 的旧链路分支

- 电脑 → 手机（实验性 WebRTC）：仍按旧格式返回 ok/blackout，不包含 transport；手机会初始化 WebRtcEngine 接收端，后续 rtc.offer/answer/ice 仅用于该方向。
- 旧版手机客户端与 v0.2 Windows 不兼容：Windows 不再接受 phone_to_pc 的 rtc.offer，旧手机会停在等待画面。
- 旧版 Windows 与新手机不兼容：旧 Windows 不返回 transport，新手机直接终止并提示「电脑端投屏组件版本不兼容」。

## 5. 投屏媒体面（UDP 47655，自研 RTP）

所有多字节整数均为**大端**。一个 UDP 数据报对应一个 RTP 媒体包、一个 FLPB 探针或一个 FLFB 反馈包，三者靠报文内容/端口区分。

### 5.1 RTP 媒体包

~~~
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-------------------------------+---------------+-------------------------------+
|V=2|P=0|X=0|CC=0 |M| PT=96       |       Sequence Number         |
+-------------------------------+---------------+-------------------------------+
|                          Timestamp                            |
+---------------------------------------------------------------+
|                         SSRC                                  |
+---------------------------------------------------------------+
|                      Stream Token (64 bits)                  |
+---------------------------------------------------------------+
|                        Frame ID (32 bits)                    |
+---------------+---------------+---------------+---------------+
|  Frag Index   |  Frag Count   |     Flags     |   Reserved    |
+---------------+---------------+---------------+---------------+
|                    Fragment Payload ...                      |
~~~

- RTP 固定头 12B：V=2，P=0，X=0，CC=0；PT=96；M 位在最后一个分片置 1；Sequence Number 每发一个分片加 1（16 位回绕）；Timestamp 为 90kHz 时钟（由编码 PTS 换算，同一帧分片相同）；SSRC 由发送端随机生成。
- 枫连负载头 18B：Stream Token u64（8B）、Frame ID u32（4B）、Frag Index u16（2B）、Frag Count u16（2B）、Flags u8（1B）、Reserved u8（1B，固定 0）。
- 负载：Annex-B H.264 访问单元的分片，每片最大 **1200 字节**，整包最大 1230 字节；Frag Index 从 0 开始，Frag Count=1 表示整帧在单包中。
- Flags：bit0 KEYFRAME；bit1 CONFIG（保留，当前发送端不单独发送 CONFIG 帧）；bit2 LAST_FRAG（与 M 位一致）。
- Frame ID 对每个编码访问单元递增（从 0 开始）；Frag Index/Count 描述该访问单元内部切片。接收端按 (Frame ID, Frag Index) 重组，RTP 序列号用于丢包检测/NACK。
- 每个关键帧必须自包含 SPS(7) 与 PPS(8) 以及 IDR 切片（NAL 类型 5）；发送端在编码器未把 SPS/PPS 与关键帧一起输出时会自动补在关键帧前。只有关键帧能开始或恢复解码；丢参考帧后的 P 帧必须丢弃直到新的关键帧。
- 同一帧的所有分片 RTP 序列号连续；接收端可由任一分片反推分片 0 的序列号，从而在分片 0 丢失时也能针对缺失序列号发 NACK。
- 不使用 FEC；不使用 RTP 扩展头/CSRC/填充；无分片大小超过 1200B。

### 5.2 FLPB 探针（手机 → Windows）

28 字节：

| 偏移 | 长度 | 字段 | 说明 |
| ---- | ---- | ---- | ---- |
| 0 | 4 | Magic | ASCII "FLPB" |
| 4 | 1 | Version | 1 |
| 5 | 1 | Type | 1（探针） |
| 6 | 2 | Reserved | 0 |
| 8 | 8 | Stream Token | 与会话 transport.token 相同（u64 大端） |
| 16 | 4 | Probe ID | 递增序号 u32 |
| 20 | 8 | Sender Time | 手机单调时钟微秒 u64，仅由接收端原样回显，不参与对端计算 |

手机每 500ms 发送探针；Windows 收到后立刻回 ECHO，手机用「收到 ECHO 时刻 − Sender Time」估算 UDP RTT，EWMA 平滑后供 ABR 使用。

### 5.3 FLFB 反馈（Windows → 手机）

公共头 16 字节：

| 偏移 | 长度 | 字段 |
| ---- | ---- | ---- |
| 0 | 4 | Magic：ASCII "FLFB" |
| 4 | 1 | Version：1 |
| 5 | 1 | Type：1=REPORT，2=NACK，3=KEYFRAME_REQ，4=ECHO |
| 6 | 2 | Reserved：0 |
| 8 | 8 | Stream Token：u64 大端 |

**REPORT（Type=1，固定 56 字节）**：偏移 16 起依次为 10 个 u32：intervalMs、highestSeq、packetsReceived、packetsLost、nackSent、framesCompleted、framesDropped、recvKbps、jitterUs、bufferDelayMs。Windows 每 250ms 发一次；手机据此更新 ABR 并记录统计。

- packetsReceived：本统计周期内首次到达的 RTP 序列号数量（不含重复/重传重复包）。
- packetsLost：本周期按最高序列号跨度估算的未恢复丢包数。
- nackSent：本周期发出的 NACK 序列号请求总数。
- framesCompleted：本周期从抖动缓冲交给解码端的完整帧数；framesDropped：本周期丢弃的帧/残帧数。
- recvKbps：本周期接收 RTP 字节速率（含重传）；jitterUs：包到达间隔抖动 EWMA（微秒）；bufferDelayMs：当前抖动缓冲目标延迟。

**NACK（Type=2）**：偏移 16 为 count u16（≤64），偏移 18 为 Reserved u16，偏移 20 起为 count 个 u16 缺失序列号。一个 NACK 包最多携带 64 个序列号；接收端最多重试 3 轮（首轮等待约 3ms，之后约每 8ms 一轮）。

**KEYFRAME_REQ（Type=3）**：无负载，共 16 字节。接收端发现丢帧/关键帧请求/解码器请求新 IDR 时发送；发送端收到后立刻调用 MediaCodec 请求同步帧。

**ECHO（Type=4，固定 28 字节）**：偏移 16 为 probeId u32，偏移 20 为 senderTimeUs u64（原样复制 FLPB 中的值）。

所有 FLFB 包必须携带当前会话 Stream Token；Windows 仅接受 RTP 或 FLPB 中携带同一 Token 的源地址，并只向该地址回发反馈；手机仅接受带正确 Token 的 FLFB。Token 不匹配的 UDP 包被静默丢弃。

### 5.4 媒体面行为约定

- 同一时间只有一路投屏；Windows 在投屏结束时关闭 UDP 47655 并丢弃会话 Token，下一路投屏重新生成随机 64 位 Token。
- 抖动缓冲、NACK 重试、关键帧恢复和 ABR 的完整规则见 [streaming.md](streaming.md)。简要约束：抖动缓冲目标延迟范围 12–160ms；网络恢复时优先恢复码率；NACK 失败导致的丢帧必须等待新的 IDR，不能继续解码依赖丢失参考帧的 P 帧。
- Android 端探针/反馈使用同一个临时本地 UDP 端口发出和接收；Windows 绑定固定端口 47655。
- 视频数据不加密，详见第 2 节安全说明。

## 6. 文件数据通道（TCP）

发送方连接接收方 dataPort，先发送一行明文 JSON 头：

~~~json
{"t":"file.data","taskId":"...","deviceId":"...","proto":1}
~~~

其后为 GCM 密封帧：[4B 大端密文长度（含 16B tag）][12B nonce][密文+tag]，AAD=fengli-data。
每帧明文 = 4B fileIdx + 8B offset（大端） + 数据，最大 1 MiB 数据。断点续传以 1 MiB 为粒度，块序号 = offset / 1 MiB；接收方在 file.accept.files[].chunks 中列出已完整落盘的块序号，发送方跳过这些块但仍对完整文件计算 SHA-256。

全部数据写完后发送方仅半关闭（shutdownOutput），保持连接直至收到 file.verified：接收方在 file.finish 中核对 SHA-256，通过后落盘到「下载/枫连接收」并回复 file.verified.ok=true；若连接在 file.finish 之前关闭，接收方按失败处理但保留已收块以便续传。

## 7. LocalBridge（回环 HTTP）

仅绑定 127.0.0.1。令牌写入 %LOCALAPPDATA%\Fengli\localbridge.json（仅当前用户可读）。

| 方法 | 路径 | 说明 |
| ---- | ---- | ---- |
| GET | /v1/status | 服务/客户端/组件状态、连接码、码状态、过期时间、已连接设备数、权限摘要、最近配对结果 |
| GET | /v1/access/records?limit=20 | 只读连接记录（不含 IP/指纹/码值），v0.3 新增 |
| GET | /v1/pairing-code | 连接码、过期时间、refreshNonce（30s） |
| POST | /v1/pairing-code/refresh | 需 X-Fengli-CSRF: <refreshNonce> 与 Content-Type: application/json |
| GET | /v1/events | SSE status 事件（状态/连接码变化推送） |
| GET | /v1/component-manifest | 组件名/版本/尺寸能力，无敏感信息 |

- 所有请求（除 manifest）需 Authorization: Bearer <token>。
- 任何携带 Origin 头的请求一律拒绝（浏览器页面不可调用）。
- localbridge.json 字段：service:"fengli-localbridge"、version、port、token（32B hex）、pid、exePath、startedAt；文件随服务启动重写，退出时删除。
- SSE /v1/events：连接后立即推送一次 event: status，随后每 10s 推送；15s 发送 : ping 保活。
- 组件未启用时 /v1/status 的 componentEnabled=false 且 pairingCode=null；/v1/pairing-code 返回 {"enabled":false,"code":null}。
- 响应示例：

~~~json
{
  "service": "fengli-localbridge", "version": 2,
  "clientRunning": true, "componentEnabled": true, "connectedDevices": 1,
  "pairingCode": "482916", "expiresAt": "2026-12-12T12:05:00Z",
  "bridgeVersion": 2,
  "codeState": "pending|used|expired|revoked|binding_mismatch|failed|disabled|none",
  "codeHint": "••••••", "codeExpiresAt": "2026-12-12T12:05:00Z", "activeCodes": 1,
  "lastPairResult": {"result":"binding_mismatch","at":"2026-12-12T11:59:00Z",
    "deviceNameMasked":"小*…","failReason":"platform_mismatch"},
  "lastKick": {"code":"perm_revoked","reason":"临时授权已撤销",
    "at":"2026-12-12T11:58:00Z","deviceNameMasked":"小*…"},
  "permSummary": ["status.view","screen.cast"],
  "serverTime": "2026-12-12T12:00:00Z"
}
~~~

- 旧字段保持不变；新增字段缺失时插件按"有码=pending、无码=none"回退。
- `pairingCode` 仅在 `codeState=pending`（或仍有可用码）时非空；`binding_mismatch`/`failed` 也会返回当前码，便于重试。
- `/v1/access/records` 返回 `{records:[{auditId,codeId,deviceNameMasked,platform,netType,result,failReason,at}]}`，设备名已掩码。
- `lastKick` 来自 `session.kick{code}`（`perm_revoked|code_revoked|security_violation`），设备名已掩码；插件据 `code` 显示"授权已撤销/连接码已作废/安全校验失败"，10 分钟内有效。

## 8. 协议版本与兼容性

- 控制握手 proto 仍为 1，加密消息、配对、文件与 LocalBridge 格式保持向后兼容；v0.3 新字段全部可选。
- 旧 Android 客户端（v0.2.1）缺失 `sessionInfo`/`caps`/`sender.stats` 时：电脑端按"完整权限、无编码遥测"处理，质量面板对应项显示「不可用」；旧客户端只读 `message`，新增 `pair.result.reason` 安全。
- 缺失 `grant` 的旧配对设备首次重连时补建 `source:"legacy"` 完整授权；`perm` 为空数组时除 `status.view` 外全部拒绝（fail-closed）。
- 投屏媒体面的 transport.proto 为 "fengli-rtp"，transport.version 为 1；不匹配时手机拒绝启动投屏并提示升级。
- 控制面消息都经既有 AES-GCM 加密通道传输，因此 transport.token 不需要额外加密；任何能解密控制信令的对端都已通过设备身份验证。
- 后续若修改 RTP 头布局、Flags、反馈类型，必须递增 transport.version，并在两端同时发布。
- `perm.update`、`cast.abr_restore`、`sender.stats` 未知时旧客户端必须忽略（不得断开），这是双向兼容的前提。

# M1 修复：重连公钥固定（Trust Pinning）

## 问题

`ControlClient.completeSession` 在重连（`hello.ok`）时只做了：

1. `deviceId == sha256(pub)[0..16]` 的自洽校验；
2. 用消息里的 `pub` 验证签名。

这两步只能证明“对方持有与 `pub` 对应的私钥”，不能证明对方就是之前与手机配对的那台电脑。
同时 `AppSession.onReady` 在每次成功后都会无条件 `upsertTrusted`，用本次握手的公钥覆盖本地记录。
攻击者只需伪装成同名电脑、使用自己的密钥完成握手，就能把信任记录替换成自己的公钥并劫持投屏。

## 修复方式

### 1. 流程区分

| 握手结果 | 流程 | 是否允许写信任记录 |
| --- | --- | --- |
| `hello.ok` | 普通重连 | 禁止；必须命中本地绑定且公钥严格一致 |
| `pair.result.ok` | 新配对（6 位连接码 + 电脑确认） | 允许新增/更新绑定；但必须确实发出过 `pair.request` |

- `ControlClient` 新增 `pairRequestSent`，只有 `submitCode()` 真正发出 `pair.request` 后才置为 true；
  未请求的 `pair.result.ok` 直接拒绝。
- `need_code` 到达时重置 `pairRequestSent`。
- `TrustFlow` 在 `completeSession` 入口由消息类型决定，不再依赖可伪造的数据。

### 2. 重连硬校验

`PeerTrustPolicy.evaluate()` 对 `TrustFlow.RECONNECT`：

- 本地没有该 `deviceId` 的绑定 → 拒绝（`NO_PINNED_RECORD`）；
- 对方公钥与绑定的公钥不是完全相同的 Base64 文本 → 拒绝（`PUBLIC_KEY_MISMATCH`）；
- 全部通过才接受重连。

公钥比较使用 `MessageDigest.isEqual` 做常量时间、严格文本比较，不按设备名/设备 ID 前缀做宽松匹配。
校验失败发生在 ECDH 之前：不派生会话密钥、不进入 `ready`、不发送 `session.ready`，直接关闭 WebSocket。

### 3. 持久绑定

- 新配对成功后在 `session.ready` 之前调用 `TrustedPeerStore.savePairedPeer`，同步写入
  `deviceId + publicKey`（应用私有 SharedPreferences，与 AndroidKeyStore 中的长期设备身份配套）。
- `Prefs.upsertTrusted` 改为 `commit()` 并返回结果；写入失败则拒绝连接。
- 重连流程只调用只读的 `pinnedPublicKey`，不写任何信任记录。
- `AppSession.onReady` 不再无条件 `upsertTrusted`，并做二次绑定校验作为兜底。

### 4. 不变的部分

- ECDSA 身份、临时 ECDH、HKDF、AES-256-GCM 信封/文件帧的算法与参数均未改动；
- 配对码流程、ABR、投屏（RTP/UDP）、文件传输、发现与信令逻辑未改动；
- Windows 端协议无需改动。

## 日志

- 匹配成功：`Diag.log("安全: 重连公钥匹配成功 deviceId=... pcKeyFingerprint=...") `
- 不匹配并拒绝：`Diag.warn("安全告警: 重连公钥不匹配，疑似中间人攻击，已拒绝连接 ...")`
- 无绑定记录：`Diag.warn("安全告警: 重连未找到已绑定公钥，已拒绝连接 ...")`
- 新配对保存：`Diag.log("安全: 新配对公钥绑定已保存 ...")`
- 失败写盘：`Diag.warn("安全: 新配对信任绑定写入失败，拒绝连接 ...")`

`Diag.warn` 同时写 logcat（WARN）与 `cast-log.txt`。

## 测试用例

### 单元测试

文件：`android/app/src/test/java/tech/fengli/app/crypto/PeerTrustPolicyTest.kt`

| 用例 | 输入 | 期望 |
| --- | --- | --- |
| 重连公钥匹配 | RECONNECT + 相同公钥 | `AcceptReconnect` |
| 重连公钥不一致 | RECONNECT + 攻击者公钥 | `Reject(PUBLIC_KEY_MISMATCH)` |
| 重连无绑定 | RECONNECT + 无 pinned | `Reject(NO_PINNED_RECORD)` |
| 同名不同公钥 | RECONNECT + 另一把公钥 | `Reject(PUBLIC_KEY_MISMATCH)` |
| 验证码配对新增 | NEW_PAIRING + 已发 pair.request | `AcceptNewPairing` |
| 验证码配对更新 | NEW_PAIRING + 已发 pair.request + 已有绑定 | `AcceptNewPairing` |
| 未请求的配对结果 | NEW_PAIRING + 未发 pair.request | `Reject(UNSOLICITED_PAIR_RESULT)` |
| 公钥严格比较 | 相同 / 不同 / 多空格 / null | 仅完全相同为 true |

运行：

```powershell
cd android
.\gradlew.bat testDebugUnitTest
```

### 手工/集成验证清单

1. 正常首次配对：输入 6 位码并在电脑确认 → 手机保存绑定、连接成功；日志出现“新配对公钥绑定已保存”。
2. 正常重连：电脑返回 `hello.ok` → 连接成功；日志出现“重连公钥匹配成功”；`shared_prefs/fengli.xml` 中该电脑的 `publicKey` 未变化。
3. 中间人模拟：用另一把密钥（同名电脑）响应 `hello.ok`，签名请求带该密钥、`deviceId` 也由该密钥推导 → 手机必须断开；
   界面提示“电脑身份已变更…疑似中间人攻击”；日志出现“重连公钥不匹配…已拒绝连接”；信任列表未新增该设备。
4. 清空手机信任记录后连接一台仍记得手机的电脑：电脑返回 `hello.ok` → 手机以“无本地配对记录”拒绝，不自动写入信任。
5. 未提交连接码时服务端直接发送 `pair.result.ok` → 手机拒绝，不写入信任。
6. 新配对保存失败场景（模拟存储不可写）→ 手机拒绝建立会话。

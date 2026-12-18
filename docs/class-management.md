# 集控（Class）模块对接说明

> 枫连开源免费，仅提供源码/安装包/教程，**不提供托管集控服务**。
> 学校/机构可基于以下最小 API 自建集控服务器；未部署时 Class 模式扫码校验无法完成，客户端会引导切换个人模式。

## 1. 设备绑定（Windows 一体机 / 被控端）

1. Windows「设置 → 集控服务器」填写服务器地址与组织标识，点击「扫码加入集控」。
2. 客户端生成一次性二维码：

```
fengli-class://bind?v=1&server=<serverUrl>&org=<org>&device=<deviceId>&name=<deviceName>&token=<oneTimeToken>
```

3. 管理员在集控后台扫描该二维码，将 `device` 注册到对应班级。
4. 客户端每 2 秒轮询绑定状态：

```
GET <serverUrl>/api/class/device/enroll/status?org=<org>&device=<deviceId>&token=<token>
→ 200 {"status":"pending"}
→ 200 {"status":"bound","classId":"c-101","className":"高一(1)班"}
→ 200 {"status":"expired"}
```

5. `status=bound` 后本机进入集控模式（顶部显示「集控 · 班级名」），开始接收服务器指令；
   `token` 一次性使用，绑定成功后客户端不再展示二维码。
6. 断开绑定：

```
POST <serverUrl>/api/class/device/unbind
{"device":"<deviceId>","token":"<token>"}   // 尽力通知，失败不阻塞
```

未绑定状态下，客户端**不会连接任何集控信令通道**，只保留个人点对点投屏。

## 2. 教师账号登录（手机端 Class 模式）

1. 手机启动/切换模式时选择「枫连 Class」。
2. 扫描集控服务器提供的用户登录二维码：

```
fengli-class://login?v=1&server=<serverUrl>&token=<oneTimeUserToken>
```

3. 手机调用：

```
POST <serverUrl>/api/class/user/login
{"token":"<oneTimeUserToken>","deviceName":"<手机名>"}
→ {"ok":true,"role":"teacher|head_teacher","name":"张老师","classId":"c-101","className":"高一(1)班","expiresAt":1799999999000}
```

4. 身份（任课老师/班主任）**只能由服务器下发**，客户端不可自行切换。
5. 登录成功后手机显示 Class 身份卡片；「退出 Class 身份」仅清除账号会话，回到模式选择页，本地个人投屏配置保留。
6. 登录失败/服务器不可达：提示并引导切换「枫连个人」。

## 3. 审计日志

服务器应在以下操作写入审计日志（含时间、设备/用户标识、组织、结果）：

- 设备绑定扫码与绑定成功/过期
- 设备解绑
- 教师登录成功/失败
- 集控指令下发（远控、任务、信号）

## 4. 集控指令通道（预留）

设备绑定后可连接（当前版本仅保留接口，未默认启用业务指令）：

```
WSS <serverUrl>/ws/class?device=<deviceId>&org=<org>&token=<deviceToken>
```

消息结构建议与现有控制通道一致（`t` 字段 + 加密信封可选），客户端在 `managed=false` 时必须忽略所有指令。

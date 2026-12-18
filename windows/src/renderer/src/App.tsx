import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import QRCode from 'qrcode'
import type {
  AppState,
  ClassUiState,
  DeviceRecord,
  DialogRequest,
  Settings,
  SnackbarMessage,
  TransferInfo
} from '@shared/types'
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CastIcon,
  CheckIcon,
  CloseIcon,
  EditIcon,
  ErrorIcon,
  FileIcon,
  FolderIcon,
  LinkIcon,
  PhoneIcon,
  PowerIcon,
  RefreshIcon,
  SendIcon,
  SettingsIcon,
  StopIcon,
  TrashIcon,
  WifiIcon
} from './icons'
import { LogoIcon } from './LogoIcon'
import { TURN_FALLBACK_HINT, validateTurnConfig } from '@shared/turn'
import { formatBytes, formatClock, formatSpeed, remainingText } from './format'

const api = window.desktop.api
const CODE_TTL_MS = 300_000

type SnackTone = SnackbarMessage['tone']

function useSnackbar(): {
  snacks: SnackbarMessage[]
  push: (text: string, tone?: SnackTone) => void
} {
  const [snacks, setSnacks] = useState<SnackbarMessage[]>([])
  const push = useCallback((text: string, tone: SnackTone = 'info') => {
    const id = Date.now() + Math.random()
    setSnacks((s) => [...s.slice(-3), { id, text, tone }])
    setTimeout(() => setSnacks((s) => s.filter((m) => m.id !== id)), 6000)
  }, [])
  return { snacks, push }
}

export default function App() {
  const [state, setState] = useState<AppState | null>(null)
  const [dialog, setDialog] = useState<DialogRequest | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [renameTarget, setRenameTarget] = useState<DeviceRecord | null>(null)
  const [dragging, setDragging] = useState(false)
  const dragDepth = useRef(0)
  const { snacks, push } = useSnackbar()
  const [classUi, setClassUi] = useState<ClassUiState | null>(null)
  const [changelogDismissed, setChangelogDismissed] = useState(false)

  useEffect(() => {
    void api.classGet().then(setClassUi).catch(() => undefined)
    const off = api.onClassState(setClassUi)
    return off
  }, [])

  useEffect(() => {
    void api.getState().then(setState)
    const offState = api.onState(setState)
    const offDialog = api.onDialog(setDialog)
    const offSnack = api.onSnackbar((m) => {
      push(m.text, m.tone)
    })
    return () => {
      offState()
      offDialog()
      offSnack()
    }
  }, [])

  const connected = state?.connected.length ?? 0

  const onDropFiles = useCallback(
    async (files: File[]) => {
      const paths = files.map((f) => api.getPathForFile(f)).filter((p) => p.length > 0)
      if (paths.length === 0) {
        push('未能读取拖入的文件', 'error')
        return
      }
      if (!connected) {
        push('尚未连接手机，无法发送文件', 'warn')
        return
      }
      const res = await api.sendFiles(paths)
      if (!res.ok && res.message) push(res.message, 'error')
      else if (res.ok) push('文件已发送到手机', 'success')
    },
    [connected, push]
  )

  useEffect(() => {
    const onEnter = (e: DragEvent): void => {
      e.preventDefault()
      if (!e.dataTransfer?.types.includes('Files')) return
      dragDepth.current++
      setDragging(true)
    }
    const onOver = (e: DragEvent): void => e.preventDefault()
    const onLeave = (e: DragEvent): void => {
      e.preventDefault()
      dragDepth.current = Math.max(0, dragDepth.current - 1)
      if (dragDepth.current === 0) setDragging(false)
    }
    const onDrop = (e: DragEvent): void => {
      e.preventDefault()
      dragDepth.current = 0
      setDragging(false)
      void onDropFiles(Array.from(e.dataTransfer?.files ?? []))
    }
    window.addEventListener('dragenter', onEnter)
    window.addEventListener('dragover', onOver)
    window.addEventListener('dragleave', onLeave)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragenter', onEnter)
      window.removeEventListener('dragover', onOver)
      window.removeEventListener('dragleave', onLeave)
      window.removeEventListener('drop', onDrop)
    }
  }, [onDropFiles])

  if (!state) {
    return <div className="app" />
  }

  return (
    <div className="app">
      <header className="appbar">
        <div className="brand">
          <div className="brand-mark">
            <LogoIcon size={36} />
          </div>
          <div>
            <div className="brand-title">枫连</div>
            <div className="brand-sub">
              {state.deviceName} · {connected > 0 ? `${connected} 台手机在线` : '局域网协同'}
            </div>
          </div>
        </div>
        <div className="appbar-spacer" />
        {classUi?.managed && (
          <span
            className="version-chip"
            style={{
              background: 'var(--secondary-container)',
              color: 'var(--on-secondary-container)'
            }}
            title="已加入集控"
          >
            集控 · {classUi.className || '已绑定'}
          </span>
        )}
        <span className="version-chip">v{state.version}</span>
        <button className="icon-btn" title="设置" onClick={() => setSettingsOpen(true)}>
          <SettingsIcon />
        </button>
      </header>

      <div className="content">
        <div className="col">
          <PairCard state={state} />
          <FooterNote state={state} />
        </div>

        <div className="col">
          {state.cast && <CastBanner state={state} />}
          <DevicesCard
            state={state}
            onForget={(id) => void api.forgetDevice(id)}
            onRename={setRenameTarget}
          />
          <TransfersCard state={state} push={push} />
        </div>
      </div>

      {dragging && (
        <div className="drop-overlay">
          <SendIcon size={30} />
          <div className="drop-title">松开发送到手机</div>
          <div className="drop-sub">
            {connected > 0 ? '文件将通过加密通道传输，支持断点续传' : '请先在手机上完成配对连接'}
          </div>
        </div>
      )}

      <Snackbars snacks={snacks} />

      {dialog && <DialogHost req={dialog} onClose={() => setDialog(null)} />}
      {settingsOpen && <SettingsDialog state={state} onClose={() => setSettingsOpen(false)} />}
      {!changelogDismissed && state.settings.lastSeenVersion !== state.version && (
        <UpdateLogDialog
          version={state.version}
          onClose={() => {
            setChangelogDismissed(true)
            void api.updateSettings({ lastSeenVersion: state.version })
          }}
        />
      )}
      {renameTarget && (
        <RenameDialog
          device={renameTarget}
          onClose={() => setRenameTarget(null)}
          onSave={(name) => {
            void api.renameDevice(renameTarget.deviceId, name)
            setRenameTarget(null)
          }}
        />
      )}
    </div>
  )
}

/* ------------------------------ 配对卡片 ------------------------------ */

function PairCard({ state }: { state: AppState }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const code = state.pairingCode
  const [now, setNow] = useState(Date.now())
  const [host, setHost] = useState(state.lanAddress)

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  useEffect(() => {
    if (!state.lanAddresses.includes(host)) setHost(state.lanAddress)
  }, [state.lanAddresses, state.lanAddress, host])

  useEffect(() => {
    if (!code || !canvasRef.current) return
    const payload = `fengli://pair?v=1&h=${host}:47651&c=${code.code}&n=${encodeURIComponent(state.deviceName)}`
    void QRCode.toCanvas(canvasRef.current, payload, {
      width: 172,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#174C3A', light: '#FFFFFF' }
    }).catch(() => undefined)
  }, [code?.code, host, state.deviceName])

  const remainMs = code ? Math.max(0, code.expiresAt - now) : 0
  const frac = Math.max(0, Math.min(1, remainMs / CODE_TTL_MS))
  const warn = remainMs <= 60_000
  const digits = code ? code.code.split('') : ['-', '-', '-', '-', '-', '-']

  return (
    <section className="card pair-card">
      <div className="card-title">
        <LinkIcon size={17} />
        连接手机
        <span className="muted small" style={{ marginLeft: 'auto', fontWeight: 500 }}>
          扫码或输入连接码
        </span>
      </div>

      <div className="qr-wrap">
        <canvas ref={canvasRef} width={172} height={172} />
      </div>

      <div className="divider">或输入连接码</div>

      <div className="code-row">
        <div className="code-group">
          {digits.slice(0, 3).map((d, i) => (
            <span className="digit" key={`a${i}`}>
              {d}
            </span>
          ))}
        </div>
        <span className="code-dash" />
        <div className="code-group">
          {digits.slice(3).map((d, i) => (
            <span className="digit" key={`b${i}`}>
              {d}
            </span>
          ))}
        </div>
        <button
          className="icon-btn"
          title="刷新连接码"
          onClick={() => void api.refreshCode()}
        >
          <RefreshIcon />
        </button>
      </div>

      <div className={`ttl${warn ? ' warn' : ''}`}>
        <div className="ttl-bar">
          <i style={{ width: `${frac * 100}%` }} />
        </div>
        <span className="ttl-text">{warn ? '即将失效 ' : ''}{remainingText(remainMs)}</span>
      </div>

      <div className="addr-chip">
        <WifiIcon size={15} />
        <span>同一局域网内访问</span>
        <code>
          {host}:47651
        </code>
      </div>
      {state.lanAddresses.length > 1 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
          {state.lanAddresses.map((ip) => (
            <button
              key={ip}
              className={`chip${host === ip ? ' active' : ''}`}
              style={{ border: 'none', cursor: 'pointer' }}
              title="使用此地址生成二维码"
              onClick={() => setHost(ip)}
            >
              {ip}
            </button>
          ))}
        </div>
      )}
      <div className="section-hint">连接码 5 分钟内有效，每次刷新后旧码立即作废。</div>
      <div className="section-hint">
        若手机搜索不到或连接超时，请在 Windows 防火墙中允许「枫连」访问专用网络（TCP 47651/47653/47654、UDP 5353/47652）。
      </div>
    </section>
  )
}

/* ------------------------------ 设备 ------------------------------ */

function DevicesCard({
  state,
  onForget,
  onRename
}: {
  state: AppState
  onForget: (id: string) => void
  onRename: (d: DeviceRecord) => void
}) {
  const connectedIds = new Set(state.connected.map((c) => c.deviceId))
  const paired = state.devices.filter((d) => !connectedIds.has(d.deviceId))

  return (
    <section className="card">
      <div className="card-header">
        <div className="card-title">
          <PhoneIcon size={17} />
          设备
          <span className="chip" style={{ marginLeft: 2 }}>
            {state.connected.length} 在线
          </span>
        </div>
        <button
          className="btn tonal small"
          disabled={state.connected.length === 0}
          onClick={() => void api.pickAndSendFiles()}
        >
          <SendIcon size={15} />
          发送文件
        </button>
      </div>
      <div className="card-body">
        {state.connected.length === 0 && paired.length === 0 && (
          <div className="empty">
            还没有配对过的手机。
            <br />
            在手机端打开枫连，扫描左侧二维码即可配对。
          </div>
        )}
        {state.connected.map((c) => (
          <div className="device-row" key={c.deviceId}>
            <div className="avatar">
              <PhoneIcon />
            </div>
            <div className="device-meta">
              <div className="device-name">
                <span className="online-dot" />
                {c.name}
              </div>
              <div className="device-sub">
                已连接 · {c.ip}
                {c.latencyMs !== undefined ? ` · 延迟 ${c.latencyMs} ms` : ''}
              </div>
            </div>
            <div className="row-actions">
              <button
                className="btn text small"
                onClick={() => void api.disconnectDevice(c.deviceId)}
                title="断开这台手机"
              >
                断开
              </button>
            </div>
          </div>
        ))}
        {paired.map((d) => (
          <div className="device-row" key={d.deviceId}>
            <div className="avatar offline">
              <PhoneIcon />
            </div>
            <div className="device-meta">
              <div className="device-name">{d.name}</div>
              <div className="device-sub">
                上次连接 {formatClock(d.lastSeenAt)} · {d.platform}
              </div>
            </div>
            <div className="row-actions">
              <button className="icon-btn" title="重命名" onClick={() => onRename(d)}>
                <EditIcon />
              </button>
              <button className="icon-btn" title="忘记此设备" onClick={() => onForget(d.deviceId)}>
                <TrashIcon />
              </button>
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}

/* ------------------------------ 投屏横幅 ------------------------------ */

function CastBanner({ state }: { state: AppState }) {
  const cast = state.cast!
  const title =
    cast.dir === 'phone_to_pc'
      ? `${cast.deviceName} 正在投屏到电脑`
      : `电脑屏幕已投送到 ${cast.deviceName}（实验性）`
  const sub =
    cast.dir === 'pc_to_phone'
      ? cast.blackout
        ? '隐私黑屏已开启：本机屏幕显示黑色，手机端可见真实画面'
        : '隐私黑屏未生效，正在建立连接…'
      : cast.phase === 'streaming'
        ? '画面已开始播放'
        : '正在建立视频连接…'
  const stats = cast.stats
  return (
    <div className="cast-banner">
      <div className="cast-icon">
        <CastIcon size={22} />
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div className="cast-title">{title}</div>
        <div className="cast-sub">
          {sub}
          {stats ? ` · ${stats.width}×${stats.height} · ${stats.fps}fps` : ''}
        </div>
        {cast.dir === 'pc_to_phone' && (
          <div className="warn-box" style={{ marginTop: 8, padding: '6px 10px' }}>
            实验性功能，不稳定性巨大，不建议现阶段投入生产环境
          </div>
        )}
      </div>
      <button className="btn small" onClick={() => void api.stopCast()}>
        <StopIcon size={13} />
        停止投屏
      </button>
    </div>
  )
}

/* ------------------------------ 传输列表 ------------------------------ */

const STATUS_TEXT: Record<TransferInfo['status'], string> = {
  waiting: '等待接收',
  active: '传输中',
  done: '已完成',
  failed: '失败',
  canceled: '已取消'
}

function TransfersCard({
  state,
  push
}: {
  state: AppState
  push: (text: string, tone?: SnackTone) => void
}) {
  const list = state.transfers
  return (
    <section className="card">
      <div className="card-header">
        <div className="card-title">
          <FileIcon size={17} />
          文件传输
          <span className="muted small" style={{ fontWeight: 500 }}>
            最近 {list.length > 0 ? Math.min(list.length, 30) : 0} 条
          </span>
        </div>
        <button
          className="btn text small"
          disabled={state.connected.length === 0}
          onClick={() => void api.pickAndSendFiles()}
        >
          选择文件…
        </button>
      </div>
      <div className="card-body">
        {list.length === 0 ? (
          <div className="empty">
            暂无传输记录。
            <br />
            把文件拖进窗口，或点击右上角选择文件发送到手机。
          </div>
        ) : (
          list.slice(0, 30).map((t) => (
            <TransferRow key={t.taskId} t={t} push={push} />
          ))
        )}
      </div>
    </section>
  )
}

function TransferRow({ t, push }: { t: TransferInfo; push: (text: string, tone?: SnackTone) => void }) {
  const name =
    t.files.length === 1
      ? t.files[0].name
      : `${t.files[0]?.name ?? '文件'} 等 ${t.files.length} 项`
  const pct =
    t.status === 'done'
      ? 1
      : t.totalSize > 0
        ? Math.max(0, Math.min(1, t.transferred / t.totalSize))
        : 0
  const active = t.status === 'active' || t.status === 'waiting'
  const retryable = t.status === 'failed' && t.direction === 'out'
  const subParts: string[] = []
  subParts.push(t.direction === 'out' ? '发送' : '接收')
  subParts.push(formatBytes(t.totalSize))
  if (t.status === 'active' && t.speed) subParts.push(formatSpeed(t.speed))
  subParts.push(formatClock(t.createdAt))
  if (t.status === 'failed' && t.message) subParts.push(t.message)

  return (
    <div className="transfer-row">
      <div className="avatar" style={{ width: 36, height: 36, borderRadius: 12 }}>
        {t.direction === 'out' ? <ArrowUpIcon size={16} /> : <ArrowDownIcon size={16} />}
      </div>
      <div className="transfer-meta">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div className="transfer-name" style={{ flex: 1 }}>
            {name}
          </div>
          <span className={`chip ${t.status}`}>{STATUS_TEXT[t.status]}</span>
        </div>
        <div className="transfer-sub">
          {subParts.map((s, i) => (
            <span key={i}>{s}</span>
          ))}
        </div>
        {(t.status === 'active' || t.status === 'waiting') && (
          <div className="progress">
            <i style={{ width: `${pct * 100}%` }} />
          </div>
        )}
        {t.status === 'done' && (
          <div className="progress done">
            <i style={{ width: '100%' }} />
          </div>
        )}
        {t.status === 'failed' && (
          <div className="progress failed">
            <i style={{ width: `${pct * 100}%` }} />
          </div>
        )}
      </div>
      <div className="row-actions">
        {active && (
          <button className="icon-btn" title="取消传输" onClick={() => void api.cancelTransfer(t.taskId)}>
            <CloseIcon />
          </button>
        )}
        {retryable && (
          <button
            className="icon-btn"
            title="重试并断点续传"
            onClick={() => void api.retryTransfer(t.taskId)}
          >
            <RefreshIcon size={16} />
          </button>
        )}
        {t.status === 'done' && t.direction === 'in' && t.saveDir && (
          <button className="icon-btn" title="打开接收目录" onClick={() => void api.openPath(t.saveDir!)}>
            <FolderIcon size={17} />
          </button>
        )}
      </div>
    </div>
  )
}

/* ------------------------------ 页脚 ------------------------------ */

function FooterNote({ state }: { state: AppState }) {
  return (
    <div className="footer-note">
      <span>
        ClassIsland 组件 · 127.0.0.1:{state.localBridge.port}
        {state.settings.classIslandEnabled ? ' · 已启用' : ' · 未启用'}
      </span>
      <span>{state.mdnsRunning ? '局域网发现中' : '发现服务未启动'}</span>
    </div>
  )
}

/* ------------------------------ Snackbar ------------------------------ */

function Snackbars({ snacks }: { snacks: SnackbarMessage[] }) {
  return (
    <div className="snackbar-host">
      {snacks.map((m) => (
        <div className={`snackbar ${m.tone}`} key={m.id}>
          {m.text}
        </div>
      ))}
    </div>
  )
}

/* ------------------------------ 对话框宿主 ------------------------------ */

function DialogHost({
  req,
  onClose
}: {
  req: DialogRequest
  onClose: () => void
}) {
  if (req.kind === 'pair' && req.pair) {
    return <PairDialog req={req} onClose={onClose} />
  }
  if (req.kind === 'receiveFiles' && req.receive) {
    return <ReceiveDialog req={req} onClose={onClose} />
  }
  if (req.kind === 'cast' && req.cast) {
    return <CastDialog req={req} onClose={onClose} />
  }
  if (req.kind === 'error' && req.error) {
    return (
      <div className="scrim">
        <div className="dialog">
          <div className="dialog-icon error">
            <ErrorIcon />
          </div>
          <h2>{req.error.title}</h2>
          <p>{req.error.message}</p>
          {req.error.detail && (
            <details style={{ marginTop: 12 }}>
              <summary className="muted small" style={{ cursor: 'pointer' }}>
                技术详情
              </summary>
              <p className="small" style={{ marginTop: 8, wordBreak: 'break-all', userSelect: 'text' }}>
                {req.error.detail}
              </p>
            </details>
          )}
          <div className="dialog-actions">
            <button
              className="btn filled"
              onClick={() => {
                api.respondDialog({ id: req.id, allow: false, cancel: true })
                onClose()
              }}
            >
              知道了
            </button>
          </div>
        </div>
      </div>
    )
  }
  return null
}

function PairDialog({ req, onClose }: { req: DialogRequest; onClose: () => void }) {
  const data = req.pair!
  const [trust, setTrust] = useState(true)
  const respond = (allow: boolean): void => {
    api.respondDialog({ id: req.id, allow, trust: allow && trust })
    onClose()
  }
  return (
    <div className="scrim">
      <div className="dialog">
        <div className="dialog-icon">
          <PhoneIcon size={24} />
        </div>
        <h2>「{data.deviceName}」请求配对</h2>
        <p>确认这是你正在使用的手机。配对后，手机会记住本电脑，可在局域网内快速重连。</p>
        <div style={{ marginTop: 14 }}>
          <div className="kv">
            <span>设备平台</span>
            <span>{data.platform}</span>
          </div>
          <div className="kv">
            <span>来源地址</span>
            <span>{data.ip}</span>
          </div>
        </div>
        <label className="check-row">
          <input type="checkbox" checked={trust} onChange={(e) => setTrust(e.target.checked)} />
          信任此设备，下次连接无需再次确认
        </label>
        <div className="dialog-actions">
          <button className="btn text" onClick={() => respond(false)}>
            拒绝
          </button>
          <button className="btn filled" onClick={() => respond(true)}>
            允许配对
          </button>
        </div>
      </div>
    </div>
  )
}

function ReceiveDialog({ req, onClose }: { req: DialogRequest; onClose: () => void }) {
  const data = req.receive!
  const respond = (allow: boolean): void => {
    api.respondDialog({ id: req.id, allow })
    onClose()
  }
  return (
    <div className="scrim">
      <div className="dialog">
        <div className="dialog-icon">
          <ArrowDownIcon size={22} />
        </div>
        <h2>「{data.deviceName}」想发送文件</h2>
        <p>
          共 {data.files.length} 个文件，合计 {formatBytes(data.totalSize)}
        </p>
        <div className="file-list">
          {data.files.slice(0, 6).map((f) => (
            <div className="file-item" key={f.idx}>
              <FileIcon size={15} />
              <span className="fname">{f.relPath ?? f.name}</span>
              <span className="fsize">{formatBytes(f.size)}</span>
            </div>
          ))}
          {data.files.length > 6 && (
            <div className="file-item muted small">还有 {data.files.length - 6} 个文件…</div>
          )}
        </div>
        {data.dangerous.length > 0 && (
          <div className="warn-box">
            包含可执行或脚本类文件：{data.dangerous.join('、')}。请仅接收来自可信设备的文件，打开前务必确认来源。
          </div>
        )}
        <div style={{ marginTop: 12 }}>
          <div className="kv">
            <span>保存到</span>
            <span>{data.saveDir}</span>
          </div>
          <div className="kv">
            <span>磁盘剩余</span>
            <span>{formatBytes(data.freeSpace)}</span>
          </div>
        </div>
        <div className="dialog-actions">
          <button className="btn text" onClick={() => respond(false)}>
            拒绝
          </button>
          <button className="btn filled" onClick={() => respond(true)}>
            接收文件
          </button>
        </div>
      </div>
    </div>
  )
}

function CastDialog({ req, onClose }: { req: DialogRequest; onClose: () => void }) {
  const data = req.cast!
  const dirIn = data.dir === 'phone_to_pc'
  const respond = (allow: boolean): void => {
    api.respondDialog({ id: req.id, allow })
    onClose()
  }
  return (
    <div className="scrim">
      <div className="dialog">
        <div className="dialog-icon">
          <CastIcon size={22} />
        </div>
        <h2>{dirIn ? '手机请求投屏到电脑' : '手机请求接收电脑屏幕（实验性功能）'}</h2>
        <p>
          {dirIn
            ? `「${data.deviceName}」希望把手机画面显示在电脑上。`
            : `「${data.deviceName}」希望查看本电脑屏幕。若已启用黑屏保护，开始时电脑物理屏幕会显示黑色，只有手机端可见真实桌面。`}
        </p>
        {!dirIn && (
          <>
            <div className="warn-box" style={{ fontWeight: 600 }}>
              实验性功能，不稳定性巨大，不建议现阶段投入生产环境。
            </div>
            <div className="warn-box">
              投屏期间可用 Esc、Ctrl+Shift+F12 或托盘菜单立即停止。若已启用黑屏保护且遮罩创建失败，将拒绝本次投屏。
            </div>
          </>
        )}
        <div className="dialog-actions">
          <button className="btn text" onClick={() => respond(false)}>
            拒绝
          </button>
          <button className="btn filled" onClick={() => respond(true)}>
            {dirIn ? '开始接收画面' : '允许投屏'}
          </button>
        </div>
      </div>
    </div>
  )
}

function UpdateLogDialog({ version, onClose }: { version: string; onClose: () => void }) {
  return (
    <div className="scrim">
      <div className="dialog">
        <div className="dialog-icon logo">
          <LogoIcon size={48} />
        </div>
        <h2>枫连 v{version} 更新日志</h2>
        <p>
          <b>本次更新：[投屏稳定性与批注体验修复]</b>
        </p>
        <ul style={{ margin: '10px 0 0', paddingLeft: 20, lineHeight: 1.75, fontSize: 13 }}>
          <li>修复 Android 14+ 自动码率（ABR）下重建 VirtualDisplay 导致的闪退/投屏中断；ABR 改为仅动态调整码率，不再切换分辨率。</li>
          <li>Android 14+ 旋转屏幕或编码器异常时安全结束本次投屏并提示重新发起，不再触发系统异常。</li>
          <li>手机端投屏卡片标题移除「低延迟 RTP」字样；「断开连接」按钮恢复生效。</li>
          <li>Windows 投影窗口的指针/画笔/橡皮/聚光/放大/清屏/冻结/截图全部收纳到右侧可展开侧边栏，非最大化时不再挤压画面。</li>
          <li>画笔等批注工具适配触控与触控笔：连续绘制、单点圆点、多指不串线；两端请同时升级到 v0.2.1。</li>
        </ul>
        <div className="warn-box" style={{ marginTop: 14 }}>
          电脑投屏到手机为实验性功能，不稳定性巨大，不建议现阶段投入生产环境。
        </div>
        <div className="dialog-actions">
          <button className="btn filled" onClick={onClose}>
            知道了
          </button>
        </div>
      </div>
    </div>
  )
}

/* ------------------------------ 设置 ------------------------------ */

function SettingsDialog({ state, onClose }: { state: AppState; onClose: () => void }) {
  const s = state.settings
  const [name, setName] = useState(s.deviceName)
  const [pickOpen, setPickOpen] = useState(false)
  const [turnUrl, setTurnUrl] = useState(s.turnUrl)
  const [turnUsername, setTurnUsername] = useState(s.turnUsername)
  const [turnCredential, setTurnCredential] = useState(s.turnCredential)
  const [turnError, setTurnError] = useState('')
  const [turnSaved, setTurnSaved] = useState(false)
  const update = (patch: Partial<Settings>): void => {
    void api.updateSettings(patch)
  }
  const commitName = (): void => {
    const v = name.trim()
    if (v && v !== s.deviceName) update({ deviceName: v })
    else setName(s.deviceName)
  }
  // 主进程保存成功后广播最新设置；回填 TURN 输入框（首尾空白已在主进程规范化）
  useEffect(() => {
    setTurnUrl(s.turnUrl)
    setTurnUsername(s.turnUsername)
    setTurnCredential(s.turnCredential)
  }, [s.turnUrl, s.turnUsername, s.turnCredential])
  const turnValidation = validateTurnConfig({
    turnUrl,
    turnUsername,
    turnCredential
  })
  // [TURN] 保存前参数校验：空=禁用中继；部分填写或地址非法直接拒绝并显示原因
  const saveTurn = (): void => {
    const res = validateTurnConfig({ turnUrl, turnUsername, turnCredential })
    if (res.status === 'invalid') {
      setTurnError(res.message)
      setTurnSaved(false)
      return
    }
    setTurnError('')
    setTurnSaved(true)
    update({
      turnUrl: turnUrl.trim(),
      turnUsername: turnUsername.trim(),
      turnCredential: turnCredential.trim()
    })
  }
  const clearTurn = (): void => {
    setTurnUrl('')
    setTurnUsername('')
    setTurnCredential('')
    setTurnError('')
    setTurnSaved(true)
    update({ turnUrl: '', turnUsername: '', turnCredential: '' })
  }
  const turnMessage =
    turnValidation.status === 'invalid'
      ? turnValidation.message
      : turnError
        ? turnError
        : turnValidation.status === 'enabled'
          ? '配置有效：打洞失败时将尝试你自备的 TURN 中继。'
          : '当前留空：不启用中继，仅直连/打洞。'
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog" style={{ width: 500 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div className="dialog-icon" style={{ margin: 0 }}>
            <SettingsIcon size={22} />
          </div>
          <h2 style={{ margin: 0, flex: 1 }}>设置</h2>
          <button className="icon-btn" onClick={onClose} title="关闭">
            <CloseIcon size={18} />
          </button>
        </div>

        <div className="settings-section">
          <div className="settings-section-title">本机</div>
          <div className="setting-row">
            <div className="setting-meta">
              <div className="setting-title">设备名称</div>
              <div className="setting-sub">手机会显示此名称</div>
            </div>
            <div className="field" style={{ width: 220 }}>
              <input
                value={name}
                maxLength={40}
                onChange={(e) => setName(e.target.value)}
                onBlur={commitName}
                onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              />
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-meta">
              <div className="setting-title">接收目录</div>
              <div className="setting-sub">{s.receiveDir}</div>
            </div>
            <button className="btn tonal small" onClick={() => void api.chooseReceiveDir()}>
              选择…
            </button>
          </div>
          <ToggleRow
            title="开机自动启动"
            sub="登录 Windows 后在后台运行"
            on={s.autoStart}
            onChange={(v) => update({ autoStart: v })}
          />
          <ToggleRow
            title="关闭窗口时最小化到托盘"
            sub="保持手机连接与文件接收可用"
            on={s.minimizeToTray}
            onChange={(v) => update({ minimizeToTray: v })}
          />
        </div>

        <div className="settings-section">
          <div className="settings-section-title">自动化</div>
          <ToggleRow
            title="可信设备自动接收文件"
            sub="仅对已信任的已配对手机生效；危险类型仍需确认"
            on={s.autoAcceptFile}
            onChange={(v) => update({ autoAcceptFile: v })}
          />
          <ToggleRow
            title="可信设备自动允许投屏"
            sub="对方发起投屏时不再弹窗确认"
            on={s.autoAcceptCast}
            onChange={(v) => update({ autoAcceptCast: v })}
          />
        </div>

        <div className="settings-section">
          <div className="settings-section-title">投屏</div>
          <div className="section-hint" style={{ marginTop: 0, marginBottom: 6 }}>
            手机投屏到电脑使用自研低延迟 RTP/UDP 内核；以下参数用于电脑投屏到手机（实验性功能，不稳定性巨大，不建议现阶段投入生产环境）。
          </div>
          <ToggleRow
            title="启用黑屏保护"
            sub="通过关闭物理显示器输出实现（兼容模式，采集不受影响）；系统不支持时自动禁用并提示"
            on={s.blackoutProtection}
            onChange={(v) => update({ blackoutProtection: v })}
          />
          <div className="setting-row">
            <div className="setting-meta">
              <div className="setting-title">投屏帧率</div>
              <div className="setting-sub">电脑画面发送到手机时使用；采集/编码/推流同步</div>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              {[30, 45, 60].map((f) => (
                <button
                  key={f}
                  className={`chip${s.castFps === f ? ' active' : ''}`}
                  style={{ border: 'none', cursor: 'pointer' }}
                  onClick={() => update({ castFps: f })}
                >
                  {f} fps
                </button>
              ))}
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-meta">
              <div className="setting-title">分辨率</div>
              <div className="setting-sub">采集最大宽度，按 16:9 上限约束</div>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              {[{ w: 1920, label: '1080P' }, { w: 2560, label: '2K' }].map((r) => (
                <button
                  key={r.w}
                  className={`chip${s.castWidth === r.w ? ' active' : ''}`}
                  style={{ border: 'none', cursor: 'pointer' }}
                  onClick={() => update({ castWidth: r.w })}
                >
                  {r.label}
                </button>
              ))}
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-meta">
              <div className="setting-title">视频编码</div>
              <div className="setting-sub">H.265 同等画质更省带宽；对端不支持时自动回落</div>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              {[{ v: 'h264', label: 'H.264' }, { v: 'h265', label: 'H.265' }].map((c) => (
                <button
                  key={c.v}
                  className={`chip${s.castCodec === c.v ? ' active' : ''}`}
                  style={{ border: 'none', cursor: 'pointer' }}
                  onClick={() => update({ castCodec: c.v as 'h264' | 'h265' })}
                >
                  {c.label}
                </button>
              ))}
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-meta">
              <div className="setting-title">
                码率（{s.castBitrateMode === 'auto' ? '自动模式峰值' : '手动上限'}）
              </div>
              <div className="setting-sub">
                {s.castBitrateMode === 'auto'
                  ? 'ABR：画面变化时自动拉高码率；网络不佳时优先降低分辨率，而不是只压码率'
                  : '固定发送码率上限'}
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <div style={{ display: 'flex', gap: 6 }}>
                {[{ v: 'auto', label: '自动' }, { v: 'manual', label: '手动' }].map((m) => (
                  <button
                    key={m.v}
                    className={`chip${s.castBitrateMode === m.v ? ' active' : ''}`}
                    style={{ border: 'none', cursor: 'pointer' }}
                    onClick={() => update({ castBitrateMode: m.v as 'auto' | 'manual' })}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
              <input
                type="range"
                min={2000}
                max={12000}
                step={500}
                value={s.castBitrateKbps}
                onChange={(e) => update({ castBitrateKbps: Number(e.target.value) })}
                style={{ width: 130 }}
              />
              <span className="muted small" style={{ width: 62, textAlign: 'right' }}>
                {(s.castBitrateKbps / 1000).toFixed(1)} Mbps
              </span>
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-meta">
              <div className="setting-title">共享范围</div>
              <div className="setting-sub">单窗口共享不依赖隐私黑屏</div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {[{ v: 'screen', label: '整个屏幕' }, { v: 'window', label: '单个窗口' }].map((m) => (
                <button
                  key={m.v}
                  className={`chip${s.castShareMode === m.v ? ' active' : ''}`}
                  style={{ border: 'none', cursor: 'pointer' }}
                  onClick={() => update({ castShareMode: m.v as 'screen' | 'window' })}
                >
                  {m.label}
                </button>
              ))}
              {s.castShareMode === 'window' && (
                <button className="btn tonal small" onClick={() => setPickOpen(true)}>
                  {s.castWindowName ? `已选：${s.castWindowName}` : '选择窗口…'}
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="settings-section">
          <div className="settings-section-title">TURN 中继（可选，自备 Coturn）</div>
          <div className="section-hint" style={{ marginTop: 0, marginBottom: 6 }}>
            本项目不开设、不内置官方 TURN 中继。只有填写你自备的 TURN（如自建 Coturn）才会启用中继；
            三项全部留空 = 不启用中继，仅直连/打洞。凭证仅保存在本机设置文件中。
          </div>
          <div className="setting-row">
            <div className="setting-meta">
              <div className="setting-title">TURN 地址</div>
              <div className="setting-sub">以 turn: 或 turns: 开头，例如 turn:turn.example.com:3478</div>
            </div>
            <div className="field" style={{ width: 260 }}>
              <input
                value={turnUrl}
                placeholder="turn:turn.example.com:3478"
                onChange={(e) => {
                  setTurnUrl(e.target.value)
                  setTurnError('')
                  setTurnSaved(false)
                }}
              />
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-meta">
              <div className="setting-title">TURN 账号</div>
              <div className="setting-sub">自备 TURN 服务的长效凭证用户名</div>
            </div>
            <div className="field" style={{ width: 260 }}>
              <input
                value={turnUsername}
                autoComplete="off"
                onChange={(e) => {
                  setTurnUsername(e.target.value)
                  setTurnError('')
                  setTurnSaved(false)
                }}
              />
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-meta">
              <div className="setting-title">TURN 凭证</div>
              <div className="setting-sub">仅保存在本机并用于向该 TURN 认证，不写入日志，也不会下发给手机</div>
            </div>
            <div className="field" style={{ width: 260 }}>
              <input
                type="password"
                value={turnCredential}
                autoComplete="new-password"
                onChange={(e) => {
                  setTurnCredential(e.target.value)
                  setTurnError('')
                  setTurnSaved(false)
                }}
              />
            </div>
          </div>
          <div
            className="section-hint"
            style={{
              color: turnValidation.status === 'invalid' ? 'var(--error)' : undefined
            }}
          >
            {turnMessage}
            {turnSaved && turnValidation.status !== 'invalid' ? ' 已保存。' : ''}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
            <button className="btn filled small" onClick={saveTurn}>
              保存 TURN 配置
            </button>
            <button className="btn tonal small" onClick={clearTurn}>
              清空并禁用中继
            </button>
          </div>
          <div className="section-hint" style={{ marginTop: 8 }}>
            打洞失败提示：{TURN_FALLBACK_HINT}
          </div>
        </div>

        <div className="settings-section">
          <div className="settings-section-title">ClassIsland</div>
          <ToggleRow
            title="启用连接码组件"
            sub={`本地只读服务 127.0.0.1:${state.localBridge.port}，仅展示连接码与连接状态`}
            on={s.classIslandEnabled}
            onChange={(v) => update({ classIslandEnabled: v })}
          />
        </div>

        <ClassServerSection />

        <div className="settings-section">
          <div className="settings-section-title">关于</div>
          <div className="kv">
            <span>版本</span>
            <span>枫连 Windows v{state.version}</span>
          </div>
          <div className="kv">
            <span>设备 ID</span>
            <span style={{ userSelect: 'text' }}>{state.deviceId}</span>
          </div>
          <div className="kv">
            <span>安全</span>
            <span>端到端加密 · 仅局域网</span>
          </div>
          <div style={{ marginTop: 16 }}>
            <button className="btn danger" onClick={() => api.quit()}>
              <PowerIcon />
              退出枫连
            </button>
          </div>
        </div>
      </div>
      {pickOpen && (
        <WindowPickDialog
          onClose={() => setPickOpen(false)}
          onSelect={(w) => {
            update({ castWindowId: w.id, castWindowName: w.name })
            setPickOpen(false)
          }}
        />
      )}
    </div>
  )
}

function WindowPickDialog({
  onClose,
  onSelect
}: {
  onClose: () => void
  onSelect: (w: { id: string; name: string }) => void
}) {
  const [items, setItems] = useState<{ id: string; name: string }[] | null>(null)
  useEffect(() => {
    void api
      .listWindows()
      .then(setItems)
      .catch(() => setItems([]))
  }, [])
  return (
    <div className="scrim">
      <div className="dialog" style={{ width: 460 }}>
        <h2>选择共享窗口</h2>
        <p className="muted small">仅推送所选窗口，不采集整个桌面。</p>
        <div style={{ maxHeight: 320, overflow: 'auto', marginTop: 12 }}>
          {items === null && <p className="muted small">正在读取窗口…</p>}
          {items?.length === 0 && <p className="muted small">未找到可共享的窗口</p>}
          {items?.map((w) => (
            <button
              key={w.id}
              className="btn text"
              style={{ display: 'block', width: '100%', textAlign: 'left', marginBottom: 4 }}
              onClick={() => onSelect(w)}
            >
              {w.name}
            </button>
          ))}
        </div>
        <div className="dialog-actions">
          <button className="btn text" onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </div>
  )
}

function ClassServerSection() {
  const [s, setS] = useState<ClassUiState | null>(null)
  const [server, setServer] = useState('')
  const [org, setOrg] = useState('')
  const [busy, setBusy] = useState(false)
  const [bindPayload, setBindPayload] = useState<string | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    void api
      .classGet()
      .then((ui) => {
        setS(ui)
        setServer(ui.serverUrl)
        setOrg(ui.org)
      })
      .catch(() => undefined)
    return api.onClassState((ui) => {
      setS(ui)
      if (ui.bound) setBindPayload(null)
      if (ui.lastError) setError(ui.lastError)
    })
  }, [])

  const saveConfig = (): void => {
    void api.classSetConfig(server, org).then(setS)
  }

  return (
    <div className="settings-section">
      <div className="settings-section-title">集控服务器</div>
      {s?.bound ? (
        <>
          <div className="kv">
            <span>状态</span>
            <span style={{ color: 'var(--success)' }}>
              已绑定 · {s.className || s.classId}
            </span>
          </div>
          <div className="kv">
            <span>服务器</span>
            <span style={{ userSelect: 'text' }}>{s.serverUrl}</span>
          </div>
          <div className="kv">
            <span>组织</span>
            <span>{s.org}</span>
          </div>
          <div style={{ marginTop: 12 }}>
            <button className="btn danger small" onClick={() => api.classUnbind()}>
              断开集控绑定
            </button>
          </div>
          <div className="section-hint">
            断开后立即回落为个人点对点模式；不影响本地个人配置与已配对设备。
          </div>
        </>
      ) : (
        <>
          <div className="setting-row">
            <div className="setting-meta">
              <div className="setting-title">服务器地址</div>
              <div className="setting-sub">自建集控服务（本项目不提供托管服务）</div>
            </div>
            <div className="field" style={{ width: 260 }}>
              <input
                value={server}
                placeholder="https://class.example.com"
                onChange={(e) => setServer(e.target.value)}
                onBlur={saveConfig}
              />
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-meta">
              <div className="setting-title">组织标识</div>
              <div className="setting-sub">由集控后台分配，如 school-a</div>
            </div>
            <div className="field" style={{ width: 260 }}>
              <input
                value={org}
                placeholder="school-a"
                onChange={(e) => setOrg(e.target.value)}
                onBlur={saveConfig}
              />
            </div>
          </div>
          <div style={{ marginTop: 10, display: 'flex', gap: 10, alignItems: 'center' }}>
            <button
              className="btn filled"
              disabled={busy}
              onClick={async () => {
                setBusy(true)
                setError('')
                const res = await api.classBeginBind()
                setBusy(false)
                if (res.ok && res.payload) setBindPayload(res.payload)
                else setError(res.message ?? '无法生成绑定二维码')
              }}
            >
              扫码加入集控
            </button>
            <span className="section-hint">未部署服务器时请继续使用个人模式</span>
          </div>
          {error && (
            <div className="section-hint" style={{ color: 'var(--error)' }}>
              {error}
            </div>
          )}
          <div className="section-hint">
            管理员在集控后台扫描绑定二维码后，本机自动进入集控模式；未绑定前不接收任何集控指令。
          </div>
        </>
      )}
      {bindPayload && (
        <ClassBindDialog
          payload={bindPayload}
          server={s?.serverUrl ?? server}
          org={s?.org ?? org}
          onClose={() => {
            api.classCancelBind()
            setBindPayload(null)
          }}
        />
      )}
    </div>
  )
}

function ClassBindDialog({
  payload,
  server,
  org,
  onClose
}: {
  payload: string
  server: string
  org: string
  onClose: () => void
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    if (!ref.current) return
    void QRCode.toCanvas(ref.current, payload, {
      width: 200,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#174C3A', light: '#FFFFFF' }
    }).catch(() => undefined)
  }, [payload])
  return (
    <div className="scrim">
      <div className="dialog" style={{ width: 420 }}>
        <h2>扫码加入集控</h2>
        <p className="muted small">
          请管理员在集控后台扫描此一次性二维码，本机注册到对应班级后自动进入集控模式。
        </p>
        <div className="qr-wrap" style={{ marginTop: 8 }}>
          <canvas ref={ref} width={200} height={200} />
        </div>
        <div className="kv">
          <span>服务器</span>
          <span style={{ userSelect: 'text' }}>{server}</span>
        </div>
        <div className="kv">
          <span>组织标识</span>
          <span>{org}</span>
        </div>
        <div className="dialog-actions">
          <button className="btn text" onClick={onClose}>
            取消绑定
          </button>
        </div>
      </div>
    </div>
  )
}

function ToggleRow({
  title,
  sub,
  on,
  onChange
}: {
  title: string
  sub: string
  on: boolean
  onChange: (v: boolean) => void
}) {
  return (
    <div className="setting-row">
      <div className="setting-meta">
        <div className="setting-title">{title}</div>
        <div className="setting-sub">{sub}</div>
      </div>
      <button
        className={`switch${on ? ' on' : ''}`}
        role="switch"
        aria-checked={on}
        onClick={() => onChange(!on)}
      />
    </div>
  )
}

/* ------------------------------ 重命名 ------------------------------ */

function RenameDialog({
  device,
  onClose,
  onSave
}: {
  device: DeviceRecord
  onClose: () => void
  onSave: (name: string) => void
}) {
  const [name, setName] = useState(device.name)
  const valid = useMemo(() => name.trim().length > 0, [name])
  return (
    <div className="scrim">
      <div className="dialog" style={{ width: 380 }}>
        <h2>重命名设备</h2>
        <p>仅修改此电脑上显示的备注名，不会影响手机本身。</p>
        <div className="field" style={{ marginTop: 16 }}>
          <input
            autoFocus
            value={name}
            maxLength={40}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && valid) onSave(name.trim())
              if (e.key === 'Escape') onClose()
            }}
          />
        </div>
        <div className="dialog-actions">
          <button className="btn text" onClick={onClose}>
            取消
          </button>
          <button className="btn filled" disabled={!valid} onClick={() => onSave(name.trim())}>
            <CheckIcon />
            保存
          </button>
        </div>
      </div>
    </div>
  )
}

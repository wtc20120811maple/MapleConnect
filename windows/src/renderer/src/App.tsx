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
import {
  CAPABILITY_LABELS,
  IMPLEMENTED_CAPABILITIES,
  RESERVED_CAPABILITIES,
  type BindingRule,
  type Capability,
  type CodeTtlMode,
  type PermissionPreset
} from '@shared/accessTypes'
import { LogoIcon } from './LogoIcon'
import { QualityPanel } from './QualityPanel'
import { TURN_FALLBACK_HINT, validateTurnConfig } from '@shared/turn'
import { formatBytes, formatClock, formatSpeed, remainingText } from './format'

const api = window.desktop.api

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
          {state.cast && <QualityPanel sample={state.quality} />}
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

const TTL_OPTIONS: { mode: CodeTtlMode; label: string }[] = [
  { mode: '5m', label: '5 分钟' },
  { mode: '10m', label: '10 分钟' },
  { mode: '20m', label: '20 分钟' },
  { mode: 'today', label: '今天内' }
]

const CODE_STATE_TEXT: Record<string, { label: string; hint: string }> = {
  pending: { label: '待使用', hint: '手机输入连接码或扫码即可配对' },
  claiming: { label: '待确认', hint: '正在等待你在电脑端确认' },
  used: { label: '已使用', hint: '该码已完成配对并失效；已建立的会话不受影响' },
  expired: { label: '已过期', hint: '超过有效期，请生成新码' },
  revoked: { label: '已作废', hint: '该码已被手动作废，禁止新连接' },
  binding_mismatch: { label: '绑定不匹配', hint: '有设备尝试连接但不符合绑定条件，码仍可使用' },
  failed: { label: '连接失败', hint: '上次连接未成功，可查看记录或生成新码' },
  none: { label: '无可用码', hint: '请生成新的连接码' }
}

const RECORD_RESULT_TEXT: Record<string, string> = {
  success: '配对成功',
  bad_code: '连接码错误',
  locked: '尝试过多已锁定',
  expired: '连接码已过期',
  revoked: '连接码已作废',
  used: '连接码已使用',
  binding_mismatch: '绑定不匹配',
  denied: '已拒绝',
  busy: '正在被其他设备使用',
  rate_limited: '绑定失败过多',
  signature: '签名无效',
  identity: '身份校验失败',
  proto: '协议版本不兼容',
  network: '网络/状态异常'
}

function PairCard({ state }: { state: AppState }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const code = state.pairingCode
  const primary = state.pairingCodes[0]
  const lastRecord = state.accessRecords[0]
  const [now, setNow] = useState(Date.now())
  const [host, setHost] = useState(state.lanAddress)
  const [ttl, setTtl] = useState<CodeTtlMode>(state.settings.codeDefaultTtl)
  const [advanced, setAdvanced] = useState(false)
  const [binding, setBinding] = useState<BindingRule>({})
  const [preset, setPreset] = useState<PermissionPreset>('full')
  const [custom, setCustom] = useState<Capability[]>(['status.view', 'screen.cast', 'remote.input', 'file.transfer'])
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  useEffect(() => {
    if (!state.lanAddresses.includes(host)) setHost(state.lanAddress)
  }, [state.lanAddresses, state.lanAddress, host])

  useEffect(() => {
    if (!code || !code.code || !canvasRef.current) return
    const payload = `fengli://pair?v=1&h=${host}:47651&c=${code.code}&n=${encodeURIComponent(state.deviceName)}`
    void QRCode.toCanvas(canvasRef.current, payload, {
      width: 172,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#174C3A', light: '#FFFFFF' }
    }).catch(() => undefined)
  }, [code?.code, host, state.deviceName])

  const uiState: string = useMemo(() => {
    // 只把"操作员可处理"的失败提升为状态卡，普通输错码不打断正常展示
    const actionable = new Set(['binding_mismatch', 'rate_limited', 'locked'])
    if (
      lastRecord &&
      actionable.has(lastRecord.result) &&
      Date.now() - lastRecord.startedAt < 5 * 60_000 &&
      (!primary || primary.state === 'pending' || primary.state === 'claiming')
    ) {
      return lastRecord.result === 'binding_mismatch' ? 'binding_mismatch' : 'failed'
    }
    return primary?.state ?? 'none'
  }, [lastRecord, primary])

  const lastFailed =
    lastRecord && lastRecord.result !== 'success' && Date.now() - lastRecord.startedAt < 5 * 60_000
      ? lastRecord
      : null

  const remainMs = code ? Math.max(0, code.expiresAt - now) : 0
  const totalMs = primary ? Math.max(1, primary.expiresAt - primary.createdAt) : 300_000
  const frac = Math.max(0, Math.min(1, remainMs / totalMs))
  const isToday = primary?.ttlMode === 'today'
  const warn = !isToday && remainMs <= 60_000
  const active = Boolean(code?.code) && (primary?.state === 'pending' || primary?.state === 'claiming')
  const digits = active && code?.code ? code.code.split('') : ['-', '-', '-', '-', '-', '-']

  const hasBinding = Object.values(binding).some((v) => typeof v === 'string' && v.trim().length > 0)

  const generate = async (): Promise<void> => {
    setBusy(true)
    setNote('')
    try {
      // 与旧版语义一致：生成新码前先作废当前待使用的码（"今天内"码同样立即失效）
      if (primary && (primary.state === 'pending' || primary.state === 'claiming')) {
        await api.codeRevoke(primary.codeId)
      }
      const view = await api.codeCreate({
        ttlMode: ttl,
        binding: hasBinding ? binding : undefined,
        preset,
        permissions: preset === 'custom' ? custom : undefined
      })
      if (!view) setNote('操作未通过本地鉴权，已取消。')
    } finally {
      setBusy(false)
    }
  }

  const status = CODE_STATE_TEXT[uiState] ?? CODE_STATE_TEXT.none

  return (
    <section className="card pair-card">
      <div className="card-title">
        <LinkIcon size={17} />
        连接手机
        <span className="muted small" style={{ marginLeft: 'auto', fontWeight: 500 }}>
          扫码或输入连接码
        </span>
      </div>

      <div className="ttl-seg">
        {TTL_OPTIONS.map((opt) => (
          <button
            key={opt.mode}
            className={`seg${ttl === opt.mode ? ' active' : ''}`}
            onClick={() => setTtl(opt.mode)}
          >
            {opt.label}
          </button>
        ))}
      </div>

      {active ? (
        <>
          {lastFailed && (
            <div className="warn-box" style={{ margin: '0 0 8px' }}>
              上次连接未成功：{RECORD_RESULT_TEXT[lastFailed.result] ?? lastFailed.result}
              {lastFailed.deviceName ? `（${lastFailed.deviceName}）` : ''}
              {lastFailed.failReason ? ` · ${lastFailed.failReason}` : ''}
            </div>
          )}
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
            <button className="icon-btn" title="生成新连接码" disabled={busy} onClick={() => void generate()}>
              <RefreshIcon />
            </button>
          </div>

          <div className={`ttl${warn ? ' warn' : ''}`}>
            <div className="ttl-bar">
              <i style={{ width: `${frac * 100}%` }} />
            </div>
            <span className="ttl-text">
              {isToday ? '今日有效（23:59 前）' : `${warn ? '即将失效 ' : ''}${remainingText(remainMs)}`}
            </span>
          </div>
        </>
      ) : (
        <div className={`code-state-card ${uiState}`}>
          <div className={`state-badge ${uiState}`}>{status.label}</div>
          <div className="state-hint">{status.hint}</div>
          <button className="btn filled small" disabled={busy} onClick={() => void generate()}>
            <RefreshIcon size={14} /> 生成新码
          </button>
        </div>
      )}

      {primary && (primary.binding || primary.permEffective.length > 0) && (
        <div className="chip-row">
          {primary.binding && <span className="chip">已绑定设备条件</span>}
          <span className="chip">{primary.permEffective.length} 项能力</span>
          <span className="chip">{primary.ttlMode === 'today' ? '今日有效' : `${primary.ttlMode}`}</span>
        </div>
      )}

      <button className="btn text small" onClick={() => setAdvanced((v) => !v)}>
        {advanced ? '收起高级设置' : '高级设置：绑定与权限'}
      </button>

      {advanced && (
        <div className="advanced-box">
          <div className="advanced-title">设备绑定（可选，不匹配将明确拒绝）</div>
          <div className="field-grid">
            <div className="field">
              <label>公钥指纹（强约束）</label>
              <input
                placeholder="sha256 hex，可留空"
                value={binding.fingerprint ?? ''}
                onChange={(e) => setBinding((b) => ({ ...b, fingerprint: e.target.value }))}
              />
            </div>
            <div className="field">
              <label>设备名称（弱约束，自报）</label>
              <input
                placeholder="例如 教室平板"
                value={binding.name ?? ''}
                onChange={(e) => setBinding((b) => ({ ...b, name: e.target.value }))}
              />
            </div>
            <div className="field">
              <label>平台（弱约束，自报）</label>
              <input
                placeholder="android / windows"
                value={binding.platform ?? ''}
                onChange={(e) => setBinding((b) => ({ ...b, platform: e.target.value }))}
              />
            </div>
            <div className="field">
              <label>网络类型</label>
              <select
                value={binding.netType ?? ''}
                onChange={(e) => setBinding((b) => ({ ...b, netType: e.target.value || undefined }))}
              >
                <option value="">不限</option>
                <option value="lan">局域网</option>
                <option value="tailscale">Tailscale</option>
                <option value="zerotier">ZeroTier</option>
                <option value="easytier">EasyTier</option>
                <option value="wireguard">WireGuard</option>
              </select>
            </div>
            <div className="field">
              <label>网段（强约束）</label>
              <input
                placeholder="例如 192.168.1.0/24"
                value={binding.subnet ?? ''}
                onChange={(e) => setBinding((b) => ({ ...b, subnet: e.target.value }))}
              />
            </div>
          </div>

          <div className="advanced-title" style={{ marginTop: 12 }}>
            临时权限（被控端会再次校验）
          </div>
          <div className="field">
            <select value={preset} onChange={(e) => setPreset(e.target.value as PermissionPreset)}>
              <option value="status">仅查看状态</option>
              <option value="cast">仅投屏</option>
              <option value="input">仅远控</option>
              <option value="file">仅文件</option>
              <option value="clipboard">仅剪贴板（当前版本未实现）</option>
              <option value="cli">仅 CLI（当前版本未实现）</option>
              <option value="full">完整权限</option>
              <option value="custom">自定义</option>
            </select>
          </div>
          {preset === 'custom' && (
            <div className="perm-list">
              {([...IMPLEMENTED_CAPABILITIES, ...RESERVED_CAPABILITIES] as Capability[]).map((cap) => {
                const reserved = RESERVED_CAPABILITIES.includes(cap)
                const checked = custom.includes(cap)
                return (
                  <label key={cap} className={`perm-item${reserved ? ' reserved' : ''}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) =>
                        setCustom((list) => (e.target.checked ? [...list, cap] : list.filter((c) => c !== cap)))
                      }
                    />
                    <span>{CAPABILITY_LABELS[cap]}</span>
                    {reserved && <span className="muted small">当前版本未实现，授予后不生效</span>}
                  </label>
                )
              })}
            </div>
          )}
          {preset !== 'full' && (
            <div className="section-hint">
              受限权限仅在本次配对建立时下发；被控端对每条指令再校验，隐藏 UI 不放行。
            </div>
          )}
          {note && <div className="section-hint" style={{ color: 'var(--error)' }}>{note}</div>}
        </div>
      )}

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

      <div className="records-box">
        <div className="advanced-title">连接码记录（最近 8 条）</div>
        {state.pairingCodes.slice(0, 8).map((c) => (
          <div className="record-row" key={c.codeId}>
            <span className={`state-badge ${c.state}`}>{CODE_STATE_TEXT[c.state]?.label ?? c.state}</span>
            <span className="record-code">{c.code ?? '已失效'}</span>
            <span className="record-meta">
              {c.ttlMode === 'today' ? '今日' : c.ttlMode} · {c.permEffective.length} 项能力
              {c.binding ? ' · 有绑定' : ''}
            </span>
            <span className="record-time">{formatClock(c.createdAt)}</span>
            {(c.state === 'pending' || c.state === 'claiming') && (
              <button className="btn text small" onClick={() => void api.codeRevoke(c.codeId)}>
                作废
              </button>
            )}
          </div>
        ))}
        {state.accessRecords.slice(0, 6).map((r) => (
          <div className="record-row attempt" key={r.auditId}>
            <span className={`state-badge ${r.result === 'success' ? 'used' : 'failed'}`}>
              {RECORD_RESULT_TEXT[r.result] ?? r.result}
            </span>
            <span className="record-meta">
              {r.deviceName ?? '未知设备'} · {r.platform ?? '-'} · {r.netType ?? '未知网络'}
              {r.failReason ? ` · ${r.failReason}` : ''}
            </span>
            <span className="record-time">{formatClock(r.startedAt)}</span>
          </div>
        ))}
      </div>

      <div className="section-hint">
        连接码可选 5/10/20 分钟或今日有效；成功配对后单次码立即失效，不影响已建立会话。
      </div>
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
  const [grantTarget, setGrantTarget] = useState<DeviceRecord | null>(null)

  const recordOf = (id: string): DeviceRecord | undefined => state.devices.find((d) => d.deviceId === id)
  const permText = (id: string): string => {
    const perm = recordOf(id)?.perm
    if (!perm) return '完整权限（旧版）'
    if (perm.length === 0) return '已撤销'
    return perm.map((c) => CAPABILITY_LABELS[c]).join('、')
  }
  const revoke = async (deviceId: string, disconnect: boolean): Promise<void> => {
    const res = await api.grantRevoke(deviceId, disconnect)
    if (!res.ok) window.alert(res.message ?? '撤销授权失败')
  }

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
              <div className="device-perm">权限：{permText(c.deviceId)}</div>
            </div>
            <div className="row-actions">
              <button
                className="btn text small"
                onClick={() => setGrantTarget(recordOf(c.deviceId) ?? { deviceId: c.deviceId, name: c.name, platform: c.platform, publicKey: '', pairedAt: 0, lastSeenAt: 0 })}
                title="修改该设备的临时权限"
              >
                权限
              </button>
              <button
                className="btn text small"
                onClick={() => {
                  if (window.confirm('仅撤销授权（不断开）？\n\n当前会话会保留，但投屏/文件/远控等能力指令将被拒绝。')) {
                    void revoke(c.deviceId, false)
                  }
                }}
                title="撤销临时授权但保留当前会话"
              >
                仅撤销
              </button>
              <button
                className="btn text small danger-text"
                onClick={() => {
                  if (window.confirm('撤销授权并立即断开该设备？')) void revoke(c.deviceId, true)
                }}
                title="撤销授权并断开当前会话"
              >
                撤销并断开
              </button>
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
              <div className="device-perm">权限：{permText(d.deviceId)}</div>
            </div>
            <div className="row-actions">
              <button className="btn text small" onClick={() => setGrantTarget(d)} title="修改该设备的临时权限">
                权限
              </button>
              <button
                className="btn text small danger-text"
                onClick={() => {
                  if (window.confirm('撤销该设备的授权？\n\n撤销后重连会被拒绝，需要重新配对。')) {
                    void revoke(d.deviceId, true)
                  }
                }}
              >
                撤销授权
              </button>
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
      {grantTarget && <GrantDialog device={grantTarget} onClose={() => setGrantTarget(null)} />}
    </section>
  )
}

/* ------------------------------ 权限编辑 ------------------------------ */

function GrantDialog({ device, onClose }: { device: DeviceRecord; onClose: () => void }) {
  const [perm, setPerm] = useState<Capability[]>(
    device.perm ? [...device.perm] : [...IMPLEMENTED_CAPABILITIES]
  )
  const [busy, setBusy] = useState(false)
  const toggle = (cap: Capability): void => {
    setPerm((list) => {
      const next = list.includes(cap) ? list.filter((c) => c !== cap) : [...list, cap]
      // 与协议一致：status.view 必有；remote.input 依赖 screen.cast
      if (!next.includes('status.view')) next.push('status.view')
      if (next.includes('remote.input') && !next.includes('screen.cast')) next.push('screen.cast')
      return next
    })
  }
  const save = async (): Promise<void> => {
    setBusy(true)
    try {
      const res = await api.grantUpdate(device.deviceId, perm)
      if (!res.ok) {
        window.alert(res.message ?? '保存失败')
        return
      }
      onClose()
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="scrim">
      <div className="dialog" style={{ width: 440 }}>
        <h2>修改权限</h2>
        <p>仅影响该设备；被控端会对每条指令再次校验，隐藏 UI 不会放行。</p>
        <div className="perm-list" style={{ marginTop: 12 }}>
          {([...IMPLEMENTED_CAPABILITIES, ...RESERVED_CAPABILITIES] as Capability[]).map((cap) => {
            const reserved = RESERVED_CAPABILITIES.includes(cap)
            return (
              <label key={cap} className={`perm-item${reserved ? ' reserved' : ''}`}>
                <input type="checkbox" checked={perm.includes(cap)} disabled={reserved} onChange={() => toggle(cap)} />
                <span>{CAPABILITY_LABELS[cap]}</span>
                {reserved && <span className="muted small">当前版本未实现，授予后不生效</span>}
              </label>
            )
          })}
        </div>
        <div className="dialog-actions">
          <button className="btn text" onClick={onClose}>
            取消
          </button>
          <button className="btn filled" disabled={busy} onClick={() => void save()}>
            <CheckIcon />
            保存
          </button>
        </div>
      </div>
    </div>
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
          <b>本次更新：[连接码安全增强、连接质量面板与一键诊断包]</b>
        </p>
        <ul style={{ margin: '10px 0 0', paddingLeft: 20, lineHeight: 1.75, fontSize: 13 }}>
          <li>连接码支持 5/10/20 分钟与「今日内」四档有效期、单次使用、设备绑定（指纹/网段/网络类型/平台/名称）与手动作废。</li>
          <li>新增临时权限（仅查看状态/仅投屏/仅远控/仅文件/仅剪贴板/仅 CLI/完整权限），由电脑端对每条指令再次校验；设备卡片可随时修改或撤销授权。</li>
          <li>新增连接记录：创建时间、有效期、状态、绑定条件、来源网络、失败原因与各阶段耗时；日志不含完整连接码与密钥。</li>
          <li>投屏时显示连接质量面板：延迟/抖动/丢包/带宽/帧率/分辨率/编解码与渲染耗时、UDP 重传与分片、网络类型与网段；无法测量的指标显示「不可用」，并支持手动恢复画质。</li>
          <li>设置页可一键导出脱敏诊断包（ZIP），支持复制摘要与可选 https 上传；日志自动轮转。</li>
          <li>兼容性：控制协议仍为 proto=1，新字段全部可选；Android 端可继续使用旧版本，但限时/受限权限等新能力需两端同步升级后体验完整。</li>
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

        <DiagnosticsSection state={state} />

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

/* ------------------------------ 诊断与日志 ------------------------------ */

function DiagnosticsSection({ state }: { state: AppState }) {
  const [url, setUrl] = useState(state.settings.diagUploadUrl)
  const [info, setInfo] = useState<{ totalBytes: number; files: { stream: string; size: number; maxBytes: number }[] } | null>(null)
  const [busy, setBusy] = useState('')
  const [msg, setMsg] = useState('')

  const refresh = useCallback(() => {
    void api.logInfo().then(setInfo)
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  const exportDiag = async (): Promise<void> => {
    setBusy('export')
    setMsg('')
    try {
      const res = await api.diagExport()
      setMsg(res.ok ? `诊断包已保存：${res.path}` : res.message ?? '导出失败')
    } finally {
      setBusy('')
    }
  }

  const copySummary = async (): Promise<void> => {
    setBusy('copy')
    try {
      const res = await api.diagCopySummary()
      setMsg(res.message ?? (res.ok ? '摘要已复制' : '复制失败'))
    } finally {
      setBusy('')
    }
  }

  const saveUrl = async (): Promise<void> => {
    if (url && !url.startsWith('https://')) {
      setMsg('为保护隐私，上传地址必须以 https:// 开头。')
      return
    }
    await api.updateSettings({ diagUploadUrl: url.trim() })
    setMsg('上传配置已保存。')
  }

  const upload = async (): Promise<void> => {
    if (!window.confirm(`将把脱敏后的诊断包上传到：\n${url}\n\n包内不含连接码、密钥、token、文件内容；IP 默认掩码。继续？`)) return
    setBusy('upload')
    try {
      const res = await api.diagUpload()
      setMsg(res.message ?? (res.ok ? '上传成功' : '上传失败'))
    } finally {
      setBusy('')
    }
  }

  const clearLogs = async (): Promise<void> => {
    if (!window.confirm('清空本机日志文件？诊断包历史记录不受影响。')) return
    await api.logClear()
    refresh()
    setMsg('日志已清空。')
  }

  return (
    <div className="settings-section">
      <div className="settings-section-title">诊断与日志</div>
      <div className="setting-row">
        <div className="setting-meta">
          <div className="setting-title">导出诊断包</div>
          <div className="setting-sub">
            ZIP 包含版本、系统、网络、配对、会话、日志、崩溃索引、质量与配置摘要；已做字段级脱敏。
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn filled small" disabled={busy !== ''} onClick={() => void exportDiag()}>
            {busy === 'export' ? '导出中…' : '导出 ZIP'}
          </button>
          <button className="btn tonal small" disabled={busy !== ''} onClick={() => void copySummary()}>
            {busy === 'copy' ? '生成中…' : '复制摘要'}
          </button>
        </div>
      </div>
      <ToggleRow
        title="诊断包包含完整 IP"
        sub="默认关闭（IP 掩码为 a.b.*.*）；仅在定位网络问题时临时开启"
        on={state.settings.diagIncludeFullIp}
        onChange={(v) => void api.updateSettings({ diagIncludeFullIp: v })}
      />
      <div className="setting-row">
        <div className="setting-meta">
          <div className="setting-title">可选上传地址</div>
          <div className="setting-sub">留空则隐藏上传按钮；仅接受 https，上传前会再次确认。</div>
        </div>
        <div className="field" style={{ width: 260, display: 'flex', gap: 6 }}>
          <input value={url} placeholder="https://example.com/diag" onChange={(e) => setUrl(e.target.value)} />
          <button className="btn text small" onClick={() => void saveUrl()}>
            保存
          </button>
        </div>
      </div>
      <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
        <button className="btn tonal small" disabled={!url || busy !== ''} onClick={() => void upload()}>
          {busy === 'upload' ? '上传中…' : '上传诊断包'}
        </button>
        <button className="btn text small" onClick={() => void clearLogs()}>
          清空日志
        </button>
      </div>
      <div className="section-hint">
        日志占用 {info ? formatBytes(info.totalBytes) : '—'}；app.log / cast-stats.log 轮转上限 8MB×5，cast-sdp.log 4MB×2，写入前自动脱敏。
      </div>
      {msg && <div className="section-hint" style={{ color: 'var(--primary)' }}>{msg}</div>}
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

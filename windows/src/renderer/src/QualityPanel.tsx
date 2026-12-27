import { useEffect, useState } from 'react'
import type { Metric, QualitySample } from '@shared/qualityTypes'

const api = window.desktop.api

const NET_LABEL: Record<string, string> = {
  lan: '局域网',
  tailscale: 'Tailscale',
  zerotier: 'ZeroTier',
  easytier: 'EasyTier',
  wireguard: 'WireGuard',
  unknown: '未知网络'
}

const DIAG_LABEL: Record<string, string> = {
  pairing_invalid: '配对失效：请刷新连接码后重新配对',
  auth_failed: '鉴权失败：检查设备绑定与授权是否被撤销',
  network_unreachable: '网络不可达：确认同一网络且电脑已启动',
  port_blocked: '端口可能被拦截：放行 TCP 47651/47653 与 UDP 47655',
  virtual_nic_anomaly: '虚拟网卡异常：检查组网状态与 MTU',
  media_negotiation_failed: '媒体协商失败：确认版本一致与编码器可用',
  degraded: '网络质量差：已自动降档，可稍后恢复',
  healthy: '网络正常'
}

function fmt(m: Metric | null | undefined, unit = ''): string {
  if (!m || m.v === null) return '不可用'
  const value = m.v
  const shown = Math.abs(value) >= 100 ? Math.round(value) : Math.round(value * 10) / 10
  return `${shown}${unit}`
}

function tip(m: Metric | null | undefined): string {
  if (!m) return '尚未采集到数据'
  if (m.v === null) {
    if (m.reason === 'not_supported') return '当前版本不支持采集该指标'
    if (m.reason === 'stale') return '超过 3 秒未更新，已标记不可用'
    return '尚未采集到数据'
  }
  return `来源：${m.src}`
}

function Spark({ values, max }: { values: number[]; max?: number }): JSX.Element {
  const pts = values.slice(-40)
  if (pts.length < 2) return <div className="spark empty">趋势待采集</div>
  const hi = Math.max(1, max ?? Math.max(...pts))
  const path = pts
    .map((v, i) => `${(i / (pts.length - 1)) * 100},${28 - Math.min(28, (v / hi) * 26)}`)
    .join(' ')
  return (
    <svg className="spark" viewBox="0 0 100 30" preserveAspectRatio="none">
      <polyline points={path} fill="none" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  )
}

function MetricCell({
  label,
  value,
  hint,
  tone
}: {
  label: string
  value: string
  hint: string
  tone?: 'ok' | 'warn' | 'bad' | 'na'
}): JSX.Element {
  const unavailable = value === '不可用'
  return (
    <div className={`metric${unavailable ? ' na' : ''}${tone ? ` ${tone}` : ''}`} title={hint}>
      <div className="metric-label">{label}</div>
      <div className="metric-value">{value}</div>
    </div>
  )
}

/**
 * 连接质量面板（v0.3）。
 * 所有指标来自主进程 QualitySample；`v:null` 一律显示「不可用」，不显示误导性的 0。
 */
export function QualityPanel({ sample }: { sample: QualitySample | null }): JSX.Element | null {
  const [history, setHistory] = useState<QualitySample[]>([])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  useEffect(() => {
    if (!sample) return
    setHistory((h) => {
      if (h.length > 0 && h[h.length - 1].t === sample.t) return h
      return [...h, sample].slice(-60)
    })
  }, [sample])

  if (!sample) {
    return (
      <section className="card quality-card">
        <div className="card-title">连接质量</div>
        <div className="empty">开始投屏后显示实时指标；未测量的项目会标记为「不可用」。</div>
      </section>
    )
  }

  const loss = sample.lossPermille.v
  const rtt = sample.latency.controlRttMs.v ?? sample.latency.mediaRttMs.v
  const jitter = sample.jitterMs.v
  const fps = sample.fps.decoded.v
  const health = sample.health
  const healthText: Record<string, string> = {
    good: '良好',
    degraded: '一般',
    bad: '较差',
    unknown: '未知'
  }
  const anomalies: string[] = []
  if (loss !== null && loss > 40) anomalies.push('丢包偏高')
  if (rtt !== null && rtt > 90) anomalies.push('延迟偏高')
  if (jitter !== null && jitter > 40) anomalies.push('抖动偏高')
  if (fps !== null && fps > 0 && fps < 15) anomalies.push('帧率偏低')

  const series = (pick: (s: QualitySample) => number | null): number[] =>
    history.map(pick).filter((v): v is number => v !== null)

  const restore = async (): Promise<void> => {
    setBusy(true)
    try {
      const res = await api.qualityRestore()
      setMessage(res.message ?? (res.ok ? '已请求恢复画质' : '恢复失败'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="card quality-card">
      <div className="card-header">
        <div className="card-title">
          连接质量
          <span className={`quality-badge ${health}`}>{healthText[health] ?? '未知'}</span>
        </div>
        <button className="btn small tonal" disabled={busy} onClick={() => void restore()} title="请求手机端恢复分辨率与码率">
          恢复画质
        </button>
      </div>

      {anomalies.length > 0 && (
        <div className="warn-box" style={{ margin: '0 0 10px' }}>
          网络异常：{anomalies.join('、')}。已按现有 ABR 自动降档，可点击「恢复画质」。
        </div>
      )}
      {sample.diagCode && (
        <div className={`diag-box ${sample.diagCode}`}>
          网络诊断：{DIAG_LABEL[sample.diagCode] ?? sample.diagCode}
        </div>
      )}

      <div className="metric-grid">
        <MetricCell label="延迟（控制面）" value={fmt(sample.latency.controlRttMs, ' ms')} hint={tip(sample.latency.controlRttMs)} />
        <MetricCell label="延迟（媒体面）" value={fmt(sample.latency.mediaRttMs, ' ms')} hint={tip(sample.latency.mediaRttMs)} />
        <MetricCell label="抖动" value={fmt(sample.jitterMs, ' ms')} hint={tip(sample.jitterMs)} />
        <MetricCell label="丢包" value={fmt(sample.lossPermille, ' ‰')} hint={tip(sample.lossPermille)} />
        <MetricCell label="接收带宽" value={fmt(sample.bandwidth.recvKbps, ' kbps')} hint={tip(sample.bandwidth.recvKbps)} />
        <MetricCell label="发送带宽" value={fmt(sample.bandwidth.sentKbps, ' kbps')} hint={tip(sample.bandwidth.sentKbps)} />
        <MetricCell label="目标码率" value={fmt(sample.bandwidth.targetKbps, ' kbps')} hint={tip(sample.bandwidth.targetKbps)} />
        <MetricCell label="链路可用带宽" value={fmt(sample.bandwidth.capacityKbps)} hint={tip(sample.bandwidth.capacityKbps)} />
        <MetricCell label="解码帧率" value={fmt(sample.fps.decoded, ' fps')} hint={tip(sample.fps.decoded)} />
        <MetricCell label="编码帧率" value={fmt(sample.fps.encoded, ' fps')} hint={tip(sample.fps.encoded)} />
        <MetricCell
          label="分辨率"
          value={sample.resolution ? `${sample.resolution.width}×${sample.resolution.height}` : '不可用'}
          hint={sample.resolution ? `来源：${sample.resolution.src === 'sps' ? 'SPS 解析' : '采集计划'}` : '首帧前不可用'}
        />
        <MetricCell label="编码耗时" value={fmt(sample.encodeMs, ' ms')} hint={tip(sample.encodeMs)} />
        <MetricCell label="解码耗时" value={fmt(sample.decodeMs, ' ms')} hint={tip(sample.decodeMs)} />
        <MetricCell label="渲染耗时" value={fmt(sample.renderMs, ' ms')} hint={tip(sample.renderMs)} />
        <MetricCell label="UDP NACK" value={fmt(sample.udp.nackSent)} hint={tip(sample.udp.nackSent)} />
        <MetricCell label="收到 NACK" value={fmt(sample.udp.nacksReceived)} hint={tip(sample.udp.nacksReceived)} />
        <MetricCell label="UDP 重传" value={fmt(sample.udp.resends)} hint={tip(sample.udp.resends)} />
        <MetricCell label="丢帧" value={fmt(sample.udp.framesDropped)} hint={tip(sample.udp.framesDropped)} />
        <MetricCell label="接收分片" value={fmt(sample.udp.fragRecv)} hint={tip(sample.udp.fragRecv)} />
        <MetricCell label="发送分片" value={fmt(sample.udp.fragSent)} hint={tip(sample.udp.fragSent)} />
        <MetricCell label="连接耗时" value={fmt(sample.connectMs, ' ms')} hint={tip(sample.connectMs)} />
        <MetricCell label="重连次数" value={fmt(sample.reconnects)} hint={tip(sample.reconnects)} />
        <MetricCell label="断开原因" value={sample.disconnectReason ?? '不可用'} hint="会话进行中显示不可用" />
        <MetricCell
          label="网络类型"
          value={sample.net.type === 'unknown' ? '未知' : NET_LABEL[sample.net.type] ?? sample.net.type}
          hint={sample.net.type === 'unknown' ? '无法判定网络类型，不做猜测' : '由本机接口推导'}
        />
        <MetricCell label="出口网卡" value={sample.net.iface ?? '不可用'} hint="由本机路由推导" />
        <MetricCell label="网段 / 路由" value={sample.net.subnet ? `${sample.net.subnet}${sample.net.routed ? ' · 经网关' : ' · 直连'}` : '不可用'} hint="虚拟网段可用于判断是否走组网" />
      </div>

      <div className="spark-grid">
        <div>
          <div className="spark-label">延迟趋势</div>
          <Spark values={series((s) => s.latency.controlRttMs.v)} />
        </div>
        <div>
          <div className="spark-label">丢包趋势</div>
          <Spark values={series((s) => s.lossPermille.v)} max={100} />
        </div>
        <div>
          <div className="spark-label">帧率趋势</div>
          <Spark values={series((s) => s.fps.decoded.v)} />
        </div>
        <div>
          <div className="spark-label">解码耗时趋势</div>
          <Spark values={series((s) => s.decodeMs.v)} />
        </div>
      </div>

      {message && <div className="section-hint">{message}</div>}
      <div className="section-hint">「不可用」表示当前链路/版本无法测量，不等同于 0；历史趋势保留最近约 2 分钟。</div>
    </section>
  )
}

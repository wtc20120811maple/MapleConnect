import fs from 'node:fs'
import path from 'node:path'
import type { DiagCode, Metric, MetricStats, QualityAggregate, QualitySample } from '@shared/qualityTypes'
import type { NetKind } from '@shared/netTypes'

export type { DiagCode, Metric, MetricStats, QualityAggregate, QualitySample } from '@shared/qualityTypes'

/**
 * 连接质量指标模型。
 *
 * 关键语义：`v: null` 表示"不可用"，UI 必须渲染「不可用」而不是 0；
 * 只有确有测量样本时才允许出现数值 0（例如丢包 0‰、重连 0 次）。
 */

export function metric(v: number | null | undefined, src = 'unknown', at = Date.now()): Metric {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    return { v: null, reason: 'not_measured' }
  }
  return { v, src, at }
}

export function unavailable(reason: 'not_measured' | 'not_supported' | 'stale' = 'not_measured'): Metric {
  return { v: null, reason }
}

export function metricValue(m: Metric | null | undefined): number | null {
  return m && typeof m === 'object' && m.v !== null ? m.v : null
}

export function reasonLabel(reason: 'not_measured' | 'not_supported' | 'stale'): string {
  if (reason === 'not_supported') return '当前版本不支持采集'
  if (reason === 'stale') return '超过 3 秒未更新'
  return '尚未采集到数据'
}

/** 超过 maxAgeMs 未更新即降级为 stale（不保留旧数字） */
export function withStaleness(m: Metric, now = Date.now(), maxAgeMs = 3000): Metric {
  if (m.v === null) return m
  if (now - m.at > maxAgeMs) return { v: null, reason: 'stale' }
  return m
}

export interface QualityRaw {
  dir: 'phone_to_pc' | 'pc_to_phone'
  now?: number
  controlRttMs?: number | null
  mediaRttMs?: number | null
  jitterMs?: number | null
  lossPermille?: number | null
  recvKbps?: number | null
  sentKbps?: number | null
  targetKbps?: number | null
  decodedFps?: number | null
  encodedFps?: number | null
  width?: number | null
  height?: number | null
  resolutionSrc?: 'sps' | 'plan'
  encodeMs?: number | null
  decodeMs?: number | null
  renderMs?: number | null
  nackSent?: number | null
  nacksReceived?: number | null
  resends?: number | null
  framesDropped?: number | null
  fragSent?: number | null
  fragRecv?: number | null
  connectMs?: number | null
  reconnects?: number | null
  disconnectReason?: string | null
  net: { type: NetKind | 'unknown'; iface: string | null; subnet: string | null; routed: boolean }
}

export const THRESHOLDS = {
  lossPermille: 40,
  latencyMs: 90,
  jitterMs: 40,
  bufferMs: 60,
  fpsRatio: 0.7,
  decodeMs: 16,
  renderMs: 16,
  reconnects: 3
} as const

export function buildQualitySample(raw: QualityRaw): QualitySample {
  const now = raw.now ?? Date.now()
  const decodedFps = typeof raw.decodedFps === 'number' && raw.decodedFps > 0 ? raw.decodedFps : null
  const targetKbps = typeof raw.targetKbps === 'number' && raw.targetKbps > 0 ? raw.targetKbps : null
  const sample: QualitySample = {
    t: now,
    dir: raw.dir,
    latency: {
      controlRttMs: metric(raw.controlRttMs && raw.controlRttMs > 0 ? raw.controlRttMs : null, 'control-ping', now),
      mediaRttMs: metric(raw.mediaRttMs && raw.mediaRttMs > 0 ? raw.mediaRttMs : null, 'udp-echo', now)
    },
    jitterMs: metric(raw.jitterMs, 'rtp-arrival', now),
    lossPermille: metric(raw.lossPermille, 'rtp-seq', now),
    bandwidth: {
      recvKbps: metric(raw.recvKbps, 'rtp-bytes', now),
      sentKbps: metric(raw.sentKbps, 'udp-bytes', now),
      targetKbps: metric(targetKbps, 'abr-target', now),
      capacityKbps: unavailable('not_supported')
    },
    fps: {
      decoded: metric(decodedFps, 'webcodecs', now),
      encoded: metric(raw.encodedFps, 'sender-stats', now)
    },
    resolution:
      typeof raw.width === 'number' && typeof raw.height === 'number' && raw.width > 0 && raw.height > 0
        ? { width: raw.width, height: raw.height, src: raw.resolutionSrc ?? 'sps' }
        : null,
    encodeMs: metric(raw.encodeMs, 'encoder', now),
    decodeMs: metric(raw.decodeMs && raw.decodeMs > 0 ? raw.decodeMs : null, 'webcodecs', now),
    renderMs: metric(raw.renderMs && raw.renderMs > 0 ? raw.renderMs : null, 'webgl', now),
    udp: {
      nackSent: metric(raw.nackSent, 'rtp-nack', now),
      nacksReceived: metric(raw.nacksReceived, 'sender-nack', now),
      resends: metric(raw.resends, 'udp-retransmit', now),
      framesDropped: metric(raw.framesDropped, 'rtp-jitter', now),
      fragSent: metric(raw.fragSent, 'udp-frag', now),
      fragRecv: metric(raw.fragRecv, 'rtp-frag', now)
    },
    connectMs: metric(raw.connectMs, 'tcp-accept', now),
    reconnects: metric(raw.reconnects, 'session', now),
    disconnectReason: raw.disconnectReason ?? null,
    net: raw.net,
    health: 'unknown',
    diagCode: null
  }
  sample.health = healthOf(sample, targetKbps)
  return sample
}

export function anomaliesOf(sample: QualitySample): string[] {
  const list: string[] = []
  const loss = metricValue(sample.lossPermille)
  const jitter = metricValue(sample.jitterMs)
  const rtt = metricValue(sample.latency.controlRttMs) ?? metricValue(sample.latency.mediaRttMs)
  const decode = metricValue(sample.decodeMs)
  const render = metricValue(sample.renderMs)
  const reconnects = metricValue(sample.reconnects)
  if (loss !== null && loss > THRESHOLDS.lossPermille) list.push('loss')
  if (jitter !== null && jitter > THRESHOLDS.jitterMs) list.push('jitter')
  if (rtt !== null && rtt > THRESHOLDS.latencyMs) list.push('latency')
  if (decode !== null && decode > THRESHOLDS.decodeMs) list.push('decode')
  if (render !== null && render > THRESHOLDS.renderMs) list.push('render')
  if (reconnects !== null && reconnects >= THRESHOLDS.reconnects) list.push('reconnect')
  return list
}

export function healthOf(sample: QualitySample, targetKbps?: number | null): 'good' | 'degraded' | 'bad' | 'unknown' {
  const loss = metricValue(sample.lossPermille)
  const jitter = metricValue(sample.jitterMs)
  const rtt = metricValue(sample.latency.controlRttMs) ?? metricValue(sample.latency.mediaRttMs)
  const fps = metricValue(sample.fps.decoded)
  const target = targetKbps ?? metricValue(sample.bandwidth.targetKbps)
  if (loss === null && jitter === null && rtt === null && fps === null) return 'unknown'

  const bad =
    (loss !== null && loss >= 30) ||
    (rtt !== null && rtt >= 120) ||
    (jitter !== null && jitter >= 60) ||
    (fps !== null && fps > 0 && fps < 10)
  if (bad) return 'bad'
  if (anomaliesOf(sample).length > 0) return 'degraded'
  if (fps !== null && target !== null && target > 0 && fps < 20) return 'degraded'
  return 'good'
}

function statsOf(values: number[]): MetricStats | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const avg = values.reduce((a, b) => a + b, 0) / values.length
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]
  return { avg, p95, max: sorted[sorted.length - 1] }
}

const HISTORY_LIMIT = 120

export class QualityStore {
  private readonly byDevice = new Map<string, QualitySample[]>()
  private readonly latest = new Map<string, QualitySample>()
  private readonly historyFile: string | null
  private sessions: Record<string, unknown>[] = []

  constructor(baseDir?: string) {
    this.historyFile = baseDir ? path.join(baseDir, 'quality-history.json') : null
    this.loadHistory()
  }

  ingest(deviceId: string, sample: QualitySample): void {
    const list = this.byDevice.get(deviceId) ?? []
    list.push(sample)
    while (list.length > HISTORY_LIMIT) list.shift()
    this.byDevice.set(deviceId, list)
    this.latest.set(deviceId, sample)
  }

  latestOf(deviceId: string): QualitySample | null {
    return this.latest.get(deviceId) ?? null
  }

  history(deviceId: string): QualitySample[] {
    return [...(this.byDevice.get(deviceId) ?? [])]
  }

  clear(deviceId: string): void {
    this.latest.delete(deviceId)
  }

  devices(): string[] {
    return [...this.latest.keys()]
  }

  aggregate(deviceId: string): QualityAggregate {
    const list = this.byDevice.get(deviceId) ?? []
    const collect = (pick: (s: QualitySample) => number | null): number[] =>
      list.map(pick).filter((v): v is number => v !== null)
    const last = this.latest.get(deviceId)
    return {
      samples: list.length,
      lossPermille: statsOf(collect((s) => metricValue(s.lossPermille))),
      jitterMs: statsOf(collect((s) => metricValue(s.jitterMs))),
      latencyMs: statsOf(
        collect((s) => metricValue(s.latency.controlRttMs) ?? metricValue(s.latency.mediaRttMs))
      ),
      decodeMs: statsOf(collect((s) => metricValue(s.decodeMs))),
      renderMs: statsOf(collect((s) => metricValue(s.renderMs))),
      recvKbps: statsOf(collect((s) => metricValue(s.bandwidth.recvKbps))),
      reconnects: last ? metricValue(last.reconnects) : null,
      anomalies: list.filter((s) => anomaliesOf(s).length > 0).length,
      health: last?.health ?? 'unknown'
    }
  }

  /** 会话结束时把聚合摘要写入 quality-history.json（最多 3 条，不含 IP） */
  finalize(deviceId: string, endedAt = Date.now()): QualityAggregate {
    const agg = this.aggregate(deviceId)
    if (agg.samples === 0) return agg
    const last = this.latest.get(deviceId)
    this.sessions.unshift({
      endedAt,
      dir: last?.dir ?? 'phone_to_pc',
      netType: last?.net.type ?? 'unknown',
      reconnects: agg.reconnects,
      lossPermille: agg.lossPermille?.avg ?? null,
      jitterMs: agg.jitterMs?.avg ?? null,
      latencyMs: agg.latencyMs?.avg ?? null,
      decodeMs: agg.decodeMs?.avg ?? null,
      renderMs: agg.renderMs?.avg ?? null,
      health: agg.health,
      anomalies: agg.anomalies
    })
    this.sessions = this.sessions.slice(0, 3)
    this.saveHistory()
    return agg
  }

  sessionHistory(): Record<string, unknown>[] {
    return [...this.sessions]
  }

  private loadHistory(): void {
    if (!this.historyFile) return
    try {
      const raw = JSON.parse(fs.readFileSync(this.historyFile, 'utf8')) as { sessions?: Record<string, unknown>[] }
      if (Array.isArray(raw.sessions)) this.sessions = raw.sessions.slice(0, 3)
    } catch {
      /* 不存在或损坏都从空开始，不影响投屏 */
    }
  }

  private saveHistory(): void {
    if (!this.historyFile) return
    try {
      fs.writeFileSync(this.historyFile, JSON.stringify({ schemaVersion: 1, sessions: this.sessions }, null, 2))
    } catch {
      /* ignore */
    }
  }
}

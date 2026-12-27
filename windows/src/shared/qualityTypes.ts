import type { NetKind } from './netTypes'

/** 连接质量指标：null 表示不可用，UI 不得渲染为 0 */
export type Metric =
  | { v: number; src: string; at: number }
  | { v: null; reason: 'not_measured' | 'not_supported' | 'stale' }

export type DiagCode =
  | 'pairing_invalid'
  | 'auth_failed'
  | 'network_unreachable'
  | 'port_blocked'
  | 'virtual_nic_anomaly'
  | 'media_negotiation_failed'
  | 'degraded'
  | 'healthy'

export interface QualitySample {
  t: number
  dir: 'phone_to_pc' | 'pc_to_phone'
  latency: { controlRttMs: Metric; mediaRttMs: Metric }
  jitterMs: Metric
  lossPermille: Metric
  bandwidth: {
    recvKbps: Metric
    sentKbps: Metric
    targetKbps: Metric
    /** 链路可用带宽：当前架构无法测量，永远不可用 */
    capacityKbps: Metric
  }
  fps: { decoded: Metric; encoded: Metric }
  resolution: { width: number; height: number; src: 'sps' | 'plan' } | null
  encodeMs: Metric
  decodeMs: Metric
  renderMs: Metric
  udp: {
    nackSent: Metric
    nacksReceived: Metric
    resends: Metric
    framesDropped: Metric
    fragSent: Metric
    fragRecv: Metric
  }
  connectMs: Metric
  reconnects: Metric
  disconnectReason: string | null
  net: { type: NetKind | 'unknown'; iface: string | null; subnet: string | null; routed: boolean }
  health: 'good' | 'degraded' | 'bad' | 'unknown'
  diagCode: DiagCode | null
}

export interface MetricStats {
  avg: number
  p95: number
  max: number
}

export interface QualityAggregate {
  samples: number
  lossPermille: MetricStats | null
  jitterMs: MetricStats | null
  latencyMs: MetricStats | null
  decodeMs: MetricStats | null
  renderMs: MetricStats | null
  recvKbps: MetricStats | null
  reconnects: number | null
  anomalies: number
  health: 'good' | 'degraded' | 'bad' | 'unknown'
}

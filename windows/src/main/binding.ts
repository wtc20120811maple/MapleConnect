import type { BindingRule } from '@shared/accessTypes'

/** 绑定判定上下文：全部由被控端（Windows 主进程）自己计算，不信任客户端自报 */
export interface BindingContext {
  /** sha256(SPKI) 全量 hex，由 hello.pub 计算 */
  fingerprint?: string
  /** 客户端自报名称（弱约束） */
  name?: string
  /** 客户端自报平台（弱约束） */
  platform?: string
  /** 服务端推导的网络类型 */
  netType?: string
  /** 服务端推导的网段 CIDR */
  subnet?: string
}

export interface BindingFailure {
  ok: false
  constraint: keyof BindingRule
  expected: string
  actual: string
  strength: 'strong' | 'medium' | 'weak'
  /** 面向用户的拒绝说明，禁止包含任何密钥/码值 */
  message: string
}

export type BindingVerdict = { ok: true } | BindingFailure

const STRENGTH: Record<keyof BindingRule, 'strong' | 'medium' | 'weak'> = {
  fingerprint: 'strong',
  subnet: 'strong',
  netType: 'medium',
  platform: 'weak',
  name: 'weak'
}

function short(value: string): string {
  if (!value) return '未知'
  return value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value
}

function same(a: string | undefined, b: string | undefined): boolean {
  return (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase()
}

/**
 * 按强度从高到低判定绑定规则，第一条不满足即返回。
 * 纯函数：不读环境、不写日志，便于单测（T-C05/T-C06）。
 */
export function evaluateBinding(rule: BindingRule | undefined, ctx: BindingContext): BindingVerdict {
  if (!rule) return { ok: true }

  if (rule.fingerprint) {
    if (!same(rule.fingerprint, ctx.fingerprint)) {
      return {
        ok: false,
        constraint: 'fingerprint',
        expected: rule.fingerprint,
        actual: ctx.fingerprint ?? '',
        strength: STRENGTH.fingerprint,
        message: `该连接码仅允许指定公钥指纹的设备使用（期望 ${short(
          rule.fingerprint
        )}，本次为 ${short(ctx.fingerprint ?? '')}），已拒绝。`
      }
    }
  }

  if (rule.subnet) {
    if (!same(rule.subnet, ctx.subnet)) {
      return {
        ok: false,
        constraint: 'subnet',
        expected: rule.subnet,
        actual: ctx.subnet ?? '',
        strength: STRENGTH.subnet,
        message: `该连接码仅允许来自 ${rule.subnet} 网段的设备使用，本次来源为 ${
          ctx.subnet ?? '未知网段'
        }，已拒绝。`
      }
    }
  }

  if (rule.netType) {
    if (!same(rule.netType, ctx.netType)) {
      return {
        ok: false,
        constraint: 'netType',
        expected: rule.netType,
        actual: ctx.netType ?? '',
        strength: STRENGTH.netType,
        message: `该连接码仅允许通过 ${rule.netType} 网络连接，本次为 ${
          ctx.netType ?? '未知网络'
        }，已拒绝。`
      }
    }
  }

  if (rule.platform) {
    if (!same(rule.platform, ctx.platform)) {
      return {
        ok: false,
        constraint: 'platform',
        expected: rule.platform,
        actual: ctx.platform ?? '',
        strength: STRENGTH.platform,
        message: `该连接码仅允许 ${rule.platform} 设备使用，本次设备平台为 ${
          ctx.platform ?? '未知'
        }（平台由设备自报，仅用于防误连），已拒绝。`
      }
    }
  }

  if (rule.name) {
    if (!same(rule.name, ctx.name)) {
      return {
        ok: false,
        constraint: 'name',
        expected: rule.name,
        actual: ctx.name ?? '',
        strength: STRENGTH.name,
        message: `该连接码仅允许名称为「${rule.name}」的设备使用，本次设备名称为「${
          ctx.name ?? '未知'
        }」（名称由设备自报，仅用于防误连），已拒绝。`
      }
    }
  }

  return { ok: true }
}

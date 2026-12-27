import os from 'node:os'
import type { NetKind } from '@shared/netTypes'

/** 网络类型（本机接口分类结果） */
export type { NetKind } from '@shared/netTypes'

export interface IfaceInfo {
  name: string
  address: string
  netmask: string
  /** 网络地址/前缀，例如 192.168.1.0/24 */
  cidr: string
  virtual: boolean
  kind: NetKind
}

export interface RouteInfo {
  peerIp: string
  /** 本机出口地址；无法判定时为 null */
  egress: string | null
  /** 出口网卡名 */
  iface: string | null
  /** 出口网卡网段（虚拟网段时为组网网段） */
  subnet: string | null
  /** true = 经网关转发；false = 与对端同网段直连 */
  routed: boolean
  virtual: boolean
  kind: NetKind
}

export interface InterfaceClassification {
  kind: NetKind
  virtual: boolean
}

/** 100.64.0.0/10：Tailscale 常用运营商级 NAT 地址段 */
export function isTailscaleCgnat(ip: string): boolean {
  const m = /^100\.(\d{1,3})\./.exec(ip)
  if (!m) return false
  const second = Number(m[1])
  return second >= 64 && second <= 127
}

/**
 * 接口分类：名称优先，地址段辅助。
 * 名称与地址不一致时视为虚拟网卡但类型未知（不猜测品牌）。
 */
export function classifyInterface(name: string, address: string): InterfaceClassification {
  const n = name.toLowerCase()
  if (/tailscale/.test(n)) return { kind: 'tailscale', virtual: true }
  if (/zerotier|^zt[a-z0-9]+/.test(n)) return { kind: 'zerotier', virtual: true }
  if (/easytier/.test(n)) return { kind: 'easytier', virtual: true }
  if (/wireguard|^wg\d+/.test(n)) return { kind: 'wireguard', virtual: true }
  if (isTailscaleCgnat(address)) return { kind: 'tailscale', virtual: true }
  if (/tun|tap|vpn|ppp|virtual|vmware|virtualbox|hyper-v|vethernet|wsl|docker/.test(n)) {
    return { kind: 'unknown', virtual: true }
  }
  return { kind: 'lan', virtual: false }
}

export function ipToInt(ip: string): number | null {
  const parts = ip.trim().split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n > 255) return null
    value = (value << 8) | n
  }
  return value >>> 0
}

export function netmaskToPrefix(netmask: string): number | null {
  const value = ipToInt(netmask)
  if (value === null) return null
  let prefix = 0
  for (let i = 31; i >= 0; i--) {
    if ((value >>> i) & 1) prefix += 1
    else break
  }
  // 非连续掩码视为无效
  const expected = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  return value === expected ? prefix : null
}

export function cidrOf(address: string, netmask: string): string | null {
  const ip = ipToInt(address)
  const prefix = netmaskToPrefix(netmask)
  if (ip === null || prefix === null) return null
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  const network = (ip & mask) >>> 0
  return `${intToIp(network)}/${prefix}`
}

export function intToIp(value: number): string {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join('.')
}

export function inCidr(ip: string, cidr: string): boolean {
  const [base, prefixText] = cidr.split('/')
  const prefix = Number(prefixText)
  const ipValue = ipToInt(ip)
  const baseValue = ipToInt(base)
  if (ipValue === null || baseValue === null || !Number.isFinite(prefix)) return false
  if (prefix === 0) return true
  const mask = (0xffffffff << (32 - prefix)) >>> 0
  return ((ipValue & mask) >>> 0) === ((baseValue & mask) >>> 0)
}

export function isPrivateIp(ip: string): boolean {
  const value = ipToInt(ip)
  if (value === null) return false
  return (
    inCidr(ip, '10.0.0.0/8') ||
    inCidr(ip, '172.16.0.0/12') ||
    inCidr(ip, '192.168.0.0/16') ||
    inCidr(ip, '100.64.0.0/10') ||
    inCidr(ip, '169.254.0.0/16')
  )
}

/** 枚举本机 IPv4 接口（跳过回环/链路本地） */
export function listInterfaces(): IfaceInfo[] {
  const nets = os.networkInterfaces()
  const result: IfaceInfo[] = []
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] ?? []) {
      if (String(net.family) !== 'IPv4' || net.internal) continue
      if (net.address.startsWith('169.254.')) continue
      const cidr = cidrOf(net.address, net.netmask)
      if (!cidr) continue
      const cls = classifyInterface(name, net.address)
      result.push({
        name,
        address: net.address,
        netmask: net.netmask,
        cidr,
        virtual: cls.virtual,
        kind: cls.kind
      })
    }
  }
  return result
}

function prefixOf(cidr: string): number {
  const n = Number(cidr.split('/')[1])
  return Number.isFinite(n) ? n : 0
}

/**
 * 推导对端路由：优先匹配"包含对端地址"的本机接口（同网段直连），
 * 否则回退到最长前缀的物理接口（视为经网关转发）。
 */
export function resolveRoute(peerIp: string, ifaces: IfaceInfo[] = listInterfaces()): RouteInfo {
  const base: RouteInfo = {
    peerIp,
    egress: null,
    iface: null,
    subnet: null,
    routed: true,
    virtual: false,
    kind: 'unknown'
  }
  if (ipToInt(peerIp) === null || ifaces.length === 0) return base

  const same = ifaces
    .filter((i) => inCidr(peerIp, i.cidr))
    .sort((a, b) => prefixOf(b.cidr) - prefixOf(a.cidr))[0]
  if (same) {
    return {
      peerIp,
      egress: same.address,
      iface: same.name,
      subnet: same.cidr,
      routed: false,
      virtual: same.virtual,
      kind: same.kind
    }
  }

  const candidates = [...ifaces].sort((a, b) => {
    if (a.virtual !== b.virtual) return a.virtual ? 1 : -1
    return prefixOf(b.cidr) - prefixOf(a.cidr)
  })
  const chosen = candidates[0]
  if (!chosen) return base
  return {
    peerIp,
    egress: chosen.address,
    iface: chosen.name,
    subnet: chosen.cidr,
    routed: true,
    virtual: chosen.virtual,
    kind: chosen.kind
  }
}

/** 对端所在网段：同网段取接口网段，跨网段时按对端 /24 推导（仅展示用） */
export function peerSubnet(peerIp: string, route: RouteInfo): string | null {
  if (route.subnet) return route.subnet
  const value = ipToInt(peerIp)
  if (value === null) return null
  return `${intToIp((value & 0xffffff00) >>> 0)}/24`
}

export function describeNetwork(route: RouteInfo): string {
  if (!route.iface) return '未知网络'
  const kindLabel: Record<NetKind, string> = {
    lan: '局域网',
    tailscale: 'Tailscale',
    zerotier: 'ZeroTier',
    easytier: 'EasyTier',
    wireguard: 'WireGuard',
    unknown: '虚拟网卡'
  }
  const kind = route.virtual ? `${kindLabel[route.kind]}（虚拟局域网）` : kindLabel[route.kind]
  return `${kind} · ${route.iface} · ${route.routed ? '经网关' : '同网段直连'}`
}

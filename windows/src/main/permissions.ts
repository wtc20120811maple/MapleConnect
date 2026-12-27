import {
  ALL_CAPABILITIES,
  CAPABILITY_LABELS,
  IMPLEMENTED_CAPABILITIES,
  type Capability,
  type PermissionPreset
} from '@shared/accessTypes'

const IMPLEMENTED = new Set<Capability>(IMPLEMENTED_CAPABILITIES)

const PRESETS: Record<Exclude<PermissionPreset, 'custom'>, Capability[]> = {
  status: ['status.view'],
  cast: ['status.view', 'screen.cast'],
  input: ['status.view', 'screen.cast', 'remote.input'],
  file: ['status.view', 'file.transfer'],
  clipboard: ['status.view', 'clipboard'],
  cli: ['status.view', 'cli'],
  full: [...IMPLEMENTED_CAPABILITIES]
}

/** 展开权限预设；未知预设按完整权限处理（保持旧版行为） */
export function expandPreset(preset: PermissionPreset | undefined): Capability[] {
  if (!preset || preset === 'full') return [...IMPLEMENTED_CAPABILITIES]
  if (preset === 'custom') return ['status.view']
  return [...(PRESETS[preset] ?? IMPLEMENTED_CAPABILITIES)]
}

/**
 * 规范化请求的能力集合：
 * - 过滤未知值；
 * - `status.view` 永远包含（连接本身已证明配对）；
 * - `remote.input ⇒ screen.cast`（远控依赖画面上下文）。
 */
export function normalizeRequested(list: Iterable<string> | undefined): Capability[] {
  const set = new Set<Capability>()
  for (const item of list ?? []) {
    if ((ALL_CAPABILITIES as readonly string[]).includes(item)) set.add(item as Capability)
  }
  set.add('status.view')
  if (set.has('remote.input')) set.add('screen.cast')
  return ALL_CAPABILITIES.filter((c) => set.has(c))
}

/** 请求能力与已实现能力的交集；预留能力永远不生效 */
export function effectiveCapabilities(requested: Iterable<string> | undefined): Capability[] {
  return normalizeRequested(requested).filter((c) => IMPLEMENTED.has(c))
}

/** 指令 → 需要的能力；返回 null 表示不在能力映射内（走未知指令拒绝） */
export function requiredCapability(command: string): Capability | null {
  if (
    command === 'screen.start' ||
    command === 'screen.stop' ||
    command === 'screen.state' ||
    command.startsWith('rtc.') ||
    command === 'sender.stats' ||
    command === 'cast.abr_restore'
  ) {
    return 'screen.cast'
  }
  if (command === 'input.event' || command.startsWith('annotate.')) return 'remote.input'
  if (command.startsWith('file.')) return 'file.transfer'
  if (
    command === 'ping' ||
    command === 'pong' ||
    command === 'session.ready' ||
    command === 'session.kick' ||
    command === 'device.update'
  ) {
    return 'status.view'
  }
  return null
}

export function hasCapability(perm: Iterable<Capability> | undefined, cap: Capability): boolean {
  return new Set(perm ?? IMPLEMENTED_CAPABILITIES).has(cap)
}

/** 权限中文摘要，用于 UI / 诊断摘要 */
export function describeCapabilities(caps: Iterable<Capability> | undefined): string {
  const list = [...(caps ?? [])]
  if (list.length === 0) return '无'
  if (list.length === IMPLEMENTED_CAPABILITIES.length && IMPLEMENTED_CAPABILITIES.every((c) => list.includes(c))) {
    return '完整权限'
  }
  return list.map((c) => CAPABILITY_LABELS[c]).join('、')
}

export { PRESET_LABELS } from '@shared/accessTypes'

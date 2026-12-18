export interface DisplayMetrics {
  bounds: { x: number; y: number; width: number; height: number }
  scaleFactor?: number
}

export interface DisplayLike {
  id: number | string
  label?: string
}

export interface ScreenSourceLike {
  id: string
  name: string
  display_id: string
}

/**
 * 将归一化坐标 (0..1) 转换为物理屏幕像素坐标，乘以对应显示器缩放因子 (scaleFactor)。
 * 若提供 dipToScreenPoint，则用其精确换算非主显示器原点（混合 DPI 多屏场景）。
 */
export function normalizedToPhysicalPoint(
  nx: number,
  ny: number,
  display: DisplayMetrics,
  dipToScreenPoint?: (pt: { x: number; y: number }) => { x: number; y: number }
): { x: number; y: number } {
  const b = display.bounds
  const scaleFactor =
    typeof display.scaleFactor === 'number' && Number.isFinite(display.scaleFactor) && display.scaleFactor > 0
      ? display.scaleFactor
      : 1
  const cx = Math.min(1, Math.max(0, Number.isFinite(nx) ? nx : 0.5))
  const cy = Math.min(1, Math.max(0, Number.isFinite(ny) ? ny : 0.5))
  if ((b.x !== 0 || b.y !== 0) && dipToScreenPoint) {
    const origin = dipToScreenPoint({ x: Math.round(b.x), y: Math.round(b.y) })
    return {
      x: Math.round(origin.x + cx * b.width * scaleFactor),
      y: Math.round(origin.y + cy * b.height * scaleFactor)
    }
  }
  const x = Math.round((b.x + cx * b.width) * scaleFactor)
  const y = Math.round((b.y + cy * b.height) * scaleFactor)
  return { x, y }
}

/** 虚拟投屏显卡 / 虚拟显示器驱动黑名单（排除 Parsec、spacedesk、IddCx 等，只保留物理显示器） */
const VIRTUAL_DISPLAY_PATTERNS = [
  /parsec/i,
  /spacedesk/i,
  /iddcx/i,
  /indirect\s*display/i,
  /virtual\s*(display|monitor|screen|adapter)/i,
  /虚拟显示器/,
  /luminoncore/i,
  /amyuni/i,
  /deskreen/i,
  /duet(\s+display)?/i,
  /splashtop/i,
  /usb\s*mobile\s*monitor/i,
  /sunshine/i,
  /mttvdd/i,
  /rustdesk/i,
  /todesk/i,
  /oray/i,
  /headless/i,
  /dummy(\s*(plug|display|monitor))?/i
]

export function isVirtualDisplayLabel(label: string): boolean {
  const normalized = label.trim()
  if (!normalized) return false
  return VIRTUAL_DISPLAY_PATTERNS.some((re) => re.test(normalized))
}

/** 过滤虚拟显示器，只保留物理显示器；若全部被过滤则回退原列表避免无画面可采 */
export function filterPhysicalDisplays<T extends DisplayLike>(displays: T[]): T[] {
  const physical = displays.filter((d) => !isVirtualDisplayLabel(String(d.label ?? '')))
  return physical.length > 0 ? physical : displays
}

/** 从屏幕采集源中选择物理显示器对应的画面源 */
export function selectPhysicalScreenSource<T extends ScreenSourceLike>(
  displays: DisplayLike[],
  primaryId: string,
  sources: T[]
): { source: T | null; displayId: string } {
  const virtualIds = new Set(
    displays.filter((d) => isVirtualDisplayLabel(String(d.label ?? ''))).map((d) => String(d.id))
  )
  const physicalDisplays = filterPhysicalDisplays(displays)
  const preferredDisplay =
    physicalDisplays.find((d) => String(d.id) === primaryId) ?? physicalDisplays[0]
  const targetDisplayId = preferredDisplay ? String(preferredDisplay.id) : primaryId

  const physicalSources = sources.filter(
    (s) => !virtualIds.has(s.display_id) && !isVirtualDisplayLabel(s.name)
  )
  const candidates = physicalSources.length > 0 ? physicalSources : sources
  const source =
    candidates.find((s) => s.display_id === targetDisplayId) ??
    candidates.find((s) => s.display_id === primaryId) ??
    candidates[0] ??
    null
  return { source, displayId: source?.display_id || targetDisplayId }
}

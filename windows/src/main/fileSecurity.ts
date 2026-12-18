import fs from 'node:fs'
import path from 'node:path'

const RESERVED = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9'
])

const DANGEROUS_EXT = new Set([
  'exe', 'msi', 'msp', 'bat', 'cmd', 'com', 'scr', 'pif', 'ps1', 'psm1', 'vbs', 'vbe',
  'js', 'jse', 'wsf', 'wsh', 'hta', 'cpl', 'jar', 'apk', 'appx', 'msix', 'reg', 'dll',
  'sys', 'scf', 'lnk', 'inf', 'iso', 'img', 'vhdx', 'dmg', 'sh', 'command'
])

export function extOf(name: string): string {
  const idx = name.lastIndexOf('.')
  return idx > 0 ? name.slice(idx + 1).toLowerCase() : ''
}

export function isDangerousFile(name: string): boolean {
  return DANGEROUS_EXT.has(extOf(name))
}

/** 清洗单个文件名（不含路径分隔符输入） */
export function sanitizeName(raw: string): string {
  let name = (raw || '').replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_')
  name = name.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '')
  if (!name) name = 'file'
  const ext = path.extname(name)
  const stem = path.basename(name, ext)
  if (RESERVED.has(stem.toUpperCase())) name = `_${name}`
  if (name.length > 180) {
    const suffix = ext.slice(0, 16)
    name = name.slice(0, 180 - suffix.length) + suffix
  }
  return name
}

/**
 * 规范化相对路径：拒绝绝对路径、盘符、`..`、UNC；逐段清洗。
 * 返回以 / 连接的安全相对路径。非法时返回 null。
 */
export function sanitizeRelPath(raw: string | undefined, fallbackName: string): string | null {
  if (!raw) return sanitizeName(fallbackName)
  if (/^[a-zA-Z]:/.test(raw) || raw.startsWith('\\\\') || raw.startsWith('//')) return null
  const parts = raw.split(/[\\/]+/).filter((p) => p.length > 0)
  if (parts.some((p) => p === '..' || p === '.')) return null
  if (parts.length === 0) return sanitizeName(fallbackName)
  if (parts.length > 16) return null
  return parts.map(sanitizeName).join('/')
}

export function uniquePath(dir: string, relPath: string): string {
  const safe = relPath.split('/')
  const fileName = safe.pop() as string
  const targetDir = path.join(dir, ...safe)
  fs.mkdirSync(targetDir, { recursive: true })
  let candidate = path.join(targetDir, fileName)
  if (!fs.existsSync(candidate)) return candidate
  const ext = path.extname(fileName)
  const stem = path.basename(fileName, ext)
  for (let i = 1; i < 1000; i++) {
    candidate = path.join(targetDir, `${stem} (${i})${ext}`)
    if (!fs.existsSync(candidate)) return candidate
  }
  return path.join(targetDir, `${stem} (${Date.now()})${ext}`)
}

export function freeSpaceBytes(dir: string): number {
  try {
    const st = fs.statfsSync(dir)
    return Number(st.bavail) * Number(st.bsize)
  } catch {
    return 0
  }
}

export const MAX_FILE_SIZE = 20 * 1024 * 1024 * 1024

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`
  return `${(n / 1024 ** 3).toFixed(2)} GB`
}

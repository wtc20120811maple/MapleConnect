import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { app, screen } from 'electron'
import { normalizedToPhysicalPoint, type DisplayMetrics } from './displayUtils'

export { normalizedToPhysicalPoint, type DisplayMetrics }

const PS_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class FInput {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr result);
  public static void InitDpi() {
    try {
      // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4，保证 SetCursorPos 直接接收物理像素坐标
      if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) { SetProcessDPIAware(); }
    } catch {
      try { SetProcessDPIAware(); } catch {}
    }
  }
  public static void Move(int x, int y) { SetCursorPos(x, y); }
  public static void Down() { mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero); }
  public static void Up() { mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero); }
  public static void Wheel(int d) { mouse_event(0x0800, 0, 0, (uint)d, UIntPtr.Zero); }
  private static void MonSend(int power) {
    IntPtr r;
    SendMessageTimeout(new IntPtr(0xffff), 0x0112, (IntPtr)0xF170, (IntPtr)power, 0x0002, 1000, out r);
  }
  public static void MonOff() { MonSend(2); }
  public static void MonOn() { MonSend(-1); }
}
"@
[FInput]::InitDpi()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $p = $line.Split(' ')
  try {
    switch ($p[0]) {
      'M' { [FInput]::Move([int]$p[1], [int]$p[2]) }
      'D' { [FInput]::Down() }
      'U' { [FInput]::Up() }
      'W' { [FInput]::Wheel([int]$p[1]) }
      'O' { [FInput]::MonOff() }
      'N' { [FInput]::MonOn() }
    }
  } catch {}
}
`

/**
 * 手机操控电脑：通过常驻 PowerShell 进程调用 Win32 SendInput 注入鼠标事件。
 * 归一化坐标 (0..1) 映射到目标显示器物理像素。
 */
export class InputInjector {
  private proc: ChildProcessWithoutNullStreams | null = null
  private targetDisplayId: string | null = null

  setTargetDisplay(displayId?: string | null): void {
    this.targetDisplayId = displayId || null
  }

  private ensure(): void {
    if (this.proc) return
    try {
      const dir = app.getPath('userData')
      fs.mkdirSync(dir, { recursive: true })
      const scriptPath = path.join(dir, 'fengli-input.ps1')
      fs.writeFileSync(scriptPath, PS_SCRIPT, 'utf8')
      const proc = spawn(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
        { windowsHide: true }
      )
      proc.on('exit', () => {
        if (this.proc === proc) this.proc = null
      })
      proc.stdin.on('error', () => undefined)
      this.proc = proc
    } catch {
      this.proc = null
    }
  }

  private write(line: string): void {
    this.ensure()
    try {
      this.proc?.stdin.write(line + '\n')
    } catch {
      /* ignore */
    }
  }

  private resolveTargetDisplay(): Electron.Display {
    const all = screen.getAllDisplays()
    if (this.targetDisplayId) {
      const matched = all.find((d) => String(d.id) === this.targetDisplayId)
      if (matched) return matched
    }
    return screen.getPrimaryDisplay()
  }

  private toScreen(nx: number, ny: number): { x: number; y: number } {
    const display = this.resolveTargetDisplay()
    return normalizedToPhysicalPoint(nx, ny, display, (pt) => screen.dipToScreenPoint(pt))
  }

  tap(nx: number, ny: number): void {
    const p = this.toScreen(nx, ny)
    this.write(`M ${p.x} ${p.y}`)
    this.write('D')
    setTimeout(() => this.write('U'), 60)
  }

  swipe(nx1: number, ny1: number, nx2: number, ny2: number, durationMs: number): void {
    const a = this.toScreen(nx1, ny1)
    const b = this.toScreen(nx2, ny2)
    const duration = Math.min(1200, Math.max(80, durationMs))
    this.write(`M ${a.x} ${a.y}`)
    this.write('D')
    const steps = 6
    for (let i = 1; i <= steps; i++) {
      const t = i / steps
      const x = Math.round(a.x + (b.x - a.x) * t)
      const y = Math.round(a.y + (b.y - a.y) * t)
      setTimeout(() => this.write(`M ${x} ${y}`), Math.round((duration * i) / steps))
    }
    setTimeout(() => this.write('U'), duration + 30)
  }

  scroll(nx: number, ny: number, dy: number): void {
    const p = this.toScreen(nx, ny)
    this.write(`M ${p.x} ${p.y}`)
    this.write(`W ${Math.round(-dy * 600)}`)
  }

  /** 保持物理显示器关闭（输入事件可能唤醒显示器） */
  keepDisplayOff(): void {
    this.write('O')
  }

  displayOff(): void {
    this.write('O')
  }

  displayOn(): void {
    this.write('N')
  }

  dispose(): void {
    try {
      this.proc?.stdin.end()
    } catch {
      /* ignore */
    }
    this.proc = null
  }
}

export const inputInjector = new InputInjector()

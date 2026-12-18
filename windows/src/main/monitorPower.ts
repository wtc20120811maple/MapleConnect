import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MON_TYPE_DEF = `Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class FMon {
  [DllImport("user32.dll")]
  public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr result);
  [DllImport("kernel32.dll")]
  public static extern uint SetThreadExecutionState(uint esFlags);
  private static void Send(int power) {
    IntPtr r;
    SendMessageTimeout(new IntPtr(0xffff), 0x0112, (IntPtr)0xF170, (IntPtr)power, 0x0002, 1000, out r);
  }
  public static void Off() { Send(2); }
  public static void On() {
    SetThreadExecutionState(0x00000002);
    Send(-1);
  }
}
"@`

const WATCHDOG_SCRIPT = `param([int]$ParentPid)
$ErrorActionPreference = 'SilentlyContinue'
${MON_TYPE_DEF}
$lastPing = Get-Date
$readTask = [Console]::In.ReadLineAsync()
$reason = 'unknown'
while ($true) {
  if ($readTask.Wait(2000)) {
    $line = $readTask.Result
    if ($null -eq $line) {
      $reason = 'eof'
      break
    }
    if ($line -eq 'STOP') {
      $reason = 'stop'
      break
    }
    if ($line -eq 'PING') {
      $lastPing = Get-Date
    }
    $readTask = [Console]::In.ReadLineAsync()
  } else {
    try {
      $parent = [System.Diagnostics.Process]::GetProcessById($ParentPid)
      if ($null -eq $parent -or $parent.HasExited) {
        $reason = 'parent-exited'
        break
      }
    } catch {
      $reason = 'parent-missing'
      break
    }
    if (((Get-Date) - $lastPing).TotalMilliseconds -gt 8000) {
      $reason = 'heartbeat-timeout'
      break
    }
  }
}
if ($reason -ne 'stop') {
  [FMon]::On()
}
`

/**
 * 隐私黑屏（兼容方案）：通过 WM_SYSCOMMAND/SC_MONITORPOWER 关闭物理显示器输出。
 * 显示输出关闭前后台采集（WGC/Desktop Duplication）仍可继续读取桌面合成画面，
 * 因此手机端画面不受影响。IddCx 虚拟显示器驱动需额外安装，v0.1 未内置。
 *
 * 附带独立进程看门狗：主进程异常退出、被强杀或心跳失联时自动恢复物理显示器输出，防止黑屏卡死。
 */
export class MonitorPower {
  private watchdogProc: ChildProcess | null = null
  private pingTimer: NodeJS.Timeout | null = null
  private _armed = false

  get armed(): boolean {
    return this._armed
  }

  private run(off: boolean): Promise<boolean> {
    const script = `$ErrorActionPreference = 'Stop'
${MON_TYPE_DEF}
[FMon]::${off ? 'Off' : 'On'}()`
    return new Promise((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { windowsHide: true, timeout: 8000 },
        (err) => resolve(!err)
      )
    })
  }

  private startWatchdog(): void {
    if (this.watchdogProc || process.platform !== 'win32') return
    try {
      const scriptPath = path.join(os.tmpdir(), 'fengli-display-watchdog.ps1')
      fs.writeFileSync(scriptPath, WATCHDOG_SCRIPT, 'utf8')
      const proc = spawn(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath, String(process.pid)],
        {
          windowsHide: true,
          detached: true,
          stdio: ['pipe', 'ignore', 'ignore']
        }
      )
      proc.unref()
      proc.stdin?.on('error', () => undefined)
      proc.on('exit', () => {
        if (this.watchdogProc === proc) {
          this.watchdogProc = null
          this.clearPingTimer()
        }
      })
      this.watchdogProc = proc
      this.clearPingTimer()
      this.pingTimer = setInterval(() => {
        if (!this._armed || !this.watchdogProc?.stdin?.writable) return
        try {
          this.watchdogProc.stdin.write('PING\n')
        } catch {
          /* ignore */
        }
      }, 2000)
      this.pingTimer.unref()
    } catch {
      this.watchdogProc = null
      this.clearPingTimer()
    }
  }

  private clearPingTimer(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
  }

  private stopWatchdog(): void {
    this.clearPingTimer()
    const proc = this.watchdogProc
    this.watchdogProc = null
    if (!proc) return
    try {
      if (proc.stdin?.writable) {
        proc.stdin.write('STOP\n')
        proc.stdin.end()
      }
    } catch {
      /* ignore */
    }
  }

  async off(): Promise<boolean> {
    const ok = await this.run(true)
    if (ok) {
      this._armed = true
      this.startWatchdog()
    }
    return ok
  }

  async on(): Promise<boolean> {
    this._armed = false
    this.stopWatchdog()
    return this.run(false)
  }

  /** 进程异常退出/before-quit 兜底：若仍处于黑屏状态，同步触发恢复显示 */
  restoreSyncIfArmed(): void {
    if (!this._armed) return
    this._armed = false
    this.stopWatchdog()
    if (process.platform !== 'win32') return
    try {
      const script = `$ErrorActionPreference = 'SilentlyContinue'\n${MON_TYPE_DEF}\n[FMon]::On()`
      spawnSync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { windowsHide: true, timeout: 4000 }
      )
    } catch {
      /* ignore */
    }
  }
}

export const monitorPower = new MonitorPower()

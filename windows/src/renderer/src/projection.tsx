import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent
} from 'react'
import { createRoot } from 'react-dom/client'
import type { CastNetStats } from '@shared/types'
import { H264GlPlayer, type PlayerStats } from './h264Player'
import { CastIcon, CloseIcon, ExpandIcon, SlidersIcon, StopIcon } from './icons'
import './projection.css'

const api = window.desktop.api

interface Stroke {
  points: [number, number][]
  color: string
  width: number
  erase?: boolean
}

type Tool = 'cursor' | 'pen' | 'eraser' | 'spotlight' | 'magnifier'
const COLORS = ['#FF5252', '#34A853', '#4285F4', '#F9AB00']
const TOOL_OPTIONS: { value: Tool; label: string; hint: string }[] = [
  { value: 'cursor', label: '指针', hint: '点击 / 滑动控制手机' },
  { value: 'pen', label: '画笔', hint: '触控或鼠标绘制标注' },
  { value: 'eraser', label: '橡皮', hint: '擦除已画笔迹' },
  { value: 'spotlight', label: '聚光', hint: '按住突出显示区域' },
  { value: 'magnifier', label: '放大', hint: '在画面内移动查看细节' }
]

/** 计算 canvas 内实际画面的显示矩形（object-fit: contain 后的内容区），用于准确的触控坐标映射。 */
function contentBox(canvas: HTMLCanvasElement): { left: number; top: number; width: number; height: number } {
  const rect = canvas.getBoundingClientRect()
  const cw = canvas.width
  const ch = canvas.height
  if (cw <= 0 || ch <= 0) return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
  const scale = Math.min(rect.width / cw, rect.height / ch)
  const w = cw * scale
  const h = ch * scale
  return {
    left: rect.left + (rect.width - w) / 2,
    top: rect.top + (rect.height - h) / 2,
    width: w,
    height: h
  }
}

export default function Projection() {
  const castId = api.getCastId()
  const viewRef = useRef<HTMLCanvasElement>(null)
  const playerRef = useRef<H264GlPlayer | null>(null)
  const inputRef = useRef<{ x: number; y: number; lastX: number; lastY: number; t: number; moved: boolean } | null>(null)
  const [playing, setPlaying] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [playerStats, setPlayerStats] = useState<PlayerStats | null>(null)
  const [net, setNet] = useState<CastNetStats | null>(null)
  const netRef = useRef<CastNetStats | null>(null)
  const [full, setFull] = useState(false)
  const [uiVisible, setUiVisible] = useState(true)
  const [sideOpen, setSideOpen] = useState(false)
  const sideOpenRef = useRef(false)
  const hideTimer = useRef<number>(0)

  const [tool, setTool] = useState<Tool>('cursor')
  const [colorIdx, setColorIdx] = useState(0)
  const [strokes, setStrokes] = useState<Stroke[]>([])
  const [frozen, setFrozen] = useState(false)
  const [spot, setSpot] = useState<{ x: number; y: number } | null>(null)
  const [ripples, setRipples] = useState<{ id: number; x: number; y: number }[]>([])
  const annoRef = useRef<HTMLCanvasElement>(null)
  const magRef = useRef<HTMLCanvasElement>(null)
  const drawingRef = useRef<Stroke | null>(null)
  const magPointRef = useRef<{ x: number; y: number } | null>(null)
  /** 当前按住画布的唯一指针；触控时忽略第二根手指，避免多指串线/提前结束笔画 */
  const activePointerRef = useRef<number | null>(null)

  const wakeUi = (): void => {
    setUiVisible(true)
    window.clearTimeout(hideTimer.current)
    // 侧边栏展开时保持工具栏常显，避免用户操作到一半界面被自动隐藏
    if (sideOpenRef.current) return
    hideTimer.current = window.setTimeout(() => {
      if (!sideOpenRef.current) setUiVisible(false)
    }, 3200)
  }

  const setSide = (open: boolean): void => {
    sideOpenRef.current = open
    setSideOpen(open)
    if (open) {
      window.clearTimeout(hideTimer.current)
      setUiVisible(true)
    } else {
      wakeUi()
    }
  }

  useEffect(() => {
    wakeUi()
    // 兼容鼠标、触控和触控笔：任何指针活动都重新唤出 UI
    const onActivity = (): void => wakeUi()
    window.addEventListener('pointermove', onActivity, { passive: true })
    window.addEventListener('pointerdown', onActivity, { passive: true })
    window.addEventListener('wheel', onActivity, { passive: true })
    return () => {
      window.removeEventListener('pointermove', onActivity)
      window.removeEventListener('pointerdown', onActivity)
      window.removeEventListener('wheel', onActivity)
      window.clearTimeout(hideTimer.current)
    }
  }, [])

  // 窗口失焦时清理未结束的指针状态，避免触控被系统手势/Alt+Tab 打断后画笔一直"粘住"
  useEffect(() => {
    const onBlur = (): void => {
      activePointerRef.current = null
      drawingRef.current = null
      inputRef.current = null
      magPointRef.current = null
      setSpot(null)
    }
    window.addEventListener('blur', onBlur)
    return () => window.removeEventListener('blur', onBlur)
  }, [])

  // ---------------- 自研 RTP 接收 → WebCodecs 解码 → WebGL GPU 渲染 ----------------
  useEffect(() => {
    if (!castId || !viewRef.current) {
      setError('缺少投屏会话信息')
      return
    }
    const canvas = viewRef.current
    let created: H264GlPlayer | null = null
    let offFrame = (): void => undefined
    let offNet = (): void => undefined
    try {
      created = new H264GlPlayer({
        canvas,
        castId,
        onKeyframeRequest: () => api.castKeyframeRequest({ castId }),
        onFirstFrame: () => setPlaying(true),
        onStats: (p) => {
          setPlayerStats(p)
          const n = netRef.current
          api.castStats({
            castId,
            width: p.width,
            height: p.height,
            fps: p.fps,
            kbps: n?.recvKbps ?? 0,
            rttMs: 0,
            jitterMs: n?.bufferMs,
            decodeMs: p.decodeMs,
            renderMs: p.renderMs ?? undefined
          })
        },
        onError: (message) => {
          setError(message)
          api.castPlayerError({ castId, message })
        }
      })
      created.init()
    } catch (e) {
      const message = (e as Error).message
      try {
        created?.destroy()
      } catch {
        /* ignore */
      }
      setError(message)
      api.castPlayerError({ castId, message })
      return
    }
    if (!created) return
    const player: H264GlPlayer = created
    playerRef.current = player

    offFrame = api.onCastFrame((p) => {
      if (p.castId !== castId) return
      player.feed(p)
    })
    offNet = api.onCastNetStats((p) => {
      if (p.castId !== castId) return
      netRef.current = p
      setNet(p)
    })
    // 播放器已订阅帧通道后，才通知主进程开始绑定 UDP 端口并放行手机采集
    api.castReady({ castId })

    return () => {
      offFrame()
      offNet()
      player.destroy()
      playerRef.current = null
    }
  }, [castId])

  // ---------------- 批注同步 ----------------
  useEffect(() => {
    return api.onAnnotate((p) => {
      if (p.kind === 'clear') {
        setStrokes([])
        return
      }
      if (p.kind === 'stroke' && Array.isArray(p.points)) {
        setStrokes((s) => [
          ...s,
          {
            points: p.points as [number, number][],
            color: String(p.color ?? '#FF5252'),
            width: Number(p.width ?? 0.006),
            erase: Boolean(p.erase)
          }
        ])
      }
    })
  }, [])

  const redraw = (): void => {
    const c = annoRef.current
    if (!c) return
    const parent = c.parentElement
    if (!parent) return
    const w = parent.clientWidth
    const h = parent.clientHeight
    if (c.width !== w || c.height !== h) {
      c.width = w
      c.height = h
    }
    const ctx = c.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, w, h)
    // 批注点以“实际画面内容区”归一化；绘制时映射回窗口内的同一内容区，避免留黑边时偏移
    const parentRect = parent.getBoundingClientRect()
    const view = viewRef.current
    let originX = 0
    let originY = 0
    let drawW = w
    let drawH = h
    if (view && view.width > 0 && view.height > 0) {
      const box = contentBox(view)
      originX = box.left - parentRect.left
      originY = box.top - parentRect.top
      drawW = box.width
      drawH = box.height
    }
    const renderStroke = (s: Stroke): void => {
      if (s.points.length === 0) return
      ctx.globalCompositeOperation = s.erase ? 'destination-out' : 'source-over'
      ctx.strokeStyle = s.color
      const lineWidth = Math.max(1, s.width * drawW)
      ctx.lineWidth = lineWidth
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      if (s.points.length === 1) {
        // 触控笔/手指轻点也留下一个圆点
        const [x, y] = s.points[0]
        ctx.beginPath()
        ctx.arc(originX + x * drawW, originY + y * drawH, lineWidth / 2, 0, Math.PI * 2)
        ctx.fillStyle = s.color
        ctx.fill()
        return
      }
      ctx.beginPath()
      s.points.forEach(([x, y], i) => {
        if (i === 0) ctx.moveTo(originX + x * drawW, originY + y * drawH)
        else ctx.lineTo(originX + x * drawW, originY + y * drawH)
      })
      ctx.stroke()
    }
    strokes.forEach(renderStroke)
    if (drawingRef.current) renderStroke(drawingRef.current)
    ctx.globalCompositeOperation = 'source-over'
  }

  useEffect(() => {
    redraw()
    const onResize = (): void => redraw()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [strokes, tool, playing, playerStats?.width, playerStats?.height])

  // ---------------- 放大镜 ----------------
  useEffect(() => {
    if (tool !== 'magnifier') {
      magPointRef.current = null
      return
    }
    const timer = window.setInterval(() => {
      const mag = magRef.current
      const view = viewRef.current
      const point = magPointRef.current
      if (!mag || !view || !point) return
      const size = 180
      if (mag.width !== size) {
        mag.width = size
        mag.height = size
      }
      const ctx = mag.getContext('2d')
      if (!ctx || view.width === 0) return
      const box = contentBox(view)
      const zoom = 2.2
      const vx = (point.x / Math.max(1, box.width)) * view.width
      const vy = (point.y / Math.max(1, box.height)) * view.height
      const sw = view.width / zoom
      const sh = view.height / zoom
      ctx.clearRect(0, 0, size, size)
      ctx.save()
      ctx.beginPath()
      ctx.arc(size / 2, size / 2, size / 2 - 3, 0, Math.PI * 2)
      ctx.clip()
      ctx.drawImage(view, vx - sw / 2, vy - sh / 2, sw, sh, 0, 0, size, size)
      ctx.restore()
    }, 40)
    return () => window.clearInterval(timer)
  }, [tool])

  const norm = (e: ReactPointerEvent<HTMLCanvasElement> | ReactWheelEvent<HTMLCanvasElement>): { x: number; y: number } => {
    const box = contentBox(e.currentTarget)
    return {
      x: Math.min(1, Math.max(0, (e.clientX - box.left) / Math.max(1, box.width))),
      y: Math.min(1, Math.max(0, (e.clientY - box.top) / Math.max(1, box.height)))
    }
  }

  /** 把指针事件（含触控/手写笔的高频合并事件）按实际画面区域归一化后追加到当前笔画 */
  const appendStrokePoints = (e: ReactPointerEvent<HTMLCanvasElement>, stroke: Stroke): void => {
    const box = contentBox(e.currentTarget)
    const native = e.nativeEvent
    const coalesced = typeof native.getCoalescedEvents === 'function' ? native.getCoalescedEvents() : []
    const samples = coalesced.length > 0 ? coalesced : [native]
    for (const sample of samples) {
      const x = Math.min(1, Math.max(0, (sample.clientX - box.left) / Math.max(1, box.width)))
      const y = Math.min(1, Math.max(0, (sample.clientY - box.top) / Math.max(1, box.height)))
      const last = stroke.points[stroke.points.length - 1]
      if (last && Math.abs(last[0] - x) < 1e-5 && Math.abs(last[1] - y) < 1e-5) continue
      stroke.points.push([x, y])
    }
  }

  const commitStroke = (): void => {
    const stroke = drawingRef.current
    drawingRef.current = null
    if (!stroke || stroke.points.length === 0) return
    setStrokes((s) => [...s, stroke])
    api.annotateEvent({
      kind: 'stroke',
      points: stroke.points,
      color: stroke.color,
      width: stroke.width,
      erase: Boolean(stroke.erase)
    })
  }

  const releasePointer = (canvas: HTMLCanvasElement, pointerId: number): void => {
    try {
      if (canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId)
    } catch {
      /* ignore */
    }
  }

  const addRipple = (x: number, y: number): void => {
    const id = Date.now() + Math.random()
    setRipples((r) => [...r.slice(-6), { id, x, y }])
    window.setTimeout(() => setRipples((r) => r.filter((p) => p.id !== id)), 600)
  }

  const toggleFreeze = (): void => {
    const next = !frozen
    setFrozen(next)
    // 冻结只暂停 GPU 渲染，UDP 接收与解码继续，解冻后显示最新画面
    playerRef.current?.setPaused(next)
  }

  const toggleFull = (): void => {
    const next = !full
    setFull(next)
    api.setFullScreen(next)
  }

  const activeColor = COLORS[colorIdx]

  return (
    <div className={`proj${uiVisible ? '' : ' hide-ui'}${tool === 'cursor' ? '' : ' tool-active'}`}>
      <canvas
        ref={viewRef}
        className="proj-view"
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={(e) => {
          // 触控场景只跟踪第一根按下的手指/触控笔；第二根手指不参与绘制，
          // 避免多指时笔迹来回跳、或被第二根手指提前抬起而截断笔画。
          if (activePointerRef.current !== null) return
          if (e.pointerType === 'mouse' && e.button !== 0) return
          activePointerRef.current = e.pointerId
          try {
            e.currentTarget.setPointerCapture(e.pointerId)
          } catch {
            /* ignore */
          }
          const p = norm(e)
          if (tool === 'pen' || tool === 'eraser') {
            drawingRef.current = {
              points: [[p.x, p.y]],
              color: activeColor,
              width: tool === 'eraser' ? 0.05 : 0.006,
              erase: tool === 'eraser'
            }
            redraw()
            return
          }
          if (tool === 'spotlight') {
            setSpot({ x: e.clientX, y: e.clientY })
            return
          }
          if (tool === 'magnifier') {
            const box = contentBox(e.currentTarget)
            magPointRef.current = { x: e.clientX - box.left, y: e.clientY - box.top }
            return
          }
          addRipple(e.clientX, e.clientY)
          if (!castId) return
          inputRef.current = { x: p.x, y: p.y, lastX: p.x, lastY: p.y, t: Date.now(), moved: false }
        }}
        onPointerMove={(e) => {
          if (e.pointerId !== activePointerRef.current) return
          if (drawingRef.current) {
            appendStrokePoints(e, drawingRef.current)
            redraw()
            return
          }
          if (tool === 'spotlight') {
            setSpot({ x: e.clientX, y: e.clientY })
            return
          }
          if (tool === 'magnifier') {
            const box = contentBox(e.currentTarget)
            magPointRef.current = { x: e.clientX - box.left, y: e.clientY - box.top }
            return
          }
          const s = inputRef.current
          if (!s) return
          const p = norm(e)
          s.lastX = p.x
          s.lastY = p.y
          if (Math.hypot(p.x - s.x, p.y - s.y) > 0.02) s.moved = true
        }}
        onPointerUp={(e) => {
          if (e.pointerId !== activePointerRef.current) return
          activePointerRef.current = null
          releasePointer(e.currentTarget, e.pointerId)
          if (drawingRef.current) {
            // 触控轻点也保存为圆点笔画
            commitStroke()
            return
          }
          if (tool === 'spotlight') {
            setSpot(null)
            return
          }
          const s = inputRef.current
          inputRef.current = null
          if (!s || !castId) return
          const p = norm(e)
          const ms = Date.now() - s.t
          if (s.moved) {
            api.castInput({
              castId,
              kind: 'swipe',
              x1: s.x,
              y1: s.y,
              x2: p.x,
              y2: p.y,
              duration: Math.max(80, Math.min(1200, ms))
            })
          } else {
            api.castInput({ castId, kind: 'tap', x: s.x, y: s.y })
          }
        }}
        onPointerCancel={(e) => {
          if (e.pointerId !== activePointerRef.current) return
          activePointerRef.current = null
          drawingRef.current = null
          inputRef.current = null
          magPointRef.current = null
          setSpot(null)
        }}
        onLostPointerCapture={(e) => {
          if (e.pointerId !== activePointerRef.current) return
          activePointerRef.current = null
          drawingRef.current = null
          inputRef.current = null
          setSpot(null)
        }}
        onWheel={(e) => {
          if (!castId || tool !== 'cursor') return
          const p = norm(e)
          api.castInput({
            castId,
            kind: 'scroll',
            x: p.x,
            y: p.y,
            dy: e.deltaY > 0 ? 0.12 : -0.12
          })
        }}
      />

      <canvas
        ref={annoRef}
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          pointerEvents: 'none'
        }}
      />

      {tool === 'spotlight' && spot && (
        <div
          style={{
            position: 'fixed',
            left: spot.x,
            top: spot.y,
            width: 8,
            height: 8,
            borderRadius: '50%',
            transform: 'translate(-50%, -50%)',
            boxShadow: '0 0 0 9999px rgba(0,0,0,0.62)',
            border: '2px solid rgba(255,255,255,0.7)',
            pointerEvents: 'none',
            zIndex: 5
          }}
        />
      )}

      {tool === 'magnifier' && (
        <canvas
          ref={magRef}
          style={{
            position: 'absolute',
            right: 24,
            bottom: 84,
            width: 180,
            height: 180,
            borderRadius: '50%',
            border: '2px solid rgba(255,255,255,0.75)',
            background: '#000',
            zIndex: 6,
            pointerEvents: 'none'
          }}
        />
      )}

      {ripples.map((r) => (
        <span
          key={r.id}
          className="proj-ripple"
          style={{ left: r.x, top: r.y, position: 'fixed', zIndex: 7, pointerEvents: 'none' }}
        />
      ))}

      {frozen && (
        <div
          style={{
            position: 'absolute',
            top: 52,
            left: '50%',
            transform: 'translateX(-50%)',
            background: 'rgba(0,0,0,0.6)',
            color: '#fff',
            padding: '3px 10px',
            borderRadius: 999,
            fontSize: 12,
            zIndex: 6
          }}
        >
          画面已冻结（解码仍在继续）
        </div>
      )}

      {!playing && !error && (
        <div className="proj-waiting">
          <div className="pulse">
            <CastIcon size={26} />
          </div>
          <div className="wait-title">等待手机画面…</div>
          <div className="wait-sub">低延迟 UDP 内核已就绪，等待手机授权并发送关键帧</div>
        </div>
      )}

      {error && (
        <div className="proj-waiting">
          <div className="wait-title">{error}</div>
          <div className="wait-sub">可在手机端重新发起投屏，或点击下方停止。</div>
        </div>
      )}

      <div className="proj-top">
        <span className="live-dot" />
        <span className="proj-title">手机画面</span>
        {playerStats && playerStats.width > 0 && (
          <span className="proj-stats">
            {playerStats.width}×{playerStats.height} · {playerStats.fps}fps
            {net && net.recvKbps > 0 ? ` · ${(net.recvKbps / 1000).toFixed(1)} Mbps` : ''}
            {net ? ` · 缓冲 ${net.bufferMs}ms` : ''}
            {net && net.jitterMs > 0.2 ? ` · 抖动 ${net.jitterMs.toFixed(1)}ms` : ''}
            {playerStats.decodeMs > 0 ? ` · 解码 ${playerStats.decodeMs.toFixed(1)}ms` : ''}
            {net && net.lossPermille > 0 ? ` · 丢包 ${(net.lossPermille / 10).toFixed(1)}%` : ''}
          </span>
        )}
      </div>

      <div className={`proj-side${sideOpen ? ' open' : ''}`} style={{ zIndex: 9 }}>
        {sideOpen && (
          <div
            id="proj-tool-panel"
            className="proj-side-panel"
            role="toolbar"
            aria-orientation="vertical"
            aria-label="标注与批注工具"
          >
            <div className="proj-side-head">
              <span className="proj-side-title">标注工具</span>
              <button
                className="proj-side-close"
                onClick={() => setSide(false)}
                title="收起侧边栏"
                aria-label="收起侧边栏"
              >
                <CloseIcon size={14} />
              </button>
            </div>
            <div className="proj-tool-grid">
              {TOOL_OPTIONS.map((t) => (
                <button
                  key={t.value}
                  className={`proj-tool-btn${tool === t.value ? ' active' : ''}`}
                  title={t.hint}
                  aria-pressed={tool === t.value}
                  onClick={() => {
                    setTool(t.value)
                    if (t.value !== 'spotlight') setSpot(null)
                  }}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <div className="proj-side-sep" />
            <div className="proj-action-grid">
              <button
                className="proj-side-btn"
                title="切换画笔颜色"
                onClick={() => setColorIdx((i) => (i + 1) % COLORS.length)}
              >
                <span className="proj-color-dot" style={{ background: activeColor }} />
                颜色
              </button>
              <button
                className="proj-side-btn"
                title="清除全部批注"
                onClick={() => {
                  setStrokes([])
                  api.annotateEvent({ kind: 'clear' })
                }}
              >
                清屏
              </button>
              <button
                className={`proj-side-btn${frozen ? ' active' : ''}`}
                aria-pressed={frozen}
                title={frozen ? '恢复实时画面' : '冻结当前画面'}
                onClick={toggleFreeze}
              >
                {frozen ? '解冻' : '冻结'}
              </button>
              <button
                className="proj-side-btn"
                title="保存带批注的截图"
                onClick={() => void api.saveAnnotatedCast()}
              >
                截图
              </button>
            </div>
          </div>
        )}
        <button
          className={`proj-side-toggle${sideOpen ? ' open' : ''}`}
          onClick={() => setSide(!sideOpen)}
          title={`${sideOpen ? '收起' : '展开'}标注侧边栏（当前：${TOOL_OPTIONS.find((t) => t.value === tool)?.label ?? '指针'}）`}
          aria-label={sideOpen ? '收起标注侧边栏' : '展开标注侧边栏'}
          aria-expanded={sideOpen}
          aria-controls="proj-tool-panel"
        >
          <SlidersIcon size={19} />
          <span>{sideOpen ? '收起' : '工具'}</span>
        </button>
      </div>

      <div className="proj-controls">
        <button className="proj-btn" onClick={toggleFull} title={full ? '退出全屏' : '全屏'}>
          <ExpandIcon size={17} />
          {full ? '退出全屏' : '全屏'}
        </button>
        <button className="proj-btn stop" onClick={() => void api.stopCast()} title="停止投屏">
          <StopIcon size={14} />
          停止投屏
        </button>
      </div>
    </div>
  )
}

const container = document.getElementById('root')
if (container) {
  createRoot(container).render(<Projection />)
}

/**
 * 自备 TURN 中继配置（可选中继）。
 *
 * 产品约束：
 * - 本项目不提供、也不部署任何官方 TURN 服务器；
 * - 只有用户自己填写了完整的 TURN 地址、账号、凭证才启用中继；
 * - 三项全部留空（默认）时不启用中继，只进行直连/打洞；
 * - 三项只填写一部分属于无效配置，连接前必须拒绝并提示。
 */

/** 打洞失败时展示给用户的固定文案 */
export const TURN_FALLBACK_HINT =
  '无内置官方中继，可选：异地组网 / 自建 TURN / IPv6 直连'

export const TURN_INCOMPLETE_MESSAGE =
  'TURN 地址、账号、凭证需同时填写，或全部留空以禁用中继。'
export const TURN_INVALID_URL_MESSAGE =
  'TURN 地址需以 turn: 或 turns: 开头，例如 turn:turn.example.com:3478。'
export const TURN_INVALID_PORT_MESSAGE = 'TURN 地址端口需在 1-65535 之间。'
export const TURN_TOO_LONG_MESSAGE = 'TURN 地址、账号或凭证过长。'

export interface TurnConfigInput {
  turnUrl?: string | null
  turnUsername?: string | null
  turnCredential?: string | null
}

/** 与浏览器 RTCIceServer 结构兼容，便于主进程校验后直接下发给渲染进程 */
export interface TurnIceServer {
  urls: string[]
  username?: string
  credential?: string
}

export type TurnValidation =
  | { status: 'disabled'; iceServers: TurnIceServer[] }
  | { status: 'enabled'; iceServers: TurnIceServer[] }
  | { status: 'invalid'; message: string; iceServers: TurnIceServer[] }

const TURN_URL_RE =
  /^turns?:(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(?::(\d+))?(?:\?[A-Za-z0-9_=&%.-]+)?$/i

const MAX_FIELD_LENGTH = 512

/**
 * 校验 TURN 配置并生成 ICE servers。
 *
 * 返回：
 * - disabled：三项全空，调用方必须跳过中继分支（iceServers 为空）；
 * - enabled：配置有效，iceServers 仅包含用户自备的 TURN；
 * - invalid：配置不完整或地址非法，连接前应拒绝并展示 message。
 */
export function validateTurnConfig(input: TurnConfigInput): TurnValidation {
  const url = (input.turnUrl ?? '').trim()
  const username = (input.turnUsername ?? '').trim()
  const credential = (input.turnCredential ?? '').trim()

  if (!url && !username && !credential) {
    // 默认空 = 不启用中继
    return { status: 'disabled', iceServers: [] }
  }
  if (!url || !username || !credential) {
    return { status: 'invalid', message: TURN_INCOMPLETE_MESSAGE, iceServers: [] }
  }
  if (url.length > MAX_FIELD_LENGTH || username.length > MAX_FIELD_LENGTH || credential.length > MAX_FIELD_LENGTH) {
    return { status: 'invalid', message: TURN_TOO_LONG_MESSAGE, iceServers: [] }
  }

  const match = TURN_URL_RE.exec(url)
  if (!match) {
    return { status: 'invalid', message: TURN_INVALID_URL_MESSAGE, iceServers: [] }
  }
  const port = match[1]
  if (port !== undefined) {
    const n = Number(port)
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      return { status: 'invalid', message: TURN_INVALID_PORT_MESSAGE, iceServers: [] }
    }
  }

  // 归一化 scheme 为小写；其余部分保持用户输入
  const colon = url.indexOf(':')
  const normalizedUrl = url.slice(0, colon).toLowerCase() + url.slice(colon)
  return {
    status: 'enabled',
    iceServers: [{ urls: [normalizedUrl], username, credential }]
  }
}

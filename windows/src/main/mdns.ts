import dgram from 'node:dgram'
import { Bonjour, type Service } from 'bonjour-service'
import { PORTS } from '@shared/types'

export class MdnsPublisher {
  private bonjour: Bonjour | null = null
  private service: Service | null = null
  private published = false
  private beacon: dgram.Socket | null = null
  private beaconTimer: NodeJS.Timeout | null = null

  start(name: string): void {
    try {
      this.bonjour = new Bonjour()
      this.service = this.bonjour.publish({
        name: name || '枫连电脑',
        type: 'fengli',
        protocol: 'tcp',
        port: PORTS.control,
        txt: {
          v: '1',
          name: name || '枫连电脑',
          caps: 'screen_rx,screen_tx,file,ci'
        }
      })
      this.service.on('error', () => {
        this.published = false
      })
      this.published = true
    } catch {
      this.published = false
    }
    this.startBeacon(name)
  }

  /** UDP 广播兜底发现：手机无需依赖 mDNS 解析即可拿到可达的电脑地址 */
  private startBeacon(name: string): void {
    try {
      const sock = dgram.createSocket('udp4')
      sock.on('error', () => undefined)
      sock.on('message', (msg, rinfo) => {
        try {
          const obj = JSON.parse(msg.toString()) as { t?: string }
          if (obj?.t !== 'pair.probe') return
          const payload = Buffer.from(
            JSON.stringify({ t: 'fengli-beacon', v: 1, name: name || '枫连电脑', port: PORTS.control })
          )
          sock.send(payload, 0, payload.length, rinfo.port, rinfo.address)
        } catch {
          /* ignore */
        }
      })
      sock.bind(PORTS.beacon, () => {
        try {
          sock.setBroadcast(true)
        } catch {
          /* ignore */
        }
        this.sendBeacon(sock, name)
      })
      this.beacon = sock
      if (this.beaconTimer) clearInterval(this.beaconTimer)
      this.beaconTimer = setInterval(() => this.sendBeacon(sock, name), 3000)
      this.beaconTimer.unref()
    } catch {
      /* ignore */
    }
  }

  private sendBeacon(sock: dgram.Socket, name: string): void {
    try {
      const payload = Buffer.from(
        JSON.stringify({ t: 'fengli-beacon', v: 1, name: name || '枫连电脑', port: PORTS.control })
      )
      sock.send(payload, 0, payload.length, PORTS.beacon, '255.255.255.255')
    } catch {
      /* ignore */
    }
  }

  rename(name: string): void {
    if (!this.bonjour || !this.service) return
    try {
      this.bonjour.unpublishAll(() => {
        this.service = this.bonjour!.publish({
          name: name || '枫连电脑',
          type: 'fengli',
          protocol: 'tcp',
          port: PORTS.control,
          txt: { v: '1', name: name || '枫连电脑', caps: 'screen_rx,screen_tx,file,ci' }
        })
      })
    } catch {
      /* 忽略广播改名失败 */
    }
    this.startBeacon(name)
  }

  isRunning(): boolean {
    return this.published
  }

  stop(): void {
    if (this.beaconTimer) clearInterval(this.beaconTimer)
    this.beaconTimer = null
    try {
      this.beacon?.close()
    } catch {
      /* ignore */
    }
    this.beacon = null
    try {
      this.bonjour?.destroy()
    } catch {
      /* ignore */
    }
    this.bonjour = null
    this.service = null
    this.published = false
  }
}

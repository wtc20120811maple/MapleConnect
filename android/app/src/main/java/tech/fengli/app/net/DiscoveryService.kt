package tech.fengli.app.net

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress

data class DiscoveredPc(
    val serviceName: String,
    val name: String,
    val host: String,
    val port: Int,
    val seenAt: Long = 0
)

class DiscoveryService(context: Context) {
    private val nsd = context.getSystemService(Context.NSD_SERVICE) as NsdManager
    private var discovery: NsdManager.DiscoveryListener? = null
    private val found = LinkedHashMap<String, DiscoveredPc>()
    private var udp: DatagramSocket? = null
    private var udpThread: Thread? = null
    var onResults: ((List<DiscoveredPc>) -> Unit)? = null

    @Volatile
    private var running = false

    fun start() {
        stop()
        found.clear()
        running = true
        startMdns()
        startUdpBeacon()
    }

    private fun startMdns() {
        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(serviceType: String) {}

            override fun onServiceFound(info: NsdServiceInfo) {
                if (info.serviceType.contains("_fengli._tcp")) resolve(info)
            }

            override fun onServiceLost(info: NsdServiceInfo) {
                synchronized(found) {
                    found.remove("mdns:${info.serviceName}")
                    emit()
                }
            }

            override fun onDiscoveryStopped(serviceType: String) {}

            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                running = false
            }

            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
        }
        discovery = listener
        // 规范服务类型以 "." 结尾；个别机型不接受时回退为无尾点形式
        val started = try {
            nsd.discoverServices("_fengli._tcp.", NsdManager.PROTOCOL_DNS_SD, listener)
            true
        } catch (_: Exception) {
            false
        }
        if (!started) {
            try {
                nsd.discoverServices("_fengli._tcp", NsdManager.PROTOCOL_DNS_SD, listener)
            } catch (_: Exception) {
                running = false
            }
        }
    }

    /** 监听 Windows 端每 3 秒一次的 UDP 广播，用报文源地址作为可直达的电脑地址 */
    private fun startUdpBeacon() {
        try {
            val sock = DatagramSocket(null).apply {
                reuseAddress = true
                bind(InetSocketAddress(Proto.BEACON_PORT))
                soTimeout = 4000
                try {
                    broadcast = true
                } catch (_: Exception) {
                }
            }
            udp = sock
            udpThread = Thread {
                val buffer = ByteArray(2048)
                while (running) {
                    try {
                        val packet = DatagramPacket(buffer, buffer.size)
                        sock.receive(packet)
                        val text = String(packet.data, 0, packet.length, Charsets.UTF_8)
                        val obj = try {
                            JSONObject(text)
                        } catch (_: Exception) {
                            continue
                        }
                        if (obj.optString("t") != "fengli-beacon") continue
                        val host = packet.address?.hostAddress ?: continue
                        val port = obj.optInt("port", Proto.CONTROL_PORT)
                        val name = obj.optString("name", "电脑")
                        val key = "udp:$host:$port"
                        synchronized(found) {
                            found[key] = DiscoveredPc(key, name, host, port, System.currentTimeMillis())
                            emit()
                        }
                    } catch (_: Exception) {
                        if (!running) break
                        synchronized(found) { emit() } // 超时：清理已过期的广播条目
                    }
                }
            }.also { it.isDaemon = true; it.start() }
        } catch (_: Exception) {
        }
    }

    /** 主动广播探测：电脑收到后立即单播回应自己的地址（供"仅输入配对码"场景） */
    fun probe() {
        val sock = udp ?: return
        try {
            val payload = "{\"t\":\"pair.probe\",\"v\":1}".toByteArray(Charsets.UTF_8)
            sock.send(
                DatagramPacket(payload, payload.size, InetAddress.getByName("255.255.255.255"), Proto.BEACON_PORT)
            )
        } catch (_: Exception) {
        }
    }

    @Suppress("DEPRECATION")
    private fun resolve(info: NsdServiceInfo) {
        try {
            nsd.resolveService(info, object : NsdManager.ResolveListener {
                override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {}

                override fun onServiceResolved(serviceInfo: NsdServiceInfo) {
                    if (!running) return
                    val address = serviceInfo.host?.hostAddress ?: return
                    // TXT 记录（含设备名）仅在 Android 14+ 可读取
                    val displayName = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                        serviceInfo.attributes?.get("name")?.let { String(it, Charsets.UTF_8) }
                            ?: serviceInfo.serviceName
                    } else {
                        serviceInfo.serviceName
                    }
                    synchronized(found) {
                        found["mdns:${serviceInfo.serviceName}"] =
                            DiscoveredPc(serviceInfo.serviceName, displayName, address, serviceInfo.port)
                        emit()
                    }
                }
            })
        } catch (_: Exception) {
        }
    }

    /** 按 host:port 去重，并淘汰 12 秒未再广播的 UDP 条目 */
    private fun emit() {
        val now = System.currentTimeMillis()
        found.entries.removeAll { (key, pc) ->
            key.startsWith("udp:") && now - pc.seenAt > 12_000
        }
        val seen = HashSet<String>()
        // 同名设备（mDNS + UDP、或同一电脑的多网卡）只保留网段优先的最佳地址
        val byName = LinkedHashMap<String, DiscoveredPc>()
        for (pc in found.values) {
            val key = pc.name.trim().ifBlank { pc.host }
            val prev = byName[key]
            if (prev == null || hostScore(pc.host) > hostScore(prev.host)) {
                byName[key] = pc
            }
        }
        val list = byName.values
            .filter { seen.add("${it.host}:${it.port}") }
            .sortedWith(compareByDescending<DiscoveredPc> { hostScore(it.host) })
        onResults?.invoke(list)
    }

    /** 常见家庭/办公网段优先，虚拟网卡（常见 172.16/12）靠后 */
    private fun hostScore(host: String): Int {
        return when {
            host.startsWith("192.168.") -> 3
            host.startsWith("10.") -> 2
            host.startsWith("172.") -> 1
            else -> 0
        }
    }

    fun stop() {
        running = false
        try {
            udp?.close()
        } catch (_: Exception) {
        }
        udp = null
        udpThread?.interrupt()
        udpThread = null
        val listener = discovery ?: return
        discovery = null
        try {
            nsd.stopServiceDiscovery(listener)
        } catch (_: Exception) {
        }
    }
}

package tech.fengli.app.net

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import org.json.JSONObject
import java.net.Inet4Address
import java.net.InetAddress

/**
 * 本机网络自报信息（协议 §5.3）。
 *
 * 仅用于 hello 的自报字段与质量面板展示；电脑端的绑定判定只信它自己推导的值，
 * 因此这里不做任何安全判断。VPN/虚拟网卡无法区分品牌（Tailscale/ZeroTier 等），
 * 统一显示为「VPN/虚拟网卡（类型未知）」，不猜测。
 */
object NetInfo {

    data class Snapshot(
        val type: String,
        val iface: String?,
        val subnet: String?,
        val virtual: Boolean,
        val addresses: List<String> = emptyList()
    )

    fun snapshot(context: Context): Snapshot {
        return try {
            val cm = context.getSystemService(ConnectivityManager::class.java) ?: return unknown()
            val network = cm.activeNetwork ?: return unknown()
            val caps = cm.getNetworkCapabilities(network) ?: return unknown()
            val link = cm.getLinkProperties(network)
            val type = when {
                caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "vpn"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
                else -> "unknown"
            }
            val addresses = link?.linkAddresses?.map { "${it.address.hostAddress}/${it.prefixLength}" } ?: emptyList()
            val subnet = link?.linkAddresses?.firstOrNull { it.address is Inet4Address }
                ?.let { networkAddress(it.address, it.prefixLength) }
            Snapshot(
                type = type,
                iface = link?.interfaceName,
                subnet = subnet,
                virtual = type == "vpn",
                addresses = addresses
            )
        } catch (_: Throwable) {
            unknown()
        }
    }

    /** hello 中的自报网络字段；失败时返回 null（服务端忽略缺失字段） */
    fun helloNet(context: Context): JSONObject? {
        val snap = snapshot(context)
        if (snap.type == "unknown" && snap.subnet == null) return null
        return JSONObject()
            .put("type", snap.type)
            .put("subnet", snap.subnet ?: "")
    }

    fun label(type: String?): String = when (type) {
        "wifi" -> "Wi-Fi"
        "cellular" -> "蜂窝移动网络"
        "ethernet" -> "以太网"
        "vpn" -> "VPN/虚拟网卡（类型未知）"
        "lan" -> "局域网"
        "tailscale" -> "Tailscale"
        "zerotier" -> "ZeroTier"
        "easytier" -> "EasyTier"
        "wireguard" -> "WireGuard"
        else -> "未知"
    }

    private fun unknown() = Snapshot("unknown", null, null, false)

    private fun networkAddress(address: InetAddress, prefixLength: Int): String? {
        if (address !is Inet4Address) return null
        val bytes = address.address.copyOf()
        val mask = if (prefixLength in 0..32) {
            var m = 0L
            for (i in 0 until prefixLength) m = m or (1L shl (31 - i))
            m
        } else {
            0L
        }
        var raw = 0L
        for (b in bytes) raw = (raw shl 8) or (b.toLong() and 0xff)
        val net = raw and mask
        val octets = IntArray(4) { i -> ((net shr (24 - 8 * i)) and 0xff).toInt() }
        return "${octets[0]}.${octets[1]}.${octets[2]}.${octets[3]}/$prefixLength"
    }
}

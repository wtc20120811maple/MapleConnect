package tech.fengli.app.session

import tech.fengli.app.net.DiscoveredPc

enum class ConnPhase { IDLE, CONNECTING, NEED_CODE, CONNECTED }

data class ConnectionUi(
    val phase: ConnPhase = ConnPhase.IDLE,
    val pcName: String? = null,
    val pcIp: String? = null,
    val trusted: Boolean = false,
    val rttMs: Int? = null,
    val discovered: List<DiscoveredPc> = emptyList(),
    val error: String? = null,
    val lastHost: String? = null,
    val lastPcName: String? = null
)

enum class CastDirection(val wire: String) {
    PHONE_TO_PC("phone_to_pc"),
    PC_TO_PHONE("pc_to_phone");

    companion object {
        fun fromWire(wire: String?): CastDirection? =
            entries.firstOrNull { it.wire == wire }
    }
}

data class CastUi(
    val active: Boolean = false,
    val dir: CastDirection? = null,
    val castId: String? = null,
    val phase: String = "",
    val blackout: String? = null,
    val width: Int = 0,
    val height: Int = 0,
    val fps: Int = 0,
    val kbps: Int = 0,
    val rttMs: Int = 0,
    val needProjection: Boolean = false,
    val encoderName: String = "",
    val hardwareEncoder: Boolean = true,
    val targetKbps: Int = 0,
    val scalePercent: Int = 100,
    val lossPermille: Int = 0,
    val jitterMs: Int = 0,
    val bufferDelayMs: Int = 0
)

enum class TransferStatus { WAITING, ACTIVE, DONE, FAILED, CANCELED }
enum class TransferDirection { IN, OUT }

data class TransferUi(
    val taskId: String,
    val direction: TransferDirection,
    val title: String,
    val fileCount: Int,
    val totalSize: Long,
    val transferred: Long = 0,
    val speed: Long = 0,
    val status: TransferStatus = TransferStatus.WAITING,
    val message: String? = null,
    val createdAt: Long = System.currentTimeMillis()
)

data class OfferFile(
    val idx: Int,
    val name: String,
    val size: Long,
    val mime: String?,
    val relPath: String?
)

data class IncomingOfferUi(
    val taskId: String,
    val deviceName: String,
    val files: List<OfferFile>,
    val totalSize: Long,
    val dangerous: List<String>
)

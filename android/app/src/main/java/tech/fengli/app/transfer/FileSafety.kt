package tech.fengli.app.transfer

object FileSafety {
    private val dangerous = setOf(
        "exe", "msi", "msp", "bat", "cmd", "com", "scr", "pif", "ps1", "psm1", "vbs", "vbe",
        "js", "jse", "wsf", "wsh", "hta", "cpl", "jar", "apk", "appx", "msix", "reg", "dll",
        "sys", "scf", "lnk", "inf", "iso", "img", "vhdx", "dmg", "sh", "command"
    )

    fun extOf(name: String): String {
        val idx = name.lastIndexOf('.')
        return if (idx > 0 && idx < name.length - 1) name.substring(idx + 1).lowercase() else ""
    }

    fun isDangerous(name: String): Boolean = dangerous.contains(extOf(name))
}

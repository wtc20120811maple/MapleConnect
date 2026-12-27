package tech.fengli.app.diag

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.zip.ZipEntry
import java.util.zip.ZipFile
import java.util.zip.ZipOutputStream

class DiagPackageTest {

    @get:Rule
    val folder = TemporaryFolder()

    private fun manifest(): JSONObject = JSONObject()
        .put("platform", "android")
        .put("appVersion", "0.3.0")
        .put("generatedAt", 1_800_000_000_000L)

    private fun entries() = listOf(
        DiagPackage.Entry("README.txt", "readme".toByteArray()),
        DiagPackage.Entry("summary.txt", "summary".toByteArray()),
        DiagPackage.Entry("system.json", "{\"model\":\"test\"}".toByteArray()),
        DiagPackage.Entry("logs/cast-log.txt", "log line\n".toByteArray())
    )

    @Test
    fun buildProducesVerifiableStructure() {
        val target = File(folder.root, "diag.zip")
        DiagPackage.build(target, entries(), manifest())
        assertTrue(target.isFile)
        assertTrue(DiagPackage.verify(target).isEmpty())

        val manifestJson = DiagPackage.readManifest(target)
        assertNotNull(manifestJson)
        assertEquals(1, manifestJson!!.optInt("schemaVersion"))
        assertEquals(4, manifestJson.optInt("fileCount"))
        assertEquals(4, manifestJson.optJSONArray("files")!!.length())

        ZipFile(target).use { zf ->
            assertNotNull(zf.getEntry("fengli-diag/manifest.json"))
            assertNotNull(zf.getEntry("fengli-diag/checksums.sha256"))
            assertNotNull(zf.getEntry("fengli-diag/logs/cast-log.txt"))
        }
        val summary = DiagPackage.readEntry(target, "summary.txt")
        assertEquals("summary", String(summary!!))
    }

    @Test(expected = IllegalArgumentException::class)
    fun duplicatePathsRejected() {
        val target = File(folder.root, "diag-dup.zip")
        DiagPackage.build(
            target,
            listOf(
                DiagPackage.Entry("system.json", "a".toByteArray()),
                DiagPackage.Entry("system.json", "b".toByteArray())
            ),
            manifest()
        )
    }

    @Test(expected = IllegalArgumentException::class)
    fun pathTraversalRejected() {
        val target = File(folder.root, "diag-evil.zip")
        DiagPackage.build(
            target,
            listOf(DiagPackage.Entry("../evil.txt", "x".toByteArray())),
            manifest()
        )
    }

    @Test
    fun verifyDetectsMissingFile() {
        val target = File(folder.root, "diag-missing.zip")
        DiagPackage.build(target, entries(), manifest())
        val broken = File(folder.root, "diag-broken.zip")
        ZipFile(target).use { zin ->
            ZipOutputStream(broken.outputStream()).use { zout ->
                zin.entries().asSequence()
                    .filter { it.name != "fengli-diag/system.json" }
                    .forEach { entry ->
                        zout.putNextEntry(ZipEntry(entry.name))
                        zin.getInputStream(entry).use { it.copyTo(zout) }
                        zout.closeEntry()
                    }
            }
        }
        val errors = DiagPackage.verify(broken)
        assertTrue(errors.any { it.contains("system.json") })
    }

    @Test
    fun verifyDetectsChecksumMismatch() {
        val target = File(folder.root, "diag-tamper.zip")
        DiagPackage.build(target, entries(), manifest())
        val tampered = File(folder.root, "diag-tampered.zip")
        ZipFile(target).use { zin ->
            ZipOutputStream(tampered.outputStream()).use { zout ->
                zin.entries().asSequence().forEach { entry ->
                    zout.putNextEntry(ZipEntry(entry.name))
                    val bytes = zin.getInputStream(entry).readBytes()
                    if (entry.name == "fengli-diag/summary.txt") {
                        zout.write("tampered".toByteArray())
                    } else {
                        zout.write(bytes)
                    }
                    zout.closeEntry()
                }
            }
        }
        assertTrue(DiagPackage.verify(tampered).isNotEmpty())
    }
}

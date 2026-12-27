package tech.fengli.app.data

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import tech.fengli.app.net.Capability
import tech.fengli.app.net.ConnectionAttempt
import tech.fengli.app.net.RESULT_SUCCESS
import java.io.File

class AccessStoreTest {

    @get:Rule
    val folder = TemporaryFolder()

    private fun store(): AccessStore = AccessStore(File(folder.root, "access-records.json"))

    private fun attempt(
        auditId: String,
        startedAt: Long,
        result: String = RESULT_SUCCESS,
        failReason: String? = null
    ) = ConnectionAttempt(
        auditId = auditId,
        pcName = "电脑",
        host = "192.168.1.9",
        startedAt = startedAt,
        finishedAt = startedAt + 500,
        result = result,
        failReason = failReason,
        connectMs = 500,
        perms = setOf(Capability.STATUS_VIEW),
        permRequested = setOf(Capability.STATUS_VIEW)
    )

    @Test
    fun missingFileReturnsEmpty() {
        val result = store().read()
        assertTrue(result.attempts.isEmpty())
        assertFalse(result.recovered)
    }

    @Test
    fun addKeepsNewestFirstAndOverwritesSameAudit() {
        val store = store()
        val now = 1_800_000_000_000L
        store.add(attempt("a1", now - 1000), now)
        store.add(attempt("a2", now), now)
        store.add(attempt("a1", now - 1000), now)

        val loaded = store.load(now)
        assertEquals(2, loaded.size)
        assertEquals("a2", loaded[0].auditId)
        assertEquals("a1", loaded[1].auditId)
    }

    @Test
    fun legacyFileWithoutSchemaVersionIsBackedUp() {
        val file = File(folder.root, "access-records.json")
        val legacy = JSONObject()
            .put(
                "attempts",
                org.json.JSONArray().put(
                    JSONObject()
                        .put("auditId", "old")
                        .put("startedAt", System.currentTimeMillis() - 1000L)
                        .put("result", "bad_code")
                )
            )
        file.writeText(legacy.toString())

        val result = store().read()
        assertEquals(1, result.attempts.size)
        val backup = File(folder.root, "backup/access-records.v1.bak")
        assertTrue("应生成 .bak 备份", backup.isFile)
    }

    @Test
    fun corruptFileIsQuarantinedAndDoesNotThrow() {
        val file = File(folder.root, "access-records.json")
        file.writeText("{not-json")

        val result = store().read()
        assertTrue(result.attempts.isEmpty())
        assertTrue(result.recovered)
        assertFalse(file.exists())
        assertTrue(
            folder.root.listFiles()!!.any { it.name.startsWith("access-records.corrupt-") }
        )
    }

    @Test
    fun pruneDropsExpiredAndCapsCount() {
        val now = 1_800_000_000_000L
        val fresh = (1..5).map { attempt("fresh$it", now - it * 1000L) }
        val expired = attempt("expired", now - AccessStore.MAX_AGE_MS - 1)
        val pruned = AccessStore.prune(fresh + expired, now)
        assertEquals(5, pruned.size)
        assertTrue(pruned.none { it.auditId == "expired" })
        assertEquals("fresh1", pruned.first().auditId)

        val capped = AccessStore.prune((1..1200).map { attempt("x$it", now - it) }, now, maxRecords = 1000)
        assertEquals(1000, capped.size)
    }

    @Test
    fun recordsOverflowIsTrimmedButStaysReadable() {
        val store = store()
        val now = 1_800_000_000_000L
        repeat(30) { i ->
            store.add(
                attempt("a$i", now - i * 10L)
                    .copy(pcName = "电脑名称-$i", perms = setOf(Capability.STATUS_VIEW, Capability.SCREEN_CAST)),
                now
            )
        }
        val loaded = store.load(now)
        assertTrue(loaded.isNotEmpty())
        assertTrue("文件应保持在 200KB 以内", store.sizeBytes() <= AccessStore.MAX_BYTES)
        assertEquals(RESULT_SUCCESS, loaded.first().result)
    }

    @Test
    fun clearEmptiesRecords() {
        val store = store()
        store.add(attempt("a1", 1_800_000_000_000L))
        assertTrue(store.load().isNotEmpty())
        store.clear()
        assertTrue(store.load().isEmpty())
    }

    @Test
    fun trustedJsonLegacyRecordGetsFullPermissions() {
        val legacy = org.json.JSONArray().put(
            JSONObject()
                .put("deviceId", "dev1")
                .put("name", "书房电脑")
                .put("publicKey", "MFkw")
                .put("lastHost", "192.168.1.2")
                .put("lastPort", 47651)
                .put("pairedAt", 1L)
                .put("lastSeenAt", 2L)
        )
        val parsed = TrustedJson.parse(legacy.toString())
        assertEquals(1, parsed.size)
        assertEquals("legacy", parsed[0].grantSource)
        assertTrue(parsed[0].perm.containsAll(tech.fengli.app.net.Capabilities.IMPLEMENTED))

        val roundTrip = TrustedJson.parse(TrustedJson.encode(parsed))
        assertEquals(parsed, roundTrip)
    }
}

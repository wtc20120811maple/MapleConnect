package tech.fengli.app.cast

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AvcUtilsTest {
    private val sps = byteArrayOf(0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1f)
    private val pps = byteArrayOf(0, 0, 0, 1, 0x68, 0xce.toByte(), 0x3c, 0x80.toByte())
    private val idr = byteArrayOf(0, 0, 1, 0x65, 0x88.toByte(), 0x84.toByte(), 0x21)

    @Test
    fun detectsParameterSetsAndIdrSeparately() {
        val keyframe = AvcUtils.concat(sps, pps, idr)
        assertTrue(AvcUtils.containsParameterSets(keyframe))
        assertTrue(AvcUtils.containsIdr(keyframe))
        assertFalse(AvcUtils.containsParameterSets(idr))
        assertTrue(AvcUtils.containsIdr(idr))
        assertFalse(AvcUtils.containsIdr(AvcUtils.concat(sps, pps)))
    }

    @Test
    fun refusesToUseAnIdrWithoutSpsPpsAsSelfContainedKeyframe() {
        assertFalse(AvcUtils.containsParameterSets(idr))
        val completed = AvcUtils.concat(sps, pps, idr)
        assertTrue(AvcUtils.containsParameterSets(completed))
    }

    @Test
    fun normalizesCodecSpecificDataToAnnexB() {
        val raw = byteArrayOf(0x67, 0x42, 0x00, 0x1f)
        assertFalse(AvcUtils.hasAnnexBStartCode(raw))
        assertArrayEquals(byteArrayOf(0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1f), AvcUtils.ensureAnnexB(raw))
        assertTrue(AvcUtils.hasAnnexBStartCode(sps))
        assertArrayEquals(sps, AvcUtils.ensureAnnexB(sps))
    }
}

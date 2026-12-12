package dev.rei.android.feature.drive

import java.io.File
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DriveCacheTest {
    @Test
    fun theReadCacheNeverAcceptsAFileLargerThanItsBudget() {
        val cache = DriveCache(File(System.getProperty("java.io.tmpdir"), "rei-drive-test"))
        assertTrue(cache.fits(1))
        assertTrue(cache.fits(DriveCache.MaxBytes))
        assertFalse(cache.fits(DriveCache.MaxBytes + 1))
        assertFalse(cache.fits(-1))
    }
}

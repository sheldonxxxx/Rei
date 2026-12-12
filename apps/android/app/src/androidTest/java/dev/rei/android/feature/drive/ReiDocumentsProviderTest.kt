package dev.rei.android.feature.drive

import android.content.pm.ProviderInfo
import android.provider.DocumentsContract.Root
import androidx.test.platform.app.InstrumentationRegistry
import dev.rei.android.ReiApplication
import dev.rei.android.data.CredentialStore
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertFalse
import org.junit.Test

class ReiDocumentsProviderTest {
    @Test
    fun signedOutProviderHidesItsRoot() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        CredentialStore(context).clear()
        val container = (context.applicationContext as ReiApplication).container
        container.sessionRepository.disconnect()
        delay(300)

        val provider = ReiDocumentsProvider()
        provider.attachInfo(context, ProviderInfo().apply {
            authority = "dev.rei.android.documents"
            exported = true
            grantUriPermissions = true
            readPermission = "android.permission.MANAGE_DOCUMENTS"
            writePermission = "android.permission.MANAGE_DOCUMENTS"
        })
        val roots = provider.queryRoots(arrayOf(Root.COLUMN_ROOT_ID))
        try {
            assertFalse(roots.moveToFirst())
        } finally {
            roots.close()
        }
    }
}

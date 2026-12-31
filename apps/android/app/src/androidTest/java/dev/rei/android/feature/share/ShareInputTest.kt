package dev.rei.android.feature.share

import android.content.ComponentName
import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Typeface
import android.text.SpannableString
import android.text.style.StyleSpan
import androidx.test.platform.app.InstrumentationRegistry
import dev.rei.android.feature.widgets.WidgetCaptureActivity
import org.junit.Assert.assertEquals
import org.junit.Test

class ShareInputTest {
    @Test
    fun styledTextArrivesAsItsWords() {
        val styled = SpannableString("Bold words").apply { setSpan(StyleSpan(Typeface.BOLD), 0, 4, 0) }
        val input = shareInput(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, styled as CharSequence))

        assertEquals("Bold words", parseShare(input)?.text)
    }

    /** Android ends an activity without history as soon as the person looks something up in another app. */
    @Test
    fun screensThatHoldUnsavedWordsOutliveATripToAnotherApp() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        for (screen in listOf(ShareActivity::class.java, WidgetCaptureActivity::class.java)) {
            val info = context.packageManager.getActivityInfo(ComponentName(context, screen), 0)
            assertEquals(screen.simpleName, 0, info.flags and ActivityInfo.FLAG_NO_HISTORY)
        }
    }
}

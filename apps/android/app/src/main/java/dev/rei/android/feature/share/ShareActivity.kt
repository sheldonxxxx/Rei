package dev.rei.android.feature.share

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.core.content.IntentCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.rei.android.MainActivity
import dev.rei.android.ReiApplication
import dev.rei.android.ui.theme.ReiTheme
import dev.rei.android.ui.theme.ThemePreference

/**
 * The translucent share destination. It stages, queues, confirms and closes; it never uploads in the foreground. Staging
 * goes on when the person leaves the sheet, so the result is told by toast wherever they are.
 */
class ShareActivity : ComponentActivity() {
    private val container get() = (application as ReiApplication).container

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val payload = parseShare(shareInput(intent))
        if (payload == null) {
            finish()
            return
        }
        val shortcut = shortcutTarget(
            intent.getStringExtra(Intent.EXTRA_SHORTCUT_ID) ?: intent.getStringExtra(EXTRA_SHORTCUT_ID),
        )
        val model: ShareViewModel by viewModels { ShareViewModel.factory(payload, shortcut, container) }
        val preference = container.themePreferenceStore.preference
        setContent {
            val state by model.state.collectAsStateWithLifecycle()
            val theme by preference.collectAsStateWithLifecycle(ThemePreference.System)
            LaunchedEffect(state.finished) {
                val finished = state.finished ?: return@LaunchedEffect
                if (finished == ShareResult.OpenChat) {
                    startActivity(
                        Intent(this@ShareActivity, MainActivity::class.java)
                            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
                    )
                }
                finish()
            }
            ReiTheme(theme) {
                ShareScreen(
                    state = state,
                    onTab = model::setTab,
                    onTarget = model::setTarget,
                    onNewParent = model::setNewParent,
                    onTitle = model::setTitle,
                    onBody = model::setBody,
                    onTagEntry = model::setTagEntry,
                    onCommitTag = model::commitTag,
                    onToggleTag = model::toggleTag,
                    onRemoveTag = model::removeTag,
                    onFolder = model::setFolder,
                    onAgent = model::setAgent,
                    onChatSession = model::setChatSession,
                    onPreset = model::setPreset,
                    onStripGps = model::setStripGps,
                    onDismissError = model::dismissError,
                    onClose = { finish() },
                    onSignIn = {
                        startActivity(Intent(this@ShareActivity, MainActivity::class.java))
                        finish()
                    },
                    onSave = model::save,
                )
            }
        }
    }

    companion object {
        const val EXTRA_SHORTCUT_ID = "dev.rei.android.extra.SHORTCUT_ID"
        const val EXTRA_PREFILL_TEXT = "dev.rei.android.extra.PREFILL_TEXT"
    }
}

/** Reads what another app put into [intent]. Text may be styled, which getStringExtra answers with null. */
internal fun shareInput(intent: Intent): ShareInput = ShareInput(
    action = intent.action,
    mimeType = intent.type,
    subject = intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString(),
    text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString() ?: intent.getStringExtra(ShareActivity.EXTRA_PREFILL_TEXT),
    streams = when (intent.action) {
        Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
        Intent.ACTION_SEND_MULTIPLE ->
            IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
        else -> emptyList()
    }.map(Uri::toString),
    shortcutId = intent.getStringExtra(Intent.EXTRA_SHORTCUT_ID) ?: intent.getStringExtra(ShareActivity.EXTRA_SHORTCUT_ID),
)

package dev.rei.android.feature.share

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.runtime.getValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.rei.android.MainActivity
import dev.rei.android.ReiApplication
import dev.rei.android.ui.UiText
import dev.rei.android.ui.theme.ReiTheme
import dev.rei.android.ui.theme.ThemePreference

/** The translucent share destination. It stages, queues, confirms and closes; it never uploads in the foreground. */
class ShareActivity : ComponentActivity() {
    private val container get() = (application as ReiApplication).container

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val payload = parseIntent(intent)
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
                    onSave = {
                        model.save(
                            onSaved = { message ->
                                toast(message)
                                finish()
                            },
                            onError = { message -> toast(message) },
                            onOpenChat = {
                                startActivity(
                                    Intent(this@ShareActivity, MainActivity::class.java)
                                        .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
                                )
                                finish()
                            },
                        )
                    },
                )
            }
        }
    }

    private fun toast(message: UiText) {
        Toast.makeText(this, message.asString(this), Toast.LENGTH_SHORT).show()
    }

    private fun parseIntent(intent: Intent?): SharePayload? {
        intent ?: return null
        val action = intent.action
        val mime = intent.type
        val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)
        val text = intent.getStringExtra(Intent.EXTRA_TEXT) ?: intent.getStringExtra(EXTRA_PREFILL_TEXT)
        val streams = mutableListOf<String>()
        if (action == Intent.ACTION_SEND) {
            streamExtra(intent)?.let { streams += it }
        } else if (action == Intent.ACTION_SEND_MULTIPLE) {
            streamExtras(intent).forEach { streams += it }
        }
        return parseShare(
            ShareInput(
                action = action,
                mimeType = mime,
                subject = subject,
                text = text,
                streams = streams,
                shortcutId = intent.getStringExtra(Intent.EXTRA_SHORTCUT_ID) ?: intent.getStringExtra(EXTRA_SHORTCUT_ID),
            ),
        )
    }

    private fun streamExtra(intent: Intent): String? {
        val parcelable = if (android.os.Build.VERSION.SDK_INT >= 33) {
            intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
        }
        return parcelable?.toString()
    }

    private fun streamExtras(intent: Intent): List<String> {
        val parcelables = if (android.os.Build.VERSION.SDK_INT >= 33) {
            intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)
        }
        return parcelables.orEmpty().map { it.toString() }
    }

    companion object {
        const val EXTRA_SHORTCUT_ID = "dev.rei.android.extra.SHORTCUT_ID"
        const val EXTRA_PREFILL_TEXT = "dev.rei.android.extra.PREFILL_TEXT"
    }
}

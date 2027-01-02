package dev.rei.android.data

import android.content.Context
import android.content.SharedPreferences
import androidx.annotation.StringRes
import androidx.core.content.edit
import dev.rei.android.R
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/** What the ACTION_PROCESS_TEXT entry point does with selected text. */
enum class TextSelectionAction(@StringRes val labelRes: Int, @StringRes val summaryRes: Int) {
    QuickClip(R.string.settings_text_selection_quick, R.string.settings_text_selection_quick_summary),
    ChooseDestination(R.string.settings_text_selection_choose, R.string.settings_text_selection_choose_summary),
    ;

    companion object {
        fun parse(value: String?): TextSelectionAction = entries.firstOrNull { it.name == value } ?: QuickClip
    }
}

/** The default image processing applied before an upload. */
enum class MediaPreset(@StringRes val labelRes: Int, @StringRes val summaryRes: Int) {
    Original(R.string.media_preset_original, R.string.media_preset_original_summary),
    Balanced(R.string.media_preset_balanced, R.string.media_preset_balanced_summary),
    Compact(R.string.media_preset_compact, R.string.media_preset_compact_summary),
    ;

    val longEdge: Int?
        get() = when (this) {
            Original -> null
            Balanced -> 2048
            Compact -> 1280
        }

    val quality: Int
        get() = if (this == Compact) 78 else 85

    companion object {
        fun parse(value: String?): MediaPreset = entries.firstOrNull { it.name == value } ?: Balanced
    }
}

/** Device-wide choices that only affect native entry points: share staging, text selection and uploads. */
data class AppBehavior(
    val wifiOnlyLargeUploads: Boolean = false,
    val textSelectionAction: TextSelectionAction = TextSelectionAction.QuickClip,
    val mediaPreset: MediaPreset = MediaPreset.Balanced,
    val stripGps: Boolean = true,
    val useLocalVoice: Boolean = false,
)

/**
 * Stored per device, not per server: these choices describe how this phone captures and uploads. They survive sign-out,
 * but never contain credentials or account data.
 */
class AppBehaviorStore private constructor(private val preferences: SharedPreferences) {
    private val mutable = MutableStateFlow(
        AppBehavior(
            wifiOnlyLargeUploads = preferences.getBoolean(KeyWifiOnly, false),
            textSelectionAction = TextSelectionAction.parse(preferences.getString(KeyTextSelection, null)),
            mediaPreset = MediaPreset.parse(preferences.getString(KeyMediaPreset, null)),
            stripGps = preferences.getBoolean(KeyStripGps, true),
            useLocalVoice = preferences.getBoolean(KeyUseLocalVoice, false),
        ),
    )
    val state: StateFlow<AppBehavior> = mutable.asStateFlow()

    fun setWifiOnlyLargeUploads(value: Boolean) {
        preferences.edit { putBoolean(KeyWifiOnly, value) }
        mutable.update { it.copy(wifiOnlyLargeUploads = value) }
    }

    fun setTextSelectionAction(value: TextSelectionAction) {
        preferences.edit { putString(KeyTextSelection, value.name) }
        mutable.update { it.copy(textSelectionAction = value) }
    }

    fun setMediaPreset(value: MediaPreset) {
        preferences.edit { putString(KeyMediaPreset, value.name) }
        mutable.update { it.copy(mediaPreset = value) }
    }

    fun setStripGps(value: Boolean) {
        preferences.edit { putBoolean(KeyStripGps, value) }
        mutable.update { it.copy(stripGps = value) }
    }

    fun setUseLocalVoice(value: Boolean) {
        preferences.edit { putBoolean(KeyUseLocalVoice, value) }
        mutable.update { it.copy(useLocalVoice = value) }
    }

    companion object {
        private const val File = "rei_behavior"
        private const val KeyWifiOnly = "wifi_only_large_uploads"
        private const val KeyTextSelection = "text_selection_action"
        private const val KeyMediaPreset = "media_preset"
        private const val KeyStripGps = "strip_gps"
        private const val KeyUseLocalVoice = "use_local_voice"
        @Volatile private var instance: AppBehaviorStore? = null

        fun get(context: Context): AppBehaviorStore = instance ?: synchronized(this) {
            instance ?: AppBehaviorStore(context.applicationContext.getSharedPreferences(File, Context.MODE_PRIVATE)).also { instance = it }
        }
    }
}

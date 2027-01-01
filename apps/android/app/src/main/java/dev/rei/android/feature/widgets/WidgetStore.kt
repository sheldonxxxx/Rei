package dev.rei.android.feature.widgets

import android.content.Context
import android.content.SharedPreferences
import androidx.core.content.edit
import dev.rei.android.data.CredentialStore
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

const val KNOWLEDGE_INBOX_SENTINEL = "__inbox__"

@Serializable
data class QuickAskConfig(val agentId: String? = null)

@Serializable
data class SpaceWidgetConfig(val spaceId: String)

@Serializable
data class KnowledgeWidgetConfig(val pageId: String)

@Serializable
data class AgentsChatsWidgetConfig(
    val mode: AgentsChatsMode = AgentsChatsMode.Both,
    val showPreviews: Boolean = false,
)

@Serializable
data class ActivityWidgetConfig(val showDetails: Boolean = true)

/**
 * Dedicated preferences store for home-screen widget configs and the latest Background Activity snapshot.
 * Kept separate from SQLite so adding widgets never requires a database schema migration.
 */
object WidgetStore {
    private const val PrefsFile = "rei_widgets"
    private const val KeySignedIn = "signed_in"
    private const val KeyActivitySnapshot = "activity_snapshot"
    private const val PrefixQuickAsk = "quick_ask:"
    private const val PrefixSpace = "space:"
    private const val PrefixKnowledge = "knowledge:"
    private const val PrefixAgentsChats = "agents_chats:"
    private const val PrefixActivity = "activity:"

    private val json = Json { ignoreUnknownKeys = true }

    private fun prefs(context: Context): SharedPreferences =
        context.applicationContext.getSharedPreferences(PrefsFile, Context.MODE_PRIVATE)

    fun isSignedIn(context: Context): Boolean {
        val p = prefs(context)
        if (p.contains(KeySignedIn)) return p.getBoolean(KeySignedIn, false)
        val hasToken = runCatching { CredentialStore(context.applicationContext).load()?.token != null }.getOrDefault(false)
        p.edit { putBoolean(KeySignedIn, hasToken) }
        return hasToken
    }

    fun setSignedIn(context: Context, signedIn: Boolean) {
        prefs(context).edit(commit = true) { putBoolean(KeySignedIn, signedIn) }
    }

    // ---- Activity snapshot ----

    fun saveActivitySnapshot(context: Context, snapshot: WidgetActivitySnapshot) {
        val raw = runCatching { json.encodeToString(WidgetActivitySnapshot.serializer(), snapshot) }.getOrNull() ?: return
        prefs(context).edit { putString(KeyActivitySnapshot, raw) }
    }

    fun loadActivitySnapshot(context: Context): WidgetActivitySnapshot? {
        val raw = prefs(context).getString(KeyActivitySnapshot, null) ?: return null
        return runCatching { json.decodeFromString(WidgetActivitySnapshot.serializer(), raw) }.getOrNull()
    }

    // ---- Quick Ask config ----

    fun saveQuickAskConfig(context: Context, appWidgetId: Int, config: QuickAskConfig) {
        prefs(context).edit(commit = true) {
            putString("$PrefixQuickAsk$appWidgetId", json.encodeToString(QuickAskConfig.serializer(), config))
        }
    }

    fun loadQuickAskConfig(context: Context, appWidgetId: Int): QuickAskConfig {
        val raw = prefs(context).getString("$PrefixQuickAsk$appWidgetId", null) ?: return QuickAskConfig()
        return runCatching { json.decodeFromString(QuickAskConfig.serializer(), raw) }.getOrDefault(QuickAskConfig())
    }

    fun removeQuickAskConfig(context: Context, appWidgetId: Int) {
        prefs(context).edit { remove("$PrefixQuickAsk$appWidgetId") }
    }

    // ---- Space widget config ----

    fun saveSpaceConfig(context: Context, appWidgetId: Int, config: SpaceWidgetConfig) {
        prefs(context).edit(commit = true) {
            putString("$PrefixSpace$appWidgetId", json.encodeToString(SpaceWidgetConfig.serializer(), config))
        }
    }

    fun loadSpaceConfig(context: Context, appWidgetId: Int): SpaceWidgetConfig? {
        val raw = prefs(context).getString("$PrefixSpace$appWidgetId", null) ?: return null
        return runCatching { json.decodeFromString(SpaceWidgetConfig.serializer(), raw) }.getOrNull()
    }

    fun removeSpaceConfig(context: Context, appWidgetId: Int) {
        prefs(context).edit { remove("$PrefixSpace$appWidgetId") }
    }

    fun configuredSpaceIds(context: Context): Set<String> {
        val all = prefs(context).all
        return buildSet {
            for ((key, value) in all) {
                if (key.startsWith(PrefixSpace) && value is String) {
                    runCatching { json.decodeFromString(SpaceWidgetConfig.serializer(), value) }
                        .getOrNull()?.spaceId?.takeIf { it.isNotBlank() }?.let(::add)
                }
            }
        }
    }

    // ---- Knowledge widget config ----

    fun saveKnowledgeConfig(context: Context, appWidgetId: Int, config: KnowledgeWidgetConfig) {
        prefs(context).edit(commit = true) {
            putString("$PrefixKnowledge$appWidgetId", json.encodeToString(KnowledgeWidgetConfig.serializer(), config))
        }
    }

    fun loadKnowledgeConfig(context: Context, appWidgetId: Int): KnowledgeWidgetConfig? {
        val raw = prefs(context).getString("$PrefixKnowledge$appWidgetId", null) ?: return null
        return runCatching { json.decodeFromString(KnowledgeWidgetConfig.serializer(), raw) }.getOrNull()
    }

    fun removeKnowledgeConfig(context: Context, appWidgetId: Int) {
        prefs(context).edit { remove("$PrefixKnowledge$appWidgetId") }
    }

    fun configuredKnowledgePageIds(context: Context): Set<String> {
        val all = prefs(context).all
        return buildSet {
            for ((key, value) in all) {
                if (key.startsWith(PrefixKnowledge) && value is String) {
                    runCatching { json.decodeFromString(KnowledgeWidgetConfig.serializer(), value) }
                        .getOrNull()?.pageId?.takeIf { it.isNotBlank() }?.let(::add)
                }
            }
        }
    }

    // ---- Agents & Chats widget config ----

    fun saveAgentsChatsConfig(context: Context, appWidgetId: Int, config: AgentsChatsWidgetConfig) {
        prefs(context).edit(commit = true) {
            putString("$PrefixAgentsChats$appWidgetId", json.encodeToString(AgentsChatsWidgetConfig.serializer(), config))
        }
    }

    fun loadAgentsChatsConfig(context: Context, appWidgetId: Int): AgentsChatsWidgetConfig {
        val raw = prefs(context).getString("$PrefixAgentsChats$appWidgetId", null) ?: return AgentsChatsWidgetConfig()
        return runCatching { json.decodeFromString(AgentsChatsWidgetConfig.serializer(), raw) }.getOrDefault(AgentsChatsWidgetConfig())
    }

    fun removeAgentsChatsConfig(context: Context, appWidgetId: Int) {
        prefs(context).edit { remove("$PrefixAgentsChats$appWidgetId") }
    }

    // ---- Activity widget config ----

    fun removeActivityConfig(context: Context, appWidgetId: Int) {
        prefs(context).edit { remove("$PrefixActivity$appWidgetId") }
    }

    /**
     * Clears cached account data on sign-out, disconnect, or server switch.
     * When [wipeLocal] is true, server-scoped widget targets (spaceId, pageId, agentId) are cleared too.
     */
    fun clearAccountData(context: Context, wipeLocal: Boolean) {
        WidgetAccount.end()
        WidgetUpdater.cancelRefreshes(context)
        WidgetAvatarBitmap.clearCache()
        CanvasWidgetSnapshotter.clearCache(context)
        val p = prefs(context)
        p.edit {
            putBoolean(KeySignedIn, false)
            remove(KeyActivitySnapshot)
            if (wipeLocal) {
                for (key in p.all.keys.toList()) {
                    if (key.startsWith(PrefixSpace) ||
                        key.startsWith(PrefixKnowledge) ||
                        key.startsWith(PrefixQuickAsk)
                    ) {
                        remove(key)
                    }
                }
            }
        }
    }
}

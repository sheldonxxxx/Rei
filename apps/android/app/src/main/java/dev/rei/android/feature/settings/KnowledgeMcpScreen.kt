package dev.rei.android.feature.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.ReiApi
import dev.rei.android.data.api.KnowledgeMcpToken as ApiKnowledgeMcpToken
import dev.rei.android.data.decodeApi
import dev.rei.android.data.objects
import dev.rei.android.data.string
import dev.rei.android.feature.agents.KnowledgeScopePicker
import dev.rei.android.ui.components.ConfirmDialog
import dev.rei.android.ui.components.EmptyState
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.ReiTextField
import dev.rei.android.ui.components.SettingsChevron
import dev.rei.android.ui.components.SettingsGroup
import dev.rei.android.ui.components.SettingsRow
import dev.rei.android.ui.components.SettingsSwitchRow
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.components.copyToClipboard
import dev.rei.android.ui.icons.ReiIcons
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private val tokenPath = listOf("api", "knowledge", "mcp", "tokens")
private val permissions = listOf("read" to R.string.settings_mcp_read, "write" to R.string.settings_mcp_write, "delete" to R.string.settings_mcp_delete)
private data class TokenFolder(val id: String, val label: String, val live: Boolean)
private data class KnowledgeToken(
    val id: String, val name: String, val prefix: String, val enabled: Boolean,
    val allowed: Set<String>, val folders: List<TokenFolder>,
)
private data class KnowledgeTokens(val endpoint: String, val tokens: List<KnowledgeToken>)

private fun JsonObject.knowledgeToken(): KnowledgeToken = decodeApi<ApiKnowledgeMcpToken>().let { token ->
    val granted = mapOf("read" to token.permissions.read, "write" to token.permissions.write, "delete" to token.permissions.delete)
    KnowledgeToken(token.id, token.name, token.tokenPrefix, token.enabled,
        permissions.mapNotNull { (key, _) -> key.takeIf { granted[key] == true } }.toSet(),
        token.allowedPages.map { TokenFolder(it.pageId, it.path ?: it.title ?: it.pageId, it.status == "live") })
}

internal fun knowledgeTokenBody(
    name: String, allowed: Set<String>, folders: Set<String>, enabled: Boolean? = null, includeScope: Boolean = true,
): JsonObject = buildJsonObject {
    put("name", name.trim())
    put("permissions", buildJsonObject { permissions.forEach { (key, _) -> put(key, key in allowed) } })
    if (includeScope) put("allowedPageIds", JsonArray(folders.sorted().map(::JsonPrimitive)))
    enabled?.let { put("enabled", it) }
}

@Composable
internal fun KnowledgeMcpScreen(api: ReiApi, onBack: () -> Unit) {
    val loaded = rememberResource("knowledge.tokens", api) {
        val body = api.request("GET", tokenPath)
        KnowledgeTokens(body.string("endpointPath"), body.objects("tokens").map { it.knowledgeToken() })
    }
    val writes = rememberWrites()
    val context = LocalContext.current
    var draft by rememberSettingsState<TokenDraft?>("knowledge.tokens.draft") { null }
    var revoking by rememberSettingsState<KnowledgeToken?>("knowledge.tokens.revoking") { null }
    // The server shows a new token once. It stays here until you press Done, through a rotation too.
    var secret by rememberSettingsState<String?>("knowledge.tokens.secret") { null }
    val data = loaded.value
    SubScreen(stringResource(R.string.settings_page_knowledge_mcp), onBack, busy = loaded.loading || writes.busy,
        error = loaded.error, onRetry = loaded::reload) {
        FormButton(stringResource(R.string.settings_mcp_new), enabled = !writes.busy && data != null, onClick = {
            writes.error = null
            draft = TokenDraft(null)
        })
        if (data != null) {
            SettingsGroup {
                val endpoint = api.serverUrl.trimEnd('/') + data.endpoint
                SettingsRow(stringResource(R.string.settings_mcp_endpoint), summary = endpoint,
                    trailing = {
                        dev.rei.android.ui.components.ReiIconButton(ReiIcons.Copy, stringResource(R.string.settings_mcp_copy_address),
                            { copyToClipboard(context, endpoint, endpoint) })
                    })
            }
            if (data.tokens.isEmpty()) EmptyState(ReiIcons.Key, stringResource(R.string.settings_mcp_empty))
            else SettingsGroup {
                data.tokens.forEachIndexed { index, token ->
                    val access = permissions.filter { it.first in token.allowed }.map { stringResource(it.second) }
                    val scope = token.folders.filter { it.live }.joinToString(" · ") { it.label }
                    SettingsRow(token.name, summary = listOf(
                        stringResource(if (token.enabled) R.string.settings_tfa_enabled else R.string.settings_plugins_disabled),
                        (access + (scope.ifBlank { stringResource(R.string.settings_mcp_no_folders) })).joinToString(" · "),
                        token.prefix,
                    ).joinToString("\n"), onClick = if (writes.busy) null else ({
                        writes.error = null
                        draft = TokenDraft(token)
                    }), dividerBelow = index != data.tokens.lastIndex, trailing = { SettingsChevron() })
                }
            }
        }
    }
    draft?.let { current ->
        val token = current.token
        KnowledgeTokenEditor(api, current, { draft = it }, writes.busy, writes.error?.asString(),
            onClose = { draft = null },
            onRemove = if (token == null) null else ({
                draft = null
                writes.error = null
                revoking = token
            }),
            onSave = {
                val body = knowledgeTokenBody(current.name, current.access, current.folders, current.enabled.takeIf { token != null },
                    token == null || current.folders != token.folders.map { it.id }.toSet())
                writes.run({
                    draft = null
                    loaded.reload()
                }) {
                    if (token == null) secret = api.request("POST", tokenPath, body, oneShot = true).string("secret")
                    else api.request("PATCH", tokenPath + token.id, body)
                }
            },
        )
    }
    revoking?.let { token ->
        ConfirmDialog(stringResource(R.string.settings_mcp_revoke_title, token.name), stringResource(R.string.settings_mcp_revoke_effect),
            stringResource(R.string.settings_mcp_revoke), destructive = true, busy = writes.busy, error = writes.error?.asString(),
            onDismiss = { revoking = null; writes.error = null },
            onConfirm = { writes.run({ revoking = null; loaded.reload() }) { api.request("DELETE", tokenPath + token.id) } })
    }
    secret?.let {
        SecretRevealDialog(
            stringResource(R.string.settings_mcp_token_created), stringResource(R.string.settings_mcp_secret_help), it,
            stringResource(R.string.settings_mcp_copy_secret), stringResource(R.string.common_done),
            onDone = { secret = null }, onDismiss = { secret = null },
        )
    }
}

/** The open token editor: [token] is null for a new one. */
private data class TokenDraft(
    val token: KnowledgeToken?,
    val name: String = token?.name.orEmpty(),
    val access: Set<String> = token?.allowed.orEmpty(),
    val folders: Set<String> = token?.folders.orEmpty().map { it.id }.toSet(),
    val enabled: Boolean = token?.enabled ?: true,
    val picking: Boolean = false,
)

@Composable
private fun KnowledgeTokenEditor(
    api: ReiApi, draft: TokenDraft, onChange: (TokenDraft) -> Unit, busy: Boolean, error: String?, onClose: () -> Unit,
    onRemove: (() -> Unit)?, onSave: () -> Unit,
) {
    val (token, name, access, folders, enabled, picking) = draft
    ReiSheet(onDismiss = { if (!busy) onClose() }, title = stringResource(if (token == null) R.string.settings_mcp_new else R.string.settings_mcp_edit)) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)) {
            ReiTextField(name, { onChange(draft.copy(name = it)) }, stringResource(R.string.settings_mcp_name), enabled = !busy)
            if (token != null) SettingsSwitchRow(stringResource(R.string.settings_tfa_enabled), enabled, { onChange(draft.copy(enabled = it)) }, enabled = !busy)
            SettingsGroup(title = stringResource(R.string.settings_page_permissions)) {
                permissions.forEach { (permission, label) ->
                    SettingsSwitchRow(stringResource(label), permission in access, { selected ->
                        onChange(draft.copy(access = if (selected) access + permission else access - permission))
                    }, enabled = !busy)
                }
            }
            SettingsGroup(title = stringResource(R.string.settings_mcp_scope)) {
                SettingsRow(stringResource(R.string.agents_choose_folders),
                    summary = if (folders.isEmpty()) stringResource(R.string.settings_mcp_no_folders)
                        else stringResource(R.string.settings_mcp_folder_count, folders.size),
                    onClick = if (busy) null else ({ onChange(draft.copy(picking = true)) }), trailing = { SettingsChevron() })
                token?.folders.orEmpty().filter { !it.live && it.id in folders }.forEach { folder ->
                    SettingsRow(folder.label, summary = stringResource(R.string.settings_mcp_remove_unavailable),
                        onClick = if (busy) null else ({ onChange(draft.copy(folders = folders - folder.id)) }))
                }
            }
            error?.let { StatusBanner(it, kind = StatusKind.Error) }
            FormButton(stringResource(if (token == null) R.string.settings_mcp_create else R.string.common_save),
                enabled = !busy && name.trim().isNotEmpty() && name.trim().codePointCount(0, name.trim().length) <= 80,
                onClick = onSave)
            if (onRemove != null) FormButton(stringResource(R.string.settings_mcp_revoke), primary = false, enabled = !busy, onClick = onRemove)
            FormButton(stringResource(R.string.common_cancel), primary = false, enabled = !busy, onClick = onClose)
        }
    }
    if (picking) KnowledgeScopePicker(api, folders, { onChange(draft.copy(folders = it)) }, { onChange(draft.copy(picking = false)) })
}

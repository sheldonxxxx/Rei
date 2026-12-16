package dev.rei.android.feature.spaces

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.ChatAgent
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceFeed
import dev.rei.android.data.SpaceFeedSourceKind
import dev.rei.android.data.SpaceFeedStatus
import dev.rei.android.data.createSpaceFeed
import dev.rei.android.data.deleteSpaceFeed
import dev.rei.android.data.refreshSpaceFeed
import dev.rei.android.data.spaceFeeds
import dev.rei.android.feature.settings.Connector
import dev.rei.android.feature.settings.ConnectorTool
import dev.rei.android.feature.settings.connectorList
import dev.rei.android.feature.settings.dateTime
import dev.rei.android.feature.settings.toolList
import dev.rei.android.ui.components.ConfirmDialog
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.ReiTextField
import dev.rei.android.ui.components.SettingsSwitchRow
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

private enum class FeedAction { Refresh, Remove }

/**
 * Lists and manages a Space's feeds: refreshes `GET /api/spaces/:id/feeds` (starting from [detail]'s feeds so the list is
 * never empty while loading), shows each feed's source (connector tool vs agent worker), target path, schedule, last
 * sync, status badge and last error, and offers Refresh now (`POST .../refresh`, updating the row and calling
 * [onChanged]) and Remove (`DELETE .../feeds/:feedId` after confirmation). The Add feed panel validates the form with
 * [feedDraftRequest] (target path `/`, JSON-object args, 60s connector / 300s worker interval floors or manual) and
 * creates the feed via `POST /api/spaces/:id/feeds`, refreshing the local list and calling [onChanged]. Errors are
 * shown inline and reported through [onError].
 */
@Composable
fun SpaceFeedsSheet(
    api: ReiApi,
    detail: SpaceDetail,
    agents: List<ChatAgent>,
    onDismiss: () -> Unit,
    onChanged: () -> Unit,
    onError: (String) -> Unit = {},
    onAuthFailure: (ReiApiException) -> Unit = {},
    writeScope: CoroutineScope? = null,
) {
    val space = detail.space
    val context = LocalContext.current
    val localScope = rememberCoroutineScope()
    val scope = writeScope ?: localScope
    var feeds by remember(space.id) { mutableStateOf(detail.feeds) }
    var loading by remember(space.id) { mutableStateOf(true) }
    var loadError by remember(space.id) { mutableStateOf<String?>(null) }
    var loadAttempt by remember(space.id) { mutableIntStateOf(0) }
    var actionError by remember(space.id) { mutableStateOf<String?>(null) }
    var notice by remember(space.id) { mutableStateOf<String?>(null) }
    var busyFeedId by remember(space.id) { mutableStateOf<String?>(null) }
    var busyAction by remember(space.id) { mutableStateOf<FeedAction?>(null) }
    var pendingRemove by remember(space.id) { mutableStateOf<SpaceFeed?>(null) }
    var adding by remember(space.id) { mutableStateOf(false) }
    val refreshedNotice = stringResource(R.string.space_mgmt_feed_refreshed)
    val removedNotice = stringResource(R.string.space_mgmt_feed_removed)
    val addedNotice = stringResource(R.string.space_mgmt_feed_added)

    LaunchedEffect(space.id, loadAttempt) {
        loading = true
        loadError = null
        try {
            feeds = api.spaceFeeds(space.id)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            reportSpaceAuthFailure(failure, onAuthFailure)
            loadError = spaceErrorMessage(context, failure, R.string.space_mgmt_feeds_load_failed)
        } finally {
            loading = false
        }
    }

    fun refreshFeed(feed: SpaceFeed) {
        if (busyFeedId != null) return
        busyFeedId = feed.id
        busyAction = FeedAction.Refresh
        actionError = null
        notice = null
        scope.launch {
            try {
                val updated = api.refreshSpaceFeed(space.id, feed.id)
                feeds = feeds.map { if (it.id == updated.id) updated else it }
                if (updated.status != SpaceFeedStatus.Error) {
                    notice = refreshedNotice
                }
                onChanged()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                reportSpaceAuthFailure(failure, onAuthFailure)
                val message = spaceErrorMessage(context, failure, R.string.space_mgmt_feed_refresh_failed)
                actionError = message
                onError(message)
            } finally {
                busyFeedId = null
                busyAction = null
            }
        }
    }

    fun removeFeed(feed: SpaceFeed) {
        if (busyFeedId != null) return
        busyFeedId = feed.id
        busyAction = FeedAction.Remove
        actionError = null
        notice = null
        scope.launch {
            try {
                api.deleteSpaceFeed(space.id, feed.id)
                feeds = feeds.filterNot { it.id == feed.id }
                notice = removedNotice
                onChanged()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                reportSpaceAuthFailure(failure, onAuthFailure)
                val message = spaceErrorMessage(context, failure, R.string.space_mgmt_feed_remove_failed)
                actionError = message
                onError(message)
            } finally {
                busyFeedId = null
                busyAction = null
            }
        }
    }

    ReiSheet(
        onDismiss = { if (busyFeedId == null) onDismiss() },
        title = stringResource(R.string.space_mgmt_feeds_title),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .heightIn(max = 560.dp)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 4.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (adding) {
                AddFeedForm(
                    api = api,
                    spaceId = space.id,
                    agents = agents,
                    onCreated = { created ->
                        feeds = feeds + created
                        adding = false
                        actionError = null
                        notice = addedNotice
                        onChanged()
                    },
                    onBack = {
                        adding = false
                        actionError = null
                    },
                    onError = { message -> onError(message) },
                    onAuthFailure = onAuthFailure,
                    writeScope = scope,
                )
            } else {
                Text(
                    stringResource(R.string.space_mgmt_feeds_help),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                notice?.let { StatusBanner(it, kind = StatusKind.Info) }
                actionError?.let { StatusBanner(it, kind = StatusKind.Error) }
                if (loading) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                        Text(stringResource(R.string.space_mgmt_feeds_loading), style = MaterialTheme.typography.bodyMedium)
                    }
                }
                loadError?.let { message ->
                    StatusBanner(
                        message,
                        kind = StatusKind.Error,
                        actionLabel = stringResource(R.string.common_try_again),
                        onAction = { loadAttempt++ },
                    )
                }
                if (feeds.isEmpty() && !loading && loadError == null) {
                    Text(
                        stringResource(R.string.space_mgmt_feeds_empty),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                feeds.forEach { feed ->
                    FeedCard(
                        feed = feed,
                        enabled = busyFeedId == null,
                        busyAction = if (busyFeedId == feed.id) busyAction else null,
                        onRefresh = { refreshFeed(feed) },
                        onRemove = { pendingRemove = feed },
                    )
                }
                OutlinedButton(
                    onClick = {
                        adding = true
                        actionError = null
                        notice = null
                    },
                    enabled = busyFeedId == null,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                    shape = ReiShapes.Pill,
                ) {
                    Icon(ReiIcons.Plus, contentDescription = null, modifier = Modifier.size(18.dp))
                    Text(stringResource(R.string.space_mgmt_feed_add), Modifier.padding(start = 8.dp))
                }
                OutlinedButton(
                    onClick = onDismiss,
                    enabled = busyFeedId == null,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                    shape = ReiShapes.Pill,
                ) {
                    Text(stringResource(R.string.common_done))
                }
            }
        }
    }

    pendingRemove?.let { feed ->
        ConfirmDialog(
            title = stringResource(R.string.space_mgmt_feed_remove_title),
            text = stringResource(R.string.space_mgmt_feed_remove_body, feed.targetPath),
            confirmLabel = stringResource(R.string.space_mgmt_feed_remove),
            destructive = true,
            onConfirm = {
                pendingRemove = null
                removeFeed(feed)
            },
            onDismiss = { pendingRemove = null },
        )
    }
}

@Composable
private fun FeedCard(
    feed: SpaceFeed,
    enabled: Boolean,
    busyAction: FeedAction?,
    onRefresh: () -> Unit,
    onRemove: () -> Unit,
) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = ReiShapes.Card,
        color = ReiTheme.colors.card,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = if (feed.sourceKind == SpaceFeedSourceKind.WorkerSession) ReiIcons.Sparkle else ReiIcons.Wrench,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(18.dp),
                )
                Text(
                    text = feed.targetPath,
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.titleSmall.copy(fontFamily = FontFamily.Monospace),
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                FeedStatusBadge(feed.status)
            }
            val source = stringResource(spaceFeedSourceRes(feed.sourceKind))
            val detail = when (feed.sourceKind) {
                SpaceFeedSourceKind.ConnectorTool -> feed.config.tool?.takeIf { it.isNotBlank() }
                SpaceFeedSourceKind.WorkerSession -> feed.config.prompt?.takeIf { it.isNotBlank() }
            }
            Text(
                text = if (detail != null) stringResource(R.string.space_mgmt_feed_schedule, source, detail) else source,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            val schedule = feed.intervalSec?.let { stringResource(R.string.space_mgmt_feed_every_seconds, it) }
                ?: stringResource(R.string.space_mgmt_feed_manual)
            val synced = feed.lastSyncedAt?.let { dateTime(it) }?.let { stringResource(R.string.space_mgmt_feed_synced, it) }
                ?: stringResource(R.string.space_mgmt_feed_never_synced)
            Text(
                text = stringResource(R.string.space_mgmt_feed_schedule, schedule, synced),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            feed.lastError?.takeIf { it.isNotBlank() }?.let { error ->
                StatusBanner(error, kind = StatusKind.Error)
            }
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                OutlinedButton(
                    onClick = onRefresh,
                    enabled = enabled,
                    modifier = Modifier.heightIn(min = 48.dp),
                    shape = ReiShapes.Pill,
                ) {
                    Text(
                        stringResource(
                            if (busyAction == FeedAction.Refresh) R.string.space_mgmt_feed_refreshing else R.string.space_mgmt_feed_refresh,
                        ),
                    )
                }
                TextButton(
                    onClick = onRemove,
                    enabled = enabled,
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text(
                        stringResource(R.string.space_mgmt_feed_remove),
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            }
        }
    }
}

@Composable
private fun FeedStatusBadge(status: SpaceFeedStatus) {
    val colors = MaterialTheme.colorScheme
    val container: androidx.compose.ui.graphics.Color
    val content: androidx.compose.ui.graphics.Color
    when (status) {
        SpaceFeedStatus.Idle -> {
            container = colors.surfaceContainerHigh
            content = colors.onSurfaceVariant
        }
        SpaceFeedStatus.Syncing -> {
            container = colors.secondaryContainer
            content = colors.onSecondaryContainer
        }
        SpaceFeedStatus.Error -> {
            container = colors.errorContainer
            content = colors.onErrorContainer
        }
        SpaceFeedStatus.Paused -> {
            container = colors.tertiaryContainer
            content = colors.onTertiaryContainer
        }
    }
    Surface(shape = ReiShapes.Pill, color = container, contentColor = content) {
        Text(
            stringResource(spaceFeedStatusRes(status)),
            Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
            style = MaterialTheme.typography.labelSmall,
        )
    }
}

@Composable
private fun AddFeedForm(
    api: ReiApi,
    spaceId: String,
    agents: List<ChatAgent>,
    onCreated: (SpaceFeed) -> Unit,
    onBack: () -> Unit,
    onError: (String) -> Unit,
    onAuthFailure: (ReiApiException) -> Unit = {},
    writeScope: CoroutineScope? = null,
) {
    val context = LocalContext.current
    val localScope = rememberCoroutineScope()
    val scope = writeScope ?: localScope
    var draft by remember { mutableStateOf(FeedDraft()) }
    var showErrors by remember { mutableStateOf(false) }
    var submitError by remember { mutableStateOf<String?>(null) }
    var submitting by remember { mutableStateOf(false) }
    var connectors by remember { mutableStateOf<List<Connector>?>(null) }
    var connectorsLoading by remember { mutableStateOf(true) }
    var connectorsError by remember { mutableStateOf<String?>(null) }
    var connectorsAttempt by remember { mutableIntStateOf(0) }
    var tools by remember { mutableStateOf<List<ConnectorTool>?>(null) }
    var toolsLoading by remember { mutableStateOf(false) }
    var toolsError by remember { mutableStateOf<String?>(null) }
    var toolsAttempt by remember { mutableIntStateOf(0) }

    LaunchedEffect(api, connectorsAttempt) {
        connectorsLoading = true
        connectorsError = null
        try {
            val loaded = connectorList(api.request("GET", listOf("api", "connectors")))
            connectors = loaded
            if (loaded.isNotEmpty() && draft.connectorId.isBlank()) {
                draft = draft.copy(connectorId = loaded.first().id)
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            reportSpaceAuthFailure(failure, onAuthFailure)
            connectorsError = spaceErrorMessage(context, failure, R.string.space_mgmt_feed_connectors_failed)
        } finally {
            connectorsLoading = false
        }
    }

    val connectorId = draft.connectorId
    LaunchedEffect(api, connectorId, toolsAttempt) {
        if (connectorId.isBlank()) {
            tools = null
            toolsError = null
            toolsLoading = false
            return@LaunchedEffect
        }
        toolsLoading = true
        toolsError = null
        try {
            val loaded = toolList(api.request("GET", listOf("api", "connectors", connectorId, "tools")))
            tools = loaded
            if (draft.tool.isNotBlank() && loaded.none { it.name == draft.tool }) {
                draft = draft.copy(tool = "")
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            tools = null
            reportSpaceAuthFailure(failure, onAuthFailure)
            toolsError = spaceErrorMessage(context, failure, R.string.space_mgmt_feed_tools_failed)
        } finally {
            toolsLoading = false
        }
    }

    val validation = remember(draft) { feedDraftRequest(draft) }
    val errorMap: Map<FeedField, FeedDraftError> = if (showErrors) {
        (validation as? FeedDraftResult.Invalid)?.errors?.associateBy { it.field }.orEmpty()
    } else {
        emptyMap()
    }
    fun update(next: FeedDraft) {
        draft = next
        submitError = null
    }
    fun submit() {
        if (submitting) return
        showErrors = true
        submitError = null
        val ready = validation as? FeedDraftResult.Ready ?: return
        submitting = true
        scope.launch {
            try {
                val created = api.createSpaceFeed(spaceId, ready.request)
                onCreated(created)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                reportSpaceAuthFailure(failure, onAuthFailure)
                val message = spaceErrorMessage(context, failure, R.string.space_mgmt_feed_create_failed)
                submitError = message
                onError(message)
            } finally {
                submitting = false
            }
        }
    }

    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        TextButton(
            onClick = onBack,
            enabled = !submitting,
            modifier = Modifier.heightIn(min = 48.dp),
        ) {
            Text(stringResource(R.string.space_mgmt_feed_back))
        }
        Text(
            stringResource(R.string.space_mgmt_feeds_help),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Text(
            stringResource(R.string.space_mgmt_feed_source_label),
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            FilterChip(
                selected = draft.sourceKind == SpaceFeedSourceKind.ConnectorTool,
                onClick = { update(draft.withSourceKind(SpaceFeedSourceKind.ConnectorTool)) },
                label = { Text(stringResource(R.string.space_mgmt_feed_source_connector)) },
                enabled = !submitting,
            )
            FilterChip(
                selected = draft.sourceKind == SpaceFeedSourceKind.WorkerSession,
                onClick = { update(draft.withSourceKind(SpaceFeedSourceKind.WorkerSession)) },
                label = { Text(stringResource(R.string.space_mgmt_feed_source_worker)) },
                enabled = !submitting,
            )
        }
        ReiTextField(
            value = draft.targetPath,
            onValueChange = { update(draft.copy(targetPath = it)) },
            label = stringResource(R.string.space_mgmt_feed_target_path),
            supportingText = stringResource(R.string.space_mgmt_feed_target_hint),
            error = feedDraftErrorText(errorMap[FeedField.TargetPath]),
            enabled = !submitting,
            keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Next),
        )
        if (draft.sourceKind == SpaceFeedSourceKind.ConnectorTool) {
            when {
                connectorsLoading -> Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                    Text(stringResource(R.string.space_mgmt_feed_connectors_loading), style = MaterialTheme.typography.bodyMedium)
                }
                connectorsError != null -> StatusBanner(
                    connectorsError.orEmpty(),
                    kind = StatusKind.Error,
                    actionLabel = stringResource(R.string.common_try_again),
                    onAction = { connectorsAttempt++ },
                )
                connectors != null && connectors.orEmpty().isEmpty() -> Text(
                    stringResource(R.string.space_mgmt_feed_connectors_empty),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                else -> {
                    val connectorOptions = connectors.orEmpty()
                    FeedChoiceField(
                        label = stringResource(R.string.space_mgmt_feed_connector),
                        selectedLabel = connectorOptions.firstOrNull { it.id == draft.connectorId }?.name,
                        options = connectorOptions.map { it.id to it.name },
                        onSelect = { id -> update(draft.copy(connectorId = id, tool = "")) },
                        enabled = !submitting,
                        error = feedDraftErrorText(errorMap[FeedField.Connector]),
                    )
                }
            }
            val toolOptions = tools
            when {
                toolsLoading -> Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                    Text(stringResource(R.string.space_mgmt_feed_tools_loading), style = MaterialTheme.typography.bodyMedium)
                }
                toolsError != null -> Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        stringResource(R.string.space_mgmt_feed_tools_failed),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    ReiTextField(
                        value = draft.tool,
                        onValueChange = { update(draft.copy(tool = it)) },
                        label = stringResource(R.string.space_mgmt_feed_tool),
                        supportingText = stringResource(R.string.space_mgmt_feed_tool_hint),
                        error = feedDraftErrorText(errorMap[FeedField.Tool]),
                        enabled = !submitting,
                        keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Next),
                    )
                }
                toolOptions != null && toolOptions.isNotEmpty() -> FeedChoiceField(
                    label = stringResource(R.string.space_mgmt_feed_tool),
                    selectedLabel = toolOptions.firstOrNull { it.name == draft.tool }?.name,
                    options = toolOptions.map { it.name to it.name },
                    onSelect = { name -> update(draft.copy(tool = name)) },
                    enabled = !submitting,
                    error = feedDraftErrorText(errorMap[FeedField.Tool]),
                    supportingText = stringResource(R.string.space_mgmt_feed_tool_readonly_hint),
                )
                else -> ReiTextField(
                    value = draft.tool,
                    onValueChange = { update(draft.copy(tool = it)) },
                    label = stringResource(R.string.space_mgmt_feed_tool),
                    supportingText = stringResource(R.string.space_mgmt_feed_tool_hint),
                    error = feedDraftErrorText(errorMap[FeedField.Tool]),
                    enabled = !submitting,
                    keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Next),
                )
            }
            ReiTextField(
                value = draft.argsJson,
                onValueChange = { update(draft.copy(argsJson = it)) },
                label = stringResource(R.string.space_mgmt_feed_args),
                supportingText = stringResource(R.string.space_mgmt_feed_args_hint),
                error = feedDraftErrorText(errorMap[FeedField.Args]),
                enabled = !submitting,
                singleLine = false,
                minLines = 2,
                maxLines = 5,
                keyboardOptions = KeyboardOptions(autoCorrectEnabled = false),
            )
            ReiTextField(
                value = draft.transformPath,
                onValueChange = { update(draft.copy(transformPath = it)) },
                label = stringResource(R.string.space_mgmt_feed_transform),
                supportingText = stringResource(R.string.space_mgmt_feed_transform_hint),
                enabled = !submitting,
                keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Next),
            )
        } else {
            val pairedLabel = stringResource(R.string.space_mgmt_feed_agent_paired)
            val agentOptions = listOf("" to pairedLabel) + agents.map { it.id to it.name }
            FeedChoiceField(
                label = stringResource(R.string.space_mgmt_feed_agent),
                selectedLabel = if (draft.agentId.isBlank()) pairedLabel else agents.firstOrNull { it.id == draft.agentId }?.name,
                options = agentOptions,
                onSelect = { id -> update(draft.copy(agentId = id)) },
                enabled = !submitting,
            )
            ReiTextField(
                value = draft.prompt,
                onValueChange = { update(draft.copy(prompt = it)) },
                label = stringResource(R.string.space_mgmt_feed_prompt),
                placeholder = stringResource(R.string.space_mgmt_feed_prompt_hint),
                error = feedDraftErrorText(errorMap[FeedField.Prompt]),
                enabled = !submitting,
                singleLine = false,
                minLines = 3,
                maxLines = 6,
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
            )
        }
        SettingsSwitchRow(
            title = stringResource(R.string.space_mgmt_feed_manual_switch),
            checked = draft.manual,
            onCheckedChange = { update(draft.copy(manual = it)) },
            summary = stringResource(R.string.space_mgmt_feed_manual_hint),
            enabled = !submitting,
        )
        if (!draft.manual) {
            val floor = draft.sourceKind.minIntervalSec
            ReiTextField(
                value = draft.intervalText,
                onValueChange = { typed -> update(draft.copy(intervalText = typed.filter { it.isDigit() }.take(6))) },
                label = stringResource(R.string.space_mgmt_feed_interval),
                supportingText = stringResource(R.string.space_mgmt_feed_interval_hint, floor, FeedMaxIntervalSec),
                error = feedDraftErrorText(errorMap[FeedField.Interval]),
                enabled = !submitting,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number, imeAction = ImeAction.Done),
            )
        }
        submitError?.let { StatusBanner(it, kind = StatusKind.Error) }
        Button(
            onClick = { submit() },
            enabled = !submitting,
            modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
            shape = ReiShapes.Pill,
        ) {
            Text(stringResource(if (submitting) R.string.space_mgmt_feed_submitting else R.string.space_mgmt_feed_submit))
        }
    }
}

@Composable
private fun FeedChoiceField(
    label: String,
    selectedLabel: String?,
    options: List<Pair<String, String>>,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    error: String? = null,
    supportingText: String? = null,
) {
    var open by remember { mutableStateOf(false) }
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            label,
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Box(Modifier.fillMaxWidth()) {
            OutlinedButton(
                onClick = { open = true },
                enabled = enabled && options.isNotEmpty(),
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                shape = ReiShapes.Pill,
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
            ) {
                Text(
                    text = selectedLabel ?: stringResource(R.string.space_mgmt_feed_pick_placeholder),
                    modifier = Modifier.weight(1f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    textAlign = TextAlign.Start,
                )
                Icon(ReiIcons.Down, contentDescription = null, modifier = Modifier.size(18.dp))
            }
            DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
                options.forEach { (value, text) ->
                    DropdownMenuItem(
                        text = { Text(text) },
                        onClick = {
                            open = false
                            onSelect(value)
                        },
                    )
                }
            }
        }
        val message = error ?: supportingText
        if (message != null) {
            Text(
                message,
                style = MaterialTheme.typography.bodySmall,
                color = if (error != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun feedDraftErrorText(error: FeedDraftError?): String? {
    if (error == null) return null
    return if (error.args.isEmpty()) {
        stringResource(error.messageRes)
    } else {
        stringResource(error.messageRes, *error.args.toTypedArray())
    }
}

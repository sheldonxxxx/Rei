package dev.rei.android.feature.spaces

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import dev.rei.android.R
import dev.rei.android.data.ChatAgent
import dev.rei.android.data.KnowledgePageData
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.SpaceArchivedException
import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.data.UpdateSpaceRequest
import dev.rei.android.data.knowledgePage
import dev.rei.android.di.AppContainer
import dev.rei.android.feature.drive.DriveCache
import dev.rei.android.shell.ReiTopBar
import dev.rei.android.ui.UiText
import dev.rei.android.ui.asUiText
import dev.rei.android.ui.components.ConfirmDialog
import dev.rei.android.ui.components.LocalNotices
import dev.rei.android.ui.components.LocalWorkspaceOpener
import dev.rei.android.ui.components.ReiIconButton
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.components.chat.SpaceSurfaceView
import dev.rei.android.ui.components.chat.SurfaceHost
import dev.rei.android.ui.components.markdown.openExternalLink
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private enum class SpaceSheet { Details, History, Access, Feeds, Source }

/** The single Space screen used both as a pushed route on phones and as the expanded list-detail detail pane. */
@Composable
fun SpaceDetailScreen(
    container: AppContainer,
    api: ReiApi,
    spaceId: String,
    onClose: () -> Unit,
    onOpenChat: (String) -> Unit,
    onOpenSpace: (String) -> Unit,
    modifier: Modifier = Modifier,
    showBack: Boolean = true,
    viewModelKey: String = spaceId,
    agents: List<ChatAgent> = emptyList(),
) {
    val vm: SpaceDetailViewModel = viewModel(
        key = viewModelKey,
        factory = SpaceDetailViewModel.factory(container, spaceId),
    )
    val state by vm.state.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val resources = LocalResources.current
    val notices = LocalNotices.current
    val opener = LocalWorkspaceOpener.current
    val resolver = context.contentResolver
    var sheet by remember { mutableStateOf<SpaceSheet?>(null) }
    var menu by remember { mutableStateOf(false) }
    var confirmTrash by remember { mutableStateOf(false) }
    var exportBusy by remember { mutableStateOf(false) }
    var exportError by remember { mutableStateOf<String?>(null) }

    fun act(block: suspend () -> Unit) {
        scope.launch {
            try {
                block()
            } catch (failure: CancellationException) {
                throw failure
            } catch (_: Exception) {
                // The view model keeps the error in state so the screen can show and retry it.
            }
        }
    }

    /** Direct Space writes run in the ViewModel scope so rotation or navigation does not cancel them. */
    fun write(block: suspend SpaceDetailViewModel.() -> Unit) {
        vm.launchWrite(block)
    }

    LaunchedEffect(state.trashed) {
        if (state.trashed) onClose()
    }
    LaunchedEffect(state.actionNotice) {
        val notice = state.actionNotice ?: return@LaunchedEffect
        vm.consumeActionNotice()
        notices?.show(notice.message.asString(resources), actionLabel = resources.getString(R.string.space_detail_open_chat)) {
            onOpenChat(notice.sessionId)
        }
    }

    fun writeExport(format: String, uri: android.net.Uri) {
        val formatName = if (format == "html") "html" else "md"
        container.appScope.launch {
            exportBusy = true
            exportError = null
            try {
                val exported = exportSpaceToUri(api, spaceId, formatName, resolver, uri)
                notices?.show(resources.getString(R.string.space_detail_exported, exported.filename))
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                if (failure is ReiApiException && failure.status in setOf(401, 426)) {
                    container.sessionRepository.reportFailure(failure)
                }
                exportError = failure.asUiText(UiText.Resource(R.string.space_detail_export_failed)).asString(resources)
            } finally {
                exportBusy = false
            }
        }
    }

    val mdPicker = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument(spaceExportMimeType("md"))) { uri ->
        if (uri != null) writeExport("md", uri)
    }
    val htmlPicker = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument(spaceExportMimeType("html"))) { uri ->
        if (uri != null) writeExport("html", uri)
    }

    val detail = state.detail
    if (detail == null) {
        Column(modifier.fillMaxSize()) {
            ReiTopBar(
                title = stringResource(R.string.drawer_dest_spaces),
                onBack = if (showBack) onClose else null,
            )
            if (state.loading || !state.loaded) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 3.dp)
                        Text(stringResource(R.string.space_detail_loading), color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            } else {
                Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    StatusBanner(
                        state.error?.asString() ?: stringResource(R.string.spaces_load_failed),
                        kind = StatusKind.Error,
                        actionLabel = stringResource(R.string.common_try_again),
                        onAction = vm::retry,
                    )
                }
            }
        }
        return
    }

    val space = detail.space
    val archived = space.status == SpaceStatus.Archived
    val readOnly = archived || state.offline || state.savedCopyOnly
    val stale = state.staleReason
    val pairedAgentName = agents.firstOrNull { it.id == space.pairedAgentId }?.name
        ?: agents.firstOrNull()?.name
        ?: "Rei"
    val unreadRevisions = remember(detail) {
        if (!space.hasUnreadChanges) emptyList()
        else detail.revisions.filter { it.revision > space.lastViewedRevision }.sortedByDescending { it.revision }
    }
    val outside = space.taint.isNotEmpty() || detail.revisions.any { it.hadOutsideContent }
    val driveCache = remember(container) { DriveCache(container.offlinePaths.driveCache) }
    val host = remember(api, vm, opener, onOpenSpace, readOnly, state.offline, space.id, space.revision, detail.dataModel, detail.components, detail.fallback) {
        SurfaceHost(
            hideHeader = true,
            interactive = !readOnly,
            onMutate = if (!readOnly) ({ op -> vm.mutateForSurface(op) }) else null,
            onAction = if (!readOnly) ({ envelope, model -> vm.dispatchActionForSurface(envelope, model) }) else null,
            loadKnowledgePage = { pageId ->
                if (!state.offline) {
                    runCatching { api.knowledgePage(pageId) }.getOrNull()
                } else {
                    null
                } ?: withContext(Dispatchers.IO) {
                    val store = container.offlineStore
                    val node = store.knowledgeNode(pageId) ?: return@withContext null
                    val body = store.knowledgeBody(pageId) ?: return@withContext null
                    KnowledgePageData(
                        id = node.id,
                        parentId = node.parentId,
                        title = node.title,
                        description = node.description,
                        tags = body.tags,
                        revision = body.baseRevision,
                        locked = node.locked,
                        pinned = node.pinned,
                        trashedAt = null,
                        updatedAt = node.updatedAt,
                        updatedBy = "",
                        body = body.body,
                        ancestors = store.cachedKnowledgeAncestors(pageId),
                        children = store.cachedKnowledgeChildren(pageId),
                        inbox = node.inbox,
                    )
                }
            },
            openFile = { fileId, versionId -> opener?.openFile(fileId, versionId) },
            openPage = { pageId, anchor -> opener?.openPage(pageId, anchor) },
            openSpace = onOpenSpace,
        )
    }
    val darkTheme = MaterialTheme.colorScheme.background.luminance() < 0.5f
    val contextForExternal = context
    var a2uiZoom by remember(space.id) { mutableStateOf(SpaceZoomTransform()) }
    var a2uiViewportSize by remember(space.id) { mutableStateOf(IntSize.Zero) }
    val canvasZoom = remember(space.id) { CanvasZoomController() }
    val scrollState = rememberScrollState()

    Column(modifier.fillMaxSize()) {
        ReiTopBar(
            title = space.title,
            subtitle = stringResource(R.string.space_detail_revision, space.revision),
            scrolled = scrollState.value > 0,
            onBack = if (showBack) onClose else null,
            actions = {
                ReiIconButton(
                    ReiIcons.Pin,
                    stringResource(if (space.pinned) R.string.space_detail_unpin else R.string.space_detail_pin),
                    { write { togglePinned() } },
                    enabled = !state.busy && !state.offline,
                    toggled = space.pinned,
                )
                Box {
                    ReiIconButton(
                        ReiIcons.MoreVertical,
                        stringResource(R.string.space_detail_options),
                        { menu = true },
                        enabled = !state.busy && !state.offline,
                    )
                    SpaceOptionsMenu(
                        expanded = menu,
                        onDismiss = { menu = false },
                        space = space,
                        feedCount = detail.feeds.size,
                        onEditDetails = { menu = false; sheet = SpaceSheet.Details },
                        onAccess = { menu = false; sheet = SpaceSheet.Access },
                        onFeeds = { menu = false; sheet = SpaceSheet.Feeds },
                        onHistory = { menu = false; sheet = SpaceSheet.History },
                        onInspectSource = { menu = false; sheet = SpaceSheet.Source },
                        onExportMarkdown = {
                            menu = false
                            exportError = null
                            mdPicker.launch(spaceExportFilename(space.title, "md"))
                        },
                        onExportHtml = {
                            menu = false
                            exportError = null
                            htmlPicker.launch(spaceExportFilename(space.title, "html"))
                        },
                        onArchive = { menu = false; write { toggleArchive() } },
                        onTrash = { menu = false; confirmTrash = true },
                    )
                }
            },
        )
        if (state.busy || exportBusy) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (exportBusy) {
            Text(
                stringResource(R.string.space_detail_exporting),
                Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        exportError?.let { message ->
            StatusBanner(
                message,
                Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                kind = StatusKind.Error,
            )
        }
        state.error?.let { error ->
            StatusBanner(
                text = error.asString(),
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                kind = StatusKind.Error,
                actionLabel = stringResource(R.string.common_try_again),
                onAction = vm::retry,
            )
        }
        state.actionError?.let { error ->
            StatusBanner(
                text = error.asString(),
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                kind = StatusKind.Error,
            )
        }
        if (state.offline) {
            StatusBanner(
                stringResource(R.string.space_detail_offline_read_only),
                Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                kind = StatusKind.Info,
            )
        } else if (stale != null) {
            StatusBanner(
                stringResource(
                    if (state.savedCopyOnly) R.string.space_detail_saved_copy else R.string.space_detail_not_refreshed,
                    stale.asString(),
                ),
                Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                kind = StatusKind.Error,
                actionLabel = stringResource(R.string.common_try_again),
                onAction = vm::retry,
            )
        } else if (archived) {
            StatusBanner(
                stringResource(R.string.space_detail_archived_banner),
                Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                kind = StatusKind.Attention,
            )
        }
        val spaceBody: @Composable () -> Unit = {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
                Column(
                    Modifier
                        .widthIn(max = 900.dp)
                        .fillMaxWidth()
                        .verticalScroll(scrollState)
                        .padding(start = 16.dp, end = 16.dp, top = 6.dp, bottom = 76.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    SpaceDetailMetaRow(
                        detail = detail,
                        outside = outside,
                        archived = archived,
                        pairedAgentName = pairedAgentName,
                        chatOpening = state.chatOpening,
                        onChat = {
                            act {
                                vm.openPairedChat()?.let(onOpenChat)
                            }
                        },
                        offline = state.offline,
                    )
                    if (space.hasUnreadChanges && !state.offline) {
                        SpaceCatchUpBanner(
                            space = space,
                            unread = unreadRevisions,
                            busy = state.busy,
                            onHistory = { sheet = SpaceSheet.History },
                            onMarkCaughtUp = { write { markCaughtUp() } },
                        )
                    }
                    if (space.viewKind == SpaceViewKind.Canvas && !readOnly && !space.canvasAllowCdn && space.canvasCdnHosts.isNotEmpty()) {
                        CanvasCdnOptInBanner(
                            hosts = space.canvasCdnHosts,
                            onAllow = {
                                write { update(UpdateSpaceRequest(canvasAllowCdn = true)) }
                            },
                        )
                    }
                    if (space.description.isNotBlank() || space.tags.isNotEmpty()) {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            if (space.description.isNotBlank()) {
                                Text(
                                    space.description,
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            if (space.tags.isNotEmpty()) {
                                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                    space.tags.forEach { tag -> SpaceTagChip(tag) }
                                }
                            }
                        }
                    }
                    when (space.viewKind) {
                        SpaceViewKind.A2ui -> SpaceSurfaceView(
                            api = api,
                            surfaceId = space.id,
                            title = space.title,
                            revision = space.revision,
                            components = detail.components,
                            dataModel = detail.dataModel,
                            fallback = detail.fallback,
                            host = host,
                            state = if (readOnly) "frozen" else "live",
                        )
                        SpaceViewKind.Canvas -> SpaceCanvasView(
                            api = api,
                            detail = detail,
                            darkTheme = darkTheme,
                            onMutate = { op -> vm.mutate(op) },
                            onAction = { payload ->
                                if (archived) throw SpaceArchivedException()
                                val actionName = (payload["name"] as? kotlinx.serialization.json.JsonPrimitive)?.content.orEmpty()
                                val contextObj = payload["context"] as? JsonObject ?: JsonObject(emptyMap())
                                val envelope = buildJsonObject {
                                    put("version", "1.0")
                                    put("action", buildJsonObject {
                                        put("name", actionName)
                                        put("surfaceId", space.id)
                                        put("sourceComponentId", "canvas")
                                        put("timestamp", Instant.now().toString())
                                        put("context", contextObj)
                                    })
                                }
                                vm.dispatchAction(envelope)?.let { response ->
                                    buildJsonObject {
                                        put("sessionId", response.sessionId)
                                        put("messageId", response.messageId)
                                        put("runId", response.runId)
                                    }
                                }
                            },
                            onOpenFile = { fileId, versionId -> opener?.openFile(fileId, versionId) },
                            onOpenPage = { pageId, section -> opener?.openPage(pageId, section) },
                            onOpenSpace = onOpenSpace,
                            onOpenExternal = { url -> openExternalLink(contextForExternal, url) },
                            zoomController = canvasZoom,
                            offlineStore = container.offlineStore,
                            driveCache = driveCache,
                            offline = state.offline,
                            outerCanScrollDown = { scrollState.canScrollForward },
                            outerCanScrollUp = { scrollState.canScrollBackward },
                        )
                    }
                }
            }
        }
        Box(Modifier.fillMaxSize()) {
            if (space.viewKind == SpaceViewKind.A2ui) {
                ZoomableSpaceViewport(
                    transform = a2uiZoom,
                    onTransformChange = { a2uiZoom = it },
                    onViewportSizeChange = { a2uiViewportSize = it },
                    resetKey = space.id,
                    modifier = Modifier.fillMaxSize(),
                ) {
                    spaceBody()
                }
            } else {
                spaceBody()
            }
            SpaceZoomControls(
                scale = if (space.viewKind == SpaceViewKind.Canvas) canvasZoom.scale else a2uiZoom.scale,
                maxScale = if (space.viewKind == SpaceViewKind.Canvas) SpaceCanvasMaxZoom else SpaceMaxZoom,
                onZoomIn = {
                    if (space.viewKind == SpaceViewKind.Canvas) {
                        canvasZoom.zoomIn()
                    } else {
                        a2uiZoom = stepZoom(
                            a2uiZoom,
                            zoomIn = true,
                            viewportWidth = a2uiViewportSize.width.toFloat(),
                            viewportHeight = a2uiViewportSize.height.toFloat(),
                        )
                    }
                },
                onZoomOut = {
                    if (space.viewKind == SpaceViewKind.Canvas) {
                        canvasZoom.zoomOut()
                    } else {
                        a2uiZoom = stepZoom(
                            a2uiZoom,
                            zoomIn = false,
                            viewportWidth = a2uiViewportSize.width.toFloat(),
                            viewportHeight = a2uiViewportSize.height.toFloat(),
                        )
                    }
                },
                onReset = {
                    if (space.viewKind == SpaceViewKind.Canvas) {
                        canvasZoom.resetZoom()
                    } else {
                        a2uiZoom = SpaceZoomTransform()
                    }
                },
                modifier = Modifier.align(Alignment.BottomEnd).padding(12.dp),
            )
        }
    }

    if (confirmTrash) {
        ConfirmDialog(
            title = stringResource(R.string.space_detail_trash_title, space.title),
            text = stringResource(R.string.space_detail_trash_body),
            confirmLabel = stringResource(R.string.space_detail_move_to_trash),
            destructive = true,
            busy = state.busy,
            onConfirm = {
                confirmTrash = false
                write { trash() }
            },
            onDismiss = { confirmTrash = false },
        )
    }
    when (sheet) {
        SpaceSheet.Details -> SpaceDetailsSheet(
            api = api,
            detail = detail,
            agents = agents,
            onDismiss = { sheet = null },
            onUpdated = { updated -> vm.applyDetail(updated); sheet = null },
            onError = { message -> notices?.show(message) },
            onAuthFailure = { container.sessionRepository.reportFailure(it) },
            writeScope = container.appScope,
        )
        SpaceSheet.History -> SpaceHistorySheet(
            api = api,
            detail = detail,
            onDismiss = { sheet = null },
            onRestored = { updated -> vm.applyDetail(updated); sheet = null },
            onOpenChat = onOpenChat,
            onOpenSpace = onOpenSpace,
            onError = { message -> notices?.show(message) },
            onAuthFailure = { container.sessionRepository.reportFailure(it) },
            writeScope = container.appScope,
        )
        SpaceSheet.Access -> SpaceAccessSheet(
            api = api,
            spaceId = space.id,
            onDismiss = { sheet = null },
            onError = { message -> notices?.show(message) },
            onAuthFailure = { container.sessionRepository.reportFailure(it) },
            writeScope = container.appScope,
        )
        SpaceSheet.Feeds -> SpaceFeedsSheet(
            api = api,
            detail = detail,
            agents = agents,
            onDismiss = { sheet = null; vm.refreshQuietly() },
            onChanged = { vm.refreshQuietly() },
            onError = { message -> notices?.show(message) },
            onAuthFailure = { container.sessionRepository.reportFailure(it) },
            writeScope = container.appScope,
        )
        SpaceSheet.Source -> SpaceSourceSheet(detail = detail, onDismiss = { sheet = null })
        null -> Unit
    }
}

@Composable
internal fun SpaceDetailMetaRow(
    detail: SpaceDetail,
    outside: Boolean,
    archived: Boolean,
    pairedAgentName: String,
    chatOpening: Boolean,
    onChat: () -> Unit,
    offline: Boolean = false,
) {
    val space = detail.space
    val hasBadges = space.viewKind == SpaceViewKind.Canvas ||
        (space.pinned && space.pinScheduleJson != null) ||
        archived ||
        outside
    val badges: @Composable () -> Unit = {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            if (space.viewKind == SpaceViewKind.Canvas) {
                SpaceDetailBadge(stringResource(R.string.space_detail_badge_canvas), icon = ReiIcons.Grid)
            }
            if (space.viewKind == SpaceViewKind.Canvas && space.canvasAllowCdn) {
                SpaceDetailBadge(stringResource(R.string.space_detail_badge_cdn))
            }
            if (space.pinned && space.pinScheduleJson != null) {
                SpaceDetailBadge(stringResource(R.string.space_detail_badge_scheduled), icon = ReiIcons.Clock)
            }
            if (archived) {
                SpaceDetailBadge(stringResource(R.string.space_detail_badge_archived))
            }
            if (outside) {
                val outsideDescription = stringResource(R.string.space_detail_outside_explainer)
                val outsideState = stringResource(R.string.space_detail_outside_content_state, outsideDescription)
                Surface(
                    shape = ReiShapes.Pill,
                    color = MaterialTheme.colorScheme.tertiaryContainer,
                    contentColor = MaterialTheme.colorScheme.onTertiaryContainer,
                    modifier = Modifier.semantics { contentDescription = outsideState },
                ) {
                    Text(
                        stringResource(R.string.space_detail_badge_outside),
                        Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                        style = MaterialTheme.typography.labelMedium,
                    )
                }
            }
        }
    }
    val askButton: @Composable () -> Unit = {
        Surface(
            onClick = onChat,
            enabled = !chatOpening && !offline,
            shape = ReiShapes.Pill,
            color = MaterialTheme.colorScheme.secondaryContainer,
            contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
        ) {
            Row(
                Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(ReiIcons.Chat, contentDescription = null, modifier = Modifier.size(16.dp))
                Text(
                    text = if (pairedAgentName.isNotBlank()) stringResource(R.string.space_detail_ask, pairedAgentName) else stringResource(R.string.space_detail_chat),
                    style = MaterialTheme.typography.labelLarge,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
    val largeFont = LocalDensity.current.fontScale >= 1.5f
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        when {
            !hasBadges -> Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterStart) { askButton() }
            maxWidth < 340.dp || largeFont -> Column(
                Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                badges()
                askButton()
            }
            else -> Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(Modifier.weight(1f)) { badges() }
                askButton()
            }
        }
    }
}

@Composable
private fun SpaceDetailBadge(text: String, icon: androidx.compose.ui.graphics.vector.ImageVector? = null) {
    Surface(
        shape = ReiShapes.Pill,
        color = ReiTheme.colors.card,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Row(
            Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (icon != null) Icon(icon, contentDescription = null, modifier = Modifier.size(14.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(text, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
private fun SpaceTagChip(tag: String) {
    Surface(shape = ReiShapes.Pill, color = MaterialTheme.colorScheme.surfaceContainerHigh) {
        Text(tag, Modifier.padding(horizontal = 10.dp, vertical = 4.dp), style = MaterialTheme.typography.labelSmall)
    }
}

@Composable
internal fun SpaceCatchUpBanner(
    space: SpaceSummary,
    unread: List<dev.rei.android.data.SpaceRevision>,
    busy: Boolean,
    onHistory: () -> Unit,
    onMarkCaughtUp: () -> Unit,
) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = ReiShapes.Card,
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(
                stringResource(R.string.space_detail_updated_while_away, space.lastViewedRevision, space.revision),
                style = MaterialTheme.typography.titleSmall,
            )
            if (unread.isNotEmpty()) {
                val summaries = unread.take(3).map { revision ->
                    val label = revision.summary.ifBlank { revision.actor.name }
                    "r" + revision.revision + ": " + label
                }.joinToString(" · ")
                Text(
                    summaries,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(onClick = onHistory, enabled = !busy, modifier = Modifier.heightIn(min = 48.dp)) {
                    Text(stringResource(R.string.space_detail_view_history))
                }
                Button(onClick = onMarkCaughtUp, enabled = !busy, modifier = Modifier.heightIn(min = 48.dp)) {
                    Text(stringResource(R.string.space_detail_mark_caught_up))
                }
            }
        }
    }
}

@Composable
private fun SpaceOptionsMenu(
    expanded: Boolean,
    onDismiss: () -> Unit,
    space: SpaceSummary,
    feedCount: Int,
    onEditDetails: () -> Unit,
    onAccess: () -> Unit,
    onFeeds: () -> Unit,
    onHistory: () -> Unit,
    onInspectSource: () -> Unit,
    onExportMarkdown: () -> Unit,
    onExportHtml: () -> Unit,
    onArchive: () -> Unit,
    onTrash: () -> Unit,
) {
    val archived = space.status == SpaceStatus.Archived
    DropdownMenu(expanded = expanded, onDismissRequest = onDismiss) {
        DropdownMenuItem(
            text = { Text(stringResource(R.string.space_detail_edit_details)) },
            leadingIcon = { Icon(ReiIcons.Edit, contentDescription = null) },
            onClick = onEditDetails,
        )
        DropdownMenuItem(
            text = { Text(stringResource(R.string.space_detail_agent_access)) },
            leadingIcon = { Icon(ReiIcons.Shield, contentDescription = null) },
            onClick = onAccess,
        )
        DropdownMenuItem(
            text = {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(stringResource(R.string.space_detail_feeds))
                    if (feedCount > 0) {
                        Surface(shape = ReiShapes.Pill, color = MaterialTheme.colorScheme.secondaryContainer) {
                            Text(
                                feedCount.toString(),
                                Modifier.padding(horizontal = 6.dp, vertical = 1.dp),
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSecondaryContainer,
                            )
                        }
                    }
                }
            },
            leadingIcon = { Icon(ReiIcons.Reload, contentDescription = null) },
            onClick = onFeeds,
        )
        DropdownMenuItem(
            text = { Text(stringResource(R.string.space_detail_history)) },
            leadingIcon = { Icon(ReiIcons.History, contentDescription = null) },
            onClick = onHistory,
        )
        if (space.viewKind == SpaceViewKind.Canvas) {
            DropdownMenuItem(
                text = { Text(stringResource(R.string.space_detail_inspect_source)) },
                leadingIcon = { Icon(ReiIcons.Code, contentDescription = null) },
                onClick = onInspectSource,
            )
        }
        DropdownMenuItem(
            text = { Text(stringResource(R.string.space_detail_export_md)) },
            leadingIcon = { Icon(ReiIcons.Download, contentDescription = null) },
            onClick = onExportMarkdown,
        )
        DropdownMenuItem(
            text = { Text(stringResource(R.string.space_detail_export_html)) },
            leadingIcon = { Icon(ReiIcons.Download, contentDescription = null) },
            onClick = onExportHtml,
        )
        DropdownMenuItem(
            text = { Text(stringResource(if (archived) R.string.space_detail_unarchive else R.string.space_detail_archive)) },
            leadingIcon = { Icon(ReiIcons.Archive, contentDescription = null) },
            onClick = onArchive,
        )
        DropdownMenuItem(
            text = { Text(stringResource(R.string.space_detail_move_to_trash), color = MaterialTheme.colorScheme.error) },
            leadingIcon = { Icon(ReiIcons.Trash, contentDescription = null, tint = MaterialTheme.colorScheme.error) },
            onClick = onTrash,
        )
    }
}

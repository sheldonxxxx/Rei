package dev.rei.android.feature.chat

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import dev.rei.android.data.AppBehaviorStore
import dev.rei.android.data.fetchDeviceLocation
import dev.rei.android.data.hasLocationPermission
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.adaptive.ExperimentalMaterial3AdaptiveApi
import androidx.compose.material3.adaptive.currentWindowAdaptiveInfo
import androidx.compose.material3.adaptive.layout.AnimatedPane
import androidx.compose.material3.adaptive.layout.PaneAdaptedValue
import androidx.compose.material3.adaptive.layout.SupportingPaneScaffold
import androidx.compose.material3.adaptive.layout.ThreePaneScaffoldValue
import androidx.compose.material3.adaptive.layout.calculatePaneScaffoldDirective
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.window.core.layout.WindowSizeClass
import dev.rei.android.R
import dev.rei.android.data.AttachmentRef
import dev.rei.android.data.ForkKind
import dev.rei.android.data.Message
import dev.rei.android.data.ReiApi
import dev.rei.android.data.Session
import dev.rei.android.data.canReference
import dev.rei.android.data.offline.ShareHandoffStore
import dev.rei.android.feature.knowledge.KnowledgePreview
import dev.rei.android.feature.settings.SettingsPage
import dev.rei.android.feature.settings.rememberResource
import dev.rei.android.shell.LocalShell
import dev.rei.android.shell.ReiTopBar
import dev.rei.android.ui.components.AgentAvatar
import dev.rei.android.ui.components.ApprovalCard
import dev.rei.android.ui.components.ConfirmDialog
import dev.rei.android.ui.components.EmptyState
import dev.rei.android.ui.components.LocalNotices
import dev.rei.android.ui.components.LocalSnackbarClearance
import dev.rei.android.ui.components.LocalWorkspaceOpener
import dev.rei.android.ui.components.ReiIconButton
import dev.rei.android.ui.components.ReiPreviews
import dev.rei.android.ui.components.ReiScreenPreviewSurface
import dev.rei.android.ui.components.ReiSheet
import dev.rei.android.ui.components.ReiTextField
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.components.WorkspaceOpener
import dev.rei.android.ui.components.chat.AssistantBubble
import dev.rei.android.ui.components.chat.AttachmentSheet
import dev.rei.android.ui.components.chat.Composer
import dev.rei.android.ui.components.chat.ComposerState
import dev.rei.android.ui.components.chat.ContextGauge
import dev.rei.android.ui.components.chat.ContinueRun
import dev.rei.android.ui.components.chat.EditMessageSheet
import dev.rei.android.ui.components.chat.ImageViewer
import dev.rei.android.ui.components.chat.LibraryAttachmentSheet
import dev.rei.android.ui.components.chat.LocalSubmittedSurfaceActions
import dev.rei.android.ui.components.chat.LocalSurfaceDrafts
import dev.rei.android.ui.components.chat.LocationRequestCard
import dev.rei.android.ui.components.chat.MessageSheet
import dev.rei.android.ui.components.chat.MessageSheetActions
import dev.rei.android.ui.components.chat.ModelSheet
import dev.rei.android.ui.components.chat.NoticeLine
import dev.rei.android.ui.components.chat.PendingBubble
import dev.rei.android.ui.components.chat.PermissionsSheet
import dev.rei.android.ui.components.chat.ReplyActions
import dev.rei.android.ui.components.chat.SelectTextSheet
import dev.rei.android.ui.components.chat.SkillSheet
import dev.rei.android.ui.components.chat.TakeoverCard
import dev.rei.android.ui.components.chat.ThinkingBubble
import dev.rei.android.ui.components.chat.ToolActivityRow
import dev.rei.android.ui.components.chat.TriggerCard
import dev.rei.android.ui.components.chat.UserActions
import dev.rei.android.ui.components.chat.UserBubble
import dev.rei.android.ui.components.chat.WorkerReportCard
import dev.rei.android.ui.components.chat.effortLabel
import dev.rei.android.ui.components.copyToClipboard
import dev.rei.android.ui.components.markdown.LocalPictureOpener
import dev.rei.android.ui.components.markdown.PictureSource
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.LocalMotionScale
import dev.rei.android.ui.theme.MotionRegion
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3AdaptiveApi::class)
private fun chatPanes(supporting: Boolean, sideBySide: Boolean) = ThreePaneScaffoldValue(
    primary = if (supporting && !sideBySide) PaneAdaptedValue.Hidden else PaneAdaptedValue.Expanded,
    secondary = if (supporting) PaneAdaptedValue.Expanded else PaneAdaptedValue.Hidden,
    tertiary = PaneAdaptedValue.Hidden,
)

/** The transcript's reading column on wide screens; matches the web's. */
private val ReadingColumn = 760.dp

/**
 * The chat destination: the open chat under the shell's top bar, or a prompt to start one. All state comes from
 * [ChatViewModel]; [active] is false while something covers the chat (the live browser), so streams and read markers rest.
 */
@Composable
fun ChatScreen(
    api: ReiApi,
    sessionId: String?,
    historyLoaded: Boolean,
    chat: ChatViewModel,
    active: Boolean,
    onOpenBrowser: () -> Unit,
    onOpenTrigger: (String) -> Unit,
    handoff: ShareHandoffStore? = null,
    onOpenRun: (String, String?) -> Unit,
    onOpenAgentSettings: (String) -> Unit,
    modifier: Modifier = Modifier,
    onBack: (() -> Unit)? = null,
    offline: Boolean = false,
) {
    if (sessionId == null) {
        val shell = LocalShell.current
        ChatEmptyContent(historyLoaded = historyLoaded, onNewChat = shell::newChat, modifier = modifier, offline = offline)
        return
    }
    key(sessionId) {
        Conversation(
            api, sessionId, chat, active, onOpenBrowser, onOpenTrigger, handoff,
            onOpenRun, onOpenAgentSettings, onBack, modifier.fillMaxSize(),
        )
    }
}

@OptIn(ExperimentalMaterial3AdaptiveApi::class)
@Composable
private fun Conversation(
    api: ReiApi,
    sessionId: String,
    chat: ChatViewModel,
    active: Boolean,
    onOpenBrowser: () -> Unit,
    onOpenTrigger: (String) -> Unit,
    handoff: ShareHandoffStore? = null,
    onOpenRun: (String, String?) -> Unit,
    onOpenAgentSettings: (String) -> Unit,
    onBack: (() -> Unit)?,
    modifier: Modifier,
) {
    val state by chat.state.collectAsStateWithLifecycle()
    val homeClear by chat.clearHomePrompt.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val shell = LocalShell.current
    val opener = LocalWorkspaceOpener.current
    val listState = rememberLazyListState()
    val notices = LocalNotices.current
    val setClearance = LocalSnackbarClearance.current
    val density = LocalDensity.current
    val keyboard = LocalSoftwareKeyboardController.current
    val motionScale = LocalMotionScale.current
    val agentName = state.agent?.name ?: stringResource(R.string.app_name)
    val pickers = rememberAttachmentPickers(sessionId, chat)
    val voiceScope = rememberCoroutineScope()
    val voiceBehaviorStore = remember(context) { AppBehaviorStore.get(context) }
    val voiceBehavior by voiceBehaviorStore.state.collectAsStateWithLifecycle()
    val localVoiceAvailability = remember(context) { LocalVoiceEngine.availability(context) }
    var draftSelection by remember(sessionId) { mutableStateOf(0 to 0) }
    val latestSelection by rememberUpdatedState(draftSelection)
    val latestVoiceSettings by rememberUpdatedState(state.voiceSettings)
    val useOnDeviceVoice = voiceBehavior.useLocalVoice && localVoiceAvailability == LocalVoiceAvailability.Available
    val latestUseOnDevice by rememberUpdatedState(useOnDeviceVoice)
    val voiceSession = remember(api, sessionId) {
        VoiceSession(
            api = api,
            sessionId = sessionId,
            scope = voiceScope,
            onFinal = { text -> chat.insertVoiceText(text, latestSelection.first, latestSelection.second) },
            startCapture = { onChunk -> LiveVoiceCapture.start(context, onChunk) },
            startLocal = LocalVoiceEngine.defaultStarter(context),
        )
    }
    val voiceState by voiceSession.state.collectAsStateWithLifecycle()
    LaunchedEffect(useOnDeviceVoice, state.voiceSettings) {
        voiceSession.engine = if (useOnDeviceVoice) VoiceEngineMode.OnDevice else VoiceEngineMode.Server
        voiceSession.language = state.voiceSettings?.language.orEmpty()
        voiceSession.vocabulary = state.voiceSettings?.vocabulary.orEmpty()
    }
    LaunchedEffect(active) {
        if (!active) voiceSession.cancel()
    }
    DisposableEffect(voiceSession) {
        onDispose { voiceSession.teardown() }
    }
    val micPermissionDeniedMessage = stringResource(R.string.composer_voice_permission_denied)
    val latestMicDeniedMessage by rememberUpdatedState(micPermissionDeniedMessage)
    val micPermissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) {
            voiceSession.engine = if (latestUseOnDevice) VoiceEngineMode.OnDevice else VoiceEngineMode.Server
            voiceSession.language = latestVoiceSettings?.language.orEmpty()
            voiceSession.vocabulary = latestVoiceSettings?.vocabulary.orEmpty()
            voiceSession.start()
        } else {
            notices?.show(latestMicDeniedMessage)
        }
    }
    val startDictation: () -> Unit = {
        voiceSession.engine = if (latestUseOnDevice) VoiceEngineMode.OnDevice else VoiceEngineMode.Server
        voiceSession.language = latestVoiceSettings?.language.orEmpty()
        voiceSession.vocabulary = latestVoiceSettings?.vocabulary.orEmpty()
        val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        if (granted) voiceSession.start() else micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
    }
    val locationPermissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) { grants ->
        if (grants[Manifest.permission.ACCESS_FINE_LOCATION] == true ||
            grants[Manifest.permission.ACCESS_COARSE_LOCATION] == true
        ) {
            chat.attachLocation { fetchDeviceLocation(context.applicationContext, "fine") }
        } else {
            chat.locationRefused()
        }
    }

    val pendingHandoff by (handoff?.pending?.collectAsStateWithLifecycle() ?: remember { mutableStateOf(null) })
    LaunchedEffect(pendingHandoff, sessionId, active, state.uploading) {
        val shared = pendingHandoff ?: return@LaunchedEffect
        if (active && sessionId == shared.sessionId) {
            if (chat.acceptShareHandoff(shared.text, shared.files)) handoff?.consume(shared)
        }
    }

    LaunchedEffect(active) { chat.setVisible(active) }
    DisposableEffect(Unit) { onDispose { chat.setVisible(false) } }
    homeClear?.takeIf { it.home.id == sessionId && active }?.let {
        ClearHomeDialog(it, chat::retryHomeClearScope, chat::confirmClearHome, chat::dismissClearHome)
    }

    if (state.unavailable) {
        Column(modifier) {
            ReiTopBar(title = stringResource(R.string.chat_title), onBack = onBack)
            EmptyState(ReiIcons.Alert, stringResource(R.string.chat_err_gone))
        }
        return
    }

    val isHome = (state.detail?.session ?: state.session)?.origin == "home"
    val items = remember(state.messages, state.runs, state.pending, state.busy, state.detail?.failure, state.showDetails, isHome) {
        buildTranscript(state.messages, state.runs, state.pending, state.busy, state.detail?.failure, state.showDetails, home = isHome)
    }
    val firstMine = remember(items) { items.firstOrNull { it.isMine() }?.key }
    val submittedSurfaces = remember(state.messages) {
        state.messages.filter { it.role == "user" }.mapNotNull { it.surfaceAction }.toSet()
    }
    val outcomes = remember(state.messages) { state.messages.mapNotNull { it.approval }.associate { it.id to it.status } }

    // ---- sheets and dialogs --------------------------------------------------------------------------------------
    var messageSheet by remember { mutableStateOf<String?>(null) }
    var replyFocusTick by remember { mutableIntStateOf(0) }
    fun startReply(target: Message) {
        if (!target.canReference()) return
        chat.setReplyTo(target)
        replyFocusTick++
    }
    var selecting by remember { mutableStateOf<String?>(null) }
    var editing by remember { mutableStateOf<Message?>(null) }
    var inspect by remember { mutableStateOf<InspectTarget?>(null) }
    var previewPage by rememberSaveable { mutableStateOf<String?>(null) }
    var previewAnchor by rememberSaveable { mutableStateOf<String?>(null) }
    var image by remember { mutableStateOf<PictureSource?>(null) }
    var attach by remember { mutableStateOf(false) }
    var addContext by rememberSaveable { mutableStateOf(false) }
    var mentionQueryOpen by remember { mutableStateOf(false) }
    var showUsage by rememberSaveable { mutableStateOf(false) }
    var library by remember { mutableStateOf(false) }
    var skills by remember { mutableStateOf(false) }
    var modelSheet by remember { mutableStateOf(false) }
    var permissionsSheet by remember { mutableStateOf(false) }
    var confirmRetry by remember { mutableStateOf<Message?>(null) }
    var confirmFork by remember { mutableStateOf<Message?>(null) }
    val contextAgentId = state.agent?.id ?: state.session?.agentId
    val composerContext = if ((addContext || mentionQueryOpen) && contextAgentId != null) {
        rememberResource("composer.context", Triple(api, contextAgentId, sessionId)) {
            api.composerContext(contextAgentId, sessionId)
        }
    } else null
    val contextData = composerContext?.value
    val searchError = composerContext?.error?.asString()
    LaunchedEffect(addContext || mentionQueryOpen, contextAgentId) {
        if (contextData != null && composerContext?.loading == false) composerContext.reload()
    }
    LaunchedEffect(active, state.busy, state.ready) {
        if (active && state.ready) {
            chat.refreshBusySendMode()
            chat.refreshVoiceSettings()
        }
    }

    // ---- scrolling -----------------------------------------------------------------------------------------------
    val follow = rememberTranscriptFollow(listState, items.size)
    val chatOpener = remember(opener, follow) {
        opener?.let { outer ->
            object : WorkspaceOpener by outer {
                override fun openPage(pageId: String, anchor: String?) {
                    follow.pause()
                    inspect = null
                    previewAnchor = anchor
                    previewPage = pageId
                }
            }
        }
    }
    val atEnd by remember { derivedStateOf { listState.layoutInfo.isAtEnd() } }
    // While following, the end counts as on screen even in the frame before the list has caught up with new text.
    val seesLatest = follow.following || atEnd
    var newBelow by remember { mutableStateOf(false) }
    val scrolled by remember { derivedStateOf { listState.canScrollBackward } }
    val current by rememberUpdatedState(state)
    val currentItems by rememberUpdatedState(items)

    val latest = items.lastOrNull()
    val latestReply = (latest as? TranscriptItem.Reply)?.message
    val latestStepCount = (latest as? TranscriptItem.Activity)?.run?.steps?.size ?: 0
    // New rows glide into view; a reply being written keeps up without animation.
    val glide by rememberUpdatedState(motionScale != 0f && latestReply?.status != "streaming")
    LaunchedEffect(follow) { follow.follow { glide } }
    LaunchedEffect(seesLatest) {
        chat.setAtBottom(seesLatest)
        if (seesLatest) newBelow = false
    }
    LaunchedEffect(latest?.key, latestStepCount, latestReply?.text?.length) {
        if (latest != null && !follow.following) newBelow = true
    }
    // A message of yours arriving at the end takes you there. The id is the same while sending and once sent.
    val mine = when (latest) {
        is TranscriptItem.Pending -> latest.send.requestId
        is TranscriptItem.User -> latest.message.requestId ?: latest.message.id
        else -> null
    }
    var seenMine by rememberSaveable { mutableStateOf<String?>(null) }
    LaunchedEffect(mine) {
        if (mine != null && mine != seenMine) {
            seenMine = mine
            follow.resume()
        }
    }
    val emptyPageCursor = state.olderPageCursor.takeIf { state.sessionId == sessionId && items.isEmpty() }
    val recoveredCursors = remember(sessionId) { mutableSetOf<String>() }
    LaunchedEffect(sessionId, emptyPageCursor) {
        if (emptyPageCursor != null && recoveredCursors.add(emptyPageCursor)) chat.loadOlder()
    }
    LaunchedEffect(listState) {
        snapshotFlow {
            listState.layoutInfo.let { layout ->
                val first = layout.visibleItemsInfo.firstOrNull()?.index?.takeIf { currentItems.isNotEmpty() }
                first to layout.totalItemsCount
            }
        }.collect { (first, total) ->
            if (first != null && total > 0 && first <= 2) {
                if (current.olderAvailable) chat.loadOlder() else if (current.traceOlder != null) chat.loadOlderActivity()
            }
        }
    }
    LaunchedEffect(state.older.size) { if (state.older.isNotEmpty() && current.traceOlder != null) chat.loadOlderActivity() }
    LaunchedEffect(state.focus) {
        val target = state.focus ?: return@LaunchedEffect
        val index = currentItems.indexOfFirst { it.key == target }
        if (index >= 0) {
            follow.show(index, -(listState.layoutInfo.viewportSize.height / 3))
            delay(1600)
        }
        chat.consumeFocus(target)
    }
    LaunchedEffect(state.notice) {
        val message = state.notice?.asString(context) ?: return@LaunchedEffect
        notices?.show(message)
        chat.consumeNotice()
    }
    val dismissKeyboardOnDrag = remember(keyboard) {
        object : NestedScrollConnection {
            override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                if (source == NestedScrollSource.UserInput && available.y != 0f) {
                    keyboard?.hide()
                }
                return Offset.Zero
            }
        }
    }
    DisposableEffect(Unit) { onDispose { setClearance(0.dp) } }

    val clipboardLabel = stringResource(R.string.chat_clipboard_label)
    fun copy(text: String) = copyToClipboard(context, clipboardLabel, text)

    val expanded = currentWindowAdaptiveInfo().windowSizeClass.isWidthAtLeastBreakpoint(WindowSizeClass.WIDTH_DP_EXPANDED_LOWER_BOUND)
    val approvalMessages = remember(state.messages) { state.messages.mapNotNull { m -> m.approval?.let { a -> a.id to m.id } }.toMap() }

    val chatContent: @Composable (Modifier) -> Unit = { paneModifier ->
        Column(paneModifier) {
            ChatTopBar(
                state = state,
                scrolled = scrolled,
                chat = chat,
                onInspect = { inspect = InspectTarget() },
                onContextUsage = { showUsage = true },
                onOpenBrowser = onOpenBrowser,
                onOpenAgentSettings = { id ->
                    follow.pause()
                    onOpenAgentSettings(id)
                },
                onBack = onBack,
            )
            (state.detail?.session ?: state.session)?.let { ChatOrigin(it, chat, onOpen = { id -> follow.pause(); onOpenRun(id, null) }) }
            Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.TopCenter) {
                Box(Modifier.widthIn(max = ReadingColumn).fillMaxSize()) {
                    MotionRegion(key = sessionId, ready = state.ready) {
                        CompositionLocalProvider(
                            LocalPictureOpener provides { image = it },
                            LocalSurfaceDrafts provides chat.surfaceDrafts,
                            LocalSubmittedSurfaceActions provides submittedSurfaces,
                        ) {
                            LazyColumn(
                                state = listState,
                                modifier = Modifier.fillMaxSize().nestedScroll(dismissKeyboardOnDrag),
                                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 20.dp),
                                // Top-aligned like web so expanding a trace always opens downward below its summary.
                                verticalArrangement = Arrangement.spacedBy(22.dp),
                            ) {
                                if (items.isEmpty() && state.olderAvailable) {
                                    item(key = "earlier-messages") {
                                        Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                                            if (state.loadingOlder) {
                                                Text(
                                                    stringResource(R.string.chat_loading_earlier),
                                                    Modifier.padding(12.dp),
                                                    style = MaterialTheme.typography.bodyMedium,
                                                )
                                            } else {
                                                TextButton(onClick = chat::loadOlder) {
                                                    Text(stringResource(R.string.chat_load_earlier))
                                                }
                                            }
                                        }
                                    }
                                }
                                items(items, key = { it.key }, contentType = { it::class }) { item ->
                                    TranscriptRow(
                                        // A message of yours starts a new exchange, so it stands a little further off.
                                        modifier = if (item.isMine() && item.key != firstMine) Modifier.padding(top = 12.dp) else Modifier,
                                        item = item,
                                        state = state,
                                        active = active,
                                        api = api,
                                        sessionId = sessionId,
                                        agentName = agentName,
                                        outcomes = outcomes,
                                        chat = chat,
                                        onLongPress = { messageSheet = it.id },
                                        onReply = ::startReply,
                                        onEdit = { editing = it },
                                        onFork = { confirmFork = it },
                                        onInspectRun = { inspect = InspectTarget(runId = it) },
                                        onInspectStep = { run, step -> inspect = InspectTarget(runId = run, stepId = step) },
                                        onCopy = ::copy,
                                        onOpenBrowser = onOpenBrowser,
                                        onOpenTrigger = { follow.pause(); onOpenTrigger(it) },
                                        onOpenRun = { source, result -> follow.pause(); onOpenRun(source, result) },
                                        onOpenPage = { chatOpener?.openPage(it) },
                                        onTraceToggle = follow::onTraceToggle,
                                    )
                                }
                            }
                        }
                    }
                    when {
                        state.offline && !state.ready -> EmptyState(
                            ReiIcons.Chat,
                            stringResource(R.string.chat_offline_uncached_title),
                            body = stringResource(R.string.chat_offline_uncached_body),
                        )
                        !state.ready && state.streamError == null -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(Modifier.size(28.dp))
                        }
                        state.ready && items.isEmpty() -> EmptyChat(state)
                    }
                    Column(Modifier.align(Alignment.TopCenter).padding(horizontal = 12.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (!state.offline && state.reconnecting) {
                            StatusBanner(
                                stringResource(R.string.chat_reconnecting),
                                actionLabel = stringResource(R.string.common_retry),
                                onAction = chat::retryStream,
                            )
                        } else if (!state.offline && state.streamError != null) {
                            StatusBanner(
                                state.streamError?.asString().orEmpty(),
                                kind = StatusKind.Error,
                                actionLabel = stringResource(R.string.common_retry),
                                onAction = chat::retryStream,
                            )
                        }
                        // Over the list, not in it: a row that comes and goes at the top would move what you are reading.
                        if (state.loadingOlder) {
                            CircularProgressIndicator(Modifier.align(Alignment.CenterHorizontally).size(20.dp), strokeWidth = 2.dp)
                        }
                    }
                    val scope = rememberCoroutineScope()
                    if (!seesLatest) {
                        JumpToLatest(
                            newContent = newBelow,
                            onClick = {
                                newBelow = false
                                scope.launch { follow.jumpToEnd(animate = motionScale != 0f) }
                            },
                            modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 12.dp),
                        )
                    }
                }
            }
            Column(
                Modifier
                    .fillMaxWidth()
                    .onSizeChanged { setClearance(with(density) { it.height.toDp() }) },
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                val catalogState by chat.chats.collectAsStateWithLifecycle()
                val activeSessionId = state.sessionId
                val pendingLocations = remember(catalogState.locationRequests, activeSessionId) {
                    catalogState.locationRequests.filter { it.sessionId == activeSessionId && it.status == "pending" }
                }
                pendingLocations.forEach { req ->
                    LocationRequestCard(
                        request = req,
                        onResolve = { decision, location ->
                            chat.resolveLocationRequest(req.sessionId, req.id, decision, location)
                        },
                        modifier = Modifier.widthIn(max = ReadingColumn),
                    )
                }
                val catalog = state.models
                Composer(
                    state = ComposerState(
                        draft = state.draft,
                        draftEpoch = state.draftEpoch,
                        attachments = state.attachments,
                        skills = state.skills,
                        uploading = state.uploading,
                        running = state.busy,
                        queued = state.messages.any {
                            it.status == "pending" && it.role == "user" && !it.steer && it.requestId !in state.steeringRequests
                        },
                        stopping = state.stopping,
                        sending = state.pending != null,
                        waitingForAnswer = state.waitingForAnswer,
                        agentName = agentName.takeIf { state.agent != null }.orEmpty(),
                        modelLabel = state.agent?.model?.let { catalog?.label(it) ?: it.substringAfterLast('/') },
                        effortLabel = state.agent?.let { effortLabel(it.thinkingLevel) },
                        profile = state.profile,
                        contextPercent = state.usage?.percent,
                        enabled = state.ready,
                        mentions = state.mentions,
                        replyTo = state.replyTo,
                        attachedLocation = state.attachedLocation,
                        locating = state.locating,
                        draftCursor = state.draftCursor,
                        busySendMode = state.busySendMode,
                        referenceError = state.referenceError,
                        voice = voiceState,
                        voiceAvailable = true,
                    ),
                    onDraftChange = chat::editDraft,
                    onSend = { chat.send() },
                    onBusySend = { chat.send(it) },
                    onStop = chat::stop,
                    onAttach = { attach = true },
                    onRemoveAttachment = chat::removeAttachment,
                    onModel = { modelSheet = true },
                    onContextUsage = { showUsage = true },
                    onPermissions = { chat.clearProfileError(); permissionsSheet = true },
                    modifier = Modifier.widthIn(max = ReadingColumn),
                    onRemoveSkill = chat::removeSkill,
                    selectedSkills = state.selectedSkills,
                    onSelectSkill = chat::selectSkill,
                    onLoadSkills = chat::loadSkills,
                    references = contextData?.choices.orEmpty(),
                    contextLoading = composerContext?.loading == true,
                    contextError = searchError ?: stringResource(R.string.composer_context_some_unavailable)
                        .takeIf { contextData?.unavailable?.isNotEmpty() == true },
                    onContextRetry = { composerContext?.reload() },
                    onMentionQuery = { mentionQueryOpen = it },
                    onContextSelect = { choice, draft, start, end -> chat.addContext(choice, draft, start, end) },
                    onRemoveContext = chat::removeContext,
                    onClearReply = chat::clearReplyTo,
                    onJumpToReply = chat::focusMessage,
                    onRemoveLocation = { chat.setAttachedLocation(null) },
                    replyFocusTick = replyFocusTick,
                    onJumpToApproval = {
                        val pendingId = state.messages.firstOrNull { it.approval?.status == "pending" }?.id
                        if (pendingId != null) chat.focusMessage(pendingId)
                    },
                    onVoiceStart = startDictation,
                    onVoiceStop = voiceSession::stop,
                    onVoiceCancel = voiceSession::cancel,
                    onVoiceKeepPreview = voiceSession::keepPreview,
                    onVoiceDismissError = voiceSession::clearError,
                    onSelectionChange = { start, end -> draftSelection = start to end },
                )
            }
        }
    }

    BoxWithConstraints(modifier) {
        val previewInPane = expanded && maxWidth >= 800.dp
        val showSupporting = inspect != null || (previewInPane && previewPage != null)
        val preview: @Composable (Boolean) -> Unit = { sheet ->
            previewPage?.let { id ->
                KnowledgePreview(api, id, previewAnchor, onOpen = {
                    previewPage = null
                    opener?.openPage(id, previewAnchor)
                }, onClose = { previewPage = null }, modifier = Modifier.fillMaxWidth(), sheet = sheet)
            }
        }
        CompositionLocalProvider(LocalWorkspaceOpener provides chatOpener) {
            if (expanded) {
                val directive = calculatePaneScaffoldDirective(currentWindowAdaptiveInfo())
                BackHandler(enabled = showSupporting) { inspect = null; previewPage = null }
                SupportingPaneScaffold(
                    directive = directive,
                    // The chat has the whole window until something opens beside it.
                    value = chatPanes(showSupporting, sideBySide = directive.maxHorizontalPartitions > 1),
                    modifier = Modifier.fillMaxSize(),
                    mainPane = {
                        AnimatedPane {
                            chatContent(Modifier.fillMaxSize())
                        }
                    },
                    supportingPane = {
                        AnimatedPane {
                            if (previewInPane && previewPage != null) preview(false)
                            inspect?.let { target ->
                                InspectPane(
                                    api = api,
                                    sessionId = sessionId,
                                    runs = state.runs,
                                    target = target,
                                    onDismiss = { inspect = null },
                                    approvalMessages = approvalMessages,
                                    onOpenApproval = chat::focusMessage,
                                )
                            }
                        }
                    },
                )
            } else {
                chatContent(Modifier.fillMaxSize())
            }
        }
        if (!previewInPane && previewPage != null) ReiSheet(onDismiss = { previewPage = null }) { preview(true) }
    }

    LaunchedEffect(messageSheet, state.messages) {
        val id = messageSheet ?: return@LaunchedEffect
        if (state.messages.none { it.id == id }) messageSheet = null
    }
    LaunchedEffect(modelSheet, state.models) {
        if (modelSheet && state.models == null) modelSheet = false
    }

    // ---- sheets --------------------------------------------------------------------------------------------------
    messageSheet?.let { id ->
        val message = state.messages.firstOrNull { it.id == id }
        if (message != null) {
            val user = message.role == "user"
            val canSteerSession = state.session?.origin != "spawned" && state.session?.origin != "trigger"
            val isSteering = message.status == "pending" && (message.steer || message.requestId in state.steeringRequests)
            val canSteer = user && canSteerSession && !message.isBrief && message.status == "pending" && !isSteering
            val retryTarget = if (user) message else items.filterIsInstance<TranscriptItem.Reply>().firstOrNull { it.message.id == id }?.retryOf
            val canRewrite = retryTarget?.editable == true && !state.busy
            MessageSheet(
                message = message,
                actions = MessageSheetActions(
                    onCopy = { copy(message.text); messageSheet = null },
                    onSelectText = { selecting = message.text; messageSheet = null },
                    onReply = if (message.canReference()) ({ startReply(message); messageSheet = null }) else null,
                    onEdit = if (user && canRewrite) ({ editing = message; messageSheet = null }) else null,
                    onRetry = if (canRewrite) ({ confirmRetry = retryTarget; messageSheet = null }) else null,
                    onFork = if (message.forkable) ({ confirmFork = message; messageSheet = null }) else null,
                    onSwitchVersion = if (user && (message.versions?.count ?: 0) > 1 && !state.busy) ({ next -> chat.switchVersion(message, next) }) else null,
                    onSteer = if (canSteer) ({ chat.steerMessage(message); messageSheet = null }) else null,
                ),
                onDismiss = { messageSheet = null },
            )
        }
    }
    confirmRetry?.let { target ->
        ConfirmDialog(
            title = stringResource(R.string.chat_retry_title),
            text = stringResource(R.string.chat_retry_body),
            confirmLabel = stringResource(R.string.common_retry),
            onConfirm = { chat.retry(target); confirmRetry = null },
            onDismiss = { confirmRetry = null },
        )
    }
    confirmFork?.let { target ->
        ConfirmDialog(
            title = stringResource(R.string.chat_fork_title),
            text = stringResource(R.string.chat_fork_body),
            confirmLabel = stringResource(R.string.chat_fork_action),
            onConfirm = { chat.fork(target); confirmFork = null },
            onDismiss = { confirmFork = null },
        )
    }
    selecting?.let { SelectTextSheet(it) { selecting = null } }
    editing?.let { message ->
        EditMessageSheet(
            initial = message.text,
            replyTo = message.replyTo,
            agentName = agentName,
            sending = state.editSend?.sending == true,
            error = state.editSend?.error?.asString(),
            onDismiss = { editing = null; chat.closeEdit() },
            onSend = { text, clearReplyTo -> chat.edit(message, text, clearReplyTo) { if (editing?.id == message.id) editing = null } },
        )
    }
    if (!expanded) {
        inspect?.let {
            InspectSheet(
                api,
                sessionId,
                state.runs,
                it,
                onDismiss = { inspect = null },
                approvalMessages = approvalMessages,
                onOpenApproval = chat::focusMessage,
            )
        }
    }
    image?.let { ImageViewer(api, it) { image = null } }
    if (attach) {
        AttachmentSheet(
            onDismiss = { attach = false },
            onDeviceFiles = { attach = false; pickers.deviceFiles() },
            onPhotos = { attach = false; pickers.photos() },
            onLibrary = { attach = false; library = true },
            onSlashCommands = { attach = false; skills = true; chat.loadSkills() },
            onContext = { attach = false; addContext = true },
            hasLocation = state.attachedLocation != null,
            onLocation = {
                attach = false
                if (hasLocationPermission(context, "fine")) {
                    chat.attachLocation { fetchDeviceLocation(context.applicationContext, "fine") }
                } else {
                    locationPermissionLauncher.launch(
                        arrayOf(
                            Manifest.permission.ACCESS_FINE_LOCATION,
                            Manifest.permission.ACCESS_COARSE_LOCATION,
                        ),
                    )
                }
            },
            attachmentsFull = state.attachments.size >= AttachmentRef.MaxCount,
        )
    }
    if (library) LibraryAttachmentSheet(api, onDismiss = { library = false }, onSelect = { chat.addAttachment(it); library = false })
    if (addContext) ContextPicker(
        choices = contextData?.choices.orEmpty(), unavailable = contextData?.unavailable.orEmpty(),
        loading = composerContext?.loading != false, error = searchError,
        onRetry = { composerContext?.reload() },
        onChoose = { chat.addContext(it); addContext = false },
        onClose = { addContext = false },
    )
    if (showUsage) ChatContextUsageSheet(api, sessionId) { showUsage = false }
    if (skills) SkillSheet(state.skills, loaded = state.skillsLoaded, onDismiss = { skills = false }, onSelect = { chat.selectSkill(it); skills = false })
    if (modelSheet) {
        val catalog = state.models
        if (catalog != null) {
            ModelSheet(
                catalog,
                state.agent?.model.orEmpty(),
                state.agent?.homeModel,
                onDismiss = { modelSheet = false },
                onSelect = { chat.setModel(it); modelSheet = false },
                onSelectHome = { chat.setHomeModel(it); modelSheet = false },
                levels = catalog.thinkingLevels[state.agent?.model.orEmpty()].orEmpty(),
                effort = state.agent?.thinkingLevel ?: "off",
                onEffort = { chat.setEffort(it); modelSheet = false },
            )
        }
    }
    if (permissionsSheet) {
        PermissionsSheet(
            current = state.profile,
            saving = state.savingProfile,
            error = state.profileError?.asString(),
            onDismiss = { permissionsSheet = false; chat.clearProfileError() },
            onSelect = { level -> chat.setProfile(level) { permissionsSheet = false } },
            onOpenSettings = { permissionsSheet = false; shell.openSettings(SettingsPage.Permissions) },
        )
    }
}

private fun TranscriptItem.isMine() = this is TranscriptItem.User || this is TranscriptItem.Pending

/** Where this chat came from, when an agent started it or it was branched from another. A tap opens that chat. */
@Composable
private fun ChatOrigin(session: Session, chat: ChatViewModel, onOpen: (String) -> Unit) {
    val fork = session.origin == "fork"
    if (!fork && session.origin != "spawned") return
    val chats by chat.chats.collectAsStateWithLifecycle()
    val id = session.parentId
    val gone = id == null || id in chats.removedSessionIds
    val source = chats.sessions.firstOrNull { it.id == id }?.title?.takeIf(String::isNotBlank)
        ?: stringResource(if (gone) R.string.chat_origin_deleted else R.string.chat_origin_other)
    val line = stringResource(
        when {
            !fork -> R.string.chat_origin_started
            session.forkKind == ForkKind.Forked -> R.string.chat_origin_forked
            session.forkKind == ForkKind.Edited -> R.string.chat_origin_edited
            session.forkKind == ForkKind.Retried -> R.string.chat_origin_retried
            else -> R.string.chat_origin_branched
        },
        source,
    )
    Row(
        Modifier
            .fillMaxWidth()
            .then(if (gone) Modifier else Modifier.clickable(role = Role.Button) { onOpen(id!!) })
            .heightIn(min = if (gone) 32.dp else 48.dp)
            .padding(horizontal = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(if (fork) ReiIcons.Branch else ReiIcons.Spawned, null, Modifier.size(14.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(
            line,
            Modifier.weight(1f, fill = false),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (!gone) Icon(ReiIcons.Forward, null, Modifier.size(14.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
    }
    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
}

@Composable
private fun TranscriptRow(
    modifier: Modifier,
    item: TranscriptItem,
    state: ChatUiState,
    active: Boolean,
    api: ReiApi,
    sessionId: String,
    agentName: String,
    outcomes: Map<String, String>,
    chat: ChatViewModel,
    onLongPress: (Message) -> Unit,
    onReply: (Message) -> Unit,
    onEdit: (Message) -> Unit,
    onFork: (Message) -> Unit,
    onInspectRun: (String) -> Unit,
    onInspectStep: (run: String, step: String) -> Unit,
    onCopy: (String) -> Unit,
    onOpenBrowser: () -> Unit,
    onOpenTrigger: (String) -> Unit,
    onOpenRun: (String, String?) -> Unit,
    onOpenPage: (String) -> Unit,
    onTraceToggle: (Boolean) -> Unit,
) {
    val opener = LocalWorkspaceOpener.current
    when (item) {
        is TranscriptItem.User -> {
            val canSteerSession = state.session?.origin != "spawned" && state.session?.origin != "trigger"
            val isSteering = item.message.status == "pending" && (item.message.steer || item.message.requestId in state.steeringRequests)
            val canSteer = canSteerSession && !item.message.isBrief && item.message.status == "pending" && !isSteering
            UserBubble(
                modifier = modifier,
                message = item.message,
                onLongPress = { onLongPress(item.message) },
                highlighted = state.focus == item.message.id,
                onOpenAttachment = { ref: AttachmentRef -> opener?.openFile(ref.fileId, ref.versionId) },
                steering = isSteering,
                agentName = agentName,
                onClickReplyTo = chat::focusMessage,
                actions = UserActions(
                    onCopy = { onCopy(item.message.text) },
                    onReply = if (item.message.canReference()) ({ onReply(item.message) }) else null,
                    onEdit = if (item.message.editable && !state.busy) ({ onEdit(item.message) }) else null,
                    onSwitchVersion = if ((item.message.versions?.count ?: 0) > 1 && !state.busy) ({ next -> chat.switchVersion(item.message, next) }) else null,
                    onUseDraft = if (item.message.status == "aborted") ({ chat.useAsDraft(item.message) }) else null,
                    onSteer = if (canSteer) ({ chat.steerMessage(item.message) }) else null,
                    steeringInFlight = item.message.id in state.steeringMessageIds,
                ),
            )
        }
        is TranscriptItem.Reply -> {
            val message = item.message
            val streaming = message.status == "streaming"
            AssistantBubble(
                message = message,
                text = message.text,
                api = api,
                sessionId = sessionId,
                agentName = agentName,
                onLongPress = { onLongPress(item.whole) },
                highlighted = state.focus == message.id,
                streaming = streaming,
                continues = item.continues,
                actions = if (streaming) null else ReplyActions(
                    onCopy = { onCopy(item.whole.text) },
                    onReply = if (item.whole.canReference()) ({ onReply(item.whole) }) else null,
                    onInspect = message.runId?.takeIf { state.showDetails }?.let { run -> { onInspectRun(run) } },
                    onBranch = if (message.forkable && !state.showDetails) ({ chat.fork(item.whole) }) else null,
                    onFork = if (message.forkable && state.showDetails) ({ onFork(item.whole) }) else null,
                ),
                showDetails = state.showDetails,
                outputTokensPerSecond = item.outputTokensPerSecond,
                onOpenAttachment = { ref: AttachmentRef -> opener?.openFile(ref.fileId, ref.versionId) },
            )
            val result = item.workerResult
            if (message.status == "complete" && result?.sessionId != null) {
                TextButton(onClick = { onOpenRun(result.sessionId, result.resultId) }) {
                    Text(stringResource(if (result.resultId != null) R.string.chat_report_open_result else R.string.chat_report_open_session))
                }
            }
        }
        is TranscriptItem.Activity -> ToolActivityRow(
            run = item.run,
            detail = state.showDetails,
            outcomes = outcomes,
            waitingForApproval = state.waitingForAnswer && item.run.live,
            onInspect = { step -> onInspectStep(item.run.runId, step) },
            onOpenPage = onOpenPage,
            onToggle = onTraceToggle,
        )
        is TranscriptItem.Approval -> item.message.approval?.let { approval ->
            ApprovalCard(approval = approval, onDecide = { approve, length, hours -> chat.decide(approval, approve, length, hours) }, agentName = agentName)
        }
        is TranscriptItem.Takeover -> item.message.takeover?.let { TakeoverCard(it, agentName, onOpen = onOpenBrowser) }
        is TranscriptItem.Trigger -> TriggerCard(
            trigger = item.trigger,
            startsReply = item.startsReply,
            api = api,
            onOpenTrigger = onOpenTrigger,
            onOpenRun = { onOpenRun(it, null) },
            highlighted = state.focus == item.id,
            active = active,
        )
        is TranscriptItem.Report -> WorkerReportCard(
            report = item.report,
            api = api,
            onOpenSession = { onOpenRun(it, item.report.resultId) },
            assetsOnly = item.assetsOnly,
            onOpenFile = { opener?.openFile(it.fileId, it.versionId) },
            onDisclosureChanged = onTraceToggle,
            highlighted = state.focus == item.id,
        )
        is TranscriptItem.Notice -> NoticeLine(item.text.asString(), divider = true)
        is TranscriptItem.Pending -> PendingBubble(
            modifier = modifier,
            skills = item.send.skills,
            replyTo = item.send.replyTo,
            agentName = agentName,
            text = item.send.text,
            attachments = item.send.attachments,
            failed = item.send.failed,
            error = item.send.error?.asString(),
            onRetry = chat::retrySend,
            onDiscard = chat::discardPending,
            whenBusy = item.send.whenBusy,
            location = item.send.location,
        )
        is TranscriptItem.Continue -> ContinueRun(item.error, onContinue = chat::continueRun)
        TranscriptItem.Thinking -> ThinkingBubble(agentName)
    }
}

/** Chat options, ringed by how full the model's context is. The ring only informs; Context usage is in the menu. */
@Composable
internal fun ChatOptionsButton(contextPercent: Int?, onClick: () -> Unit) {
    val used = contextPercent?.let { stringResource(R.string.composer_context_desc, it) }
    Box(contentAlignment = Alignment.Center) {
        if (contextPercent != null) ContextGauge(contextPercent, Modifier.size(34.dp), 2.dp)
        ReiIconButton(
            ReiIcons.MoreVertical, stringResource(R.string.chat_options), onClick,
            modifier = if (used != null) Modifier.semantics { stateDescription = used } else Modifier,
            iconSize = if (used != null) 20.dp else 24.dp,
        )
    }
}

@Composable
private fun ChatTopBar(
    state: ChatUiState,
    scrolled: Boolean,
    chat: ChatViewModel,
    onInspect: () -> Unit,
    onContextUsage: () -> Unit,
    onOpenBrowser: () -> Unit,
    onOpenAgentSettings: (String) -> Unit,
    onBack: (() -> Unit)?,
) {
    var menu by remember { mutableStateOf(false) }
    var renaming by remember { mutableStateOf(false) }
    var deleting by remember { mutableStateOf(false) }
    var title by remember { mutableStateOf("") }
    val session = state.detail?.session ?: state.session
    val home = session?.origin == "home"
    val manageable = session != null && !home
    val actions: @Composable RowScope.() -> Unit = {
        Box {
            ChatOptionsButton(state.usage?.percent) { menu = true }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                if (manageable && session != null) {
                    DropdownMenuItem(
                        text = { Text(stringResource(R.string.drawer_chat_rename)) },
                        leadingIcon = { Icon(ReiIcons.Edit, null) },
                        onClick = { menu = false; title = session.title; renaming = true },
                    )
                    DropdownMenuItem(
                        text = { Text(stringResource(if (session.pinned) R.string.drawer_chat_unpin else R.string.drawer_chat_pin)) },
                        leadingIcon = { Icon(ReiIcons.Pin, null) },
                        onClick = { menu = false; chat.pin(!session.pinned) },
                    )
                }
                val showDetailsDesc = stringResource(if (state.showDetails) R.string.chat_switch_on else R.string.chat_switch_off)
                DropdownMenuItem(
                    text = { Text(stringResource(R.string.chat_show_details)) },
                    leadingIcon = { Icon(ReiIcons.Sliders, null) },
                    trailingIcon = { Switch(checked = state.showDetails, onCheckedChange = null) },
                    modifier = Modifier.semantics {
                        role = Role.Switch
                        toggleableState = ToggleableState(state.showDetails)
                        stateDescription = showDetailsDesc
                    },
                    onClick = { chat.setShowDetails(!state.showDetails) },
                )
                DropdownMenuItem(
                    text = { Text(stringResource(R.string.chat_inspect_title)) },
                    leadingIcon = { Icon(ReiIcons.Eye, null) },
                    onClick = { menu = false; onInspect() },
                )
                DropdownMenuItem(
                    text = { Text(stringResource(R.string.chat_context_usage)) },
                    leadingIcon = { Icon(ReiIcons.Usage, contentDescription = null) },
                    onClick = { menu = false; onContextUsage() },
                )
                if (session?.hasBrowser == true) {
                    DropdownMenuItem(
                        text = { Text(stringResource(R.string.chat_live_browser)) },
                        leadingIcon = { Icon(ReiIcons.Globe, null) },
                        onClick = { menu = false; onOpenBrowser() },
                    )
                }
                if (session != null) {
                    DropdownMenuItem(
                        text = {
                            Text(
                                stringResource(if (home) R.string.chat_clear_home else R.string.common_delete),
                                color = MaterialTheme.colorScheme.error,
                            )
                        },
                        leadingIcon = { Icon(ReiIcons.Trash, null, tint = MaterialTheme.colorScheme.error) },
                        onClick = { menu = false; if (home) chat.openClearHome() else deleting = true },
                    )
                }
            }
        }
    }
    val agent = state.agent?.takeIf { it.id == session?.agentId }
    if (home) {
        HomeChatTopBar(
            name = agent?.name ?: state.title.ifBlank { stringResource(R.string.chat_title) },
            avatar = agent?.avatar,
            working = state.busy,
            scrolled = scrolled,
            onBack = onBack,
            onOpenSettings = agent?.let { { onOpenAgentSettings(it.id) } },
            actions = actions,
        )
    } else {
        ReiTopBar(
            title = state.title.ifBlank { stringResource(R.string.chat_title) },
            subtitle = state.agent?.name?.takeUnless { it.equals(state.title, ignoreCase = true) },
            scrolled = scrolled,
            onBack = onBack,
            leading = state.agent?.let { { AgentAvatar(it.avatar, size = 36.dp, working = state.busy) } },
            actions = actions,
        )
    }
    if (renaming) {
        AlertDialog(
            onDismissRequest = { renaming = false },
            shape = ReiShapes.Dialog,
            containerColor = ReiTheme.colors.card,
            title = { Text(stringResource(R.string.drawer_chat_rename_title)) },
            text = { ReiTextField(title, { title = it }, label = stringResource(R.string.drawer_chat_title_label), singleLine = true) },
            dismissButton = { TextButton({ renaming = false }) { Text(stringResource(R.string.common_cancel)) } },
            confirmButton = { TextButton({ chat.rename(title.trim()); renaming = false }, enabled = title.isNotBlank()) { Text(stringResource(R.string.common_save)) } },
        )
    }
    if (deleting) {
        ConfirmDialog(
            title = stringResource(R.string.drawer_chat_delete_title),
            text = stringResource(R.string.chat_delete_body),
            confirmLabel = stringResource(R.string.common_delete),
            onConfirm = { chat.delete(); deleting = false },
            onDismiss = { deleting = false },
            destructive = true,
        )
    }
}

/** A new chat: the agent's portrait and one question, high in the column, so the keyboard never covers them. */
@Composable
private fun EmptyChat(state: ChatUiState) {
    val agent = state.agent
    val home = (state.detail?.session ?: state.session)?.origin == "home"
    BoxWithConstraints(Modifier.fillMaxSize()) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 24.dp).padding(top = maxHeight * 0.12f),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (agent != null) AgentAvatar(agent.avatar, size = 48.dp)
            Text(
                if (home && agent != null) stringResource(R.string.chat_hero_home, agent.name) else stringResource(R.string.chat_hero),
                Modifier.semantics { heading() },
                style = MaterialTheme.typography.headlineMedium,
                textAlign = TextAlign.Center,
            )
        }
    }
}

@Composable
private fun JumpToLatest(newContent: Boolean, onClick: () -> Unit, modifier: Modifier = Modifier) {
    val colors = MaterialTheme.colorScheme
    val jumpLabel = stringResource(if (newContent) R.string.chat_jump_latest_new else R.string.chat_jump_latest)
    Box(modifier) {
        Surface(
            onClick = onClick,
            shape = CircleShape,
            color = colors.surfaceContainerHigh,
            contentColor = colors.onSurface,
            border = BorderStroke(1.dp, colors.outlineVariant),
            shadowElevation = 2.dp,
            modifier = Modifier.size(48.dp).semantics { contentDescription = jumpLabel },
        ) {
            Box(contentAlignment = Alignment.Center) { Icon(ReiIcons.Down, null) }
        }
        if (newContent) {
            Box(Modifier.align(Alignment.TopEnd).padding(4.dp).size(10.dp).background(colors.primary, CircleShape))
        }
    }
}

@Composable
internal fun ChatEmptyContent(
    historyLoaded: Boolean,
    onNewChat: () -> Unit,
    modifier: Modifier = Modifier,
    offline: Boolean = false,
) {
    Column(modifier.fillMaxSize()) {
        ReiTopBar(stringResource(R.string.chat_title))
        EmptyState(
            icon = if (offline && !historyLoaded) ReiIcons.Chat else ReiIcons.Compose,
            title = stringResource(
                when {
                    offline && !historyLoaded -> R.string.chat_offline_uncached_title
                    historyLoaded -> R.string.chat_empty_none_title
                    else -> R.string.chat_empty_loading_title
                },
            ),
            body = when {
                offline && !historyLoaded -> stringResource(R.string.chat_offline_uncached_body)
                historyLoaded -> stringResource(R.string.chat_empty_none_body)
                else -> null
            },
            action = if (historyLoaded && !offline) {
                { Button(onClick = onNewChat, shape = ReiShapes.Pill) { Text(stringResource(R.string.drawer_new_chat)) } }
            } else null,
        )
    }
}

@ReiPreviews
@Composable
private fun ChatEmptyPreview() = ReiScreenPreviewSurface {
    ChatEmptyContent(historyLoaded = true, onNewChat = {})
}

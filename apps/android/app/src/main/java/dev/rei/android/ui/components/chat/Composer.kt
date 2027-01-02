package dev.rei.android.ui.components.chat

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.PlainTooltip
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TooltipAnchorPosition
import androidx.compose.material3.TooltipBox
import androidx.compose.material3.TooltipDefaults
import androidx.compose.material3.rememberTooltipState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.AttachmentRef
import dev.rei.android.data.BusySendMode
import dev.rei.android.data.ChatProfile
import dev.rei.android.data.MessageMention
import dev.rei.android.data.MessageReference
import dev.rei.android.data.SkillOption
import dev.rei.android.feature.chat.ContextChoice
import dev.rei.android.feature.chat.VoiceStatus
import dev.rei.android.feature.chat.VoiceUiState
import dev.rei.android.feature.chat.VoiceWire
import dev.rei.android.feature.chat.matchingContext
import dev.rei.android.ui.UiText
import dev.rei.android.ui.components.ReiIconButton
import dev.rei.android.ui.components.ReiPreviewSurface
import dev.rei.android.ui.components.ReiPreviews
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme
import dev.rei.android.ui.theme.tabular

internal data class SlashMatch(val start: Int, val end: Int, val query: String)

internal fun parseMentionQuery(text: String, cursor: Int, mentions: List<MessageMention>): SlashMatch? {
    if (cursor !in 1..text.length) return null
    val start = text.lastIndexOf('@', cursor - 1)
    if (start < 0 || start > 0 && !text[start - 1].isWhitespace() ||
        mentions.any { start >= it.start && start < it.end }) return null
    val query = text.substring(start + 1, cursor)
    return if ('\n' in query || query.length > 240) null else SlashMatch(start, cursor, query)
}

internal fun BusySendMode.actionLabel(): Int =
    if (this == BusySendMode.Steer) R.string.composer_steer_reply else R.string.composer_queue_reply

internal fun parseSlashQuery(text: String, cursor: Int): SlashMatch? {
    var lead = 0
    while (lead < text.length && text[lead].isWhitespace()) lead++
    if (lead >= text.length || text[lead] != '/') return null
    var end = lead
    while (end < text.length && !text[end].isWhitespace()) end++
    if (cursor <= lead || cursor > end) return null
    return SlashMatch(start = lead, end = end, query = text.substring(lead + 1, end))
}

/** What the composer shows. Everything it needs is here, so it previews and tests without a view model. */
@Immutable
data class ComposerState(
    val draft: String = "",
    /** Bumped when the draft is replaced from outside (cleared by Send, restored after a failure), never while you type. */
    val draftEpoch: Int = 0,
    val attachments: List<AttachmentRef> = emptyList(),
    val skills: List<SkillOption> = emptyList(),
    val uploading: Boolean = false,
    /** A run is active: Send becomes Stop, and a draft brings Send back beside it. */
    val running: Boolean = false,
    /** Messages of yours wait for the run; Stop cancels them too, so the composer says so. */
    val queued: Boolean = false,
    val stopping: Boolean = false,
    /** A send is on its way, or failed and waits for Retry. */
    val sending: Boolean = false,
    /** An approval waits: the field says so and Send waits too. */
    val waitingForAnswer: Boolean = false,
    val agentName: String = "",
    val modelLabel: String? = null,
    val effortLabel: String? = null,
    /** The chat's permission level, shown as a chip; null hides it. */
    val profile: ChatProfile? = null,
    /** Context use, 0–100, once the model has reported: a ring, with the number from [ContextNumberFrom]. */
    val contextPercent: Int? = null,
    val enabled: Boolean = true,
    val mentions: List<MessageMention> = emptyList(),
    val replyTo: MessageReference? = null,
    val attachedLocation: dev.rei.android.data.LocationFix? = null,
    /** The phone is looking for its location, to attach it. */
    val locating: Boolean = false,
    val draftCursor: Int? = null,
    val busySendMode: BusySendMode = BusySendMode.Steer,
    val referenceError: UiText? = null,
    val voice: VoiceUiState = VoiceUiState(),
    val voiceAvailable: Boolean = false,
) {
    val hasContent: Boolean get() = draft.isNotBlank() || attachments.isNotEmpty()
    val canSend: Boolean get() = enabled && hasContent && !uploading && !sending && !waitingForAnswer

    fun placeholder(): UiText = when {
        waitingForAnswer -> UiText.Resource(R.string.composer_waiting_answer)
        agentName.isBlank() -> UiText.Resource(R.string.composer_placeholder_generic)
        else -> UiText.Resource(R.string.composer_placeholder_agent, agentName)
    }
}

/**
 * Tells which changes of the composer's text the owner made. The chat's own draft is not updated while you type, so the
 * text is compared with what was last reported or put there: going back to the first draft, or to nothing, is a change too.
 */
internal class DraftReporter(private var last: String) {
    /** True when [text] is news. */
    fun changed(text: String): Boolean = (text != last).also { last = text }

    /** The text was replaced from outside. */
    fun replaced(text: String) { last = text }
}

/** Context use at which the ring also says its number. */
const val ContextNumberFrom = 70

/**
 * The composer: one bordered box on the card color. Attachments, skills and mentions sit at its top as removable chips;
 * under them a leading `+`, the text, and Send, which becomes Stop while a run is active. A draft written during a run
 * brings Send back beside Stop: a tap does what the saved setting says, a long press offers the other way. Model with
 * effort, permissions and context use sit below, quiet and to the right. The field grows to six lines, then scrolls. The
 * shell pads the chat by the keyboard, so it sits above it.
 */
@Composable
fun Composer(
    state: ComposerState,
    onDraftChange: (String) -> Unit,
    onSend: () -> Unit,
    onStop: () -> Unit,
    onAttach: () -> Unit,
    onRemoveAttachment: (AttachmentRef) -> Unit,
    /** Opens the one sheet for model and reasoning effort. */
    onModel: () -> Unit,
    modifier: Modifier = Modifier,
    onPermissions: () -> Unit = {},
    onContextUsage: () -> Unit = {},
    onRemoveSkill: ((SkillOption) -> Unit)? = null,
    selectedSkills: List<SkillOption> = emptyList(),
    onSelectSkill: ((SkillOption) -> Unit)? = null,
    onLoadSkills: (() -> Unit)? = null,
    onJumpToApproval: (() -> Unit)? = null,
    references: List<ContextChoice> = emptyList(),
    contextLoading: Boolean = false,
    contextError: String? = null,
    onContextRetry: () -> Unit = {},
    onMentionQuery: (Boolean) -> Unit = {},
    onContextSelect: ((ContextChoice, String, Int, Int) -> Unit)? = null,
    onRemoveContext: ((MessageMention, String) -> Unit)? = null,
    onBusySend: ((BusySendMode) -> Unit)? = null,
    onClearReply: (() -> Unit)? = null,
    onJumpToReply: ((String) -> Unit)? = null,
    onRemoveLocation: (() -> Unit)? = null,
    replyFocusTick: Int = 0,
    onVoiceStart: (() -> Unit)? = null,
    onVoiceStop: (() -> Unit)? = null,
    onVoiceCancel: (() -> Unit)? = null,
    onVoiceKeepPreview: (() -> Unit)? = null,
    onVoiceDismissError: (() -> Unit)? = null,
    onSelectionChange: ((Int, Int) -> Unit)? = null,
) {
    val colors = MaterialTheme.colorScheme
    val haptics = LocalHapticFeedback.current
    val focusRequester = remember { FocusRequester() }
    LaunchedEffect(replyFocusTick) {
        if (replyFocusTick > 0) runCatching { focusRequester.requestFocus() }
    }
    val textState = rememberTextFieldState(state.draft)
    var appliedEpoch by rememberSaveable { mutableIntStateOf(state.draftEpoch) }
    val drafts = remember { DraftReporter(textState.text.toString()) }
    val latestOnDraftChange by rememberUpdatedState(onDraftChange)
    val latestOnSelectionChange by rememberUpdatedState(onSelectionChange)

    // The field owns what you type; the draft is taken back from outside only when its epoch advances,
    // so rotation/recreation restores rememberTextFieldState without wiping live edits.
    LaunchedEffect(state.draftEpoch) {
        if (state.draftEpoch != appliedEpoch) {
            appliedEpoch = state.draftEpoch
            drafts.replaced(state.draft)
            if (state.draft != textState.text.toString()) {
                textState.edit {
                    replace(0, length, state.draft)
                    selection = TextRange(state.draftCursor?.coerceIn(0, length) ?: length)
                }
            }
        }
    }
    LaunchedEffect(textState) {
        snapshotFlow { textState.text.toString() }.collect { typed ->
            if (drafts.changed(typed)) latestOnDraftChange(typed)
        }
    }
    LaunchedEffect(textState) {
        snapshotFlow { textState.selection }.collect { sel ->
            latestOnSelectionChange?.invoke(sel.start, sel.end)
        }
    }

    val slashMatch by remember(state.enabled, state.waitingForAnswer) {
        derivedStateOf {
            if (!state.enabled || state.waitingForAnswer) null
            else parseSlashQuery(textState.text.toString(), textState.selection.end)
        }
    }
    LaunchedEffect(slashMatch != null) {
        if (slashMatch != null) onLoadSkills?.invoke()
    }

    val showCompact = slashMatch?.let { "compact".startsWith(it.query, ignoreCase = true) } == true
    val matchingSkills = remember(slashMatch, state.skills, selectedSkills) {
        val q = slashMatch?.query ?: return@remember emptyList()
        state.skills.filter { skill ->
            selectedSkills.none { it.id == skill.id } &&
                (q.isEmpty() || skill.name.contains(q, ignoreCase = true) || skill.description.contains(q, ignoreCase = true))
        }
    }
    val mentionMatch = if (onContextSelect == null || !state.enabled || state.waitingForAnswer) null
    else parseMentionQuery(textState.text.toString(), textState.selection.end, state.mentions)
    var dismissed by remember { mutableStateOf<SlashMatch?>(null) }
    val picker = mentionMatch?.takeUnless { it == dismissed }
    LaunchedEffect(picker != null) { onMentionQuery(picker != null) }
    val matches = remember(picker, references) {
        if (picker == null) emptyList() else references.matchingContext(picker.query.trim())
            .filter { it.available }.sortedBy { !it.title.startsWith(picker.query.trim(), true) }.take(8)
    }
    var highlighted by remember(picker, matches) { mutableIntStateOf(0) }
    fun chooseContext(choice: ContextChoice) {
        val match = picker ?: return
        onContextSelect?.invoke(choice, textState.text.toString(), match.start, match.end)
    }
    fun sendNow(mode: BusySendMode? = null) {
        val typed = textState.text.toString()
        drafts.changed(typed)
        onDraftChange(typed)
        if (mode == null) onSend() else onBusySend?.invoke(mode)
    }

    Column(modifier.fillMaxWidth().padding(horizontal = 12.dp).padding(bottom = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        state.referenceError?.let { StatusBanner(it.asString(), kind = StatusKind.Error) }
        state.voice.error?.let { voiceError ->
            val keepAction = state.voice.keepablePreview?.takeIf { it.isNotBlank() && onVoiceKeepPreview != null }
            StatusBanner(
                text = voiceError,
                kind = StatusKind.Error,
                actionLabel = if (keepAction != null) stringResource(R.string.composer_voice_keep_preview) else null,
                onAction = if (keepAction != null) onVoiceKeepPreview else onVoiceDismissError,
            )
        }
        if (state.waitingForAnswer) {
            Surface(
                onClick = { onJumpToApproval?.invoke() },
                enabled = onJumpToApproval != null,
                shape = ReiShapes.Pill,
                color = colors.tertiaryContainer,
                contentColor = colors.onTertiaryContainer,
                border = BorderStroke(1.dp, ReiTheme.colors.attentionBorder),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(ReiIcons.Shield, null, Modifier.size(18.dp))
                    Text(stringResource(R.string.composer_approval_waiting_jump), Modifier.weight(1f), style = MaterialTheme.typography.labelLarge)
                    Icon(ReiIcons.Forward, null, Modifier.size(18.dp))
                }
            }
        }
        val match = slashMatch
        if (picker != null && (matches.isNotEmpty() || contextLoading || contextError != null || picker.query.isBlank())) {
            Surface(
                shape = ReiShapes.Card, color = ReiTheme.colors.card, border = BorderStroke(1.dp, colors.outlineVariant),
                modifier = Modifier.fillMaxWidth().heightIn(max = 180.dp),
            ) {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    if (contextError != null) StatusBanner(
                        contextError, kind = StatusKind.Error, actionLabel = stringResource(R.string.common_try_again), onAction = onContextRetry,
                    )
                    if (contextLoading || (matches.isEmpty() && contextError == null)) Text(
                        stringResource(if (contextLoading) R.string.composer_context_loading else R.string.composer_no_context),
                        Modifier.padding(12.dp),
                    )
                    matches.forEachIndexed { index, choice ->
                        Surface(color = if (index == highlighted) colors.surfaceContainerHigh else ReiTheme.colors.card) {
                            SlashPopupRow(
                                command = choice.title,
                                summary = stringResource(choice.kind.label),
                                onClick = { chooseContext(choice) },
                            )
                        }
                    }
                }
            }
        }
        if (picker == null && match != null && (showCompact || matchingSkills.isNotEmpty())) {
            Surface(
                shape = ReiShapes.Card,
                color = ReiTheme.colors.card,
                border = BorderStroke(1.dp, colors.outlineVariant),
                shadowElevation = 4.dp,
                modifier = Modifier.fillMaxWidth().heightIn(max = 220.dp),
            ) {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    if (showCompact) {
                        SlashPopupRow(
                            command = "/compact",
                            summary = stringResource(R.string.composer_compact_summary),
                            onClick = {
                                textState.setTextAndPlaceCursorAtEnd("/compact ")
                                onDraftChange("/compact ")
                            },
                        )
                    }
                    matchingSkills.forEachIndexed { index, skill ->
                        if (showCompact || index > 0) HorizontalDivider(color = colors.outlineVariant)
                        SlashPopupRow(
                            command = "/${skill.name}",
                            summary = skill.description.ifBlank { null },
                            onClick = {
                                textState.edit {
                                    val eraseEnd = if (match.end < length && charAt(match.end) == ' ') match.end + 1 else match.end
                                    replace(match.start, eraseEnd, "")
                                }
                                onDraftChange(textState.text.toString())
                                onSelectSkill?.invoke(skill)
                            },
                        )
                    }
                }
            }
        }
        val canSend = state.copy(draft = textState.text.toString()).canSend
        Surface(
            shape = RoundedCornerShape(26.dp),
            color = ReiTheme.colors.card,
            border = BorderStroke(1.dp, colors.outline),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column {
            state.replyTo?.let { ref ->
                val author = if (ref.role == "user") stringResource(R.string.chat_reply_to_you)
                else state.agentName.ifBlank { stringResource(R.string.app_name) }
                ReplyBannerRow(
                    reference = ref,
                    authorName = author,
                    onJump = onJumpToReply?.let { jump -> { jump(ref.messageId) } },
                    onClear = { onClearReply?.invoke() },
                    clearDescription = stringResource(R.string.chat_reply_clear),
                    modifier = Modifier.padding(start = 10.dp, end = 10.dp, top = 10.dp),
                )
            }
            if (state.voice.active) {
                VoiceStatusRow(
                    voice = state.voice,
                    onCancel = { onVoiceCancel?.invoke() },
                )
            }
            if (state.attachments.isNotEmpty() || selectedSkills.isNotEmpty() || state.mentions.isNotEmpty() || state.attachedLocation != null || state.locating || state.uploading) {
                FlowRow(
                    Modifier.fillMaxWidth().heightIn(max = 124.dp).verticalScroll(rememberScrollState()).padding(start = 10.dp, end = 10.dp, top = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (state.locating) AttachmentLabel(stringResource(R.string.location_getting), null, ReiIcons.MapPin)
                    state.attachedLocation?.let { loc ->
                        val label = loc.formatSummary()
                        RemovableChip(ReiIcons.MapPin, label, stringResource(R.string.composer_remove_target, label), { onRemoveLocation?.invoke() })
                    }
                    state.attachments.forEach { file ->
                        RemovableChip(ReiIcons.File, file.name, stringResource(R.string.composer_remove_target, file.name), { onRemoveAttachment(file) })
                    }
                    selectedSkills.forEach { skill ->
                        val command = "/${skill.name}"
                        RemovableChip(ReiIcons.Sparkle, command, stringResource(R.string.composer_remove_target, command), { onRemoveSkill?.invoke(skill) })
                    }
                    state.mentions.forEach { mention ->
                        val icon = when (mention.kind) {
                            "page" -> ReiIcons.Page
                            "space" -> ReiIcons.Spaces
                            "connector" -> ReiIcons.Globe
                            else -> ReiIcons.Chat
                        }
                        RemovableChip(icon, mention.label, stringResource(R.string.composer_remove_target, mention.label)) {
                            onRemoveContext?.invoke(mention, textState.text.toString())
                        }
                    }
                    if (state.uploading) {
                        Text(stringResource(R.string.composer_uploading), Modifier.padding(horizontal = 8.dp, vertical = 8.dp), style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant)
                    }
                }
            }
                Row(Modifier.padding(start = 4.dp, end = 4.dp), verticalAlignment = Alignment.Bottom) {
                    ReiIconButton(ReiIcons.Plus, stringResource(R.string.composer_attach), onAttach, enabled = state.enabled && !state.uploading)
                    Box(Modifier.weight(1f).padding(vertical = 14.dp), contentAlignment = Alignment.CenterStart) {
                        if (textState.text.isEmpty()) {
                            Text(
                                state.placeholder().asString(),
                                Modifier.clearAndSetSemantics {},
                                style = MaterialTheme.typography.bodyLarge,
                                color = colors.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        val messageDesc = stringResource(R.string.composer_placeholder_generic)
                        BasicTextField(
                            state = textState,
                            modifier = Modifier.fillMaxWidth().focusRequester(focusRequester).onPreviewKeyEvent { event ->
                                if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
                                if (picker == null) {
                                    if (event.key == Key.Escape && state.replyTo != null && onClearReply != null) {
                                        onClearReply()
                                        return@onPreviewKeyEvent true
                                    }
                                    return@onPreviewKeyEvent false
                                }
                                when (event.key) {
                                    Key.Escape -> { dismissed = picker; true }
                                    Key.DirectionDown, Key.DirectionUp -> if (matches.isEmpty()) false else {
                                        val delta = if (event.key == Key.DirectionDown) 1 else -1
                                        highlighted = (highlighted + delta + matches.size) % matches.size
                                        true
                                    }
                                    Key.Tab, Key.Enter -> matches.getOrNull(highlighted)?.let { chooseContext(it); true } ?: false
                                    else -> false
                                }
                            }.semantics { contentDescription = messageDesc },
                            enabled = state.enabled && !state.waitingForAnswer,
                            lineLimits = TextFieldLineLimits.MultiLine(maxHeightInLines = 6),
                            textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.onSurface),
                            cursorBrush = SolidColor(colors.primary),
                            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                        )
                    }
                    if (state.voiceAvailable && onVoiceStart != null) {
                        if (state.voice.active) {
                            StopDictatingButton(
                                finalizing = state.voice.status == VoiceStatus.Finalizing,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.ContextClick)
                                    onVoiceStop?.invoke()
                                },
                            )
                        } else {
                            MicButton(
                                enabled = state.enabled && !state.waitingForAnswer && !state.uploading,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.ContextClick)
                                    onVoiceStart()
                                },
                            )
                        }
                    }
                    if (state.running) StopButton(enabled = !state.stopping) {
                        haptics.performHapticFeedback(HapticFeedbackType.ContextClick)
                        onStop()
                    }
                    if (!state.running || (onBusySend != null && canSend)) SendButton(
                        enabled = canSend,
                        mode = state.busySendMode.takeIf { state.running },
                        onSend = { mode ->
                            haptics.performHapticFeedback(HapticFeedbackType.ContextClick)
                            sendNow(mode)
                        },
                    )
                }
            }
        }
        val hints = buildList {
            if (state.running && onBusySend != null && canSend) {
                add(if (state.busySendMode == BusySendMode.Steer) R.string.composer_hint_steer else R.string.composer_hint_queue)
            }
            if (state.running && state.queued) add(R.string.composer_hint_stop)
        }
        hints.forEach {
            Text(
                stringResource(it),
                Modifier.padding(horizontal = 16.dp),
                style = MaterialTheme.typography.bodySmall,
                color = colors.onSurfaceVariant,
            )
        }
        if (state.modelLabel != null || state.profile != null || state.contextPercent != null) {
            val chipScroll = rememberScrollState()
            Box(Modifier.actionRow().fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
                Row(
                    Modifier
                        .graphicsLayer(compositingStrategy = CompositingStrategy.Offscreen)
                        .drawWithContent {
                            drawContent()
                            if (chipScroll.canScrollForward) {
                                val fadePx = 28.dp.toPx()
                                drawRect(
                                    brush = Brush.horizontalGradient(
                                        0f to Color.Transparent,
                                        1f to Color.Black,
                                        startX = (size.width - fadePx).coerceAtLeast(0f),
                                        endX = size.width,
                                    ),
                                    blendMode = BlendMode.DstOut,
                                )
                            }
                        }
                        .horizontalScroll(chipScroll),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    state.modelLabel?.let { model ->
                        val effort = state.effortLabel
                        QuietChip(
                            if (effort == null) stringResource(R.string.composer_model_desc, model)
                            else stringResource(R.string.composer_model_effort_desc, model, effort),
                            model,
                            onModel,
                            detail = effort?.takeUnless { it == stringResource(R.string.composer_effort_default) },
                        )
                    }
                    state.profile?.let {
                        val profileLabel = stringResource(it.labelRes)
                        // YOLO is the level that needs attention, so it takes the ochre text color, as on the web.
                        QuietChip(
                            stringResource(R.string.composer_permissions_desc, profileLabel), profileLabel, onPermissions,
                            tooltip = stringResource(R.string.composer_permissions_tooltip),
                            tint = if (it == ChatProfile.Yolo) colors.onTertiaryContainer else colors.onSurfaceVariant,
                        )
                    }
                    state.contextPercent?.let { ContextRing(it, onContextUsage) }
                }
            }
        }
    }
}

@Composable
private fun contextTint(percent: Int) =
    if (percent >= 90) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant

/** The ring alone: the part of the model's context in use, clockwise from the top. Whoever draws it says the number. */
@Composable
internal fun ContextGauge(percent: Int, modifier: Modifier, width: Dp) {
    val track = MaterialTheme.colorScheme.outlineVariant
    val tint = contextTint(percent)
    Canvas(modifier) {
        val stroke = Stroke(width.toPx(), cap = StrokeCap.Round)
        val inset = stroke.width / 2
        val arc = Size(size.width - stroke.width, size.height - stroke.width)
        drawArc(track, 0f, 360f, false, Offset(inset, inset), arc, style = stroke)
        if (percent > 0) drawArc(tint, -90f, 3.6f * percent.coerceIn(0, 100), false, Offset(inset, inset), arc, style = stroke)
    }
}

/** How full the model's context is. Tap for the breakdown. */
@Composable
private fun ContextRing(percent: Int, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val label = stringResource(R.string.composer_context_desc, percent)
    val tint = contextTint(percent)
    Row(
        Modifier
            .clickable(onClickLabel = stringResource(R.string.chat_context_usage), role = Role.Button, onClick = onClick)
            .sizeIn(minWidth = 48.dp, minHeight = 48.dp)
            .clearAndSetSemantics { contentDescription = label; role = Role.Button; onClick { onClick(); true } }
            .padding(horizontal = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
    ) {
        ContextGauge(percent, Modifier.size(16.dp), 2.5.dp)
        if (percent >= ContextNumberFrom) {
            Text(stringResource(R.string.composer_context_percent, percent), style = MaterialTheme.typography.bodySmall.tabular(), color = tint, maxLines = 1)
        }
    }
}

@Composable
private fun SlashPopupRow(command: String, summary: String?, onClick: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Icon(ReiIcons.Sparkle, null, Modifier.size(18.dp), tint = MaterialTheme.colorScheme.primary)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(command, style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (summary != null) {
                Text(summary, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

/**
 * Send. While a reply runs, [mode] is what a tap does with it: the button's name says so, and a long press (or the
 * TalkBack action) offers the other way for this one message.
 */
@Composable
private fun SendButton(enabled: Boolean, mode: BusySendMode?, onSend: (BusySendMode?) -> Unit) {
    val colors = MaterialTheme.colorScheme
    var options by remember { mutableStateOf(false) }
    val label = stringResource(mode?.actionLabel() ?: R.string.composer_send)
    val optionsLabel = stringResource(R.string.composer_send_options)
    val otherLabel = mode?.let { stringResource(it.alternative.actionLabel()) }
    Box {
        Box(
            Modifier
                .size(48.dp)
                .combinedClickable(
                    enabled = enabled,
                    role = Role.Button,
                    onLongClickLabel = optionsLabel.takeIf { mode != null },
                    onLongClick = if (mode != null) ({ options = true }) else null,
                    onClick = { onSend(mode) },
                )
                .semantics {
                    contentDescription = label
                    if (mode != null && otherLabel != null) {
                        customActions = listOf(CustomAccessibilityAction(otherLabel) { onSend(mode.alternative); true })
                    }
                },
            contentAlignment = Alignment.Center,
        ) {
            Surface(
                shape = CircleShape,
                color = colors.primary,
                contentColor = colors.onPrimary,
                modifier = Modifier.size(40.dp).alpha(if (enabled) 1f else 0.38f),
            ) {
                Box(contentAlignment = Alignment.Center) { Icon(ReiIcons.Send, contentDescription = null, Modifier.size(20.dp)) }
            }
        }
        if (mode != null) DropdownMenu(options, onDismissRequest = { options = false }) {
            listOf(mode, mode.alternative).forEach { choice ->
                DropdownMenuItem(
                    text = { Text(stringResource(choice.actionLabel())) },
                    onClick = { options = false; onSend(choice) },
                )
            }
        }
    }
}

/** Stop: outlined, so it never looks like the way to send. */
@Composable
private fun StopButton(enabled: Boolean, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val label = stringResource(R.string.composer_stop)
    Box(
        Modifier
            .size(48.dp)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        Surface(
            shape = CircleShape,
            color = Color.Transparent,
            contentColor = colors.onSurface,
            border = BorderStroke(1.dp, colors.outline),
            modifier = Modifier.size(40.dp).alpha(if (enabled) 1f else 0.38f),
        ) {
            Box(contentAlignment = Alignment.Center) { Icon(ReiIcons.Stop, contentDescription = null, Modifier.size(18.dp)) }
        }
    }
}

@Composable
private fun MicButton(enabled: Boolean, onClick: () -> Unit) {
    val label = stringResource(R.string.composer_dictate)
    ReiIconButton(
        icon = ReiIcons.Mic,
        contentDescription = label,
        onClick = onClick,
        enabled = enabled,
    )
}

@Composable
private fun StopDictatingButton(finalizing: Boolean, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val label = stringResource(R.string.composer_stop_dictating)
    Box(
        Modifier
            .size(48.dp)
            .clickable(enabled = !finalizing, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        Surface(
            shape = CircleShape,
            color = colors.errorContainer,
            contentColor = colors.onErrorContainer,
            modifier = Modifier.size(40.dp).alpha(if (finalizing) 0.65f else 1f),
        ) {
            Box(contentAlignment = Alignment.Center) {
                if (finalizing) {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = colors.onErrorContainer)
                } else {
                    Icon(ReiIcons.Stop, contentDescription = null, Modifier.size(18.dp))
                }
            }
        }
    }
}

@Composable
private fun VoiceStatusRow(voice: VoiceUiState, onCancel: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val statusText = voice.notice ?: when (voice.status) {
        VoiceStatus.Connecting -> stringResource(R.string.composer_voice_connecting)
        VoiceStatus.Listening -> stringResource(
            if (voice.streaming) R.string.composer_voice_listening else R.string.composer_voice_recording,
        )
        VoiceStatus.Finalizing -> stringResource(R.string.composer_voice_finishing)
        VoiceStatus.Idle -> ""
    }
    Column(
        modifier = Modifier.fillMaxWidth().padding(start = 14.dp, end = 6.dp, top = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            VoiceLevelMeter(
                level = voice.level,
                active = voice.status == VoiceStatus.Listening,
                modifier = Modifier.size(width = 24.dp, height = 16.dp),
            )
            Text(
                statusText,
                modifier = Modifier.weight(1f),
                style = MaterialTheme.typography.labelMedium,
                color = colors.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (voice.status == VoiceStatus.Listening || voice.status == VoiceStatus.Finalizing) {
                Text(
                    VoiceWire.formatElapsed(voice.elapsedMs),
                    style = MaterialTheme.typography.labelMedium.tabular(),
                    color = colors.onSurfaceVariant,
                )
            }
            TextButton(onClick = onCancel) {
                Text(stringResource(R.string.composer_voice_cancel))
            }
        }
        if (voice.interimText.isNotBlank()) {
            Text(
                voice.interimText,
                modifier = Modifier.fillMaxWidth().padding(end = 8.dp, bottom = 4.dp),
                style = MaterialTheme.typography.bodyMedium.copy(fontStyle = FontStyle.Italic),
                color = colors.onSurfaceVariant,
                maxLines = 4,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun VoiceLevelMeter(level: Float, active: Boolean, modifier: Modifier = Modifier) {
    val barColor = if (active) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outlineVariant
    val weights = floatArrayOf(0.55f, 0.9f, 1f, 0.8f, 0.5f)
    Canvas(modifier) {
        val barCount = weights.size
        val gap = 2.dp.toPx()
        val barWidth = ((size.width - gap * (barCount - 1)) / barCount).coerceAtLeast(1f)
        val minHeight = 3.dp.toPx()
        for (i in 0 until barCount) {
            val scale = if (active) (0.2f + level.coerceIn(0f, 1f) * 0.8f * weights[i]) else 0.2f
            val h = (size.height * scale).coerceIn(minHeight, size.height)
            val x = i * (barWidth + gap)
            val y = (size.height - h) / 2f
            drawRoundRect(
                color = barColor,
                topLeft = Offset(x, y),
                size = Size(barWidth, h),
                cornerRadius = CornerRadius(barWidth / 2f, barWidth / 2f),
            )
        }
    }
}

@Composable
private fun RemovableChip(icon: androidx.compose.ui.graphics.vector.ImageVector, label: String, removeDescription: String, onRemove: () -> Unit) {
    Surface(
        shape = ReiShapes.Pill,
        color = ReiTheme.colors.muted,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Row(Modifier.padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Icon(icon, null, Modifier.size(16.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(label, Modifier.widthIn(max = 200.dp), style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
            ReiIconButton(ReiIcons.Close, removeDescription, onRemove, iconSize = 18.dp)
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun QuietChip(
    description: String,
    label: String,
    onClick: () -> Unit,
    /** A second, quieter word: the model's reasoning effort. */
    detail: String? = null,
    tooltip: String? = null,
    tint: Color = MaterialTheme.colorScheme.onSurfaceVariant,
) {
    val changeLabel = stringResource(R.string.composer_change)
    val chip: @Composable () -> Unit = {
        Row(
            Modifier
                .heightIn(min = 48.dp)
                .clickable(onClickLabel = changeLabel, role = Role.Button, onClick = onClick)
                .semantics(mergeDescendants = true) { contentDescription = description }
                .padding(horizontal = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                label,
                Modifier.widthIn(max = 180.dp),
                style = MaterialTheme.typography.labelMedium,
                color = if (detail != null) MaterialTheme.colorScheme.onSurface else tint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (detail != null) Text(detail, style = MaterialTheme.typography.bodySmall, color = tint, maxLines = 1)
        }
    }
    if (tooltip == null) {
        chip()
    } else {
        // A long press names the chip, as it does for icon buttons.
        TooltipBox(
            positionProvider = TooltipDefaults.rememberTooltipPositionProvider(TooltipAnchorPosition.Above),
            tooltip = { PlainTooltip { Text(tooltip) } },
            state = rememberTooltipState(),
            content = chip,
        )
    }
}

@ReiPreviews
@Composable
private fun ComposerPreview() = ReiPreviewSurface {
    Composer(
        state = ComposerState(
            draft = "Summarize the Q3 notes",
            attachments = listOf(AttachmentRef("f1", "v1", "q3-notes.pdf", 240_000L)),
            agentName = "Rei",
            modelLabel = "Claude Sonnet",
            effortLabel = "Medium",
            profile = ChatProfile.Standard,
            contextPercent = 78,
        ),
        onDraftChange = {},
        onSend = {},
        onStop = {},
        onAttach = {},
        onRemoveAttachment = {},
        onModel = {},
    )
}

package dev.rei.android.ui.components.chat

import android.text.format.DateFormat
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.AttachmentRef
import dev.rei.android.data.LocationFix
import dev.rei.android.data.Message
import dev.rei.android.data.MessageMention
import dev.rei.android.data.MessagePart
import dev.rei.android.data.MessageReference
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReplyError
import dev.rei.android.data.SkillOption
import kotlinx.coroutines.launch
import dev.rei.android.ui.components.LocalWorkspaceOpener
import dev.rei.android.ui.components.webAddresses
import dev.rei.android.ui.components.ReiIconButton
import dev.rei.android.ui.components.ReiPreviewSurface
import dev.rei.android.ui.components.ReiPreviews
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.components.markdown.MarkdownPicture
import dev.rei.android.ui.components.markdown.ReiMarkdown
import dev.rei.android.ui.components.markdown.openExternalLink
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.LocalMotionScale
import dev.rei.android.ui.theme.ReiEnter
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme
import dev.rei.android.ui.theme.arrive
import dev.rei.android.ui.theme.tabular
import java.util.Date
import kotlin.math.roundToInt

/** Lines of your own message shown before Show more. */
private const val CollapsedLines = 6

/** What the row under your message offers. A null action is not shown; the long-press sheet keeps the rest. */
@Immutable
data class UserActions(
    val onCopy: () -> Unit,
    val onReply: (() -> Unit)? = null,
    val onEdit: (() -> Unit)? = null,
    val onSwitchVersion: ((next: Boolean) -> Unit)? = null,
    /** Puts a message that never ran back in the composer. */
    val onUseDraft: (() -> Unit)? = null,
    /** Promotes a queued user message so it steers the running reply. */
    val onSteer: (() -> Unit)? = null,
    val steeringInFlight: Boolean = false,
)

/**
 * Wraps a message row so a horizontal pull toward the reading direction selects it as a reply target,
 * with haptic confirmation and a fading reply glyph at the leading edge.
 */
@Composable
private fun SwipeToReplyContainer(
    enabled: Boolean,
    onReply: () -> Unit,
    content: @Composable () -> Unit,
) {
    if (!enabled) {
        content()
        return
    }
    val density = LocalDensity.current
    val layoutDirection = LocalLayoutDirection.current
    val direction = if (layoutDirection == LayoutDirection.Rtl) -1f else 1f
    val haptics = LocalHapticFeedback.current
    val motionScale = LocalMotionScale.current
    val scope = rememberCoroutineScope()
    val offset = remember { Animatable(0f) }
    val thresholdPx = with(density) { 56.dp.toPx() }
    val maxPullPx = with(density) { 72.dp.toPx() }
    var triggered by remember { mutableStateOf(false) }
    // The callback is new for every word of a streaming reply; a gesture under way must outlive that.
    val latestOnReply by rememberUpdatedState(onReply)

    Box(
        Modifier
            .fillMaxWidth()
            .pointerInput(direction) {
                try {
                    detectHorizontalDragGestures(
                        onDragStart = { triggered = false },
                        onDragEnd = {
                            val fire = triggered
                            triggered = false
                            if (fire) latestOnReply()
                            scope.launch {
                                if (motionScale <= 0f) offset.snapTo(0f)
                                else offset.animateTo(0f, spring(dampingRatio = 0.75f, stiffness = 450f))
                            }
                        },
                        onDragCancel = {
                            triggered = false
                            scope.launch {
                                if (motionScale <= 0f) offset.snapTo(0f)
                                else offset.animateTo(0f, spring(dampingRatio = 0.75f, stiffness = 450f))
                            }
                        },
                        onHorizontalDrag = { change, dragAmount ->
                            val nextRaw = offset.value + dragAmount * direction
                            if (nextRaw <= 0f && offset.value <= 0f) return@detectHorizontalDragGestures
                            change.consume()
                            val clamped = if (nextRaw <= thresholdPx) {
                                nextRaw.coerceAtLeast(0f)
                            } else {
                                (thresholdPx + (nextRaw - thresholdPx) * 0.35f).coerceAtMost(maxPullPx)
                            }
                            scope.launch { offset.snapTo(clamped) }
                            if (!triggered && clamped >= thresholdPx) {
                                triggered = true
                                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                            }
                        },
                    )
                } finally {
                    // A gesture that is cut off gets neither an end nor a cancel; the bubble must not stay aside.
                    triggered = false
                    scope.launch { offset.snapTo(0f) }
                }
            },
    ) {
        val progress = (offset.value / thresholdPx).coerceIn(0f, 1f)
        if (progress > 0.02f) {
            Surface(
                shape = CircleShape,
                color = MaterialTheme.colorScheme.secondaryContainer,
                contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
                modifier = Modifier
                    .align(Alignment.CenterStart)
                    .padding(start = 8.dp)
                    .size(32.dp)
                    .graphicsLayer {
                        alpha = progress
                        val scale = 0.7f + 0.3f * progress
                        scaleX = scale
                        scaleY = scale
                    },
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(ReiIcons.Reply, contentDescription = null, modifier = Modifier.size(16.dp))
                }
            }
        }
        Box(
            Modifier
                .fillMaxWidth()
                .graphicsLayer { translationX = offset.value * direction },
        ) {
            content()
        }
    }
}

/** Quoted reference block shown at the top of a user or pending bubble. */
@Composable
internal fun ReplyQuoteBlock(
    reference: MessageReference,
    authorName: String,
    onClick: (() -> Unit)?,
    modifier: Modifier = Modifier,
) {
    val colors = MaterialTheme.colorScheme
    val jumpDesc = stringResource(R.string.chat_reply_jump)
    Surface(
        onClick = { onClick?.invoke() },
        enabled = onClick != null,
        shape = RoundedCornerShape(12.dp),
        color = colors.surface.copy(alpha = 0.65f),
        modifier = modifier.fillMaxWidth().then(
            if (onClick != null) Modifier.semantics { contentDescription = "$jumpDesc: $authorName" } else Modifier,
        ),
    ) {
        Row(
            Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(Modifier.width(3.dp).height(28.dp).drawBehind { drawRoundRect(colors.primary) })
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(
                    authorName,
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    reference.preview.ifBlank { stringResource(R.string.chat_title) },
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

/** Reply banner shared between the composer and EditMessageSheet. */
@Composable
internal fun ReplyBannerRow(
    reference: MessageReference,
    authorName: String,
    onJump: (() -> Unit)?,
    onClear: () -> Unit,
    clearDescription: String,
    modifier: Modifier = Modifier,
) {
    val colors = MaterialTheme.colorScheme
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = colors.surfaceContainerHigh,
        border = BorderStroke(1.dp, colors.outlineVariant),
        modifier = modifier.fillMaxWidth(),
    ) {
        Row(
            Modifier.padding(start = 10.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            val content: @Composable () -> Unit = {
                Row(
                    Modifier.padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Box(Modifier.width(3.dp).height(28.dp).drawBehind { drawRoundRect(colors.primary) })
                    Column(Modifier.weight(1f)) {
                        Text(
                            stringResource(R.string.chat_reply_banner_title, authorName),
                            style = MaterialTheme.typography.labelMedium,
                            color = colors.onSurface,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            reference.preview.ifBlank { stringResource(R.string.chat_title) },
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
            if (onJump != null) {
                Box(Modifier.weight(1f).clickable(role = Role.Button, onClick = onJump)) { content() }
            } else {
                Box(Modifier.weight(1f)) { content() }
            }
            ReiIconButton(ReiIcons.Close, clearDescription, onClear, tint = colors.onSurfaceVariant, iconSize = 18.dp)
        }
    }
}

/**
 * Your message: on the right, with its skills and attachments inside and its actions under it. No arrival animation: you
 * just wrote it.
 */
@Composable
fun UserBubble(
    message: Message,
    onLongPress: () -> Unit,
    modifier: Modifier = Modifier,
    highlighted: Boolean = false,
    onOpenAttachment: (AttachmentRef) -> Unit = {},
    steering: Boolean = false,
    actions: UserActions? = null,
    agentName: String = "",
    onClickReplyTo: ((String) -> Unit)? = null,
    onCard: Boolean = false,
) {
    val latestOnLongPress by rememberUpdatedState(onLongPress)
    val haptics = LocalHapticFeedback.current
    val flash = rememberFlash(highlighted)
    val colors = MaterialTheme.colorScheme
    val context = LocalContext.current
    val opener = LocalWorkspaceOpener.current
    val optionsLabel = stringResource(R.string.chat_msg_options)
    val inlineMentions = remember(message.text, message.mentions) { messageMentionSpans(message.text, message.mentions) }
    val extraMentions = remember(message.text, message.mentions, inlineMentions) {
        val inlineKeys = inlineMentions.map { it.kind to it.id }.toSet()
        message.mentions.filter { mention ->
            (mention.kind == "space" || mention.kind == "page") &&
                (mention.kind to mention.id) !in inlineKeys
        }.distinctBy { it.kind to it.id }
    }
    fun openMention(mention: MessageMention) {
        when (mention.kind) {
            "space" -> opener?.openSpace(mention.id)
            "page" -> opener?.openPage(mention.id)
            "file" -> opener?.openFile(mention.id)
        }
    }
    val mentionStyle = TextLinkStyles(
        style = SpanStyle(
            color = colors.primary, background = colors.secondaryContainer,
            fontWeight = FontWeight.Medium, textDecoration = TextDecoration.None,
        ),
    )
    val linkStyle = TextLinkStyles(style = SpanStyle(textDecoration = TextDecoration.Underline))
    val body = remember(message.text, inlineMentions, colors, opener, context) {
        buildAnnotatedString {
            append(message.text)
            for (mention in inlineMentions) addLink(
                LinkAnnotation.Clickable("mention-${mention.kind}-${mention.id}-${mention.start}", mentionStyle) { openMention(mention) },
                mention.start, mention.end,
            )
            for (link in webLinkSpans(message.text)) {
                if (inlineMentions.any { link.first < it.end && it.start <= link.last }) continue
                val address = message.text.substring(link)
                addLink(
                    LinkAnnotation.Clickable("link-${link.first}", linkStyle) { openExternalLink(context, address) },
                    link.first, link.last + 1,
                )
            }
        }
    }
    val mentionActions = mutableListOf<CustomAccessibilityAction>()
    for (mention in inlineMentions + extraMentions) {
        val label = stringResource(
            if (mention.kind == "space") R.string.chat_mention_open_space else R.string.chat_mention_open_page,
            mention.label,
        )
        mentionActions += CustomAccessibilityAction(label) { openMention(mention); true }
    }
    val replyLabel = stringResource(R.string.chat_msg_reply)
    val steerLabel = stringResource(R.string.chat_msg_steer)
    SwipeToReplyContainer(
        enabled = actions?.onReply != null,
        onReply = { actions?.onReply?.invoke() },
    ) {
    Column(modifier.fillMaxWidth(), horizontalAlignment = Alignment.End) {
        val bubbleColor = if (onCard) ReiTheme.colors.userBubbleOnCard else ReiTheme.colors.userBubble
        Surface(
            shape = ReiShapes.Bubble,
            color = lerp(bubbleColor, colors.tertiaryContainer, flash),
            contentColor = colors.onSurface,
            modifier = Modifier
                .mineWidth()
                .semantics {
                    customActions = buildList {
                        add(CustomAccessibilityAction(optionsLabel) { onLongPress(); true })
                        actions?.onReply?.let { reply -> add(CustomAccessibilityAction(replyLabel) { reply(); true }) }
                        actions?.onSteer?.let { steer -> add(CustomAccessibilityAction(steerLabel) { steer(); true }) }
                        addAll(mentionActions)
                    }
                }
                .pointerInput(Unit) {
                    detectTapGestures(onLongPress = {
                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                        latestOnLongPress()
                    })
                },
        ) {
            Column(Modifier.padding(horizontal = 16.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                message.replyTo?.let { ref ->
                    val author = if (ref.role == "user") stringResource(R.string.chat_reply_to_you)
                    else agentName.ifBlank { stringResource(R.string.app_name) }
                    ReplyQuoteBlock(
                        reference = ref,
                        authorName = author,
                        onClick = onClickReplyTo?.let { jump -> { jump(ref.messageId) } },
                    )
                }
                if (message.skills.isNotEmpty()) {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        message.skills.forEach { skill -> AttachmentLabel("/${skill.name}", null, ReiIcons.Sparkle) }
                    }
                }
                message.location?.let { loc ->
                    AttachmentLabel(loc.formatSummary(), null, ReiIcons.MapPin)
                }
                if (message.text.isNotBlank()) ClampedText(body, message.id)
                if (extraMentions.isNotEmpty()) {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        extraMentions.forEach { mention -> MentionPill(mention) { openMention(mention) } }
                    }
                }
                pairAttachments(message.attachments, message.fileReferences).forEach { (label, file) ->
                    AttachmentLabel(label, if (file != null) ({ onOpenAttachment(file) }) else null)
                }
            }
        }
        val status = userMessageStatusRes(message.status, steering)
        if (status != null) MessageStatus(stringResource(status))
        if (actions != null) UserActionRow(message, actions)
    }
    }
}

internal fun userMessageStatusRes(status: String, steering: Boolean): Int? = when {
    status == "aborted" -> R.string.chat_msg_cancelled
    status == "pending" && steering -> R.string.chat_msg_steering
    status == "pending" -> R.string.chat_msg_queued
    else -> null
}

/** The quiet word under your message: Queued, Steering, Sending…, Cancelled before running. */
@Composable
private fun MessageStatus(text: String) {
    Text(
        text,
        Modifier.padding(top = 6.dp, end = 4.dp),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

/** Your text as you typed it, cut at [CollapsedLines] with Show more when it runs longer. */
@Composable
private fun ClampedText(text: AnnotatedString, key: String) {
    var expanded by rememberSaveable(key) { mutableStateOf(false) }
    var overflows by remember(text) { mutableStateOf(false) }
    Text(
        text,
        style = MaterialTheme.typography.bodyLarge,
        maxLines = if (expanded) Int.MAX_VALUE else CollapsedLines,
        overflow = TextOverflow.Ellipsis,
        onTextLayout = { if (!expanded) overflows = it.hasVisualOverflow },
    )
    if (overflows || expanded) {
        Text(
            stringResource(if (expanded) R.string.chat_msg_show_less else R.string.chat_msg_show_more),
            Modifier
                .actionRow()
                .clickable(role = Role.Button) { expanded = !expanded }
                .heightIn(min = 48.dp)
                .wrapContentHeight(),
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun UserActionRow(message: Message, actions: UserActions) {
    val quiet = MaterialTheme.colorScheme.onSurfaceVariant
    Row(
        Modifier
            .padding(top = 4.dp)
            .actionRow(trim = MessageActionRowTrim)
            .offset(x = MessageActionEdgeOffset),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        val versions = message.versions
        val switch = actions.onSwitchVersion
        if (versions != null) {
            if (switch != null) MessageActionButton(
                ReiIcons.Back, stringResource(R.string.chat_msg_version_prev), { switch(false) },
                enabled = versions.index > 1, tint = quiet,
            )
            val versionDesc = stringResource(R.string.chat_msg_version_of, versions.index, versions.count)
            Text(
                stringResource(R.string.chat_msg_version_ratio, versions.index, versions.count),
                Modifier
                    .padding(start = if (switch != null) 2.dp else 0.dp, end = if (switch != null) 2.dp else 8.dp)
                    .semantics { contentDescription = versionDesc },
                style = MaterialTheme.typography.bodySmall.tabular(),
                color = quiet,
            )
            if (switch != null) MessageActionButton(
                ReiIcons.Forward, stringResource(R.string.chat_msg_version_next), { switch(true) },
                enabled = versions.index < versions.count, tint = quiet,
            )
        }
        actions.onUseDraft?.let { use ->
            TextButton(onClick = use, modifier = Modifier.heightIn(min = 48.dp)) {
                Text(stringResource(R.string.chat_msg_use_draft), color = quiet)
            }
        }
        actions.onSteer?.let { steer ->
            TextButton(
                onClick = steer,
                enabled = !actions.steeringInFlight,
                modifier = Modifier.heightIn(min = 48.dp),
            ) {
                Text(
                    stringResource(
                        if (actions.steeringInFlight) R.string.chat_msg_steering_progress else R.string.chat_msg_steer,
                    ),
                    color = quiet,
                )
            }
        }
        actions.onReply?.let { MessageActionButton(ReiIcons.Reply, stringResource(R.string.chat_msg_reply), it, tint = quiet) }
        actions.onEdit?.let { MessageActionButton(ReiIcons.Edit, stringResource(R.string.common_edit), it, tint = quiet) }
        if (message.text.isNotBlank()) CopyButton(actions.onCopy)
    }
}

/** Web addresses in what you typed, without the punctuation that ends the sentence around them. */
internal fun webLinkSpans(text: String): List<IntRange> = webAddresses(text).mapNotNull { match ->
    var end = match.range.last
    while (end > match.range.first) {
        val last = text[end]
        val unopened = last == ')' && text.substring(match.range.first, end + 1).let { part -> part.count { it == ')' } > part.count { it == '(' } }
        if (last in ".,;:!?'\u2019\u201D]" || unopened) end-- else break
    }
    (match.range.first..end).takeIf { text.substring(it).substringAfter("://").isNotEmpty() }
}.toList()

/** Mentions whose encoded span is exactly `@label` in [text]; malformed, overlapping, or unsupported entries are skipped. */
internal fun messageMentionSpans(text: String, mentions: List<MessageMention>): List<MessageMention> {
    val valid = mutableListOf<MessageMention>()
    var cursor = 0
    for (mention in mentions.sortedBy { it.start }) {
        if (mention.kind != "space" && mention.kind != "page") continue
        if (mention.start < cursor || mention.start >= mention.end || mention.end > text.length) continue
        if (text.substring(mention.start, mention.end) != "@${mention.label}") continue
        valid += mention
        cursor = mention.end
    }
    return valid
}

/** A mention the body did not already show inline; a 48dp pill so the reference stays tappable and readable. */
@Composable
private fun MentionPill(mention: MessageMention, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Surface(
        onClick = onClick,
        modifier = Modifier.heightIn(min = 48.dp).semantics { role = Role.Button },
        shape = ReiShapes.Pill,
        color = colors.secondaryContainer,
        contentColor = colors.onSecondaryContainer,
        border = BorderStroke(1.dp, colors.outlineVariant),
    ) {
        Row(
            Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(
                if (mention.kind == "space") ReiIcons.Spaces else ReiIcons.Page,
                contentDescription = null,
                modifier = Modifier.size(16.dp),
            )
            Text(
                "@${mention.label}",
                style = MaterialTheme.typography.labelLarge,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = 220.dp),
            )
        }
    }
}

/** A message that has not reached the transcript: sending, or failed with Retry and Discard under it. */
@Composable
fun PendingBubble(
    text: String,
    attachments: List<AttachmentRef>,
    failed: Boolean,
    error: String?,
    onRetry: () -> Unit,
    onDiscard: () -> Unit,
    modifier: Modifier = Modifier,
    whenBusy: dev.rei.android.data.BusySendMode? = null,
    skills: List<SkillOption> = emptyList(),
    replyTo: MessageReference? = null,
    agentName: String = "",
    onCard: Boolean = false,
    location: LocationFix? = null,
) {
    val colors = MaterialTheme.colorScheme
    val bubbleColor = if (onCard) ReiTheme.colors.userBubbleOnCard else ReiTheme.colors.userBubble
    Column(modifier.fillMaxWidth(), horizontalAlignment = Alignment.End) {
        Surface(Modifier.mineWidth(), shape = ReiShapes.Bubble, color = bubbleColor) {
            Column(Modifier.padding(horizontal = 16.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                replyTo?.let { ref ->
                    val author = if (ref.role == "user") stringResource(R.string.chat_reply_to_you)
                    else agentName.ifBlank { stringResource(R.string.app_name) }
                    ReplyQuoteBlock(reference = ref, authorName = author, onClick = null)
                }
                if (skills.isNotEmpty()) {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        skills.forEach { skill -> AttachmentLabel("/${skill.name}", null, ReiIcons.Sparkle) }
                    }
                }
                location?.let { AttachmentLabel(it.formatSummary(), null, ReiIcons.MapPin) }
                if (text.isNotBlank()) ClampedText(AnnotatedString(text), "pending")
                attachments.forEach { AttachmentLabel(it.name, null) }
            }
        }
        if (failed) {
            Text(
                error ?: stringResource(R.string.chat_msg_not_sent),
                Modifier.padding(top = 6.dp, end = 4.dp).semantics { liveRegion = LiveRegionMode.Assertive },
                style = MaterialTheme.typography.bodySmall,
                color = colors.error,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                TextButton(onClick = onDiscard, modifier = Modifier.heightIn(min = 48.dp)) { Text(stringResource(R.string.common_discard)) }
                TextButton(onClick = onRetry, modifier = Modifier.heightIn(min = 48.dp)) { Text(stringResource(R.string.common_retry)) }
            }
        } else {
            MessageStatus(stringResource(when (whenBusy) {
                dev.rei.android.data.BusySendMode.Steer -> R.string.chat_msg_steering
                dev.rei.android.data.BusySendMode.Queue -> R.string.chat_msg_queued
                null -> R.string.chat_msg_sending
            }))
        }
    }
}

/**
 * What the row under a finished reply offers: Copy, Branch, and in Detail mode Fork and Inspect. A null action is not
 * shown; Retry and Select text live in the long-press sheet.
 */
@Immutable
data class ReplyActions(
    val onCopy: () -> Unit,
    val onReply: (() -> Unit)? = null,
    val onInspect: (() -> Unit)? = null,
    /** Opens the branch straight away. */
    val onBranch: (() -> Unit)? = null,
    /** Asks first. */
    val onFork: (() -> Unit)? = null,
)

/** Each attachment's name with its file, in order: two files may have the same name. */
internal fun pairAttachments(names: List<String>, files: List<AttachmentRef>): List<Pair<String, AttachmentRef?>> {
    val remaining = files.toMutableList()
    return names.map { name ->
        val at = remaining.indexOfFirst { it.name == name }
        name to if (at >= 0) remaining.removeAt(at) else null
    }
}

internal data class AssistantAttachmentItem(
    val name: String,
    val reference: AttachmentRef?,
    val isImage: Boolean,
)

private val inlineFileEmbedPattern = Regex("""!\[[^\]]*]\(\s*file:([A-Za-z0-9_-]+)(?:@([A-Za-z0-9_-]+))?[^)]*\)""")

/**
 * Assistant attachments to display beneath a reply, skipping image attachments that the reply already renders inline
 * via `![...](file:...)`. Non-image attachments and unmatched names stay visible.
 */
internal fun visibleAssistantAttachments(
    text: String,
    parts: List<MessagePart>,
    attachments: List<String>,
    fileReferences: List<AttachmentRef>,
): List<AssistantAttachmentItem> {
    if (attachments.isEmpty() && fileReferences.isEmpty()) return emptyList()
    val markdown = parts.filterIsInstance<MessagePart.Text>().joinToString("\n") { it.text }.ifEmpty { text }
    val embeds = if (markdown.contains("file:")) {
        inlineFileEmbedPattern.findAll(markdown).map { match ->
            match.groupValues[1] to match.groupValues[2].ifEmpty { null }
        }.toList()
    } else emptyList()
    val named = pairAttachments(attachments, fileReferences)
    val paired = (named + (fileReferences - named.mapNotNull { it.second }.toSet()).map { it.name to it }).map { (name, ref) ->
        AssistantAttachmentItem(name = name, reference = ref, isImage = ref?.mediaType?.startsWith("image/", ignoreCase = true) == true)
    }
    return paired.filterNot { item ->
        val ref = item.reference
        item.isImage && ref != null && embeds.any { (fileId, versionId) ->
            fileId == ref.fileId && (versionId == null || versionId == ref.versionId)
        }
    }
}

/**
 * The assistant's reply, on the left: each text part in its own bubble, as wide as it needs, with Surfaces between them at
 * full width. Text appears in place while [streaming], with a caret. Content arrives with `rise`; [actions] shows once the
 * reply is finished.
 */
@Composable
fun AssistantBubble(
    message: Message?,
    text: String,
    api: ReiApi?,
    sessionId: String,
    agentName: String,
    onLongPress: () -> Unit,
    modifier: Modifier = Modifier,
    streaming: Boolean = false,
    highlighted: Boolean = false,
    actions: ReplyActions? = null,
    showDetails: Boolean = false,
    outputTokensPerSecond: Double? = null,
    /** More of the reply follows under an approval card, so the finished line and actions wait for its last piece. */
    continues: Boolean = false,
    onOpenAttachment: ((AttachmentRef) -> Unit)? = null,
) {
    val colors = MaterialTheme.colorScheme
    val opener = LocalWorkspaceOpener.current
    val openAttachment: (AttachmentRef) -> Unit = onOpenAttachment ?: { ref -> opener?.openFile(ref.fileId, ref.versionId) }
    val failed = message?.status == "error"
    val parts = message?.parts.orEmpty()
    val visibleAttachments = remember(message, text, continues) {
        if (continues || message == null) emptyList()
        else visibleAssistantAttachments(text, message.parts, message.attachments, message.fileReferences)
    }
    val hasContent = text.isNotBlank() || parts.isNotEmpty() || visibleAttachments.isNotEmpty()
    SwipeToReplyContainer(
        enabled = !streaming && !continues && actions?.onReply != null,
        onReply = { actions?.onReply?.invoke() },
    ) {
    Column(modifier.fillMaxWidth().arrive(ReiEnter.Rise), horizontalAlignment = Alignment.Start) {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (parts.isEmpty()) {
                if (text.isNotBlank()) ReplyBubble(text, api, streaming, highlighted, streaming, actions, onLongPress)
            } else parts.forEachIndexed { index, part ->
                when (part) {
                    is MessagePart.Text -> if (part.text.isNotBlank()) {
                        ReplyBubble(part.text, api, streaming && index == parts.lastIndex, highlighted, streaming, actions, onLongPress)
                    }
                    is MessagePart.Surface -> if (api != null) InlineSurface(api, sessionId, part.value, detail = showDetails)
                }
            }
            if (visibleAttachments.isNotEmpty()) {
                val (imageCards, fileCards) = visibleAttachments.partition { it.isImage && api != null && it.reference != null }
                if (imageCards.isNotEmpty() && api != null) {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        imageCards.forEach { item ->
                            val ref = item.reference ?: return@forEach
                            Box(Modifier.widthIn(max = 360.dp)) {
                                MarkdownPicture(api, "file:${ref.fileId}@${ref.versionId}", item.name)
                            }
                        }
                    }
                }
                if (fileCards.isNotEmpty()) {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        fileCards.forEach { item ->
                            AttachmentLabel(
                                item.name,
                                item.reference?.let { ref -> { openAttachment(ref) } },
                                if (item.isImage) ReiIcons.Image else ReiIcons.File,
                            )
                        }
                    }
                }
            }
        }
        if (failed) {
            StatusBanner(
                replyErrorText(message?.error),
                Modifier.padding(top = if (hasContent) 8.dp else 0.dp).widthIn(max = 640.dp),
                kind = StatusKind.Error,
            )
        } else if (message?.status == "aborted") {
            Text(stringResource(R.string.chat_msg_stopped), Modifier.padding(start = 4.dp, top = 6.dp), style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
        }
        if (!streaming && !continues && message != null) ReplyFooter(message, actions?.takeIf { hasContent }, outputTokensPerSecond)
    }
    }
}

@Composable
private fun ReplyBubble(
    text: String,
    api: ReiApi?,
    caret: Boolean,
    highlighted: Boolean,
    streaming: Boolean,
    actions: ReplyActions?,
    onLongPress: () -> Unit,
) {
    val latestOnLongPress by rememberUpdatedState(onLongPress)
    val haptics = LocalHapticFeedback.current
    val colors = MaterialTheme.colorScheme
    val optionsLabel = stringResource(R.string.chat_msg_options)
    val copyLabel = stringResource(R.string.common_copy)
    val replyLabel = stringResource(R.string.chat_msg_reply)
    val steerLabel = stringResource(R.string.chat_msg_steer)
    val branchLabel = stringResource(R.string.chat_msg_branch)
    val forkLabel = stringResource(R.string.chat_msg_fork)
    val inspectLabel = stringResource(R.string.chat_msg_inspect)
    Surface(
        shape = ReiShapes.Bubble,
        color = lerp(ReiTheme.colors.muted, colors.tertiaryContainer, rememberFlash(highlighted)),
        contentColor = colors.onSurface,
        modifier = Modifier
            .semantics {
                customActions = buildList {
                    add(CustomAccessibilityAction(optionsLabel) { onLongPress(); true })
                    if (!streaming && actions != null) {
                        add(CustomAccessibilityAction(copyLabel) { actions.onCopy(); true })
                        actions.onReply?.let { reply -> add(CustomAccessibilityAction(replyLabel) { reply(); true }) }
                        actions.onBranch?.let { branch -> add(CustomAccessibilityAction(branchLabel) { branch(); true }) }
                        actions.onFork?.let { fork -> add(CustomAccessibilityAction(forkLabel) { fork(); true }) }
                        actions.onInspect?.let { inspect -> add(CustomAccessibilityAction(inspectLabel) { inspect(); true }) }
                    }
                }
            }
            .pointerInput(Unit) {
                detectTapGestures(onLongPress = {
                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                    latestOnLongPress()
                })
            },
    ) {
        ReiMarkdown(text, api, Modifier.padding(horizontal = 16.dp, vertical = 12.dp), caret = caret)
    }
}

/** When the reply finished, then its actions on a row of their own. */
@Composable
private fun ReplyFooter(message: Message, actions: ReplyActions?, outputTokensPerSecond: Double?) {
    val colors = MaterialTheme.colorScheme
    val finished = message.finishedAt?.takeIf { message.status == "complete" || message.status == "aborted" || message.status == "error" }
    if (finished == null && actions == null) return
    Column(Modifier.padding(top = 6.dp)) {
        if (finished != null) {
            val context = LocalContext.current
            val date = Date(finished)
            val timestamp = stringResource(
                R.string.chat_msg_finished_at,
                DateFormat.getMediumDateFormat(context).format(date),
                DateFormat.getTimeFormat(context).format(date),
            )
            val footer = if (outputTokensPerSecond == null) timestamp else stringResource(
                R.string.chat_msg_finished_with_throughput,
                timestamp,
                stringResource(R.string.output_tokens_per_second, outputTokensPerSecond),
            )
            Text(
                footer,
                Modifier.padding(start = 4.dp, end = 4.dp),
                style = MaterialTheme.typography.bodySmall,
                color = colors.onSurfaceVariant,
            )
        }
        // Moved back by the slot's extra inset, so the first icon lines up with the time above it.
        if (actions != null) Row(
            Modifier
                .padding(top = if (finished != null) 2.dp else 0.dp)
                .actionRow(trim = MessageActionRowTrim)
                .offset(x = -MessageActionEdgeOffset),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            val quiet = colors.onSurfaceVariant
            if (message.text.isNotBlank()) CopyButton(actions.onCopy)
            actions.onReply?.let { MessageActionButton(ReiIcons.Reply, stringResource(R.string.chat_msg_reply), it, tint = quiet) }
            actions.onBranch?.let { MessageActionButton(ReiIcons.Branch, stringResource(R.string.chat_msg_branch), it, tint = quiet) }
            actions.onFork?.let { MessageActionButton(ReiIcons.Branch, stringResource(R.string.chat_msg_fork), it, tint = quiet) }
            actions.onInspect?.let { MessageActionButton(ReiIcons.Eye, stringResource(R.string.chat_msg_inspect), it, tint = quiet) }
        }
    }
}

/** The way on after a failed run. [error] is null when the reply above already says why it failed. */
@Composable
fun ContinueRun(error: ReplyError?, onContinue: () -> Unit, modifier: Modifier = Modifier) {
    Column(modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (error != null) StatusBanner(replyErrorText(error), Modifier.widthIn(max = 640.dp), kind = StatusKind.Error)
        FilledTonalButton(onClick = onContinue, modifier = Modifier.heightIn(min = 48.dp)) { Text(stringResource(R.string.chat_msg_continue)) }
    }
}

/** The server's sentence, except where the app has its own wording for a stable code (as on web). */
@Composable
private fun replyErrorText(error: ReplyError?): String =
    if (error?.code == "loop_guard") stringResource(R.string.chat_msg_loop_guard)
    else error?.message?.takeIf(String::isNotBlank) ?: stringResource(R.string.chat_msg_reply_failed)

/** Copy, with a check in its place for a moment once it worked. */
@Composable
private fun CopyButton(onCopy: () -> Unit) {
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            kotlinx.coroutines.delay(1500)
            copied = false
        }
    }
    MessageActionButton(
        icon = if (copied) ReiIcons.Check else ReiIcons.Copy,
        contentDescription = stringResource(if (copied) R.string.common_copied else R.string.common_copy),
        onClick = {
            onCopy()
            copied = true
        },
        tint = if (copied) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

/** Compact icon action for message footers: keeps icons close and aligned with bubble text without inflating row gaps. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun MessageActionButton(
    icon: ImageVector,
    contentDescription: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    tint: Color = Color.Unspecified,
) {
    val baseTint = if (tint == Color.Unspecified) LocalContentColor.current else tint
    TooltipBox(
        positionProvider = TooltipDefaults.rememberTooltipPositionProvider(TooltipAnchorPosition.Above),
        tooltip = { PlainTooltip { Text(contentDescription) } },
        state = rememberTooltipState(),
    ) {
        Box(
            modifier = modifier
                .size(MessageActionSlotSize)
                .clip(CircleShape)
                .clickable(enabled = enabled, role = Role.Button, onClick = onClick),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                icon,
                contentDescription = contentDescription,
                tint = if (enabled) baseTint else baseTint.copy(alpha = 0.38f),
                modifier = Modifier.size(MessageActionIconSize),
            )
        }
    }
}

internal val MessageActionSlotSize = 36.dp
private val MessageActionIconSize = 16.dp
/** Trims the 36dp footer slot to 20dp in layout while keeping its full touch height. */
private val MessageActionRowTrim = 16.dp
/** Shifts the 16dp icon from its 10dp slot inset to 4dp inside the bubble edge, matching footer text. */
private val MessageActionEdgeOffset = 6.dp

/** A system line in the transcript. [divider] sets it between hairlines: compaction and reset split the chat in two. */
@Composable
fun NoticeLine(text: String, modifier: Modifier = Modifier, divider: Boolean = false) {
    Row(
        modifier.fillMaxWidth().padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterHorizontally),
    ) {
        if (divider) HorizontalDivider(Modifier.weight(1f), color = MaterialTheme.colorScheme.outlineVariant)
        Text(
            text,
            Modifier.weight(4f, fill = false),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
        if (divider) HorizontalDivider(Modifier.weight(1f), color = MaterialTheme.colorScheme.outlineVariant)
    }
}

/** Shown while a run is working and nothing has streamed yet: three dots in a small reply bubble, read as "… is thinking". */
@Composable
fun ThinkingBubble(agentName: String, modifier: Modifier = Modifier) {
    val label = stringResource(R.string.chat_msg_thinking, agentName)
    val dot = MaterialTheme.colorScheme.onSurfaceVariant
    val moving = LocalMotionScale.current > 0f
    val beat = if (moving) rememberInfiniteTransition(label = "thinking").animateFloat(
        0f, 1f, infiniteRepeatable(tween(1200, easing = LinearEasing)), label = "beat",
    ) else null
    Surface(
        modifier.arrive(ReiEnter.Fade).clearAndSetSemantics {
            contentDescription = label
            liveRegion = LiveRegionMode.Polite
        },
        shape = ReiShapes.Bubble,
        color = ReiTheme.colors.muted,
    ) {
        Row(
            Modifier.heightIn(min = 36.dp).padding(horizontal = 14.dp),
            horizontalArrangement = Arrangement.spacedBy(5.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            repeat(3) { index ->
                Box(Modifier.size(6.dp).drawBehind {
                    val phase = beat?.let { ((it.value - index * 0.15f) % 1f + 1f) % 1f } ?: 0f
                    drawCircle(dot, alpha = if (beat == null) 0.7f else 0.35f + 0.55f * (1f - kotlin.math.abs(phase * 2f - 1f)))
                })
            }
        }
    }
}

@Composable
internal fun AttachmentLabel(label: String, onClick: (() -> Unit)?, icon: ImageVector = ReiIcons.File) {
    Surface(
        onClick = { onClick?.invoke() },
        enabled = onClick != null,
        shape = ReiShapes.Pill,
        color = ReiTheme.colors.card,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Row(Modifier.padding(horizontal = 12.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Icon(icon, null, Modifier.size(16.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(label, style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 220.dp))
        }
    }
}

/** Under this the column counts as a phone's, and your bubble may take more of it. */
private val NarrowColumn = 600.dp

/** Caps your bubble at its share of the column it is in (not of the window: a tablet's drawer takes part of that). */
private fun Modifier.mineWidth(): Modifier = layout { measurable, constraints ->
    val column = constraints.maxWidth
    val cap = if (column < NarrowColumn.roundToPx()) (column * 0.88f).roundToInt() else minOf((column * 0.8f).roundToInt(), 576.dp.roundToPx())
    val bubble = measurable.measure(constraints.copy(minWidth = 0, maxWidth = cap))
    layout(bubble.width, bubble.height) { bubble.placeRelative(0, 0) }
}

/** Trims [trim] of vertical dead space from an action row so quiet controls do not push messages apart. Targets keep their size. */
internal fun Modifier.actionRow(trim: Dp = 12.dp): Modifier = layout { measurable, constraints ->
    val row = measurable.measure(constraints.copy(minHeight = 0))
    val cut = minOf(trim.roundToPx(), row.height)
    layout(row.width, row.height - cut) { row.placeRelative(0, -cut / 2) }
}

/** 1 while a bubble is the target of a notification or search hit, easing back to 0. */
@Composable
internal fun rememberFlash(highlighted: Boolean): Float {
    val scale = LocalMotionScale.current
    val flash by animateFloatAsState(
        if (highlighted) 1f else 0f,
        tween(if (scale <= 0f) 0 else if (highlighted) 150 else 900),
        label = "flash",
    )
    return flash
}

@ReiPreviews
@Composable
private fun MessageBubblePreview() = ReiPreviewSurface {
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        UserBubble(
            message = Message(id = "u1", role = "user", text = "Summarize the Q3 release notes.", status = "complete"),
            onLongPress = {},
        )
        AssistantBubble(
            message = Message(id = "a1", role = "assistant", text = "Here are the **three main changes** shipped in Q3.", status = "complete"),
            text = "Here are the **three main changes** shipped in Q3.",
            api = null,
            sessionId = "s1",
            agentName = "Rei",
            onLongPress = {},
            actions = ReplyActions(onCopy = {}, onInspect = {}),
        )
    }
}

package dev.rei.android.feature.viewer

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.net.Uri
import androidx.annotation.OptIn
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.rememberSliderState
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.ByteArrayDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import dev.rei.android.R
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.ReiShapes
import dev.rei.android.ui.theme.ReiTheme
import dev.rei.android.ui.theme.tabular
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/** The audio card's playback state. Free of player types so previews and UI tests can drive every state directly. */
@Immutable
data class AudioPlaybackState(
    /** Play is requested, including while the decoder is still preparing. */
    val playing: Boolean = false,
    val positionMs: Long = 0L,
    val durationMs: Long = 0L,
    /** The bytes are empty or the device could not decode them. */
    val failed: Boolean = false,
)

/**
 * Keeps the player and its state for one viewer destination, so rotating the screen does not stop playback or reset
 * the position. Loading another track replaces the player; [stop] and [onCleared] release it when the audio preview
 * leaves the screen.
 */
class AudioPreviewViewModel : ViewModel() {
    private val mutable = mutableStateOf(AudioPlaybackState())
    val state: State<AudioPlaybackState> = mutable

    private var player: ExoPlayer? = null
    private var loadedBytes: ByteArray? = null
    private var loadedName: String? = null
    private var poll: Job? = null

    private val listener = object : Player.Listener {
        override fun onEvents(player: Player, events: Player.Events) {
            // ExoPlayer leaves playWhenReady set after the last sample; pause so a seek at the end stays paused.
            if (player.playbackState == Player.STATE_ENDED && player.playWhenReady) player.pause()
            publish(mutable.value.sync(player))
        }

        override fun onPlayerError(error: PlaybackException) {
            publish(mutable.value.copy(playing = false, failed = true))
        }

        override fun onPositionDiscontinuity(
            oldPosition: Player.PositionInfo,
            newPosition: Player.PositionInfo,
            reason: Int,
        ) {
            publish(mutable.value.copy(positionMs = newPosition.positionMs.coerceAtLeast(0L)))
        }
    }

    /** Reuses the live player for the same track (including across rotation); otherwise replaces it. */
    fun load(context: Context, bytes: ByteArray, name: String) {
        if (loadedBytes === bytes && loadedName == name) return
        release()
        loadedBytes = bytes
        loadedName = name
        if (bytes.isEmpty()) {
            mutable.value = AudioPlaybackState(failed = true)
            return
        }
        mutable.value = AudioPlaybackState()
        val created = createAudioPlayer(context.applicationContext, bytes, name)
        created.addListener(listener)
        player = created
        created.prepare()
        publish(mutable.value.sync(created))
    }

    fun togglePlay() {
        val current = player ?: return
        if (current.playbackState == Player.STATE_ENDED) {
            current.seekTo(0L)
            current.play()
        } else if (current.playWhenReady) {
            current.pause()
        } else {
            current.play()
        }
    }

    fun seekTo(positionMs: Long) {
        val current = player ?: return
        val target = positionMs.coerceIn(0L, mutable.value.durationMs.coerceAtLeast(0L))
        current.seekTo(target)
        publish(mutable.value.copy(positionMs = target))
    }

    fun pause() {
        player?.pause()
    }

    /** Releases the player so audio cannot continue behind another file or screen. */
    fun stop() {
        release()
        loadedBytes = null
        loadedName = null
        mutable.value = AudioPlaybackState()
    }

    override fun onCleared() {
        release()
    }

    private fun release() {
        poll?.cancel()
        poll = null
        player?.let { current ->
            current.removeListener(listener)
            current.release()
        }
        player = null
    }

    private fun publish(next: AudioPlaybackState) {
        mutable.value = next
        if (next.playing) startPolling() else stopPolling()
    }

    private fun startPolling() {
        if (poll?.isActive == true) return
        poll = viewModelScope.launch {
            while (isActive) {
                val current = player ?: break
                val position = current.currentPosition.coerceAtLeast(0L)
                val previous = mutable.value
                if (position != previous.positionMs) mutable.value = previous.copy(positionMs = position)
                delay(200L)
            }
        }
    }

    private fun stopPolling() {
        poll?.cancel()
        poll = null
    }

    companion object {
        val Factory = viewModelFactory { initializer { AudioPreviewViewModel() } }
    }
}

/**
 * Plays one audio version while its viewer is open. The bytes already came through the authenticated API and are held
 * under the viewer's size cap, so ExoPlayer reads them in memory instead of making a second network request or cache
 * file. The player lives in [AudioPreviewViewModel] so rotation keeps playing; audio focus and unplugging headphones
 * pause playback.
 */
@Composable
fun AudioPreview(bytes: ByteArray, name: String, onDownload: () -> Unit, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val model: AudioPreviewViewModel = viewModel(factory = AudioPreviewViewModel.Factory)
    val state by model.state
    DisposableEffect(model, bytes, name) {
        model.load(context.applicationContext, bytes, name)
        onDispose {
            if (!context.isChangingConfigurations()) model.stop()
        }
    }
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) {
        if (!context.isChangingConfigurations()) model.pause()
    }
    AudioPlaybackCard(
        state = state,
        name = name,
        sizeBytes = bytes.size.toLong(),
        onTogglePlay = model::togglePlay,
        onSeek = model::seekTo,
        onDownload = onDownload,
        modifier = modifier,
    )
}

private fun Context.isChangingConfigurations(): Boolean = findActivity()?.isChangingConfigurations == true

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

private fun AudioPlaybackState.sync(player: Player): AudioPlaybackState {
    val failed = failed || player.playerError != null
    val duration = player.duration
    return copy(
        playing = !failed && player.playWhenReady && player.playbackState != Player.STATE_ENDED,
        positionMs = player.currentPosition.coerceAtLeast(0L),
        durationMs = if (duration == C.TIME_UNSET || duration <= 0L) durationMs else duration,
        failed = failed,
    )
}

@OptIn(UnstableApi::class)
private fun createAudioPlayer(context: Context, bytes: ByteArray, name: String): ExoPlayer {
    val attributes = AudioAttributes.Builder()
        .setUsage(C.USAGE_MEDIA)
        .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
        .build()
    // Keep the file name's extension in the URI so ExoPlayer prioritizes the matching extractor over sniffing.
    val uri = Uri.Builder().scheme("rei-audio").authority("preview").appendPath(name).build()
    return ExoPlayer.Builder(context.applicationContext)
        .setAudioAttributes(attributes, true)
        .setHandleAudioBecomingNoisy(true)
        .build()
        .apply {
            val source = ProgressiveMediaSource.Factory(DataSource.Factory { ByteArrayDataSource(bytes) })
                .createMediaSource(MediaItem.fromUri(uri))
            setMediaSource(source)
        }
}

/**
 * The audio player card without any player dependency. Shows the file, a seekable timeline with elapsed and total
 * times, and one large play/pause button; a decode failure stays inside the card with the original Download action.
 */
@Composable
fun AudioPlaybackCard(
    state: AudioPlaybackState,
    name: String,
    sizeBytes: Long,
    onTogglePlay: () -> Unit,
    onSeek: (Long) -> Unit,
    onDownload: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 28.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Surface(
            Modifier.widthIn(max = 520.dp).fillMaxWidth(),
            shape = ReiShapes.Card,
            color = ReiTheme.colors.card,
            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        ) {
            Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    Box(
                        Modifier.size(56.dp).clip(ReiShapes.Inset).background(MaterialTheme.colorScheme.secondaryContainer),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(ReiIcons.Music, null, Modifier.size(26.dp), tint = MaterialTheme.colorScheme.onSecondaryContainer)
                    }
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(name, style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        Text(
                            stringResource(
                                R.string.viewer_audio_meta,
                                stringResource(R.string.library_type_audio),
                                fileBytes(sizeBytes),
                            ),
                            style = MaterialTheme.typography.bodySmall.tabular(),
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                if (state.failed) {
                    StatusBanner(stringResource(R.string.viewer_audio_err_play), kind = StatusKind.Error)
                    OutlinedButton(
                        onClick = onDownload,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                    ) {
                        Icon(ReiIcons.Download, null, Modifier.size(18.dp))
                        Text(stringResource(R.string.viewer_download), Modifier.padding(start = 8.dp))
                    }
                } else {
                    AudioControls(state, onTogglePlay, onSeek)
                }
            }
        }
    }
}

@Composable
private fun AudioControls(state: AudioPlaybackState, onTogglePlay: () -> Unit, onSeek: (Long) -> Unit) {
    val duration = state.durationMs.coerceAtLeast(0L)
    var scrubMs by remember { mutableStateOf<Long?>(null) }
    val shownMs = (scrubMs ?: state.positionMs).coerceIn(0L, if (duration > 0L) duration else Long.MAX_VALUE)
    val positionLabel = stringResource(R.string.viewer_audio_position)
    val sliderState = rememberSliderState(value = 0f, trackRange = 0f..1f)
    SideEffect {
        if (!sliderState.isDragging) {
            sliderState.value = if (duration > 0L) (shownMs.toFloat() / duration).coerceIn(0f, 1f) else 0f
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Slider(
            state = sliderState,
            onValueChange = { fraction ->
                val clamped = fraction.coerceIn(0f, 1f)
                sliderState.value = clamped
                if (duration > 0L) scrubMs = (clamped * duration).toLong()
            },
            onValueChangeFinished = {
                val target = scrubMs
                scrubMs = null
                if (target != null) onSeek(target)
            },
            modifier = Modifier.fillMaxWidth().semantics { contentDescription = positionLabel },
            enabled = duration > 0L,
        )
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(
                formatAudioTime(shownMs),
                style = MaterialTheme.typography.labelMedium.tabular(),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                if (duration > 0L) formatAudioTime(duration) else stringResource(R.string.viewer_audio_duration_unknown),
                style = MaterialTheme.typography.labelMedium.tabular(),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) {
        FilledIconButton(
            onClick = onTogglePlay,
            modifier = Modifier.size(64.dp),
            colors = IconButtonDefaults.filledIconButtonColors(
                containerColor = MaterialTheme.colorScheme.primary,
                contentColor = MaterialTheme.colorScheme.onPrimary,
            ),
        ) {
            Icon(
                if (state.playing) ReiIcons.Pause else ReiIcons.Play,
                contentDescription = stringResource(if (state.playing) R.string.viewer_audio_pause else R.string.viewer_audio_play),
                modifier = Modifier.size(28.dp),
            )
        }
    }
}

/** `m:ss` under an hour and `h:mm:ss` above it; negative and sub-second values start at 0:00. */
fun formatAudioTime(ms: Long): String {
    val totalSeconds = ms.coerceAtLeast(0L) / 1000L
    val hours = totalSeconds / 3600L
    val minutes = (totalSeconds % 3600L) / 60L
    val seconds = totalSeconds % 60L
    val two = { value: Long -> value.toString().padStart(2, '0') }
    return if (hours > 0L) "$hours:${two(minutes)}:${two(seconds)}" else "$minutes:${two(seconds)}"
}

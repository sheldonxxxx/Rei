package dev.rei.android.feature.viewer

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.rememberSliderState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import androidx.media3.common.C
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import dev.rei.android.R
import dev.rei.android.ui.icons.ReiIcons
import dev.rei.android.ui.theme.tabular
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/** An audio or video preview's playback state. Free of player types so previews and UI tests can drive every state directly. */
@Immutable
data class MediaPlaybackState(
    /** Play is requested, including while the decoder is still preparing. */
    val playing: Boolean = false,
    val positionMs: Long = 0L,
    val durationMs: Long = 0L,
    /** The file is empty or the device could not decode it. */
    val failed: Boolean = false,
)

/**
 * Keeps the player and its state for one viewer destination, so rotating the screen does not stop playback or reset
 * the position. Loading another file replaces the player; [stop] and [onCleared] release it when the preview leaves
 * the screen.
 */
class MediaPlaybackViewModel : ViewModel() {
    private val mutable = mutableStateOf(MediaPlaybackState())
    val state: State<MediaPlaybackState> = mutable

    private val livePlayer = mutableStateOf<Player?>(null)

    /** The live player, for a video surface; null before a load, for an unplayable file and after [stop]. */
    val player: State<Player?> = livePlayer

    private var loadedKey: Any? = null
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

    /**
     * Reuses the live player for the same [key] (including across rotation); otherwise replaces it with [create].
     * An [unplayable] file (no bytes) fails at once without a player.
     */
    fun load(key: Any, unplayable: Boolean, create: () -> ExoPlayer) {
        if (loadedKey == key) return
        release()
        loadedKey = key
        if (unplayable) {
            mutable.value = MediaPlaybackState(failed = true)
            return
        }
        mutable.value = MediaPlaybackState()
        val created = create()
        created.addListener(listener)
        livePlayer.value = created
        created.prepare()
        publish(mutable.value.sync(created))
    }

    fun togglePlay() {
        val current = livePlayer.value ?: return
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
        val current = livePlayer.value ?: return
        val target = positionMs.coerceIn(0L, mutable.value.durationMs.coerceAtLeast(0L))
        current.seekTo(target)
        publish(mutable.value.copy(positionMs = target))
    }

    fun pause() {
        livePlayer.value?.pause()
    }

    /** Releases the player so playback cannot continue behind another file or screen. */
    fun stop() {
        release()
        loadedKey = null
        mutable.value = MediaPlaybackState()
    }

    override fun onCleared() {
        release()
    }

    private fun release() {
        poll?.cancel()
        poll = null
        livePlayer.value?.let { current ->
            current.removeListener(listener)
            current.release()
        }
        livePlayer.value = null
    }

    private fun publish(next: MediaPlaybackState) {
        mutable.value = next
        if (next.playing) startPolling() else stopPolling()
    }

    private fun startPolling() {
        if (poll?.isActive == true) return
        poll = viewModelScope.launch {
            while (isActive) {
                val current = livePlayer.value ?: break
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
        val Factory = viewModelFactory { initializer { MediaPlaybackViewModel() } }
    }
}

/**
 * The retained player for one preview while it is on screen: loads [key] with [create], pauses when the app goes to
 * the background and releases the player when the preview leaves composition, except across a configuration change.
 */
@Composable
internal fun rememberMediaPlayback(key: Any, unplayable: Boolean, create: (Context) -> ExoPlayer): MediaPlaybackViewModel {
    val context = LocalContext.current
    val model: MediaPlaybackViewModel = viewModel(factory = MediaPlaybackViewModel.Factory)
    DisposableEffect(model, key) {
        model.load(key, unplayable) { create(context.applicationContext) }
        onDispose {
            if (!context.isChangingConfigurations()) model.stop()
        }
    }
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) {
        if (!context.isChangingConfigurations()) model.pause()
    }
    return model
}

private fun Context.isChangingConfigurations(): Boolean = findActivity()?.isChangingConfigurations == true

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

private fun MediaPlaybackState.sync(player: Player): MediaPlaybackState {
    val failed = failed || player.playerError != null
    val duration = player.duration
    return copy(
        playing = !failed && player.playWhenReady && player.playbackState != Player.STATE_ENDED,
        positionMs = player.currentPosition.coerceAtLeast(0L),
        durationMs = if (duration == C.TIME_UNSET || duration <= 0L) durationMs else duration,
        failed = failed,
    )
}

/** A seekable timeline with elapsed and total times. The thumb follows a drag; the seek happens when the drag ends. */
@Composable
internal fun PlaybackTimeline(state: MediaPlaybackState, onSeek: (Long) -> Unit, modifier: Modifier = Modifier) {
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
    Column(modifier, verticalArrangement = Arrangement.spacedBy(2.dp)) {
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
                formatPlaybackTime(shownMs),
                style = MaterialTheme.typography.labelMedium.tabular(),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                if (duration > 0L) formatPlaybackTime(duration) else stringResource(R.string.viewer_audio_duration_unknown),
                style = MaterialTheme.typography.labelMedium.tabular(),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

/** The filled play/pause button; [playLabel] and [pauseLabel] name what it plays for screen readers. */
@Composable
internal fun PlayPauseButton(
    playing: Boolean,
    onClick: () -> Unit,
    playLabel: String,
    pauseLabel: String,
    modifier: Modifier = Modifier,
    size: Dp = 64.dp,
) {
    FilledIconButton(
        onClick = onClick,
        modifier = modifier.size(size),
        colors = IconButtonDefaults.filledIconButtonColors(
            containerColor = MaterialTheme.colorScheme.primary,
            contentColor = MaterialTheme.colorScheme.onPrimary,
        ),
    ) {
        Icon(
            if (playing) ReiIcons.Pause else ReiIcons.Play,
            contentDescription = if (playing) pauseLabel else playLabel,
            modifier = Modifier.size(size * 7 / 16),
        )
    }
}

/** `m:ss` under an hour and `h:mm:ss` above it; negative and sub-second values start at 0:00. */
fun formatPlaybackTime(ms: Long): String {
    val totalSeconds = ms.coerceAtLeast(0L) / 1000L
    val hours = totalSeconds / 3600L
    val minutes = (totalSeconds % 3600L) / 60L
    val seconds = totalSeconds % 60L
    val two = { value: Long -> value.toString().padStart(2, '0') }
    return if (hours > 0L) "$hours:${two(minutes)}:${two(seconds)}" else "$minutes:${two(seconds)}"
}

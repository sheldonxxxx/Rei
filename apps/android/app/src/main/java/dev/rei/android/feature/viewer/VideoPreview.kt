package dev.rei.android.feature.viewer

import android.content.Context
import android.net.Uri
import androidx.annotation.OptIn
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.compose.ContentFrame
import dev.rei.android.R
import dev.rei.android.ui.components.EmptyState
import dev.rei.android.ui.icons.ReiIcons
import java.io.File

/**
 * Plays one video version while its viewer is open. The viewer has already downloaded it through the authenticated
 * API into a private cache file under the preview size cap (the server sends whole files, so streaming could not
 * seek), and ExoPlayer reads that file. The player lives in [MediaPlaybackViewModel] so rotation keeps playing; audio
 * focus and unplugging headphones pause playback, and the screen stays on while it plays.
 */
@OptIn(UnstableApi::class)
@Composable
fun VideoPreview(file: File, sizeBytes: Long, onDownload: () -> Unit, modifier: Modifier = Modifier) {
    val model = rememberMediaPlayback(key = file, unplayable = sizeBytes == 0L) { context ->
        createVideoPlayer(context, file)
    }
    val state by model.state
    val player by model.player
    val view = LocalView.current
    DisposableEffect(view, state.playing) {
        view.keepScreenOn = state.playing
        onDispose { view.keepScreenOn = false }
    }
    VideoPlaybackLayout(
        state = state,
        onTogglePlay = model::togglePlay,
        onSeek = model::seekTo,
        onDownload = onDownload,
        modifier = modifier,
    ) {
        ContentFrame(player)
    }
}

@OptIn(UnstableApi::class)
private fun createVideoPlayer(context: Context, file: File): ExoPlayer {
    val attributes = AudioAttributes.Builder()
        .setUsage(C.USAGE_MEDIA)
        .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
        .build()
    return ExoPlayer.Builder(context.applicationContext)
        .setAudioAttributes(attributes, true)
        .setHandleAudioBecomingNoisy(true)
        .build()
        .apply { setMediaItem(MediaItem.fromUri(Uri.fromFile(file))) }
}

/**
 * The video player without any player dependency: [surface] fills a black stage that toggles playback when tapped and
 * shows a play hint while paused, above a bar with play/pause and a seekable timeline. A decode failure replaces the
 * stage with an explanation and the original Download action.
 */
@Composable
fun VideoPlaybackLayout(
    state: MediaPlaybackState,
    onTogglePlay: () -> Unit,
    onSeek: (Long) -> Unit,
    onDownload: () -> Unit,
    modifier: Modifier = Modifier,
    surface: @Composable BoxScope.() -> Unit,
) {
    if (state.failed) {
        Box(modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            EmptyState(ReiIcons.File, stringResource(R.string.viewer_no_preview), body = stringResource(R.string.viewer_video_err_play)) {
                OutlinedButton(onDownload) { Text(stringResource(R.string.viewer_download)) }
            }
        }
        return
    }
    Column(modifier.fillMaxSize()) {
        Box(
            Modifier
                .weight(1f)
                .fillMaxWidth()
                .background(Color.Black)
                // The bar's button carries the accessible play/pause action; the stage is a larger touch target for it.
                .clickable(interactionSource = null, indication = null, onClick = onTogglePlay),
            contentAlignment = Alignment.Center,
        ) {
            surface()
            if (!state.playing) {
                Box(
                    Modifier.size(72.dp).clip(CircleShape).background(Color.Black.copy(alpha = 0.55f)),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(ReiIcons.Play, contentDescription = null, Modifier.size(32.dp), tint = Color.White)
                }
            }
        }
        Surface(Modifier.fillMaxWidth(), color = MaterialTheme.colorScheme.surface) {
            Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                Row(
                    Modifier.widthIn(max = 760.dp).fillMaxWidth().padding(start = 16.dp, end = 20.dp, top = 8.dp, bottom = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    PlayPauseButton(
                        playing = state.playing,
                        onClick = onTogglePlay,
                        playLabel = stringResource(R.string.viewer_video_play),
                        pauseLabel = stringResource(R.string.viewer_video_pause),
                        size = 48.dp,
                    )
                    PlaybackTimeline(state, onSeek, Modifier.weight(1f))
                }
            }
        }
    }
}

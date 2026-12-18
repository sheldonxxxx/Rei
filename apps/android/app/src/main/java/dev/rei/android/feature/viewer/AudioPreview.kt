package dev.rei.android.feature.viewer

import android.content.Context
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
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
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

/**
 * Plays one audio version while its viewer is open. The bytes already came through the authenticated API and are held
 * under the viewer's size cap, so ExoPlayer reads them in memory instead of making a second network request or cache
 * file. The player lives in [MediaPlaybackViewModel] so rotation keeps playing; audio focus and unplugging headphones
 * pause playback.
 */
@Composable
fun AudioPreview(bytes: ByteArray, name: String, onDownload: () -> Unit, modifier: Modifier = Modifier) {
    val model = rememberMediaPlayback(key = bytes to name, unplayable = bytes.isEmpty()) { context ->
        createAudioPlayer(context, bytes, name)
    }
    val state by model.state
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
    state: MediaPlaybackState,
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
                    PlaybackTimeline(state, onSeek)
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) {
                        PlayPauseButton(
                            playing = state.playing,
                            onClick = onTogglePlay,
                            playLabel = stringResource(R.string.viewer_audio_play),
                            pauseLabel = stringResource(R.string.viewer_audio_pause),
                        )
                    }
                }
            }
        }
    }
}

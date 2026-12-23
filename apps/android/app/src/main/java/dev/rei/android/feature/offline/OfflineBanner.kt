package dev.rei.android.feature.offline

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import dev.rei.android.R
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind

/** Quiet top banner shown whenever the app is displaying cached content because the server is unreachable. */
@Composable
fun OfflineBanner(
    offline: Boolean,
    reconnecting: Boolean,
    onReconnect: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (!offline) return
    StatusBanner(
        text = stringResource(if (reconnecting) R.string.offline_banner_reconnecting else R.string.offline_banner),
        modifier = modifier,
        kind = StatusKind.Info,
        actionLabel = if (reconnecting) null else stringResource(R.string.offline_reconnect),
        onAction = if (reconnecting) null else onReconnect,
    )
}

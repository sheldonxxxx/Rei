package dev.rei.android.feature.widgets

import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.glance.GlanceComposable
import androidx.glance.GlanceTheme
import androidx.glance.color.ColorProvider
import androidx.glance.material3.ColorProviders
import dev.rei.android.ui.theme.EngawaDarkColorScheme
import dev.rei.android.ui.theme.EngawaLightColorScheme

/**
 * Engawa color palette mapped to Jetpack Glance Material 3 tokens (never dynamic color, matching the app brand).
 */
val ReiWidgetColorProviders = ColorProviders(
    light = EngawaLightColorScheme,
    dark = EngawaDarkColorScheme,
)

/** Explicit Engawa day/night ColorProviders for widget surfaces, dividers, and attention states. */
object ReiWidgetColors {
    val canvas = ColorProvider(day = Color(0xFFF7F5F1), night = Color(0xFF1C1A19))
    val card = ColorProvider(day = Color(0xFFFFFEFC), night = Color(0xFF302C29))
    val inset = ColorProvider(day = Color(0xFFEEEAE5), night = Color(0xFF242120))
    val muted = ColorProvider(day = Color(0xFFF2EFEB), night = Color(0xFF242120))
    val border = ColorProvider(day = Color(0xFFDCD6CE), night = Color(0xFF49423D))
    val foreground = ColorProvider(day = Color(0xFF292725), night = Color(0xFFEEE9E2))
    val supporting = ColorProvider(day = Color(0xFF716B65), night = Color(0xFFB3AAA1))
    val primary = ColorProvider(day = Color(0xFF736052), night = Color(0xFFAE9680))
    val onPrimary = ColorProvider(day = Color(0xFFFFFEFC), night = Color(0xFF1C1A19))
    val attention = ColorProvider(day = Color(0xFF927147), night = Color(0xFFC3A57B))
    val attentionSoft = ColorProvider(day = Color(0xFFF6ECDD), night = Color(0xFF3A3027))
    val attentionText = ColorProvider(day = Color(0xFF755633), night = Color(0xFFDABD95))
    val destructive = ColorProvider(day = Color(0xFFA93636), night = Color(0xFFED998F))
}

@Composable
@GlanceComposable
fun ReiWidgetTheme(content: @GlanceComposable @Composable () -> Unit) {
    GlanceTheme(colors = ReiWidgetColorProviders, content = content)
}

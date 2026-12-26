package dev.rei.android.feature.widgets

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.Rect
import android.graphics.RectF
import android.util.Base64
import android.util.LruCache
import androidx.core.graphics.ColorUtils
import androidx.core.graphics.PathParser
import dev.rei.android.ui.components.BotArt
import dev.rei.android.ui.components.BotFill
import dev.rei.android.ui.components.BotLine
import dev.rei.android.ui.theme.BotTints
import dev.rei.android.ui.theme.EngawaLightReiColors
import java.text.BreakIterator

/**
 * Renders [dev.rei.android.data.ChatAgent.avatar] (`bot:<id>`, `data:image/...;base64,...`, or 1–2 char badge)
 * into a circular [Bitmap] suitable for Jetpack Glance `ImageProvider`.
 */
object WidgetAvatarBitmap {
    private const val SizePx = 96
    private val DataImageRegex = Regex("^data:image/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$")
    private val cache = LruCache<String, Bitmap>(24)
    private val botIds = BotArt.keys.toList()

    fun render(avatar: String, sizePx: Int = SizePx): Bitmap {
        val key = "$sizePx:${avatar.hashCode()}:${avatar.length}"
        cache.get(key)?.let { if (!it.isRecycled) return it }
        val bitmap = when {
            avatar.startsWith("data:") -> decodeDataImage(avatar, sizePx) ?: drawBot(botIds.first(), sizePx)
            avatar.startsWith("bot:") -> drawBot(avatar.removePrefix("bot:"), sizePx)
            avatar.isBlank() -> drawBot(botIds.first(), sizePx)
            else -> drawBadge(badgeText(avatar), sizePx)
        }
        cache.put(key, bitmap)
        return bitmap
    }

    fun clearCache() {
        cache.evictAll()
    }

    private fun decodeDataImage(value: String, sizePx: Int): Bitmap? {
        if (!DataImageRegex.matches(value) || value.length > 80_000) return null
        val source = runCatching {
            val bytes = Base64.decode(value.substringAfter("base64,"), Base64.DEFAULT)
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
        }.getOrNull() ?: return null
        return cropCircle(source, sizePx).also { if (it !== source) source.recycle() }
    }

    private fun cropCircle(source: Bitmap, sizePx: Int): Bitmap {
        val out = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(out)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        val radius = sizePx / 2f
        canvas.drawCircle(radius, radius, radius, paint)
        paint.xfermode = PorterDuffXfermode(PorterDuff.Mode.SRC_IN)
        val side = minOf(source.width, source.height)
        val left = (source.width - side) / 2
        val top = (source.height - side) / 2
        canvas.drawBitmap(source, Rect(left, top, left + side, top + side), RectF(0f, 0f, sizePx.toFloat(), sizePx.toFloat()), paint)
        return out
    }

    private fun drawBot(rawId: String, sizePx: Int): Bitmap {
        val id = if (rawId in BotArt) rawId else botIds.first()
        val shapes = BotArt.getValue(id)
        val bot = EngawaLightReiColors.bot
        val ink = bot.ink.toArgbInt()
        val paper = bot.paper.toArgbInt()
        val tint = tintOf(id, bot).toArgbInt()
        val shade = ColorUtils.blendARGB(ink, tint, 0.58f)
        val edgeColor = ColorUtils.blendARGB(ink, tint, 0.38f)
        val foldColor = ColorUtils.blendARGB(ink, tint, 0.55f)

        val out = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(out)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        paint.color = Color.WHITE
        canvas.drawCircle(sizePx / 2f, sizePx / 2f, sizePx / 2f, paint)

        val scale = sizePx / 64f
        canvas.save()
        canvas.scale(scale, scale)
        for (shape in shapes) {
            val path: Path = runCatching { PathParser.createPathFromPathData(shape.d) }.getOrNull() ?: continue
            when {
                shape.eye -> {
                    paint.style = Paint.Style.FILL
                    paint.color = ink
                    canvas.drawPath(path, paint)
                }
                shape.fill != null -> {
                    paint.style = Paint.Style.FILL
                    paint.color = when (shape.fill) {
                        BotFill.Main -> tint
                        BotFill.Shade -> shade
                        BotFill.Paper -> paper
                        BotFill.Eye -> ink
                    }
                    canvas.drawPath(path, paint)
                    if (shape.edge) {
                        paint.style = Paint.Style.STROKE
                        paint.strokeWidth = 1.5f
                        paint.strokeJoin = Paint.Join.ROUND
                        paint.color = edgeColor
                        canvas.drawPath(path, paint)
                    }
                }
                shape.line != null -> {
                    paint.style = Paint.Style.STROKE
                    paint.strokeCap = Paint.Cap.ROUND
                    paint.strokeJoin = Paint.Join.ROUND
                    when (shape.line) {
                        BotLine.Ink -> {
                            paint.color = ink
                            paint.strokeWidth = 1.8f
                        }
                        BotLine.Strong -> {
                            paint.color = ink
                            paint.strokeWidth = 3f
                        }
                        BotLine.Light -> {
                            paint.color = paper
                            paint.strokeWidth = 1.8f
                        }
                        BotLine.Fold -> {
                            paint.color = foldColor
                            paint.strokeWidth = 1.8f
                        }
                    }
                    canvas.drawPath(path, paint)
                }
            }
        }
        canvas.restore()
        return out
    }

    private fun drawBadge(label: String, sizePx: Int): Bitmap {
        val out = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(out)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        paint.color = 0xFFEEEAE5.toInt()
        canvas.drawCircle(sizePx / 2f, sizePx / 2f, sizePx / 2f, paint)
        paint.color = 0xFF736052.toInt()
        paint.textAlign = Paint.Align.CENTER
        paint.textSize = sizePx * (if (label.length > 1) 0.40f else 0.48f)
        val metrics = paint.fontMetrics
        val baseline = sizePx / 2f - (metrics.ascent + metrics.descent) / 2f
        canvas.drawText(label, sizePx / 2f, baseline, paint)
        return out
    }

    private fun tintOf(id: String, bot: BotTints) = when (id) {
        "sprout" -> bot.bonsai
        "round" -> bot.stone
        "antenna" -> bot.lantern
        "cat" -> bot.luckyCat
        "ghost" -> bot.crane
        else -> bot.moonRabbit
    }

    private fun androidx.compose.ui.graphics.Color.toArgbInt(): Int = Color.argb(
        (alpha * 255f + 0.5f).toInt(),
        (red * 255f + 0.5f).toInt(),
        (green * 255f + 0.5f).toInt(),
        (blue * 255f + 0.5f).toInt(),
    )

    private fun badgeText(value: String): String {
        val iterator = BreakIterator.getCharacterInstance()
        iterator.setText(value)
        val parts = mutableListOf<String>()
        var start = iterator.first()
        var end = iterator.next()
        while (end != BreakIterator.DONE && parts.size < 2) {
            parts += value.substring(start, end)
            start = end
            end = iterator.next()
        }
        return parts.joinToString("")
    }
}

package dev.rei.android.ui.theme

import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Shapes
import androidx.compose.ui.unit.dp

/** No square corners. Cards, panels and chat bubbles 18dp, inputs, chips and buttons fully rounded, sheets 28dp. */
object ReiShapes {
    val Card = RoundedCornerShape(18.dp)
    val Sheet = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)
    val Dialog = RoundedCornerShape(28.dp)

    /** Inputs, chips, buttons, badges. */
    val Pill = CircleShape

    /** A chat bubble, yours or the assistant's: the side and the fill say whose it is, so there is no tail. */
    val Bubble = RoundedCornerShape(18.dp)

    /** Inset blocks inside a bubble or card (code, tables, tool rows). */
    val Inset = RoundedCornerShape(12.dp)
}

val ReiMaterialShapes = Shapes(
    extraSmall = RoundedCornerShape(8.dp),
    small = RoundedCornerShape(12.dp),
    medium = ReiShapes.Card,
    large = ReiShapes.Card,
    extraLarge = ReiShapes.Dialog,
)

package dev.rei.android.feature.spaces

import android.content.Context
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.IntSize
import androidx.test.core.app.ApplicationProvider
import dev.rei.android.R
import dev.rei.android.ui.theme.ReiTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class SpaceZoomUiTest {
    @get:Rule
    val compose = createComposeRule()

    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    private fun str(id: Int, vararg args: Any) = context.getString(id, *args)

    @Test
    fun zoomControlsExpandStepAndReset() {
        compose.setContent {
            ReiTheme {
                var transform by remember { mutableStateOf(SpaceZoomTransform()) }
                Box(Modifier.fillMaxSize()) {
                    SpaceZoomControls(
                        scale = transform.scale,
                        maxScale = SpaceMaxZoom,
                        onZoomIn = { transform = stepZoom(transform, true, 400f, 800f) },
                        onZoomOut = { transform = stepZoom(transform, false, 400f, 800f) },
                        onReset = { transform = SpaceZoomTransform() },
                        modifier = Modifier.align(Alignment.BottomEnd),
                    )
                }
            }
        }

        // At 100%, only Zoom in is visible.
        compose.onNodeWithContentDescription(str(R.string.space_zoom_in)).assertIsDisplayed()
        compose.onNodeWithContentDescription(str(R.string.space_zoom_out)).assertDoesNotExist()

        // Tapping Zoom in steps to 125% and reveals Zoom out and Reset.
        compose.onNodeWithContentDescription(str(R.string.space_zoom_in)).performClick()
        compose.onNodeWithText(str(R.string.space_zoom_percent, 125)).assertIsDisplayed()
        compose.onNodeWithContentDescription(str(R.string.space_zoom_out)).assertIsDisplayed()

        // Tapping 125% resets back to 100% and collapses the pill.
        compose.onNodeWithText(str(R.string.space_zoom_percent, 125)).performClick()
        compose.onNodeWithContentDescription(str(R.string.space_zoom_out)).assertDoesNotExist()
    }

    @Test
    fun zoomableSpaceViewportPreservesChildClicksAtDefaultAndZoomedScales() {
        var clicks = 0
        compose.setContent {
            ReiTheme {
                var transform by remember { mutableStateOf(SpaceZoomTransform()) }
                var size by remember { mutableStateOf(IntSize(400, 800)) }
                var count by remember { mutableIntStateOf(0) }
                Box(Modifier.fillMaxSize()) {
                    ZoomableSpaceViewport(
                        transform = transform,
                        onTransformChange = { transform = it },
                        onViewportSizeChange = { if (it != IntSize.Zero) size = it },
                        modifier = Modifier.fillMaxSize(),
                    ) {
                        Button(onClick = { clicks++; count++ }, modifier = Modifier.align(Alignment.Center)) {
                            Text("Tap diagram $count")
                        }
                    }
                    SpaceZoomControls(
                        scale = transform.scale,
                        maxScale = SpaceMaxZoom,
                        onZoomIn = { transform = stepZoom(transform, true, size.width.toFloat(), size.height.toFloat()) },
                        onZoomOut = { transform = stepZoom(transform, false, size.width.toFloat(), size.height.toFloat()) },
                        onReset = { transform = SpaceZoomTransform() },
                        modifier = Modifier.align(Alignment.BottomEnd),
                    )
                }
            }
        }

        compose.onNodeWithText("Tap diagram 0").performClick()
        assertEquals(1, clicks)

        compose.onNodeWithContentDescription(str(R.string.space_zoom_in)).performClick()
        compose.onNodeWithText(str(R.string.space_zoom_percent, 125)).assertIsDisplayed()
        compose.onNodeWithText("Tap diagram 1").performClick()
        assertEquals(2, clicks)
    }
}

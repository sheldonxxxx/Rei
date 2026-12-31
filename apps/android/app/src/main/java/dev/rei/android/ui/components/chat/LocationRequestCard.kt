package dev.rei.android.ui.components.chat

import android.Manifest
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.LocationFix
import dev.rei.android.data.LocationRequestInfo
import dev.rei.android.data.fetchDeviceLocation
import dev.rei.android.data.hasLocationPermission
import dev.rei.android.ui.icons.ReiIcons
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

private val attemptedAutoFulfillIds = mutableSetOf<String>()

@Composable
fun LocationRequestCard(
    request: LocationRequestInfo,
    onResolve: suspend (decision: String, location: LocationFix?) -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val unavailableText = stringResource(R.string.location_err_unavailable)
    val permissionDeniedText = stringResource(R.string.location_err_permission_denied)
    var approximate by remember(request.id) { mutableStateOf(request.precision == "coarse") }
    var busy by remember(request.id) { mutableStateOf(false) }
    var error by remember(request.id) { mutableStateOf<String?>(null) }
    var pendingDecision by remember(request.id) { mutableStateOf<String?>(null) }

    fun shareWithDecision(decision: String) {
        if (busy) return
        scope.launch {
            busy = true
            error = null
            try {
                val loc = fetchDeviceLocation(context, if (approximate) "coarse" else "fine")
                onResolve(decision, loc)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (e: Exception) {
                error = e.message ?: unavailableText
            } finally {
                busy = false
            }
        }
    }

    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) { grants ->
        val granted = grants[Manifest.permission.ACCESS_FINE_LOCATION] == true ||
            grants[Manifest.permission.ACCESS_COARSE_LOCATION] == true
        val decision = pendingDecision
        pendingDecision = null
        if (granted && decision != null) {
            shareWithDecision(decision)
        } else {
            error = permissionDeniedText
        }
    }

    // Foreground auto-fulfill when permitted for this chat/YOLO and OS permission is already granted.
    LaunchedEffect(request.id, request.autoFulfill, request.status) {
        if (!request.autoFulfill || request.status != "pending") return@LaunchedEffect
        if (!attemptedAutoFulfillIds.add(request.id)) return@LaunchedEffect
        if (!hasLocationPermission(context, request.precision)) return@LaunchedEffect
        busy = true
        try {
            val loc = fetchDeviceLocation(context, request.precision)
            onResolve("allow_once", loc)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (e: Exception) {
            error = e.message ?: unavailableText
        } finally {
            busy = false
        }
    }

    OutlinedCard(modifier = modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp)) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(ReiIcons.MapPin, contentDescription = null, modifier = Modifier.size(18.dp))
                Text(stringResource(R.string.location_request_title), style = MaterialTheme.typography.titleSmall)
            }
            Text(request.purpose, style = MaterialTheme.typography.bodyMedium)
            Row(verticalAlignment = Alignment.CenterVertically) {
                Checkbox(
                    checked = approximate,
                    enabled = !busy,
                    onCheckedChange = { approximate = it },
                )
                Text(stringResource(R.string.location_approximate), style = MaterialTheme.typography.bodySmall)
            }
            error?.let {
                Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Button(
                    enabled = !busy,
                    onClick = {
                        val precision = if (approximate) "coarse" else "fine"
                        if (hasLocationPermission(context, precision)) {
                            shareWithDecision("allow_once")
                        } else {
                            pendingDecision = "allow_once"
                            permissionLauncher.launch(
                                arrayOf(
                                    Manifest.permission.ACCESS_FINE_LOCATION,
                                    Manifest.permission.ACCESS_COARSE_LOCATION,
                                ),
                            )
                        }
                    },
                ) {
                    Text(stringResource(if (busy) R.string.location_getting else R.string.location_share_once))
                }
                TextButton(
                    enabled = !busy,
                    onClick = {
                        val precision = if (approximate) "coarse" else "fine"
                        if (hasLocationPermission(context, precision)) {
                            shareWithDecision("allow_chat")
                        } else {
                            pendingDecision = "allow_chat"
                            permissionLauncher.launch(
                                arrayOf(
                                    Manifest.permission.ACCESS_FINE_LOCATION,
                                    Manifest.permission.ACCESS_COARSE_LOCATION,
                                ),
                            )
                        }
                    },
                ) {
                    Text(stringResource(R.string.location_for_chat))
                }
                TextButton(
                    enabled = !busy,
                    onClick = {
                        scope.launch {
                            busy = true
                            try {
                                onResolve("deny", null)
                            } catch (e: Exception) {
                                error = e.message
                            } finally {
                                busy = false
                            }
                        }
                    },
                ) {
                    Text(stringResource(R.string.location_deny))
                }
            }
        }
    }
}

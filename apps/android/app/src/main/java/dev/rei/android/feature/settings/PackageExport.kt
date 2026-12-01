package dev.rei.android.feature.settings

import android.content.ContentResolver
import android.net.Uri
import android.provider.DocumentsContract
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import dev.rei.android.R
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApi.Companion.executeStreaming
import dev.rei.android.ui.ReiStateException
import dev.rei.android.ui.UiText
import dev.rei.android.ui.components.ReiIconButton
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.icons.ReiIcons
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.net.URLDecoder

internal data class PackageExportRequest(val kind: String, val id: String, val name: String, val skillVersion: Long? = null) {
    val query get() = skillVersion?.let { mapOf("version" to it.toString()) }.orEmpty()
}

internal fun archiveFilename(disposition: String?, fallback: String): String {
    val encoded = disposition?.let { Regex("filename\\*=UTF-8''([^;]+)", RegexOption.IGNORE_CASE).find(it)?.groupValues?.get(1) }
    val plain = disposition?.let { Regex("filename=\"([^\"]+)\"", RegexOption.IGNORE_CASE).find(it)?.groupValues?.get(1) }
    val decoded = encoded?.let { runCatching { URLDecoder.decode(it.replace("+", "%2B"), "UTF-8") }.getOrNull() }
    return (decoded ?: plain ?: fallback).substringAfterLast('/').substringAfterLast('\\')
        .filterNot { it.isISOControl() }.trim().takeIf { it.endsWith(".zip", ignoreCase = true) && it.length > 4 } ?: "export.zip"
}

internal class PackageExportViewModel : ViewModel() {
    private data class Archive(val file: File, val filename: String)
    private var pending: Archive? = null
    private var previous: PackageExportRequest? = null
    var suggestedName by mutableStateOf<String?>(null)
        private set
    var busy by mutableStateOf(false)
        private set
    var awaitingPicker by mutableStateOf(false)
        private set
    var saved by mutableStateOf(false)
        private set
    var error by mutableStateOf<UiText?>(null)
        private set

    fun prepare(api: ReiApi, cache: File, target: PackageExportRequest) {
        if (busy || awaitingPicker) return
        busy = true
        saved = false
        error = null
        previous = target
        viewModelScope.launch {
            var temp: File? = null
            try {
                val request = api.authenticatedRequest(listOf("api", target.kind, target.id, "export"), target.query).build()
                pending = api.client.executeStreaming(request) { response ->
                    if (!response.isSuccessful)
                        throw ReiStateException(UiText.Resource(R.string.workspace_download_http_failed, response.code))
                    val body = response.body
                    if (body.contentType()?.toString()?.substringBefore(';') != "application/zip")
                        throw ReiStateException(UiText.Resource(R.string.settings_export_failed))
                    val archive = File.createTempFile("package-export-", ".zip", cache).also { temp = it }
                    archive.outputStream().buffered().use { destination -> body.byteStream().copyTo(destination) }
                    if (archive.length() == 0L) throw ReiStateException(UiText.Resource(R.string.settings_export_failed))
                    Archive(archive, archiveFilename(response.header("Content-Disposition"), "${target.name}.zip"))
                }
                awaitingPicker = true
                suggestedName = pending?.filename
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                error = if (failure is ReiStateException) failure.uiText else UiText.Resource(R.string.settings_export_failed)
            } finally {
                if (pending?.file != temp) temp?.delete()
                busy = false
            }
        }
    }

    fun pickerLaunched() { suggestedName = null }

    fun launchFailed() {
        pending?.file?.delete()
        pending = null
        awaitingPicker = false
        error = UiText.Resource(R.string.settings_export_failed)
    }

    fun finish(resolver: ContentResolver, uri: Uri?) {
        val archive = pending
        pending = null
        awaitingPicker = false
        if (uri == null) {
            archive?.file?.delete()
            return
        }
        busy = true
        viewModelScope.launch {
            var complete = false
            try {
                requireNotNull(archive)
                withContext(Dispatchers.IO) {
                    requireNotNull(resolver.openOutputStream(uri, "wt")).use { destination ->
                        archive.file.inputStream().buffered().use { it.copyTo(destination) }
                    }
                    complete = true
                }
                saved = true
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                error = UiText.Resource(R.string.settings_export_failed)
            } finally {
                withContext(Dispatchers.IO + NonCancellable) {
                    archive?.file?.delete()
                    if (!complete && !runCatching { DocumentsContract.deleteDocument(resolver, uri) }.getOrDefault(false)) {
                        runCatching { resolver.openOutputStream(uri, "wt")?.close() }
                    }
                }
                busy = false
            }
        }
    }

    fun retry(api: ReiApi, cache: File) { previous?.let { prepare(api, cache, it) } }

    override fun onCleared() {
        pending?.file?.delete()
    }
}

@Composable
internal fun rememberPackageExport(api: ReiApi, kind: String, id: String): PackageExportViewModel {
    val vm: PackageExportViewModel = viewModel(key = "export:$kind:$id")
    val context = LocalContext.current
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/zip")) {
        vm.finish(context.contentResolver, it)
    }
    val name = vm.suggestedName
    LaunchedEffect(name) {
        if (name != null) {
            vm.pickerLaunched()
            try {
                picker.launch(name)
            } catch (_: android.content.ActivityNotFoundException) {
                vm.launchFailed()
            }
        }
    }
    return vm
}

@Composable
internal fun PackageExportMenu(api: ReiApi, exporter: PackageExportViewModel, target: PackageExportRequest, label: String) {
    var menu by remember { mutableStateOf(false) }
    val context = LocalContext.current
    Box {
        ReiIconButton(ReiIcons.MoreVertical, stringResource(R.string.settings_export_item_actions), { menu = true },
            enabled = !exporter.busy && !exporter.awaitingPicker)
        DropdownMenu(menu, onDismissRequest = { menu = false }) {
            DropdownMenuItem(text = { Text(label) }, onClick = {
                menu = false
                exporter.prepare(api, context.cacheDir, target)
            })
        }
    }
}

@Composable
internal fun PackageExportStatus(api: ReiApi, exporter: PackageExportViewModel) {
    val context = LocalContext.current
    exporter.error?.let {
        StatusBanner(it.asString(), kind = StatusKind.Error, actionLabel = stringResource(R.string.common_try_again),
            onAction = { exporter.retry(api, context.cacheDir) })
    }
    if (exporter.saved) StatusBanner(stringResource(R.string.settings_export_saved))
    if (exporter.busy) Text(stringResource(R.string.settings_export_progress))
}

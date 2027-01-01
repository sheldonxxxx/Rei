package dev.rei.android.feature.settings

import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.LocalViewModelStoreOwner
import androidx.lifecycle.viewmodel.compose.viewModel
import dev.rei.android.R
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.offline.LongDrafts
import dev.rei.android.data.offline.OfflinePaths
import dev.rei.android.shell.ReiTopBar
import dev.rei.android.ui.UiText
import dev.rei.android.ui.asUiText
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.text.NumberFormat
import java.util.Date
import java.util.Locale

/** Loaded data for a settings screen: [value] until it arrives is null; [reload] fetches again and keeps the old value showing. */
@Stable
class Resource<T> internal constructor(
    private val state: MutableState<T?>,
    private val errorState: MutableState<UiText?>,
    private val loadingState: MutableState<Boolean>,
    private val onReload: () -> Unit,
    private val onSet: (T?) -> Unit,
    private val onRefresh: suspend () -> Boolean,
) {
    val value: T? get() = state.value
    val error: UiText? get() = errorState.value
    val loading: Boolean get() = loadingState.value
    fun reload() = onReload()

    /** Shows what a write returned. An answer still on its way is older than that, so it is dropped. */
    fun set(value: T?) = onSet(value)

    /** Reloads and waits for it: true when the new data is in [value], false when it could not be loaded ([error] says why). */
    suspend fun refresh(): Boolean = onRefresh()
}

/**
 * Per-destination ViewModel backing Settings screens so network loads, in-flight writes, and form edits survive
 * configuration changes instead of aborting in composition scopes. In the tablet layout each page in the detail pane has
 * its own one ([SettingsPaneOwner]).
 */
class SettingsScreenViewModel : ViewModel() {
    val writes = Writes(viewModelScope)
    private val resources = mutableMapOf<String, Entry<Any?>>()
    private val states = mutableMapOf<String, MutableState<Any?>>()

    private class Entry<T>(var key: Any?, private val scope: CoroutineScope, var loader: suspend () -> T) {
        val state = mutableStateOf<T?>(null)
        val error = mutableStateOf<UiText?>(null)
        val loading = mutableStateOf(true)
        private var job: Job? = null
        /** Counts loads and [show]s: the answer of an earlier one is dropped. */
        private var turn = 0
        /** Whether the screen has shown this before: showing it again means you came back to it. */
        var entered = false
        val resource = Resource(state, error, loading, { start() }, ::show, ::refresh)

        private fun show(value: T?) {
            turn++
            job?.cancel()
            loading.value = false
            error.value = null
            state.value = value
        }

        private suspend fun refresh(): Boolean {
            start()
            job?.join()
            return error.value == null
        }

        fun start() {
            val mine = ++turn
            job?.cancel()
            loading.value = true
            job = scope.launch {
                try {
                    val loaded = loader()
                    if (mine != turn) return@launch
                    state.value = loaded
                    error.value = null
                } catch (failure: CancellationException) {
                    throw failure
                } catch (failure: Exception) {
                    if (mine == turn) error.value = settingsError(failure)
                } finally {
                    if (mine == turn) loading.value = false
                }
            }
        }
    }

    /**
     * The screen that shows [slot] is on screen again, after a sub-page or a rotation. What that sub-page changed is not in
     * the data loaded before, so it loads again; the old data stays until the new is there.
     */
    internal fun entered(slot: String) {
        val entry = resources[slot] ?: return
        if (entry.entered && !entry.loading.value) entry.start()
        entry.entered = true
    }

    @Suppress("UNCHECKED_CAST")
    internal fun <T> resource(slot: String, key: Any?, load: suspend () -> T): Resource<T> {
        val existing = resources[slot] as? Entry<T>
        if (existing == null) {
            val created = Entry(key, viewModelScope, load)
            resources[slot] = created as Entry<Any?>
            created.start()
            return created.resource
        }
        existing.loader = load
        if (existing.key != key) {
            existing.key = key
            existing.state.value = null
            existing.error.value = null
            existing.start()
        }
        return existing.resource
    }

    @Suppress("UNCHECKED_CAST")
    internal fun <T> state(slot: String, init: () -> T): MutableState<T> =
        states.getOrPut(slot) { mutableStateOf(init() as Any?) } as MutableState<T>
}

/**
 * Loads and caches a settings resource inside [SettingsScreenViewModel] under an explicit [slot] so
 * multiple resources in the same composable or across tablet detail panes never collide or overwrite each other.
 */
@Composable
fun <T> rememberResource(slot: String, key: Any?, load: suspend () -> T): Resource<T> {
    val vm: SettingsScreenViewModel = viewModel()
    val resource = vm.resource(slot, key, load)
    LaunchedEffect(vm, slot) { vm.entered(slot) }
    return resource
}

/**
 * State that outlives a rotation, a theme change and a visit to a sub-page, and ends when the screen is closed. Kept in
 * memory only, so it also suits keys and passwords.
 */
@Composable
internal fun <T> rememberSettingsState(slot: String, init: () -> T): MutableState<T> {
    val vm: SettingsScreenViewModel = viewModel()
    return vm.state(slot, init)
}

/** Long text being written on a settings screen. It survives the app being stopped, like rememberSaveable, whatever its length. */
@Composable
internal fun rememberLongText(): MutableState<String> {
    val context = LocalContext.current
    val name = rememberSaveable { LongDrafts.newName() }
    val drafts = remember(context) { LongDrafts(OfflinePaths(context).drafts) }
    return rememberSaveable(
        saver = Saver<MutableState<String>, String>({ drafts.pack(name, it.value) }, { mutableStateOf(drafts.unpack(it)) }),
    ) { mutableStateOf("") }
}

/** Single-flight writes for a settings screen: [busy] while one runs, [error] after one failed. */
@Stable
class Writes(private val scope: CoroutineScope) {
    var busy by mutableStateOf(false)
        private set
    var error by mutableStateOf<UiText?>(null)

    /** Runs [block]; on success calls [onDone]. Ignored while another write is running. */
    fun run(onDone: () -> Unit = {}, block: suspend () -> Unit) {
        if (busy) return
        busy = true
        error = null
        scope.launch {
            try {
                block()
                onDone()
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                error = settingsError(failure)
            } finally {
                busy = false
            }
        }
    }
}

@Composable
fun rememberWrites(): Writes {
    val vm: SettingsScreenViewModel = viewModel()
    return vm.writes
}

/** The view model stores of the settings pages opened in the tablet layout's detail pane, by page. */
internal class SettingsPaneStores : ViewModel() {
    private val stores = mutableMapOf<String, ViewModelStore>()

    fun store(page: String): ViewModelStore = stores.getOrPut(page) { ViewModelStore() }

    fun close(page: String) {
        stores.remove(page)?.clear()
    }

    override fun onCleared() {
        stores.values.forEach(ViewModelStore::clear)
        stores.clear()
    }
}

/**
 * Gives [page] in the tablet layout's detail pane view models of its own, as a page has on a phone: an error or an edit of one
 * page does not show on the next, and they end when another page opens. A rotation keeps them.
 */
@Composable
internal fun SettingsPaneOwner(page: String, content: @Composable () -> Unit) {
    val stores: SettingsPaneStores = viewModel()
    val activity = LocalActivity.current
    val owner = remember(stores, page) {
        object : ViewModelStoreOwner {
            override val viewModelStore = stores.store(page)
        }
    }
    DisposableEffect(stores, page) {
        onDispose { if (activity?.isChangingConfigurations != true) stores.close(page) }
    }
    CompositionLocalProvider(LocalViewModelStoreOwner provides owner, content = content)
}

/** Set true inside expanded two-pane detail slots so the detail pane hides a redundant Back arrow. */
internal val LocalSubScreenHideBack = staticCompositionLocalOf { false }

/**
 * The frame of a native settings sub-screen: the shell top bar with a back arrow, a progress line while something loads
 * or saves, a banner for the last error, then the scrolling [content] (groups and rows).
 */
@Composable
fun SubScreen(
    title: String,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    busy: Boolean = false,
    error: UiText? = null,
    onRetry: (() -> Unit)? = null,
    actions: @Composable androidx.compose.foundation.layout.RowScope.() -> Unit = {},
    content: @Composable () -> Unit,
) {
    val scroll = rememberScrollState()
    val scrolled by remember { derivedStateOf { scroll.value > 0 } }
    val hideBack = LocalSubScreenHideBack.current
    Column(modifier.fillMaxSize()) {
        ReiTopBar(title, scrolled = scrolled, onBack = if (hideBack) null else onBack, actions = actions)
        if (busy) LinearProgressIndicator(Modifier.fillMaxWidth()) else androidx.compose.foundation.layout.Spacer(Modifier.padding(top = 4.dp))
        Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.TopCenter) {
            Column(
                Modifier
                    .widthIn(max = 760.dp)
                    .fillMaxWidth()
                    .verticalScroll(scroll)
                    .padding(horizontal = 16.dp)
                    .padding(bottom = 32.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                if (error != null) {
                    StatusBanner(
                        error.asString(),
                        kind = StatusKind.Error,
                        actionLabel = onRetry?.let { stringResource(R.string.common_try_again) },
                        onAction = onRetry,
                    )
                }
                content()
            }
        }
    }
}

internal fun settingsError(failure: Exception): UiText =
    failure.asUiText(UiText.Resource(R.string.settings_err_generic))

/** A stored millisecond timestamp as a short local date and time, or null when absent. */
internal fun dateTime(millis: Long?): String? = millis?.let { DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(it)) }

internal fun count(value: Long?): String = value?.let { NumberFormat.getIntegerInstance().format(it) } ?: "—"

/**
 * A count with the web app's K, M, B and T abbreviations: one decimal at most, no trailing zero, halves rounded up, so 1,000
 * is "1K", 1,150 is "1.2K", 999,950 is "1M" and anything under 1,000 is written out. Mirrors `Intl.NumberFormat("en-US",
 * { notation: "compact", maximumFractionDigits: 1 })`, which the web's Usage page uses. Use it for token and usage counts.
 */
internal fun compactCount(value: Long): String {
    if (kotlin.math.abs(value) < 1_000L) return value.toString()
    return runCatching {
        val formatter = android.icu.text.CompactDecimalFormat.getInstance(
            Locale.getDefault(),
            android.icu.text.CompactDecimalFormat.CompactStyle.SHORT,
        )
        formatter.maximumFractionDigits = 1
        formatter.setRoundingMode(android.icu.math.BigDecimal.ROUND_HALF_UP)
        formatter.format(value)
    }.getOrElse {
        compactCountFallback(value)
    }
}

private fun compactCountFallback(value: Long): String {
    val thousand = java.math.BigDecimal(1_000)
    var scaled = java.math.BigDecimal(value).abs()
    if (scaled < thousand) return value.toString()
    val units = listOf("K", "M", "B", "T")
    scaled = scaled.divide(thousand)
    var unit = 0
    // A value that rounds up to 1,000 of its unit is written in the next unit: 999,950 is "1M", not "1000K".
    while (unit < units.lastIndex && scaled.setScale(1, java.math.RoundingMode.HALF_UP) >= thousand) {
        scaled = scaled.divide(thousand)
        unit++
    }
    val text = scaled.setScale(1, java.math.RoundingMode.HALF_UP).stripTrailingZeros().toPlainString()
    return (if (value < 0) "-" else "") + text + units[unit]
}

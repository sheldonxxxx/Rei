package dev.rei.android.di

import android.content.Context
import android.content.SharedPreferences
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.provider.DocumentsContract
import androidx.core.content.edit
import dev.rei.android.ReiFirebase
import dev.rei.android.ReiNotifications
import dev.rei.android.data.AppBehaviorStore
import dev.rei.android.data.ChatCatalogRepository
import dev.rei.android.data.CredentialStore
import dev.rei.android.data.CredentialsGateway
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.SpacesRepository
import dev.rei.android.data.WorkspaceRepository
import dev.rei.android.data.offline.OfflineCatalog
import dev.rei.android.data.offline.OfflineCleanup
import dev.rei.android.data.offline.OfflinePaths
import dev.rei.android.data.offline.OfflineStore
import dev.rei.android.data.offline.ShareHandoffStore
import dev.rei.android.data.offline.SyncEngine
import dev.rei.android.data.offline.SyncProgress
import dev.rei.android.data.offline.SyncScheduler
import dev.rei.android.data.offline.SyncStatusRepository
import dev.rei.android.data.offline.UploadNotifications
import dev.rei.android.data.offline.WorkOrigin
import dev.rei.android.data.offline.workOrigin
import dev.rei.android.feature.chat.ShowDetailsStore
import dev.rei.android.feature.media.MediaPreprocessor
import dev.rei.android.feature.widgets.WidgetStore
import dev.rei.android.feature.widgets.WidgetUpdater
import dev.rei.android.ui.theme.ThemePreferenceStore
import dev.rei.android.update.UpdateManager
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

/** Dispatchers injected across repositories and ViewModels so tests can override them deterministically. */
data class AppDispatchers(
    val io: CoroutineDispatcher = Dispatchers.IO,
    val default: CoroutineDispatcher = Dispatchers.Default,
    val main: CoroutineDispatcher = Dispatchers.Main.immediate,
)

/**
 * Application-scoped dependency container. Owns long-lived stores, repositories, and the application coroutine scope
 * so feature ViewModels never reach into a God-ViewModel (`ReiViewModel`) or process-wide event singletons.
 */
class AppContainer(context: Context, val dispatchers: AppDispatchers = AppDispatchers()) {
    val appContext: Context = context.applicationContext
    val appScope: CoroutineScope = CoroutineScope(SupervisorJob() + dispatchers.main)

    val credentials: CredentialsGateway = CredentialStore(appContext)
    val chatPreferences: SharedPreferences = appContext.getSharedPreferences("chat_state", Context.MODE_PRIVATE)
    val themePreferenceStore: ThemePreferenceStore by lazy { ThemePreferenceStore.get(appContext) }
    val showDetailsStore: ShowDetailsStore by lazy { ShowDetailsStore.get(appContext) }
    val updateManager: UpdateManager by lazy { UpdateManager.get(appContext) }
    val behaviorStore: AppBehaviorStore by lazy { AppBehaviorStore.get(appContext) }

    val offlinePaths: OfflinePaths by lazy { OfflinePaths(appContext).also { it.prepare() } }
    val offlineStore: OfflineStore by lazy { OfflineStore(appContext) }
    val shareHandoff: ShareHandoffStore by lazy { ShareHandoffStore() }
    val syncProgress: MutableStateFlow<SyncProgress?> = MutableStateFlow(null)
    val mediaPreprocessor: MediaPreprocessor by lazy { MediaPreprocessor(appContext, offlinePaths) }

    val notificationPrefetcher: dev.rei.android.data.NotificationPrefetcher by lazy {
        dev.rei.android.data.NotificationPrefetcher(
            scope = appScope,
            offlineStore = offlineStore,
            apiProvider = { sessionRepository.currentApi },
            credentials = credentials,
            dispatchers = dispatchers,
        )
    }

    val workspaceRepository: WorkspaceRepository by lazy {
        WorkspaceRepository(
            scope = appScope,
            apiProvider = { sessionRepository.currentApi },
            onAuthFailure = sessionRepository::reportFailure,
        )
    }

    val sessionRepository: SessionRepository by lazy {
        SessionRepository(
            scope = appScope,
            credentials = credentials,
            dispatchers = dispatchers,
            onSyncPush = { ReiFirebase.sync(appContext) },
            onSignedOut = {
                notificationPrefetcher.clear()
                ReiNotifications.signedOut(appContext)
            },
            onAccountCleared = { wipeLocal ->
                notificationPrefetcher.clear()
                WidgetStore.clearAccountData(appContext, wipeLocal = wipeLocal)
                // Drafts, attachments and last-chat pointers belong to the account, and a 401/426 only pauses it.
                if (wipeLocal) chatPreferences.edit { clear() }
                WidgetUpdater.refreshAllAsync(appContext)
                kotlinx.coroutines.withContext(dispatchers.io) {
                    runCatching {
                        if (wipeLocal) {
                            OfflineCleanup.run(appContext, offlineStore, shareHandoff)
                        } else {
                            // A 401/426 pauses sync; queued captures must be there when the person signs in again.
                            SyncScheduler.cancelAll(appContext)
                            offlineStore.resetInterrupted()
                            shareHandoff.clear()
                            dev.rei.android.feature.share.DirectShareManager.clear(appContext)
                            runCatching {
                                appContext.contentResolver.notifyChange(
                                    DocumentsContract.buildRootsUri(OfflineCleanup.Authority),
                                    null,
                                )
                            }
                        }
                    }
                }
            },
            onOutdated = { updateManager.onClientOutdated() },
            openNotificationIntent = { intent -> ReiNotifications.open(appContext, intent, sessionRepository.currentApi?.serverUrl) },
            isNetworkAvailable = ::isNetworkAvailable,
            onReconnected = {
                SyncScheduler.enqueue(appContext)
                offlineCatalog.onReconnected()
            },
            localOwnerServerUrl = offlineStore::ownerServerUrl,
            hasUnownedLocalData = offlineStore::hasAccountData,
            mayKeepUnownedData = { api ->
                kotlinx.coroutines.withContext(dispatchers.io) {
                    when (workOrigin(api, offlineStore.serverIds())) {
                        WorkOrigin.SameServer -> true
                        WorkOrigin.OtherServer -> false
                        WorkOrigin.Unknown -> {
                            offlineStore.holdOutboxForReview()
                            true
                        }
                    }
                }
            },
            onBindLocalOwner = { url ->
                kotlinx.coroutines.withContext(dispatchers.io) {
                    runCatching { offlineStore.setOwnerServerUrl(url) }
                }
            },
        )
    }

    val chatCatalogRepository: ChatCatalogRepository by lazy {
        ChatCatalogRepository(
            scope = appScope,
            session = sessionRepository,
            preferences = chatPreferences,
            dispatchers = dispatchers,
            offlineStore = offlineStore,
            prefetcher = notificationPrefetcher,
        )
    }

    val spacesRepository: SpacesRepository by lazy {
        SpacesRepository(
            scope = appScope,
            session = sessionRepository,
            dispatchers = dispatchers,
            offlineStore = offlineStore,
        )
    }

    val syncStatusRepository: SyncStatusRepository by lazy {
        SyncStatusRepository(scope = appScope, store = offlineStore, dispatchers = dispatchers)
    }

    val syncEngine: SyncEngine by lazy {
        SyncEngine(
            store = offlineStore,
            apiProvider = { sessionRepository.currentApi },
            onAuthFailure = sessionRepository::reportFailure,
            onProgress = { index, total, fileName -> syncProgress.value = SyncProgress(index, total, fileName) },
            isUnmetered = ::isUnmetered,
            wifiOnlyForLargeUploads = { behaviorStore.state.value.wifiOnlyLargeUploads },
            conflictCopySuffix = appContext.getString(dev.rei.android.R.string.sync_conflict_copy_suffix),
            defaultNoteTitle = appContext.getString(dev.rei.android.R.string.share_new_page_title),
            onSynced = { op ->
                if (op == dev.rei.android.data.offline.OutboxOp.KnowledgeCreate ||
                    op == dev.rei.android.data.offline.OutboxOp.KnowledgeSave ||
                    op == dev.rei.android.data.offline.OutboxOp.KnowledgeAppend
                ) {
                    workspaceRepository.notifyPagesChanged()
                } else {
                    workspaceRepository.notifyFilesChanged()
                    notifyDocuments()
                }
            },
        )
    }

    val offlineCatalog: OfflineCatalog by lazy {
        OfflineCatalog(
            context = appContext,
            scope = appScope,
            store = offlineStore,
            session = sessionRepository,
            workspace = workspaceRepository,
            dispatchers = dispatchers,
            onLibraryRefreshed = { folderId -> notifyLibrary(folderId) },
            chatCatalog = chatCatalogRepository,
            spaces = spacesRepository,
        )
    }

    @OptIn(FlowPreview::class)
    fun start() {
        UploadNotifications.ensureChannel(appContext)
        registerNetworkCallback()
        WidgetUpdater.syncPeriodicScheduleAsync(appContext)
        // Start observing Spaces with the other application-scoped repositories, even if the drawer is not opened yet.
        spacesRepository
        // Opening or creating the SQLite store and deleting old staging files stays off the main thread.
        appScope.launch(dispatchers.io) {
            offlineStore.resetInterrupted()
            runCatching {
                offlinePaths.sweepStaging(offlineStore.outbox().mapNotNull { it.stagedFilePath }.toSet())
            }
            appScope.launch(dispatchers.main) {
                syncStatusRepository.start()
                offlineCatalog.start()
                appScope.launch(dispatchers.main) {
                    combine(
                        sessionRepository.state.map { it.restoring }.distinctUntilChanged(),
                        sessionRepository.api,
                    ) { restoring, api -> restoring to (api != null) }
                        .distinctUntilChanged()
                        .collect { (restoring, hasApi) ->
                            if (!restoring) {
                                WidgetStore.setSignedIn(appContext, hasApi)
                                WidgetUpdater.refreshAllAsync(appContext)
                                // Disconnecting stops the periodic refresh; a new sign-in brings it back.
                                if (hasApi) WidgetUpdater.syncPeriodicScheduleAsync(appContext)
                            }
                        }
                }
                appScope.launch(dispatchers.main) {
                    sessionRepository.api.collect { api ->
                        if (api != null) {
                            SyncScheduler.enqueue(appContext)
                            if (behaviorStore.state.value.wifiOnlyLargeUploads) {
                                SyncScheduler.enqueue(appContext, requiresUnmetered = true)
                            }
                            notifyLibrary(null)
                        }
                    }
                }
                appScope.launch(dispatchers.main) {
                    offlineStore.changes.debounce(600).collect {
                        WidgetUpdater.refreshDataWidgetsAsync(appContext)
                    }
                }
                // Chats and Spaces change with every event while an agent works, so their widgets follow every two seconds at most.
                appScope.launch(dispatchers.main) {
                    offlineStore.chatCacheChanges.conflate().collect {
                        delay(2_000)
                        WidgetUpdater.refreshAgentsChatsAsync(appContext)
                    }
                }
                appScope.launch(dispatchers.main) {
                    offlineStore.spaceCacheChanges.conflate().collect {
                        delay(2_000)
                        WidgetUpdater.refreshSpacesAsync(appContext)
                    }
                }
                appScope.launch(dispatchers.main) {
                    sessionRepository.changes.collect { type ->
                        if (type == "knowledge.changed") workspaceRepository.notifyPagesChanged()
                    }
                }
            }
        }
    }

    private fun registerNetworkCallback() {
        runCatching {
            val manager = appContext.getSystemService(ConnectivityManager::class.java) ?: return
            manager.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    if (sessionRepository.state.value.offline) {
                        appScope.launch(dispatchers.main) { sessionRepository.reconnect() }
                    }
                }

                override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                    if (networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
                        sessionRepository.state.value.offline
                    ) {
                        appScope.launch(dispatchers.main) { sessionRepository.reconnect() }
                    }
                }
            })
        }
    }

    private fun isNetworkAvailable(): Boolean {
        val manager = appContext.getSystemService(ConnectivityManager::class.java) ?: return true
        val network = manager.activeNetwork ?: return false
        val capabilities = manager.getNetworkCapabilities(network) ?: return false
        return capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }

    private fun isUnmetered(): Boolean {
        val manager = appContext.getSystemService(ConnectivityManager::class.java) ?: return false
        val capabilities = manager.activeNetwork?.let(manager::getNetworkCapabilities) ?: return false
        return capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
    }

    /** Every open list in the Files app: an upload can change a file in any folder. */
    private fun notifyDocuments() {
        runCatching { appContext.contentResolver.notifyChange(Uri.parse("content://${OfflineCleanup.Authority}"), null) }
    }

    private fun notifyLibrary(folderId: String?) {
        val parent = folderId?.let { "folder:$it" } ?: "root"
        runCatching {
            appContext.contentResolver.notifyChange(
                DocumentsContract.buildChildDocumentsUri(OfflineCleanup.Authority, parent),
                null,
            )
            appContext.contentResolver.notifyChange(DocumentsContract.buildRootsUri(OfflineCleanup.Authority), null)
        }
    }
}

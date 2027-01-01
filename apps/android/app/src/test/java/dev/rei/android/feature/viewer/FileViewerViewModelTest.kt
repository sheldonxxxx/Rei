package dev.rei.android.feature.viewer

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.viewModelScope
import dev.rei.android.R
import dev.rei.android.data.CredentialsGateway
import dev.rei.android.data.SavedConnection
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.UndoAction
import dev.rei.android.data.WorkspaceNotice
import dev.rei.android.data.WorkspaceRepository
import dev.rei.android.data.offline.CachedLibraryFile
import dev.rei.android.data.offline.FakeOfflineReadCache
import dev.rei.android.di.AppDispatchers
import dev.rei.android.feature.drive.DriveCache
import dev.rei.android.ui.ReiStateException
import dev.rei.android.ui.UiText
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

@OptIn(ExperimentalCoroutinesApi::class)
class FileViewerViewModelTest {
    private val mainThread = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
    private val dispatchers = AppDispatchers(io = Dispatchers.IO, default = Dispatchers.Default, main = mainThread)
    private val models = mutableListOf<FileViewerViewModel>()

    @Before
    fun setUp() {
        Dispatchers.setMain(mainThread)
    }

    @After
    fun tearDown() {
        models.forEach { it.viewModelScope.cancel() }
        models.clear()
        Dispatchers.resetMain()
        mainThread.close()
    }

    @get:Rule
    val temporary = TemporaryFolder()

    private fun model(
        session: SessionRepository,
        workspace: WorkspaceRepository,
        savedState: SavedStateHandle,
        videoCacheDir: File? = null,
    ) = FileViewerViewModel("f1", null, session, workspace, savedState, dispatchers, videoCacheDir).also { models += it }

    private class FakeCredentials(@Volatile var saved: SavedConnection?) : CredentialsGateway {
        override fun load() = saved
        override fun save(serverUrl: String, token: String?) { saved = SavedConnection(serverUrl, token) }
        override fun clear() { saved = null }
    }

    private fun detailJson(trashedAt: Long? = null): String {
        val trashedField = trashedAt?.let { ""","trashedAt":"$it"""" } ?: ""
        return """{"file":{"id":"f1","name":"readme.txt","origin":"upload","createdAt":1,"updatedAt":2,"favorite":false$trashedField,
            "current":{"fileId":"f1","versionId":"v1","number":1,"name":"readme.txt","mediaType":"text/plain","size":11,"createdAt":1}},
            "versions":[{"fileId":"f1","versionId":"v1","number":1,"name":"readme.txt","mediaType":"text/plain","size":11,"createdAt":1}],
            "chats":[]}"""
    }

    @Test
    fun loadsTextPreviewCompletesDownloadAfterProcessDeathAndEmitsTrashUndo() = runBlocking {
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                    "/api/health" -> MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/files/f1" -> when (request.method) {
                        "GET" -> MockResponse().setBody(detailJson())
                        "PATCH" -> MockResponse().setBody(detailJson(trashedAt = 1234L))
                        else -> MockResponse().setResponseCode(404)
                    }
                    "/api/files/f1/versions/v1/content" -> MockResponse().setBody("hello world")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val session = SessionRepository(scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, autoRestore = false)
            val workspace = WorkspaceRepository(scope, { session.currentApi })
            val savedState = SavedStateHandle()

            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn } }

            val vm = model(session, workspace, savedState)
            val previewState = withTimeout(5_000) { vm.state.first { it.content is ViewerContent.Words } }
            assertEquals("hello world", (previewState.content as ViewerContent.Words).text)

            val version = previewState.shown!!
            assertEquals(DownloadTarget("readme.txt", "text/plain"), vm.prepareDownload(version))

            // Simulate process death before CreateDocument picker returns.
            val recreated = model(session, workspace, savedState)
            val notices = mutableListOf<WorkspaceNotice>()
            val events = mutableListOf<ViewerEvent>()
            val collectNotices = launch(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) { workspace.notices.collect { notices += it } }
            val collectEvents = launch(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) { recreated.events.collect { events += it } }

            val out = ByteArrayOutputStream()
            recreated.completeDownload { out }
            withTimeout(5_000) {
                while (notices.isEmpty()) delay(10)
            }
            assertEquals("hello world", out.toString("UTF-8"))
            assertEquals(dev.rei.android.ui.UiText.Resource(dev.rei.android.R.string.viewer_notice_saved, "readme.txt"), notices.last().message)

            recreated.setTrashed(true)
            withTimeout(5_000) {
                while (events.isEmpty() || notices.size < 2) delay(10)
            }
            assertEquals(listOf(ViewerEvent.Close), events)
            assertEquals(UndoAction.RestoreFile("f1"), notices.last().undo)

            collectNotices.cancel()
            collectEvents.cancel()
            scope.cancel()
        }
    }

    @Test
    fun appendsExtensionAndMimeTypeWhenDownloadingAnExtensionlessFile() = runBlocking {
        val htmlDetail = """{"file":{"id":"f1","name":"Catalog (HTML)","origin":"agent","createdAt":1,"updatedAt":2,"favorite":false,
            "current":{"fileId":"f1","versionId":"v1","number":1,"name":"Catalog (HTML)","mediaType":"text/html","size":16,"createdAt":1}},
            "versions":[{"fileId":"f1","versionId":"v1","number":1,"name":"Catalog (HTML)","mediaType":"text/html","size":16,"createdAt":1}],
            "chats":[]}"""
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                    "/api/health" -> MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/files/f1" -> MockResponse().setBody(htmlDetail)
                    "/api/files/f1/versions/v1/content" -> MockResponse().setBody("<h1>Catalog</h1>")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val session = SessionRepository(scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, autoRestore = false)
            val workspace = WorkspaceRepository(scope, { session.currentApi })
            val savedState = SavedStateHandle()

            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn } }

            val vm = model(session, workspace, savedState)
            val previewState = withTimeout(5_000) { vm.state.first { it.shown != null } }
            val version = previewState.shown!!
            assertEquals(DownloadTarget("Catalog (HTML).html", "text/html"), vm.prepareDownload(version))

            val notices = mutableListOf<WorkspaceNotice>()
            val collectNotices = launch(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) { workspace.notices.collect { notices += it } }
            val out = ByteArrayOutputStream()
            vm.completeDownload { out }
            withTimeout(5_000) {
                while (notices.isEmpty()) delay(10)
            }
            assertEquals("<h1>Catalog</h1>", out.toString("UTF-8"))
            assertEquals(
                UiText.Resource(R.string.viewer_notice_saved, "Catalog (HTML).html"),
                notices.last().message,
            )
            collectNotices.cancel()
            scope.cancel()
        }
    }

    private fun audioDetailJson(): String = """{"file":{"id":"f1","name":"voice.mp3","origin":"upload","createdAt":1,"updatedAt":2,"favorite":false,
        "current":{"fileId":"f1","versionId":"v1","number":1,"name":"voice.mp3","mediaType":"audio/mpeg","size":16,"createdAt":1}},
        "versions":[{"fileId":"f1","versionId":"v1","number":1,"name":"voice.mp3","mediaType":"audio/mpeg","size":16,"createdAt":1}],
        "chats":[]}"""

    @Test
    fun loadsAudioPreviewBytesFromTheAuthenticatedContentEndpoint() = runBlocking {
        MockWebServer().use { server ->
            val contentAuthorization = AtomicReference<String?>()
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                    "/api/health" -> MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/files/f1" -> MockResponse().setBody(audioDetailJson())
                    "/api/files/f1/versions/v1/content" -> {
                        contentAuthorization.set(request.getHeader("Authorization"))
                        MockResponse().setBody("ID3audio-preview")
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val session = SessionRepository(scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, autoRestore = false)
            val workspace = WorkspaceRepository(scope, { session.currentApi })
            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn } }

            val vm = model(session, workspace, SavedStateHandle())
            val previewState = withTimeout(5_000) { vm.state.first { it.content is ViewerContent.Audio } }
            val audio = previewState.content as ViewerContent.Audio
            assertEquals("voice.mp3", audio.name)
            assertEquals("ID3audio-preview", audio.bytes.decodeToString())
            assertEquals("Bearer tok", contentAuthorization.get())
            scope.cancel()
        }
    }

    @Test
    fun anAudioLoadFailureOffersRetry() = runBlocking {
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                    "/api/health" -> MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/files/f1" -> MockResponse().setBody(audioDetailJson())
                    "/api/files/f1/versions/v1/content" -> MockResponse().setResponseCode(503)
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val url = server.url("/").toString().removeSuffix("/")
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val session = SessionRepository(scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, autoRestore = false)
            val workspace = WorkspaceRepository(scope, { session.currentApi })
            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn } }

            val vm = model(session, workspace, SavedStateHandle())
            val previewState = withTimeout(5_000) { vm.state.first { it.content is ViewerContent.Unavailable } }
            val failure = previewState.content as ViewerContent.Unavailable
            assertTrue(failure.retry)
            assertEquals(
                dev.rei.android.ui.UiText.Resource(dev.rei.android.R.string.viewer_err_preview_http, 503),
                failure.message,
            )
            scope.cancel()
        }
    }

    private fun videoDetailJson(videoSize: Long): String = """{"file":{"id":"f1","name":"clip.mp4","origin":"upload","createdAt":1,"updatedAt":3,"favorite":false,
        "current":{"fileId":"f1","versionId":"v2","number":2,"name":"clip.mp4","mediaType":"video/mp4","size":$videoSize,"createdAt":2}},
        "versions":[{"fileId":"f1","versionId":"v2","number":2,"name":"clip.mp4","mediaType":"video/mp4","size":$videoSize,"createdAt":2},
        {"fileId":"f1","versionId":"v1","number":1,"name":"notes.txt","mediaType":"text/plain","size":5,"createdAt":1}],
        "chats":[]}"""

    private suspend fun signedIn(server: MockWebServer, scope: CoroutineScope): Pair<SessionRepository, WorkspaceRepository> {
        val url = server.url("/").toString().removeSuffix("/")
        val session = SessionRepository(scope, FakeCredentials(SavedConnection(url, "tok")), dispatchers, autoRestore = false)
        val workspace = WorkspaceRepository(scope, { session.currentApi })
        session.restore()
        withTimeout(5_000) { session.state.first { it.signedIn } }
        return session to workspace
    }

    @Test
    fun loadsAVideoIntoAPrivateCacheFileAndDeletesItWhenAnotherVersionIsShown() = runBlocking {
        MockWebServer().use { server ->
            val contentAuthorization = AtomicReference<String?>()
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                    "/api/health" -> MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/files/f1" -> MockResponse().setBody(videoDetailJson(videoSize = 13))
                    "/api/files/f1/versions/v2/content" -> {
                        contentAuthorization.set(request.getHeader("Authorization"))
                        MockResponse().setBody("video-preview")
                    }
                    "/api/files/f1/versions/v1/content" -> MockResponse().setBody("notes")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val (session, workspace) = signedIn(server, scope)
            val cache = temporary.newFolder("viewer-video")

            val vm = model(session, workspace, SavedStateHandle(), cache)
            val videoState = withTimeout(5_000) { vm.state.first { it.content is ViewerContent.Video } }
            val video = videoState.content as ViewerContent.Video
            assertEquals(cache, video.file.parentFile)
            assertTrue(video.file.name.endsWith(".mp4"))
            assertEquals("video-preview", video.file.readText())
            assertEquals(13L, video.sizeBytes)
            assertEquals(null, videoState.progress)
            assertEquals("Bearer tok", contentAuthorization.get())

            vm.showVersion(videoState.detail!!.versions.first { it.versionId == "v1" })
            withTimeout(5_000) { vm.state.first { it.content is ViewerContent.Words } }
            assertFalse(video.file.exists())
            assertEquals(0, cache.listFiles()!!.size)
            scope.cancel()
        }
    }

    @Test
    fun aVideoOverThePreviewCapOffersDownloadWithoutFetchingIt() = runBlocking {
        MockWebServer().use { server ->
            val contentRequests = java.util.concurrent.atomic.AtomicInteger()
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                    "/api/health" -> MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/files/f1" -> MockResponse().setBody(videoDetailJson(videoSize = 100L * 1024 * 1024 + 1))
                    "/api/files/f1/versions/v2/content" -> {
                        contentRequests.incrementAndGet()
                        MockResponse().setBody("too big")
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val (session, workspace) = signedIn(server, scope)
            val cache = temporary.newFolder("viewer-video")

            val vm = model(session, workspace, SavedStateHandle(), cache)
            val previewState = withTimeout(5_000) { vm.state.first { it.content is ViewerContent.Unavailable } }
            val failure = previewState.content as ViewerContent.Unavailable
            assertEquals(UiText.Resource(R.string.viewer_err_too_large), failure.message)
            assertFalse(failure.retry)
            assertEquals(0, contentRequests.get())
            assertEquals(0, cache.listFiles()!!.size)
            scope.cancel()
        }
    }

    @Test
    fun aVideoWithoutACacheFolderHasNoPreview() = runBlocking {
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                    "/api/health" -> MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/files/f1" -> MockResponse().setBody(videoDetailJson(videoSize = 13))
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val (session, workspace) = signedIn(server, scope)

            val vm = model(session, workspace, SavedStateHandle())
            val previewState = withTimeout(5_000) { vm.state.first { it.content is ViewerContent.Unavailable } }
            assertEquals(UiText.Resource(R.string.viewer_err_no_preview), (previewState.content as ViewerContent.Unavailable).message)
            scope.cancel()
        }
    }

    @Test
    fun anOversizedPreviewOffersDownloadInsteadOfRetry() {
        val failure = previewUnavailable(ReiStateException(UiText.Resource(R.string.viewer_err_too_large)))
        assertEquals(UiText.Resource(R.string.viewer_err_too_large), failure.message)
        assertFalse(failure.retry)
    }

    @Test
    fun offlinePreviewsFromDriveCacheAndNeverDeletesSharedVideoFile() = runBlocking {
        val driveRoot = temporary.newFolder("drive-cache")
        val driveCache = dev.rei.android.feature.drive.DriveCache(driveRoot)
        val offlineCache = dev.rei.android.data.offline.FakeOfflineReadCache()
        val cachedVideo = driveCache.fileFor("f-vid", "v1").apply { writeText("mp4-bytes") }
        offlineCache.cacheLibrary(
            emptyList(),
            listOf(
                dev.rei.android.data.LibraryFile(
                    id = "f-vid",
                    name = "demo.mp4",
                    origin = "upload",
                    creator = "",
                    createdAt = 1L,
                    updatedAt = 2L,
                    favorite = false,
                    trashedAt = null,
                    current = dev.rei.android.data.LibraryVersion("f-vid", "v1", 1, "demo.mp4", "video/mp4", 9L, 2L, ""),
                ),
            ),
            folderId = null,
        )
        val scope = CoroutineScope(SupervisorJob() + mainThread)
        try {
            val session = SessionRepository(
                scope,
                FakeCredentials(SavedConnection("http://127.0.0.1:1", "tok")),
                dispatchers,
                isNetworkAvailable = { false },
                autoRestore = false,
            )
            val workspace = WorkspaceRepository(scope, { session.currentApi })
            session.restore()
            withTimeout(5_000) { session.state.first { it.signedIn && it.offline } }

            val vm = FileViewerViewModel("f-vid", null, session, workspace, SavedStateHandle(), dispatchers, null, offlineCache, driveCache)
                .also { models += it }
            val state = withTimeout(5_000) { vm.state.first { it.content is ViewerContent.Video } }
            assertEquals(cachedVideo, (state.content as ViewerContent.Video).file)

            // Cancelling the ViewModel clears ownsVideoFile=false, so the shared DriveCache file must survive.
            vm.reload()
            withTimeout(5_000) { vm.state.first { it.content is ViewerContent.Video } }
            assertTrue(cachedVideo.exists())

            val uncached = FileViewerViewModel("missing", null, session, workspace, SavedStateHandle(), dispatchers, null, offlineCache, driveCache)
                .also { models += it }
            val errState = withTimeout(5_000) { uncached.state.first { it.error != null } }
            assertEquals(UiText.Resource(R.string.viewer_err_offline_uncached), errState.error)
        } finally {
            scope.cancel()
        }
    }

    /** A file with a version 2 and the older 1, as this phone keeps it: only the newest version's details. */
    private fun keptFile() = CachedLibraryFile(
        id = "f1", folderId = null, name = "notes.txt", mimeType = "text/plain", sizeBytes = 3, latestVersionId = "v2", favorite = false,
        trashed = false, updatedAt = 2, localCachePath = null, localCacheVersionId = null, localThumbPath = null,
    )

    @Test
    fun anOlderVersionIsNotReplacedByTheNewestWhenTheServerCannotBeAsked() = runBlocking {
        MockWebServer().use { server ->
            val down = java.util.concurrent.atomic.AtomicBoolean(true)
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                    "/api/health" -> MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/files/f1" -> if (down.get()) MockResponse().setResponseCode(503) else MockResponse().setBody(videoDetailJson(13))
                    "/api/files/f1/versions/v1/content" -> MockResponse().setBody("notes")
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val (session, workspace) = signedIn(server, scope)
            val kept = FakeOfflineReadCache().apply { files["f1"] = keptFile() }
            val cache = DriveCache(temporary.newFolder("drive"))
            fun open(version: String?) =
                FileViewerViewModel("f1", version, session, workspace, SavedStateHandle(), dispatchers, null, kept, cache).also { models += it }
            cache.fileFor("f1", "v2").apply { parentFile?.mkdirs() }.writeText("new")

            // Without a version asked for, the newest is right.
            val newest = withTimeout(5_000) { open(null).state.first { it.content is ViewerContent.Words } }
            assertEquals("new", (newest.content as ViewerContent.Words).text)
            assertTrue(newest.isLatest)

            val vm = open("v1")
            val missing = withTimeout(5_000) { vm.state.first { it.error != null || it.shown != null } }
            assertEquals(null, missing.shown)

            // Back online, Try again still opens the version that was asked for.
            down.set(false)
            vm.retry()
            val online = withTimeout(5_000) { vm.state.first { it.content is ViewerContent.Words } }
            assertEquals("v1", online.shown?.versionId)

            // Once its bytes are on the phone, it opens without the server too, and says that it is an older one.
            down.set(true)
            cache.fileFor("f1", "v1").writeText("old")
            val offline = withTimeout(5_000) { open("v1").state.first { it.content is ViewerContent.Words } }
            assertEquals("old", (offline.content as ViewerContent.Words).text)
            assertFalse(offline.isLatest)
            scope.cancel()
        }
    }

    @Test
    fun aDownloadGoesOnAfterTheViewerIsClosedAndAFailedOneLeavesNoFile() = runBlocking {
        MockWebServer().use { server ->
            val release = java.util.concurrent.CountDownLatch(1)
            val cut = java.util.concurrent.atomic.AtomicBoolean(false)
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                    "/api/health" -> MockResponse().setBody("""{"ok":true,"protocolVersion":3,"minClientProtocol":3}""")
                    "/api/auth/state" -> MockResponse().setBody("""{"setupRequired":false,"signedIn":true,"totpEnabled":false}""")
                    "/api/files/f1" -> MockResponse().setBody(detailJson())
                    "/api/files/f1/versions/v1/content" -> {
                        if (!cut.get()) release.await(5, java.util.concurrent.TimeUnit.SECONDS)
                        MockResponse().setBody("hello world").apply {
                            if (cut.get()) socketPolicy = okhttp3.mockwebserver.SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY
                        }
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
            val scope = CoroutineScope(SupervisorJob() + mainThread)
            val (session, workspace) = signedIn(server, scope)
            val notices = mutableListOf<WorkspaceNotice>()
            val collect = launch(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) { workspace.notices.collect { notices += it } }
            val vm = FileViewerViewModel("f1", null, session, workspace, SavedStateHandle(), dispatchers, downloadScope = scope).also { models += it }
            val version = withTimeout(5_000) { vm.state.first { it.shown != null } }.shown!!

            val out = ByteArrayOutputStream()
            var discarded = 0
            vm.prepareDownload(version)
            vm.completeDownload(discard = { discarded++ }) { out }
            vm.viewModelScope.cancel()
            release.countDown()
            withTimeout(5_000) { while (notices.isEmpty()) delay(10) }
            assertEquals("hello world", out.toString("UTF-8"))
            assertEquals(0, discarded)

            cut.set(true)
            vm.prepareDownload(version)
            vm.completeDownload(discard = { discarded++ }) { ByteArrayOutputStream() }
            withTimeout(5_000) { while (discarded == 0) delay(10) }
            assertEquals(1, discarded)
            collect.cancel()
            scope.cancel()
        }
    }
}

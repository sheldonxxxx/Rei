package dev.rei.android.feature

import android.content.Context
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ApplicationProvider
import dev.rei.android.R
import dev.rei.android.data.KnowledgeNode
import dev.rei.android.data.KnowledgePageData
import dev.rei.android.data.LibraryDetail
import dev.rei.android.data.LibraryFile
import dev.rei.android.data.LibraryQuery
import dev.rei.android.data.LibraryTab
import dev.rei.android.data.LibraryVersion
import dev.rei.android.feature.knowledge.KnowledgeContent
import dev.rei.android.feature.knowledge.KnowledgePageContent
import dev.rei.android.feature.knowledge.KnowledgeUiState
import dev.rei.android.feature.knowledge.PageDraft
import dev.rei.android.feature.knowledge.PageUiState
import dev.rei.android.feature.library.LibraryContent
import dev.rei.android.feature.library.LibraryAction
import dev.rei.android.feature.library.LibraryCommands
import dev.rei.android.feature.library.LibraryUiState
import dev.rei.android.feature.viewer.FileViewerContent
import dev.rei.android.feature.viewer.ViewerContent
import dev.rei.android.feature.viewer.ViewerUiState
import dev.rei.android.shell.Destination
import dev.rei.android.shell.DrawerMode
import dev.rei.android.shell.LocalShell
import dev.rei.android.shell.ShellController
import dev.rei.android.ui.theme.ReiTheme
import dev.rei.android.ui.components.markdown.ReiMarkdown
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

/** The Library, viewer, Knowledge list and page view, found the way TalkBack finds them: by content description. */
class WorkspaceScreensTest {
    @get:Rule
    val compose = createComposeRule()

    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    private fun str(id: Int, vararg args: Any) = context.getString(id, *args)

    private val version = LibraryVersion("f1", "v2", 2, "report.pdf", "application/pdf", 2048, 1_700_000_000_000, "Rei")
    private val file = LibraryFile("f1", "report.pdf", "upload", "Me", 1_700_000_000_000, 1_700_000_000_000, false, null, version)
    private val detail = LibraryDetail(file, listOf(version), null, emptyList())

    @Composable
    private fun Shell(content: @Composable () -> Unit) {
        ReiTheme {
            CompositionLocalProvider(LocalShell provides ShellController(Destination.Library, DrawerMode.Modal, {}, {}, {}), content = content)
        }
    }

    @Test
    fun theLibraryHasASearchFieldAFilterButtonAndAnUploadFab() {
        var uploads = 0
        var typed = ""
        compose.setContent {
            Shell {
                LibraryContent(
                    state = LibraryUiState(files = listOf(file), loaded = true),
                    api = null,
                    onText = { typed = it }, onTab = {}, onType = {}, onOrigin = {}, onSort = {}, onResetFilters = {},
                    onOpen = {}, onRefresh = {}, onLoadMore = {}, onRetry = {}, onUpload = { uploads++ }, onDismissError = {},
                )
            }
        }
        compose.onNodeWithContentDescription(str(R.string.library_search)).performTextInput("inv")
        compose.waitForIdle()
        assertEquals("inv", typed)
        compose.onNodeWithContentDescription(str(R.string.common_filters)).assertIsEnabled()
        compose.onNodeWithContentDescription(str(R.string.library_upload_btn)).performClick()
        assertEquals(1, uploads)
        compose.onNodeWithText("report.pdf").assertExists()
    }

    @Test
    fun anEmptyLibrarySaysSo() {
        compose.setContent {
            Shell {
                LibraryContent(
                    LibraryUiState(loaded = true), null, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {},
                )
            }
        }
        compose.onNodeWithText(str(R.string.library_empty_default_title)).assertExists()
    }

    @Test
    fun theLibraryConfirmsTheNumberOfFilesToPermanentlyDelete() {
        val trashed = listOf(file.copy(trashedAt = 1L), file.copy(id = "f2", name = "notes.pdf", trashedAt = 1L))
        val actions = mutableListOf<LibraryAction>()
        compose.setContent {
            Shell {
                var state by remember { mutableStateOf(LibraryUiState(
                    loaded = true, query = LibraryQuery(tab = LibraryTab.Trash), files = trashed,
                )) }
                LibraryContent(
                    state, null, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {},
                    commands = LibraryCommands(
                        openFolder = {}, setListView = {},
                        startSelection = { state = state.copy(selecting = true) },
                        toggleSelection = { state = state.copy(selected = state.selected + it) },
                        finishSelection = { state = state.copy(selecting = false, selected = emptyList()) },
                        applySelection = { action, _ -> actions += action },
                        saveFolder = { _, _, _ -> }, clearFolderError = {}, dismissBatchResult = {},
                    ),
                )
            }
        }
        compose.onNodeWithText(str(R.string.library_select_files)).assertIsEnabled().performClick()
        compose.onNodeWithText("report.pdf").performClick()
        compose.onNodeWithText("notes.pdf").performClick()
        compose.onNodeWithText(str(R.string.library_selected_count, 2)).assertExists()
        compose.onNodeWithText(str(R.string.library_delete_files)).performClick()
        compose.onNodeWithText(context.resources.getQuantityString(R.plurals.library_delete_count, 2, 2)).assertExists()
        compose.onNodeWithText(str(R.string.common_cancel)).performClick()
        compose.onNodeWithText(str(R.string.library_selected_count, 2)).assertExists()
        compose.runOnIdle { assertEquals(emptyList<LibraryAction>(), actions) }
    }

    @Test
    fun theViewerOffersInfoHistoryDownloadAndTrash() {
        val calls = mutableListOf<String>()
        compose.setContent {
            Shell {
                FileViewerContent(
                    state = ViewerUiState(fileId = "f1", detail = detail, shown = version, content = ViewerContent.Unavailable("No preview.")),
                    api = null,
                    onBack = { calls += "back" },
                    onInfo = { calls += "info" },
                    onHistory = { calls += "history" },
                    onDownload = { calls += "download" },
                    onTrash = { calls += "trash" },
                    onRestore = { calls += "restore" },
                    onRetry = {}, onCompatibility = {}, onShowLatest = {},
                )
            }
        }
        compose.onNodeWithContentDescription(str(R.string.viewer_info)).assertIsEnabled().performClick()
        compose.onNodeWithContentDescription(str(R.string.viewer_download)).assertIsEnabled().performClick()
        val optionsDesc = str(R.string.viewer_options)
        val historyText = str(R.string.viewer_history)
        val trashText = str(R.string.knowledge_page_move_to_trash)
        val hasOverflow = compose.onAllNodesWithContentDescription(optionsDesc).fetchSemanticsNodes().isNotEmpty()
        if (hasOverflow) {
            compose.onNodeWithContentDescription(optionsDesc).performClick()
            compose.onNodeWithText(historyText).performClick()
            compose.onNodeWithContentDescription(optionsDesc).performClick()
            compose.onNodeWithText(trashText).performClick()
        } else {
            compose.onNodeWithContentDescription(historyText).assertIsEnabled().performClick()
            compose.onNodeWithContentDescription(trashText).assertIsEnabled().performClick()
        }
        assertEquals(listOf("info", "download", "history", "trash"), calls)
    }

    @Test
    fun aTrashedFileOffersRestoreInsteadOfTrash() {
        var restored = 0
        compose.setContent {
            Shell {
                FileViewerContent(
                    state = ViewerUiState(fileId = "f1", detail = detail.copy(file = file.copy(trashedAt = 1L)), shown = version, content = ViewerContent.Unavailable("x")),
                    api = null, onBack = {}, onInfo = {}, onHistory = {}, onDownload = {}, onTrash = {}, onRestore = { restored++ },
                    onRetry = {}, onCompatibility = {}, onShowLatest = {},
                )
            }
        }
        compose.onNodeWithContentDescription(str(R.string.knowledge_page_move_to_trash)).assertDoesNotExist()
        compose.onNodeWithContentDescription(str(R.string.knowledge_restore)).performClick()
        assertEquals(1, restored)
    }

    @Test
    fun theViewerActionsWaitForTheFileToLoad() {
        compose.setContent {
            Shell {
                FileViewerContent(ViewerUiState(fileId = "f1"), null, {}, {}, {}, {}, {}, {}, {}, {}, {})
            }
        }
        compose.onNodeWithContentDescription(str(R.string.viewer_info)).assertIsNotEnabled()
        compose.onNodeWithContentDescription(str(R.string.viewer_download)).assertIsNotEnabled()
    }

    @Test
    fun knowledgeHasSearchAndANewPageFab() {
        var created = 0
        compose.setContent {
            Shell {
                KnowledgeContent(
                    state = KnowledgeUiState(loaded = true),
                    onText = {}, onTab = {}, onToggleTag = {}, onResetFilters = {}, onToggleExpanded = {}, onEnsureTags = {},
                    onOpen = {}, onRestore = {}, onRefresh = {}, onRetry = {}, onNewPage = { created++ }, onDismissError = {},
                )
            }
        }
        compose.onNodeWithContentDescription(str(R.string.knowledge_search)).assertExists()
        compose.onNodeWithContentDescription(str(R.string.knowledge_new_page)).performClick()
        assertEquals(1, created)
        compose.onNodeWithText(str(R.string.knowledge_empty_default_title)).assertExists()
    }

    private val page = KnowledgePageData(
        id = "p1", parentId = null, title = "Trip plan", description = "Where to go", tags = listOf("travel"), revision = 1, locked = false,
        pinned = false, trashedAt = null, updatedAt = 1_700_000_000_000, updatedBy = "Me", body = "Pack light.", ancestors = emptyList(), children = emptyList(),
    )

    private fun pageContent(state: PageUiState, onEdit: () -> Unit = {}, onSave: () -> Unit = {}) = compose.setContent {
        Shell {
            KnowledgePageContent(
                state, null, menuOpen = false, onMenu = {}, onBack = {}, onEdit = onEdit, onSave = onSave, onTitle = {}, onDescription = {},
                onBody = {}, onTagEntry = {}, onCommitTag = {}, onRemoveTag = {}, onReload = {}, onRetry = {}, onOpenPage = {},
                onFavorite = {}, onTrash = {}, onRestore = {},
            )
        }
    }

    @Test
    fun aPageReadsFirstAndEditsOnDemand() {
        var edits = 0
        pageContent(PageUiState(pageId = "p1", page = page.copy(locked = true), loading = false), onEdit = { edits++ })
        compose.onNodeWithText("Trip plan").assertExists()
        compose.onNodeWithText(str(R.string.knowledge_page_edit)).performClick()
        assertEquals(1, edits)
        compose.onNodeWithContentDescription(str(R.string.knowledge_page_more_options)).assertExists()
    }

    @Test
    fun anAnchoredKnowledgeReaderScrollsToTheRequestedHeading() {
        compose.setContent {
            Shell {
                Column(Modifier.height(180.dp).verticalScroll(rememberScrollState())) {
                    ReiMarkdown(
                        "Introduction\n\n" + "An earlier paragraph.\n\n".repeat(24) + "## Packing checklist\n\nBring a map.",
                        api = null,
                        sectionAnchor = "packing-checklist",
                    )
                }
            }
        }
        compose.onNodeWithText("Packing checklist").assertIsDisplayed()
        compose.onNodeWithText("Bring a map.").assertIsDisplayed()
    }

    @Test
    fun theEditorHasOnePrimarySaveButtonThatNeedsAChange() {
        pageContent(PageUiState(pageId = "p1", page = page, loading = false, editing = true, draft = PageDraft("Trip plan", "Where to go", "Pack light.", listOf("travel"))))
        compose.onNodeWithText(str(R.string.common_save)).assertIsNotEnabled()
    }

    @Test
    fun savingIsEnabledOnceTheDraftChanges() {
        var saved = 0
        pageContent(
            PageUiState(pageId = "p1", page = page, loading = false, editing = true, draft = PageDraft("Trip plan 2", "Where to go", "Pack light.", listOf("travel"))),
            onSave = { saved++ },
        )
        compose.onNodeWithText(str(R.string.common_save)).assertIsEnabled().performClick()
        assertEquals(1, saved)
    }

    @Test
    fun clickingASubPageOpensIt() {
        val child = KnowledgeNode(
            id = "sub-1", parentId = "p1", title = "Day 1", description = "", updatedAt = 1_700_000_000_000,
            updatedBy = "Me", locked = false, pinned = false, inbox = false, childCount = 0, trashedAt = null,
        )
        var opened: String? = null
        compose.setContent {
            Shell {
                KnowledgePageContent(
                    PageUiState(pageId = "p1", page = page.copy(children = listOf(child)), loading = false),
                    null, menuOpen = false, onMenu = {}, onBack = {}, onEdit = {}, onSave = {}, onTitle = {}, onDescription = {},
                    onBody = {}, onTagEntry = {}, onCommitTag = {}, onRemoveTag = {}, onReload = {}, onRetry = {},
                    onOpenPage = { opened = it }, onFavorite = {}, onTrash = {}, onRestore = {},
                )
            }
        }
        compose.onNodeWithText("Day 1").performClick()
        assertEquals("sub-1", opened)
    }
}

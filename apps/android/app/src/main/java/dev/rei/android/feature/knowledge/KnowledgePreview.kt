package dev.rei.android.feature.knowledge

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import dev.rei.android.R
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.knowledgePage
import dev.rei.android.feature.settings.rememberResource
import dev.rei.android.ui.UiText
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.components.markdown.ReiMarkdown

/** Shared by the compact chat sheet and the expanded supporting pane. */
@Composable
internal fun KnowledgePreview(
    api: ReiApi,
    pageId: String,
    anchor: String?,
    onOpen: () -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
    sheet: Boolean,
) {
    val resource = rememberResource("chat.knowledge.preview", api to pageId) {
        api.knowledgePage(pageId).also {
            if (it.trashed) throw ReiApiException(404, "not_found", "", UiText.Resource(R.string.knowledge_preview_missing))
        }
    }
    LaunchedEffect(pageId) { if (resource.value != null && !resource.loading) resource.reload() }
    val page = resource.value
    val insets = if (sheet) Modifier else Modifier.statusBarsPadding().navigationBarsPadding()
    Column(modifier.then(insets).padding(horizontal = 20.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(
            page?.title ?: stringResource(R.string.knowledge_preview_title),
            Modifier.semantics { heading() }.padding(top = 8.dp),
            style = MaterialTheme.typography.titleLarge,
        )
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton(onOpen, enabled = page != null) { Text(stringResource(R.string.knowledge_open_in_reader)) }
            TextButton(onClose) { Text(stringResource(R.string.common_close)) }
        }
        HorizontalDivider()
        when {
            resource.loading -> Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                CircularProgressIndicator()
            }
            resource.error != null -> StatusBanner(
                resource.error?.asString() ?: stringResource(R.string.knowledge_preview_missing),
                kind = StatusKind.Error, actionLabel = stringResource(R.string.common_try_again), onAction = resource::reload,
            )
            page != null -> key(pageId, anchor) {
                val viewport = if (sheet) Modifier.heightIn(max = 480.dp) else Modifier.weight(1f)
                Column(
                    Modifier.fillMaxWidth().then(viewport).verticalScroll(rememberScrollState()).padding(bottom = 24.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    if (page.description.isNotBlank()) Text(page.description)
                    if (page.body.isBlank()) Text(stringResource(R.string.knowledge_page_empty_body))
                    else ReiMarkdown(page.body, api, sectionAnchor = anchor)
                }
            }
        }
    }
}

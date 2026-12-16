package dev.rei.android.data

import dev.rei.android.R
import dev.rei.android.ui.HasUiText
import dev.rei.android.ui.UiText
import java.io.IOException

/** A Space mutation or action was based on an outdated revision; the UI reloads and shows the refresh prompt. */
class SpaceStaleRevisionException : IllegalStateException(), HasUiText {
    override val uiText: UiText get() = UiText.Resource(R.string.space_detail_stale_revision)
}

/** A direct mutation or agentic action was attempted on an archived (read-only) Space. */
class SpaceArchivedException : IllegalStateException(), HasUiText {
    override val uiText: UiText get() = UiText.Resource(R.string.space_detail_archived_read_only)
}

/** Raised before buffering when a bounded download exceeds its byte budget. */
class ReiFileTooLargeException(val maxBytes: Long) : IOException("Downloaded file exceeds $maxBytes bytes")

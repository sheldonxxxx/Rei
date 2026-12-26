package dev.rei.android.feature.widgets

data class KnowledgeTaskItem(
    val lineIndex: Int,
    val checked: Boolean,
    val text: String,
)

data class KnowledgeWidgetContent(
    val tasks: List<KnowledgeTaskItem>,
    val previewLines: List<String>,
    val totalTasks: Int,
    val completedTasks: Int,
)

private val TaskLinePattern = Regex("""^(\s*[-*+]\s+\[)([ xX])(\]\s+)(.*)$""")
private val HeadingPrefix = Regex("""^#{1,6}\s+""")
private val BlockquotePrefix = Regex("""^>\s?""")
private val BulletPrefix = Regex("""^[-*+]\s+""")
private val LinkPattern = Regex("""\[([^\]]+)\]\([^)]*\)""")
private val InlineMarker = Regex("""[*_`~]+""")

/**
 * Extracts interactive GFM checklist items and clean preview lines from a Knowledge page body.
 * Preserves exact 0-based line indices into the normalized `\n` / `\r\n` split so [toggleTaskAtLine] matches reliably.
 */
fun parseKnowledgeForWidget(
    body: String,
    maxTasks: Int = 6,
    maxPreviewLines: Int = 5,
): KnowledgeWidgetContent {
    val lines = body.split("\n")
    val allTasks = mutableListOf<KnowledgeTaskItem>()
    val previewLines = mutableListOf<String>()

    var inFrontmatter = false
    for (index in lines.indices) {
        val raw = lines[index].trimEnd('\r')
        val trimmed = raw.trim()
        if (index == 0 && trimmed == "---") {
            inFrontmatter = true
            continue
        }
        if (inFrontmatter) {
            if (trimmed == "---") inFrontmatter = false
            continue
        }

        val taskMatch = TaskLinePattern.matchEntire(raw)
        if (taskMatch != null) {
            val checked = taskMatch.groupValues[2].equals("x", ignoreCase = true)
            val label = stripKnowledgeMarkdown(taskMatch.groupValues[4])
            if (label.isNotEmpty()) {
                allTasks += KnowledgeTaskItem(lineIndex = index, checked = checked, text = label.take(100))
            }
            continue
        }

        if (previewLines.size < maxPreviewLines && trimmed.isNotEmpty() && trimmed != "---") {
            val cleaned = trimmed
                .replace(HeadingPrefix, "")
                .replace(BlockquotePrefix, "")
                .replace(BulletPrefix, "")
                .let(::stripKnowledgeMarkdown)
            if (cleaned.isNotEmpty()) previewLines += cleaned.take(110)
        }
    }

    val shownTasks = if (allTasks.size <= maxTasks) {
        allTasks
    } else {
        // Prioritize unchecked items while keeping their document order.
        val unchecked = allTasks.filter { !it.checked }
        if (unchecked.size >= maxTasks) {
            unchecked.take(maxTasks)
        } else {
            val keepIndices = (unchecked + allTasks.filter { it.checked }.take(maxTasks - unchecked.size))
                .mapTo(HashSet()) { it.lineIndex }
            allTasks.filter { it.lineIndex in keepIndices }
        }
    }

    return KnowledgeWidgetContent(
        tasks = shownTasks,
        previewLines = previewLines,
        totalTasks = allTasks.size,
        completedTasks = allTasks.count { it.checked },
    )
}

/**
 * Toggles the checkbox marker (`[ ]` <-> `[x]`) at [lineIndex] while preserving surrounding lines and line endings.
 * Returns null if [lineIndex] is out of bounds or not a GFM task item.
 */
fun toggleTaskAtLine(body: String, lineIndex: Int): String? {
    val lines = body.split("\n").toMutableList()
    if (lineIndex !in lines.indices) return null
    val original = lines[lineIndex]
    val hasCr = original.endsWith("\r")
    val content = if (hasCr) original.dropLast(1) else original
    val match = TaskLinePattern.matchEntire(content) ?: return null
    val nextMark = if (match.groupValues[2].equals("x", ignoreCase = true)) " " else "x"
    val updated = match.groupValues[1] + nextMark + match.groupValues[3] + match.groupValues[4]
    lines[lineIndex] = if (hasCr) updated + "\r" else updated
    return lines.joinToString("\n")
}

private fun stripKnowledgeMarkdown(text: String): String =
    text.replace(LinkPattern, "$1")
        .replace(InlineMarker, "")
        .trim()

package dev.rei.android.feature.widgets

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class KnowledgeWidgetParserTest {
    @Test
    fun parsesTasksIgnoringFrontmatterAndTracksCounts() {
        val body = """
            ---
            title: Errands
            ---
            # Weekend
            - [ ] Buy **milk**
            - [x] Walk the dog
            * [X] Send invoice
            Plain note line
        """.trimIndent()

        val parsed = parseKnowledgeForWidget(body)
        assertEquals(3, parsed.totalTasks)
        assertEquals(2, parsed.completedTasks)
        assertEquals("Buy milk", parsed.tasks[0].text)
        assertEquals(false, parsed.tasks[0].checked)
        assertEquals(4, parsed.tasks[0].lineIndex)
        assertEquals("Weekend", parsed.previewLines[0])
        assertEquals("Plain note line", parsed.previewLines[1])
    }

    @Test
    fun togglesTaskLineAndPreservesLineEndings() {
        val body = "Intro\r\n- [ ] First task\r\n- [x] Second task"
        val checked = toggleTaskAtLine(body, 1)
        assertEquals("Intro\r\n- [x] First task\r\n- [x] Second task", checked)

        val unchecked = toggleTaskAtLine(checked!!, 2)
        assertEquals("Intro\r\n- [x] First task\r\n- [ ] Second task", unchecked)

        assertNull(toggleTaskAtLine(body, 0))
        assertNull(toggleTaskAtLine(body, 99))
    }

    @Test
    fun prioritizesUncheckedWhenTasksExceedLimit() {
        val body = """
            - [x] Done 1
            - [x] Done 2
            - [ ] Todo 1
            - [ ] Todo 2
        """.trimIndent()
        val parsed = parseKnowledgeForWidget(body, maxTasks = 2)
        assertEquals(4, parsed.totalTasks)
        assertEquals(2, parsed.completedTasks)
        assertEquals(listOf("Todo 1", "Todo 2"), parsed.tasks.map { it.text })
    }
}

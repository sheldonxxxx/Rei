package dev.rei.android.ui.components.chat

import org.junit.Assert.assertEquals
import org.junit.Test

class WebLinkSpansTest {
    private fun links(text: String) = webLinkSpans(text).map(text::substring)

    @Test
    fun leavesTheSentencesOwnPunctuationOut() {
        assertEquals(listOf("https://example.com/a"), links("See https://example.com/a."))
        assertEquals(listOf("https://example.com/a"), links("(from https://example.com/a), then"))
        assertEquals(listOf("https://example.com/Kyoto_(city)"), links("https://example.com/Kyoto_(city)"))
    }

    @Test
    fun ignoresTextThatIsNotAWebAddress() {
        assertEquals(emptyList<String>(), links("http:// and mailto:me@example.com and example.com"))
    }
}

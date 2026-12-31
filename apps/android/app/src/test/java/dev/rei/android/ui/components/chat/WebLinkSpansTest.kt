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

    @Test
    fun endsAnAddressAtChineseAndJapanesePunctuation() {
        assertEquals(listOf("https://example.com/page"), links("請看https://example.com/page，謝謝。"))
        for (end in "，。、；：！？（）「」『』【】《》〈〉〔〕…—“”") {
            assertEquals("ends at $end", listOf("https://example.com/a"), links("https://example.com/a${end}后面"))
        }
        assertEquals(listOf("https://a.com/x", "https://b.com/y", "https://c.com/z"), links("見https://a.com/x。另見（https://b.com/y）和「https://c.com/z」。"))
        assertEquals(listOf("https://example.com/a?b=1&c=2"), links("詳細は https://example.com/a?b=1&c=2、または電話で。"))
    }

    @Test
    fun endsWhereChineseJapaneseOrKoreanTextFollowsDirectly() {
        assertEquals(listOf("https://example.com/page"), links("https://example.com/page謝謝"))
        assertEquals(listOf("https://example.com/page"), links("https://example.com/pageをご覧ください"))
        assertEquals(listOf("https://example.com/page"), links("https://example.com/page에서 확인하세요"))
        assertEquals(listOf("https://example.com", "https://b.com"), links("https://example.com看看https://b.com吧"))
    }

    @Test
    fun keepsWordsThatArePartOfTheAddress() {
        for (url in listOf(
            "https://zh.wikipedia.org/wiki/台灣",
            "https://zh.wikipedia.org/wiki/台灣_(島)",
            "https://ja.wikipedia.org/wiki/コーヒー",
            "https://example.com/search?q=東京&lang=ja#結果",
            "https://政府.中国/公告",
            "https://zh.wikipedia.org/wiki/%E5%8F%B0%E7%81%A3",
        )) assertEquals(listOf(url), links("看 $url，謝謝"))
    }
}

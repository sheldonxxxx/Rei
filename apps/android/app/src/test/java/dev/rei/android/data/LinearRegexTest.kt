package dev.rei.android.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LinearRegexTest {
    private fun check(pattern: String, matches: List<String>, misses: List<String>) {
        for (text in matches) assertTrue("$pattern should match <$text>", LinearRegex.test(pattern, text))
        for (text in misses) assertFalse("$pattern should not match <$text>", LinearRegex.test(pattern, text))
    }

    @Test
    fun readsThePatternsFormsUse() {
        check("^[^@\\s]+@[^@\\s]+\\.[a-z]{2,}$", listOf("me@example.com"), listOf("me@example", "a b@c.de", ""))
        check("^\\d{3}-\\d{4}$", listOf("123-4567"), listOf("1234567", "0123-4567", "123-45678"))
        check("^(?:JP|TW)-\\d+$", listOf("JP-1", "TW-22"), listOf("US-1", "JP-"))
        check("cat|dog", listOf("hotdog"), listOf("bird"))
        check("^(?=.*\\d)(?!.*x).{4,}$", listOf("abc1"), listOf("abcd", "ab1", "abx1"))
        check("\\bcat\\b", listOf("a cat!"), listOf("concat"))
        check("^\\p{L}+$", listOf("Zoë", "東京"), listOf("a1"))
        check("^.{2}$", listOf("東京", "\uD83D\uDE00!"), listOf("東"))
        check("^[\\u4e00-\\u9fff]+$", listOf("東京"), listOf("Tokyo"))
        check("^$", listOf(""), listOf(" "))
    }

    @Test
    fun answersInTimeThatGrowsWithTheTextOnly() {
        val started = System.nanoTime()
        check("^([a-z]+\\s?)*$", listOf("a".repeat(5_000)), listOf("a".repeat(5_000) + "!"))
        check("^(a|a)*b$", emptyList(), listOf("a".repeat(5_000)))
        check("^(a?){50}a{50}$", listOf("a".repeat(50)), emptyList())
        val ms = (System.nanoTime() - started) / 1_000_000
        assertTrue("took $ms ms", ms < 5_000)
    }

    @Test
    fun aPatternItCannotFollowNeverMatches() {
        for (pattern in listOf("(a)\\1", "(?<=a)b", "(", "[z-a]", "a{99999}")) assertEquals(pattern, false, LinearRegex.test(pattern, "aab"))
    }
}

package dev.rei.android.ui.components

/*
 * Chinese, Japanese and Korean writing puts no space around an address, so its punctuation and words can follow one
 * directly: 請看https://example.com/page，謝謝。 Full-width punctuation always ends the address. Letters of these scripts
 * belong to it only where a part of the address starts with them (/wiki/台灣, ?q=東京, https://政府.中国), never straight
 * after ASCII text (/page謝謝). The same rule as the web app's `lib/linkify.ts`.
 */

private const val Cjk = "\\u2e80-\\u2fd5\\u3005\\u3007\\u3021-\\u3029\\u3038-\\u303b\\u3041-\\u3096\\u309d-\\u309f\\u30a1-\\u30ff\\u3105-\\u312f" +
    "\\u3131-\\u318e\\u31a0-\\u31bf\\u31f0-\\u31ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\ua960-\\ua97c\\uac00-\\ud7fb\\uf900-\\ufaff\\uff66-\\uff9d" +
    "\\x{20000}-\\x{323af}"
private const val Stop = "\\s<>\"\u201c\u201d\u2026\u2014\\u3001-\\u3004\\u3008-\\u3020\\u3030\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65"
private const val Rest = "(?:[$Cjk]+(?:\\.[$Cjk]+)*)?(?:[/?#&=_+(\\-][$Cjk]+|[^$Stop$Cjk])*"
private val WebLink = Regex("https?://$Rest", RegexOption.IGNORE_CASE)
private val LooseWebLink = Regex("(?:https?://|www\\.)$Rest", RegexOption.IGNORE_CASE)

/** Web addresses in plain text, as far as they go: the sentence punctuation right after one is still in it. */
internal fun webAddresses(text: String): Sequence<MatchResult> = WebLink.findAll(text)

/** The same, with addresses that start with `www.` too: Markdown makes links of those. */
internal fun looseWebAddresses(text: String): Sequence<MatchResult> = LooseWebLink.findAll(text)

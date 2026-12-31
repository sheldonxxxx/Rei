package dev.rei.android

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.junit.Assert.assertEquals
import org.junit.Test

class ResourceTextTest {
    /** The resource compiler trims a text's outer spaces unless the text is in double quotes. */
    @Test
    fun outerSpacesOfATextAreQuoted() {
        val strings = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(File("src/main/res/values/strings.xml"))
        val lost = listOf("string", "item").flatMap { tag ->
            val nodes = strings.getElementsByTagName(tag)
            (0 until nodes.length).map { nodes.item(it) }
        }.filter { it.textContent != it.textContent.trim(' ') }.map { it.attributes.item(0)?.nodeValue ?: it.textContent }
        assertEquals(emptyList<String>(), lost)
    }
}

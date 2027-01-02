package dev.rei.android.feature.chat

import dev.rei.android.data.MessageMention
import dev.rei.android.data.ReiApi
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.ByteString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceTest {

    @Test
    fun wirePayloadsAndEventDecoding() {
        val withSession = Json.parseToJsonElement(VoiceWire.startPayload("ses_1")).jsonObject
        assertEquals("\"start\"", withSession["type"].toString())
        assertEquals("16000", withSession["sampleRate"].toString())
        assertEquals("1", withSession["channels"].toString())
        assertEquals("\"pcm_s16le\"", withSession["encoding"].toString())
        assertEquals("\"ses_1\"", withSession["sessionId"].toString())

        val withoutSession = Json.parseToJsonElement(VoiceWire.startPayload(null)).jsonObject
        assertNull(withoutSession["sessionId"])

        assertEquals(
            VoiceServerEvent.Ready("gem", "gemini-transcribe-live-1", true, "smart"),
            VoiceWire.decode("""{"type":"ready","provider":"gem","model":"gemini-transcribe-live-1","streaming":true,"mode":"smart"}"""),
        )
        assertEquals(
            VoiceServerEvent.Interim("hello world"),
            VoiceWire.decode("""{"type":"interim","text":"hello world"}"""),
        )
        assertEquals(
            VoiceServerEvent.Final("Hello, world.", "en-US", 1250),
            VoiceWire.decode("""{"type":"final","text":"Hello, world.","language":"en-US","durationMs":1250}"""),
        )
        assertEquals(
            VoiceServerEvent.Error("provider_error", "Stream dropped.", true),
            VoiceWire.decode("""{"type":"error","code":"provider_error","message":"Stream dropped.","retryable":true}"""),
        )
        assertNull(VoiceWire.decode("not json"))
        assertNull(VoiceWire.decode("""{"type":"unknown"}"""))

        assertEquals("0:00", VoiceWire.formatElapsed(0))
        assertEquals("0:12", VoiceWire.formatElapsed(12_400))
        assertEquals("1:05", VoiceWire.formatElapsed(65_000))
        assertEquals("10:00", VoiceWire.formatElapsed(600_000))
    }

    @Test
    fun pcmAccumulatorEmitsFixedChunksWithRmsAndDropsOddTailByte() {
        val acc = VoicePcmAccumulator(3_200)
        assertTrue(acc.append(ByteArray(2_000)).isEmpty())

        val loud = ByteArray(2_000)
        var i = 0
        while (i < loud.size) {
            loud[i] = 0x00
            loud[i + 1] = 0x20 // +8192 Int16LE (~0.25 amplitude)
            i += 2
        }
        val emitted = acc.append(loud)
        assertEquals(1, emitted.size)
        assertEquals(3_200, emitted[0].data.size)
        assertTrue(emitted[0].level > 0.2f && emitted[0].level <= 1f)

        val tail = acc.flush()
        assertNotNull(tail)
        assertEquals(800, tail!!.data.size)
        assertNull(acc.flush())

        assertTrue(acc.append(byteArrayOf(0x01)).isEmpty())
        assertNull(acc.flush())
    }

    @Test
    fun localTranscriptBufferJoinsEnglishCjkAndMixedSegments() {
        val en = LocalTranscriptBuffer()
        en.apply("hello", isFinal = false)
        assertEquals("hello", en.previewText)
        assertEquals("hello", en.finalText)
        en.apply("hello rei", isFinal = true)
        en.apply("this is", isFinal = false)
        assertEquals("hello rei this is", en.previewText)
        assertEquals("hello rei", en.finalText)
        en.apply("this is a test.", isFinal = true)
        assertEquals("hello rei this is a test.", en.finalText)
        assertEquals("", en.volatileSegment)

        val cjk = LocalTranscriptBuffer()
        cjk.apply("你好，", isFinal = true)
        cjk.apply("我今日想檢查投資組合。", isFinal = true)
        assertEquals("你好，我今日想檢查投資組合。", cjk.finalText)
        cjk.apply("同埋幫我總結", isFinal = false)
        assertEquals("你好，我今日想檢查投資組合。同埋幫我總結", cjk.previewText)

        val mixed = LocalTranscriptBuffer()
        mixed.apply("幫我", isFinal = true)
        mixed.apply("check", isFinal = true)
        mixed.apply("吓個", isFinal = true)
        mixed.apply("portfolio", isFinal = false)
        assertEquals("幫我 check 吓個 portfolio", mixed.previewText)
        assertEquals("幫我 check 吓個", mixed.finalText)
    }

    @Test
    fun spliceVoiceTextUsesSmartSpacingAndPreservesMentionOffsets() {
        assertEquals("hello", spliceVoiceText("", 0, 0, "hello").text)
        assertEquals("Ask Rei about weather", spliceVoiceText("Ask Rei", 7, 7, "about weather").text)
        assertEquals("Ask about weather", spliceVoiceText("Ask ", 4, 4, "about weather").text)
        assertEquals("Start middle end", spliceVoiceText("Start end", 5, 5, "middle").text)
        assertEquals("Keep", spliceVoiceText("Keep", 4, 4, "   ").text)

        val draft = "Check @Docs please"
        val mention = MessageMention("page", "p1", "Docs", 6, 11)
        val result = spliceVoiceText(draft, 0, 0, "Please", listOf(mention))
        assertEquals("Please Check @Docs please", result.text)
        assertEquals(7, result.cursor)
        assertEquals(listOf(MessageMention("page", "p1", "Docs", 13, 18)), result.mentions)

        // Editing inside a mention replaces the whole mention atomically.
        val replaced = spliceVoiceText(draft, 8, 9, "@Notes", listOf(mention))
        assertEquals("Check @Notes please", replaced.text)
        assertTrue(replaced.mentions.isEmpty())
    }

    @Test
    fun voiceSettingsJsonRoundTrip() {
        val raw = Json.parseToJsonElement(
            """{
                "voiceModel": "gem:gemini-transcribe-live-1",
                "mode": "verbatim",
                "language": "zh-HK",
                "vocabulary": ["Rei", "Hashi"],
                "autoSend": true,
                "models": [
                    {"id": "gem:gemini-transcribe-live-1", "providerName": "Gemini", "model": "gemini-transcribe-live-1", "streaming": true},
                    {"id": "oai:whisper-1", "providerName": "OpenAI", "model": "whisper-1", "streaming": false}
                ]
            }""",
        ) as JsonObject
        val parsed = parseVoiceSettings(raw)
        assertEquals("gem:gemini-transcribe-live-1", parsed.voiceModel)
        assertEquals("verbatim", parsed.mode)
        assertEquals("zh-HK", parsed.language)
        assertEquals(listOf("Rei", "Hashi"), parsed.vocabulary)
        assertTrue(parsed.autoSend)
        assertEquals(2, parsed.models.size)
        assertTrue(parsed.models[0].streaming)

        val body = voiceSettingsBody(null, "smart", " en-US ", listOf("Rei"), false)
        assertEquals("null", body["voiceModel"].toString())
        assertEquals("\"smart\"", body["mode"].toString())
        assertEquals("\"en-US\"", body["language"].toString())
        assertEquals("[\"Rei\"]", body["vocabulary"].toString())
        assertEquals("false", body["autoSend"].toString())
    }

    @Test
    fun serverVoiceSessionStreamsOverMockWebSocket(): Unit = runBlocking {
        MockWebServer().use { server ->
            val gotStart = CountDownLatch(1)
            val gotAudio = CountDownLatch(1)
            val gotFinal = CountDownLatch(1)
            var finalOut: String? = null
            var receivedStartText: String? = null
            var receivedAudioSize = 0
            var emitChunk: ((ByteArray, Float) -> Unit)? = null

            server.enqueue(
                MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                    override fun onMessage(webSocket: WebSocket, text: String) {
                        val obj = Json.parseToJsonElement(text).jsonObject
                        when (obj["type"]?.toString()?.trim('"')) {
                            "start" -> {
                                receivedStartText = text
                                gotStart.countDown()
                                webSocket.send("""{"type":"ready","provider":"faux","model":"faux-live","streaming":true,"mode":"smart"}""")
                            }
                            "stop" -> {
                                webSocket.send("""{"type":"final","text":"Hello from server.","language":"en-US","durationMs":400}""")
                                webSocket.close(1000, null)
                            }
                        }
                    }

                    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                        webSocket.close(code, null)
                    }

                    override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                        receivedAudioSize += bytes.size
                        webSocket.send("""{"type":"interim","text":"Hello from"}""")
                        gotAudio.countDown()
                    }
                }),
            )
            server.start()
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            try {
                val api = ReiApi(server.url("/").toString().removeSuffix("/"), token = "a_very_long_test_token_123456")
                val session = VoiceSession(
                    api = api,
                    sessionId = "ses_voice",
                    scope = scope,
                    onFinal = {
                        finalOut = it
                        gotFinal.countDown()
                    },
                    startCapture = { onChunk ->
                        emitChunk = onChunk
                        object : VoiceAudioCapture {
                            override fun stop() = Unit
                        }
                    },
                    startLocal = { _, _, _, _, _ -> error("should not start local engine") },
                )
                session.engine = VoiceEngineMode.Server
                session.start()
                assertTrue(gotStart.await(5, TimeUnit.SECONDS))
                val startJson = Json.parseToJsonElement(receivedStartText!!).jsonObject
                assertEquals("\"ses_voice\"", startJson["sessionId"].toString())

                waitUntil { session.state.value.status == VoiceStatus.Listening }
                emitChunk!!.invoke(ByteArray(VoiceWire.CHUNK_BYTES), 0.5f)
                assertTrue(gotAudio.await(5, TimeUnit.SECONDS))
                assertEquals(VoiceWire.CHUNK_BYTES, receivedAudioSize)
                waitUntil { session.state.value.interimText == "Hello from" }

                session.stop()
                assertTrue(gotFinal.await(5, TimeUnit.SECONDS))
                assertEquals("Hello from server.", finalOut)
                assertEquals(VoiceStatus.Idle, session.state.value.status)
            } finally {
                scope.cancel()
            }
        }
    }

    @Test
    fun onDeviceVoiceSessionStreamsInterimsAndFinalizesWithoutNetwork(): Unit = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        try {
            val api = ReiApi("http://127.0.0.1:1")
            var finalOut: String? = null
            val gotFinal = CountDownLatch(1)
            var passedLang = ""
            var passedVocab: List<String> = emptyList()
            var emitInterim: ((String) -> Unit)? = null
            var emitStatus: ((String?) -> Unit)? = null

            val session = VoiceSession(
                api = api,
                sessionId = "ses_local",
                scope = scope,
                onFinal = {
                    finalOut = it
                    gotFinal.countDown()
                },
                startCapture = { error("should not open AudioRecord in on-device mode") },
                startLocal = { lang, vocab, onStatus, onInterim, onLevel ->
                    passedLang = lang
                    passedVocab = vocab
                    emitStatus = onStatus
                    emitInterim = onInterim
                    onLevel(0.6f)
                    object : LocalVoiceRecognizer {
                        override suspend fun finish(): String = "你好，今日想 check 吓。"
                        override suspend fun cancel() = Unit
                    }
                },
            )
            session.engine = VoiceEngineMode.OnDevice
            session.language = "zh-HK"
            session.vocabulary = listOf("check", "Rei")
            session.start()

            waitUntil { session.state.value.status == VoiceStatus.Listening }
            assertEquals("zh-HK", passedLang)
            assertEquals(listOf("check", "Rei"), passedVocab)
            emitStatus?.invoke("Downloading speech model…")
            assertEquals("Downloading speech model…", session.state.value.notice)
            emitInterim?.invoke("你好，今日")
            assertEquals("你好，今日", session.state.value.interimText)

            session.stop()
            assertTrue(gotFinal.await(5, TimeUnit.SECONDS))
            assertEquals(VoiceStatus.Idle, session.state.value.status)
            assertEquals("你好，今日想 check 吓。", finalOut)
        } finally {
            scope.cancel()
        }
    }

    private suspend fun waitUntil(timeoutMs: Long = 5_000L, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return
            delay(20)
        }
        assertTrue("Timed out waiting for condition", condition())
    }
}

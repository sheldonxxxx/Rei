import Foundation

extension Checks {
  static func voiceChecks() throws {
    // Wire payloads
    let startJson = VoiceWire.startPayload(sessionID: "ses_1")
    let startObj = try JSONSerialization.jsonObject(with: Data(startJson.utf8)) as! [String: Any]
    precondition(startObj["type"] as? String == "start")
    precondition(startObj["sampleRate"] as? Int == 16_000)
    precondition(startObj["channels"] as? Int == 1)
    precondition(startObj["encoding"] as? String == "pcm_s16le")
    precondition(startObj["sessionId"] as? String == "ses_1")

    let startNoSession = VoiceWire.startPayload(sessionID: nil)
    let startNoObj = try JSONSerialization.jsonObject(with: Data(startNoSession.utf8)) as! [String: Any]
    precondition(startNoObj["sessionId"] == nil)

    // Event decoding
    precondition(
      VoiceWire.decode(#"{"type":"ready","provider":"gem","model":"gemini-transcribe-live-1","streaming":true,"mode":"smart"}"#)
        == .ready(provider: "gem", model: "gemini-transcribe-live-1", streaming: true, mode: "smart")
    )
    precondition(VoiceWire.decode(#"{"type":"interim","text":"hello world"}"#) == .interim("hello world"))
    precondition(
      VoiceWire.decode(#"{"type":"final","text":"Hello, world.","language":"en-US","durationMs":1250}"#)
        == .final(text: "Hello, world.", language: "en-US", durationMs: 1250)
    )
    precondition(
      VoiceWire.decode(#"{"type":"error","code":"provider_error","message":"Stream dropped.","retryable":true}"#)
        == .error(code: "provider_error", message: "Stream dropped.", retryable: true)
    )
    precondition(VoiceWire.decode("not json") == nil)
    precondition(VoiceWire.decode(#"{"type":"unknown"}"#) == nil)

    // Elapsed formatter
    precondition(VoiceWire.formatElapsed(0) == "0:00")
    precondition(VoiceWire.formatElapsed(12_400) == "0:12")
    precondition(VoiceWire.formatElapsed(65_000) == "1:05")
    precondition(VoiceWire.formatElapsed(600_000) == "10:00")

    // PCM accumulator emits exact 3,200-byte chunks with normalized RMS level
    var acc = VoicePcmAccumulator(chunkBytes: 3_200)
    let first = acc.append(Data(count: 2_000))
    precondition(first.isEmpty)
    var loud = Data(count: 2_000)
    // Fill with constant +8192 Int16LE (~0.25 amplitude)
    for i in stride(from: 0, to: loud.count, by: 2) {
      loud[i] = 0x00
      loud[i + 1] = 0x20
    }
    let second = acc.append(loud)
    precondition(second.count == 1)
    precondition(second[0].data.count == 3_200)
    precondition(second[0].level > 0.2 && second[0].level <= 1.0)
    let tail = acc.flush()
    precondition(tail?.data.count == 800)
    precondition(acc.flush() == nil)

    // Smart spacing + UTF-16 @mention offset preservation
    precondition(ChatDraftText.spliceVoice("", 0, 0, "hello") == "hello")
    precondition(ChatDraftText.spliceVoice("Ask Rei", 7, 7, "about weather") == " about weather")
    precondition(ChatDraftText.spliceVoice("Ask ", 4, 4, "about weather") == "about weather")
    precondition(ChatDraftText.spliceVoice("Start end", 5, 5, "middle") == " middle")
    precondition(ChatDraftText.spliceVoice("Keep", 4, 4, "   ") == "")

    let draft = "Check @Docs please"
    let mention: Value = ["kind": "page", "id": "p1", "label": "Docs", "start": .number(6), "end": .number(11)]
    let spliced = ChatDraftText.spliceVoice(draft, 0, 0, "Please")
    let edit = ChatDraftText.replace(draft, [mention], 0, 0, spliced)
    precondition(edit.text == "Please Check @Docs please")
    precondition(edit.mentions.count == 1)
    precondition(Int(edit.mentions[0]["start"].numeric) == 13)
    precondition(Int(edit.mentions[0]["end"].numeric) == 18)

    print("PASS voice wire, PCM accumulator, smart splicing and mention offsets")

    // Local on-device transcript buffer
    var local = LocalTranscriptBuffer()
    local.apply(text: "hello", isFinal: false)
    precondition(local.previewText == "hello")
    precondition(local.finalText == "hello")
    local.apply(text: "hello rei", isFinal: true)
    precondition(local.previewText == "hello rei")
    local.apply(text: "this is", isFinal: false)
    precondition(local.previewText == "hello rei this is")
    precondition(local.finalText == "hello rei")
    local.apply(text: "this is a test.", isFinal: true)
    precondition(local.finalText == "hello rei this is a test.")
    precondition(local.volatileSegment.isEmpty)

    // CJK and CJK-English mixed segment joining
    var cjk = LocalTranscriptBuffer()
    cjk.apply(text: "你好，", isFinal: true)
    cjk.apply(text: "我今日想檢查投資組合。", isFinal: true)
    precondition(cjk.finalText == "你好，我今日想檢查投資組合。")
    cjk.apply(text: "同埋幫我總結", isFinal: false)
    precondition(cjk.previewText == "你好，我今日想檢查投資組合。同埋幫我總結")

    var mixed = LocalTranscriptBuffer()
    mixed.apply(text: "幫我", isFinal: true)
    mixed.apply(text: "check", isFinal: true)
    mixed.apply(text: "吓個", isFinal: true)
    mixed.apply(text: "portfolio", isFinal: false)
    precondition(mixed.previewText == "幫我 check 吓個 portfolio")
    precondition(mixed.finalText == "幫我 check 吓個")

    // LocalVoicePreferences round-trip
    let originalPref = LocalVoicePreferences.useOnDevice
    defer { LocalVoicePreferences.useOnDevice = originalPref }
    LocalVoicePreferences.useOnDevice = true
    precondition(LocalVoicePreferences.useOnDevice == true)
    LocalVoicePreferences.useOnDevice = false
    precondition(LocalVoicePreferences.useOnDevice == false)
    print("PASS local transcript buffer and on-device preference round-trip")
  }
}

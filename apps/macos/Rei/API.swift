import Foundation

enum ClientError: LocalizedError {
  case address, incompatible, serverOutdated, resync, removed, expired
  /// The server has no such thing (404).
  case missing(String)
  case server(String)

  var errorDescription: String? {
    switch self {
    case .address: "Enter the HTTPS server address without a path. HTTP is allowed only on localhost."
    case .incompatible: "This server needs a different version of Rei for Mac."
    case .serverOutdated:
      "This Rei server is older than this version of Rei for Mac supports. Update the server, then connect again."
    case .resync: "The chat stream was interrupted."
    case .removed: "This chat is no longer available."
    case .expired: "Your session expired. Sign in again."
    case .missing(let message), .server(let message): message
    }
  }
}

/// How long to wait before the next try of a connection: 1, 2, 4 … seconds up to `most`, from the start again once one
/// worked.
struct Backoff: Sendable {
  let most: Int
  private var next = 1

  init(most: Int) { self.most = most }

  mutating func wait() -> Int {
    defer { next = min(most, next * 2) }
    return next
  }

  mutating func worked() { next = 1 }
}

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping @Sendable (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}

/// Splits UTF-8 SSE byte streams on ASCII CR/LF only, keeping U+2028, U+2029 and U+0085 intact inside data lines.
struct SSELineSplitter: Sendable {
  private var buffer: [UInt8] = []
  private var skipLF = false

  mutating func feed(_ byte: UInt8) -> String? {
    if skipLF {
      skipLF = false
      if byte == 0x0A { return nil }
    }
    if byte == 0x0D {
      skipLF = true
      return drain()
    }
    if byte == 0x0A {
      return drain()
    }
    buffer.append(byte)
    return nil
  }

  mutating func finish() -> String? {
    skipLF = false
    guard !buffer.isEmpty else { return nil }
    return drain()
  }

  private mutating func drain() -> String {
    let line = String(decoding: buffer, as: UTF8.self)
    buffer.removeAll(keepingCapacity: true)
    return line
  }
}

struct API: Sendable {
  let origin: URL
  private let token: String?
  private static let session = makeSession(timeout: 32)
  /// For the calls that send nothing until a model has done its work. The server itself gives up first.
  private static let patientSession = makeSession(timeout: 340)

  /// How long a call may stay silent.
  enum Wait: Sendable { case normal, long }

  private static func makeSession(timeout: TimeInterval) -> URLSession {
    let config = URLSessionConfiguration.ephemeral
    config.httpCookieStorage = nil
    config.urlCredentialStorage = nil
    config.urlCache = nil
    config.timeoutIntervalForRequest = timeout
    return URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
  }

  init(_ address: String, token: String? = nil) throws {
    guard let parts = URLComponents(string: address.trimmingCharacters(in: .whitespacesAndNewlines)),
      let host = parts.host?.lowercased(), !host.isEmpty,
      parts.scheme?.lowercased() == "https"
        || (parts.scheme?.lowercased() == "http" && ["localhost", "127.0.0.1", "[::1]"].contains(host)),
      parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
      ["", "/"].contains(parts.percentEncodedPath), let url = parts.url
    else { throw ClientError.address }
    origin = url
    self.token = token
  }

  /// Where `path` is on the server. Names in it are escaped already (`String.segment`); they are not escaped again.
  func url(_ path: String) -> URL {
    var allowed = CharacterSet.urlPathAllowed
    allowed.insert("%")
    let escaped = (path.addingPercentEncoding(withAllowedCharacters: allowed) ?? path)
      .replacingOccurrences(of: "%(?![0-9A-Fa-f]{2})", with: "%25", options: .regularExpression)
    var parts = URLComponents(url: origin, resolvingAgainstBaseURL: false)
    parts?.percentEncodedPath = "/api/" + escaped
    return parts?.url ?? origin.appending(path: "api/" + path)
  }

  private func request(_ path: String, before: String? = nil) -> URLRequest {
    var url = self.url(path)
    if let before { url.append(queryItems: [.init(name: "before", value: before)]) }
    var request = URLRequest(url: url)
    request.setValue("macos/\(APIModels.protocolVersion)", forHTTPHeaderField: "x-rei-client")
    if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    return request
  }

  private func check(_ response: URLResponse, data: Data = Data()) throws {
    struct Problem: Decodable { let error: Message.Failure }
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    let failure = try? JSONDecoder().decode(Problem.self, from: data).error
    if status == 401 && token != nil && (failure?.code == nil || failure?.code == "unauthenticated") {
      throw ClientError.expired
    }
    if status == 426 { throw ClientError.incompatible }
    guard (200..<300).contains(status) else {
      let message = failure?.message ?? "Rei returned HTTP \(status). Check the server address."
      throw status == 404 ? ClientError.missing(message) : ClientError.server(message)
    }
  }

  private func load<T: Decodable>(_ path: String, before: String? = nil, post: [String: String]? = nil) async throws
    -> T
  {
    var req = request(path, before: before)
    req.setValue("application/json", forHTTPHeaderField: "Accept")
    if let post {
      req.httpMethod = "POST"
      req.httpBody = try JSONEncoder().encode(post)
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    let (data, response) = try await Self.session.data(for: req)
    try check(response, data: data)
    return try JSONDecoder().decode(T.self, from: data)
  }

  func verify() async throws {
    struct Health: Decodable {
      let ok: Bool
      let protocolVersion: Int?
      let minClientProtocol: Int?
    }
    let health: Health = try await load("health")
    guard health.ok else { throw ClientError.incompatible }
    let problem = Self.problem(protocolVersion: health.protocolVersion, minClientProtocol: health.minClientProtocol)
    if let problem { throw problem }
  }

  /// Why this app and a server cannot work together, from the server's health answer, or nil when they can. A server
  /// older than the contract the models were generated from is asked to update rather than read wrongly, and one that
  /// no longer serves this app asks for an app update (docs/contract.md#versions).
  static func problem(protocolVersion: Int?, minClientProtocol: Int?) -> ClientError? {
    guard let protocolVersion, let minClientProtocol, protocolVersion >= APIModels.minServerProtocol else {
      return .serverOutdated
    }
    return minClientProtocol > APIModels.protocolVersion ? .incompatible : nil
  }

  func login(password: String, code: String) async throws -> String {
    struct Login: Decodable { let token: String }
    var body = ["password": password, "deviceLabel": "Rei for Mac"]
    if !code.isEmpty { body["totpCode"] = code }
    let login: Login = try await load("auth/login", post: body)
    guard !login.token.isEmpty else { throw ClientError.incompatible }
    return login.token
  }

  func directory() async throws -> Directory { try await load("agents") }

  func chats() async throws -> [Chat] {
    struct Result: Decodable { let sessions: [Chat] }
    let result: Result = try await load("sessions")
    return result.sessions
  }

  func create(agent: String) async throws -> Chat {
    struct Result: Decodable { let session: Chat }
    let result: Result = try await load("sessions", post: ["agentId": agent])
    return result.session
  }

  func older(_ id: String, before: String) async throws -> Page {
    try await load("sessions/\(id)/transcript", before: before)
  }

  func post(_ path: String, _ fields: [String: String] = [:]) async throws {
    struct Ack: Decodable {}
    let _: Ack = try await load(path, post: fields)
  }

  func stream(_ id: String, update: @Sendable (Conversation) async -> Void) async throws {
    var req = request("sessions/\(id)/stream")
    req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
    let (bytes, response) = try await Self.session.bytes(for: req)
    defer { bytes.task.cancel() }
    if (response as? HTTPURLResponse)?.statusCode == 404 { throw ClientError.removed }
    try check(response)
    var state = StreamState()
    var event = ""
    var splitter = SSELineSplitter()
    func handleLine(_ line: String) async throws {
      try Task.checkCancellation()
      if line.hasPrefix("event:") {
        event = String(line.dropFirst(6)).trimmingCharacters(in: .whitespaces)
      } else if line.hasPrefix("data:"), event != "ping" {
        let view = try state.apply(Data(line.dropFirst(5).utf8), event: event)
        guard view.session.id == id else { throw ClientError.resync }
        await update(view)
      }
    }
    for try await byte in bytes {
      if let line = splitter.feed(byte) { try await handleLine(line) }
    }
    if let tail = splitter.finish() { try await handleLine(tail) }
    throw ClientError.resync
  }
}

extension API {
  @discardableResult
  func call(
    _ path: String, method: String = "GET", body: Value? = nil,
    query: [String: String] = [:], file: URL? = nil, wait: Wait = .normal
  ) async throws -> Value {
    var req = request(path)
    req.url?.append(queryItems: query.map { URLQueryItem(name: $0.key, value: $0.value) })
    req.httpMethod = method
    req.setValue("application/json", forHTTPHeaderField: "Accept")
    let data: Data
    let response: URLResponse
    if let file {
      let access = file.startAccessingSecurityScopedResource()
      defer { if access { file.stopAccessingSecurityScopedResource() } }
      let boundary = UUID().uuidString
      let filename = file.lastPathComponent.replacingOccurrences(
        of: "[\r\n\"\\\\]", with: "_", options: .regularExpression)
      req.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
      let scratch = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
      defer { try? FileManager.default.removeItem(at: scratch) }
      let header =
        "--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(filename)\"\r\nContent-Type: application/octet-stream\r\n\r\n"
      try Data(header.utf8).write(to: scratch)
      let output = try FileHandle(forWritingTo: scratch)
      let input = try FileHandle(forReadingFrom: file)
      defer {
        try? output.close()
        try? input.close()
      }
      try output.seekToEnd()
      while let chunk = try input.read(upToCount: 1024 * 1024), !chunk.isEmpty {
        try Task.checkCancellation()
        try output.write(contentsOf: chunk)
      }
      try output.write(contentsOf: Data("\r\n--\(boundary)--\r\n".utf8))
      try output.close()
      (data, response) = try await Self.session.upload(for: req, fromFile: scratch)
    } else {
      if let body {
        req.httpBody = try JSONEncoder().encode(body)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      }
      (data, response) = try await (wait == .long ? Self.patientSession : Self.session).data(for: req)
    }
    try check(response, data: data)
    return data.isEmpty ? .null : try JSONDecoder().decode(Value.self, from: data)
  }

  func download(_ path: String, to destination: URL, query: [String: String] = [:]) async throws {
    var req = request(path)
    req.url?.append(queryItems: query.map { URLQueryItem(name: $0.key, value: $0.value) })
    let (tmp, response) = try await Self.session.download(for: req)
    try check(response)
    let access = destination.startAccessingSecurityScopedResource()
    defer { if access { destination.stopAccessingSecurityScopedResource() } }
    let manager = FileManager.default
    if manager.fileExists(atPath: destination.path) {
      _ = try manager.replaceItemAt(destination, withItemAt: tmp)
    } else {
      try manager.copyItem(at: tmp, to: destination)
    }
  }

  /// Reads a response as text with its headers, for documents that are not JSON (a Canvas frame).
  func document(_ path: String, query: [String: String] = [:]) async throws -> (text: String, headers: [String: String]) {
    var req = request(path)
    req.url?.append(queryItems: query.map { URLQueryItem(name: $0.key, value: $0.value) })
    let (data, response) = try await Self.session.data(for: req)
    try check(response, data: data)
    var headers: [String: String] = [:]
    for (key, value) in (response as? HTTPURLResponse)?.allHeaderFields ?? [:] {
      headers[String(describing: key).lowercased()] = String(describing: value)
    }
    return (String(decoding: data, as: UTF8.self), headers)
  }

  /// Reads raw bytes and the media type (Library files handed to a Canvas).
  func bytes(_ path: String, query: [String: String] = [:]) async throws -> (data: Data, mediaType: String) {
    var req = request(path)
    req.url?.append(queryItems: query.map { URLQueryItem(name: $0.key, value: $0.value) })
    let (data, response) = try await Self.session.data(for: req)
    try check(response, data: data)
    return (data, (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Type") ?? "application/octet-stream")
  }

  func browser(_ id: String) -> URLSessionWebSocketTask {
    var req = request("sessions/\(id)/browser/live")
    var parts = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)!
    parts.scheme = parts.scheme?.lowercased() == "https" ? "wss" : "ws"
    req.url = parts.url
    let socket = Self.session.webSocketTask(with: req)
    socket.maximumMessageSize = 16 * 1024 * 1024
    return socket
  }

  func voiceTranscribe() -> URLSessionWebSocketTask {
    var req = request("voice/transcribe")
    var parts = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)!
    parts.scheme = parts.scheme?.lowercased() == "https" ? "wss" : "ws"
    req.url = parts.url
    let socket = Self.session.webSocketTask(with: req)
    socket.maximumMessageSize = 1 * 1024 * 1024
    return socket
  }

  func updates(_ receive: @Sendable (Value) async -> Void) async throws {
    var req = request("stream")
    req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
    let (bytes, response) = try await Self.session.bytes(for: req)
    defer { bytes.task.cancel() }
    try check(response)
    var splitter = SSELineSplitter()
    for try await byte in bytes {
      guard let line = splitter.feed(byte) else { continue }
      try Task.checkCancellation()
      guard line.hasPrefix("data:") else { continue }
      let event = try JSONDecoder().decode(Value.self, from: Data(line.dropFirst(5).utf8))
      if !event["type"].text.isEmpty { await receive(event) }
    }
    if let tail = splitter.finish(), tail.hasPrefix("data:") {
      try Task.checkCancellation()
      let event = try JSONDecoder().decode(Value.self, from: Data(tail.dropFirst(5).utf8))
      if !event["type"].text.isEmpty { await receive(event) }
    }
    throw ClientError.resync
  }
}

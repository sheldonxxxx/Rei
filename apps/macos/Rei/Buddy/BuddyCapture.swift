import AppKit
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

/// Lightweight snapshot of the app that was frontmost just before Buddy was summoned.
struct ActiveAppSnapshot: Equatable, Sendable {
  let name: String
  let bundleID: String?
  let pid: Int32
}

enum BuddyCaptureError: LocalizedError {
  case noWindow
  case cancelled
  case permissionDenied
  case encodeFailed

  var errorDescription: String? {
    switch self {
    case .noWindow: "Could not find a capturable window for that app."
    case .cancelled: "Capture cancelled."
    case .permissionDenied:
      "Allow Screen Recording for Rei in System Settings → Privacy & Security, or use Pick Window or Screen."
    case .encodeFailed: "Could not save the captured image."
    }
  }
}

/// App Sandbox-native screenshot and active-app context capture via ScreenCaptureKit (macOS 14+).
@MainActor
enum BuddyCapture {
  private static var activePicker: SystemPickerSession?
  private static var activeRegionPanel: BuddyRegionPanel?

  static func captureFrontmostAppSnapshot(excludingPID: Int32 = ProcessInfo.processInfo.processIdentifier)
    -> ActiveAppSnapshot?
  {
    guard let app = NSWorkspace.shared.frontmostApplication, app.processIdentifier != excludingPID else {
      return nil
    }
    let name = (app.localizedName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    return ActiveAppSnapshot(
      name: name.isEmpty ? "Active App" : name,
      bundleID: app.bundleIdentifier,
      pid: app.processIdentifier
    )
  }

  /// Captures the frontmost standard on-screen window belonging to `pid`.
  static func captureWindow(pid: Int32) async throws -> URL {
    let content: SCShareableContent
    do {
      content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    } catch {
      throw mapError(error)
    }

    guard
      let window = content.windows.first(where: { win in
        win.owningApplication?.processID == pid
          && win.windowLayer == 0
          && win.isOnScreen
          && win.frame.width >= 100
          && win.frame.height >= 60
      })
    else {
      throw BuddyCaptureError.noWindow
    }

    let filter = SCContentFilter(desktopIndependentWindow: window)
    let config = SCStreamConfiguration()
    let scale = max(1, Int(windowScale(for: window.frame)))
    config.width = max(1, Int(window.frame.width) * scale)
    config.height = max(1, Int(window.frame.height) * scale)
    config.showsCursor = false

    let image: CGImage
    do {
      image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    } catch {
      throw mapError(error)
    }
    return try writePNG(image, prefix: "rei-window")
  }

  /// Uses macOS's system content-sharing picker (does not require persistent Screen Recording permission).
  static func captureWithSystemPicker() async throws -> URL {
    let wrapped: UncheckedFilter = try await withCheckedThrowingContinuation { continuation in
      let session = SystemPickerSession { result in
        activePicker = nil
        continuation.resume(with: result)
      }
      activePicker = session
      session.present()
    }
    let filter = wrapped.value

    let config = SCStreamConfiguration()
    config.showsCursor = false
    let rect = filter.contentRect
    if rect.width > 0 && rect.height > 0 {
      let scale = max(1, CGFloat(filter.pointPixelScale))
      config.width = max(1, Int(rect.width * scale))
      config.height = max(1, Int(rect.height * scale))
    }

    let image: CGImage
    do {
      image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    } catch {
      throw mapError(error)
    }
    return try writePNG(image, prefix: "rei-capture")
  }

  /// Presents a lightweight crosshair marquee overlay on the active display and crops that region.
  static func captureRegion() async throws -> URL {
    let mouse = NSEvent.mouseLocation
    guard
      let screen = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) ?? NSScreen.main
        ?? NSScreen.screens.first
    else {
      throw BuddyCaptureError.noWindow
    }

    guard let selectedAppKitRect = await selectRegion(on: screen) else {
      throw BuddyCaptureError.cancelled
    }

    let content: SCShareableContent
    do {
      content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    } catch {
      throw mapError(error)
    }

    let screenNumber = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
    guard
      let display = content.displays.first(where: { $0.displayID == screenNumber }) ?? content.displays.first
    else {
      throw BuddyCaptureError.noWindow
    }

    // Convert selection rect from AppKit global coordinates into display-local top-left coordinates.
    let localX = selectedAppKitRect.minX - screen.frame.minX
    let localY = screen.frame.maxY - selectedAppKitRect.maxY
    let sourceRect = CGRect(
      x: max(0, localX),
      y: max(0, localY),
      width: max(1, min(selectedAppKitRect.width, screen.frame.width - max(0, localX))),
      height: max(1, min(selectedAppKitRect.height, screen.frame.height - max(0, localY)))
    )

    let filter = SCContentFilter(display: display, excludingWindows: [])
    let config = SCStreamConfiguration()
    let scale = max(1, screen.backingScaleFactor)
    config.sourceRect = sourceRect
    config.width = max(1, Int(sourceRect.width * scale))
    config.height = max(1, Int(sourceRect.height * scale))
    config.showsCursor = false

    let image: CGImage
    do {
      image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    } catch {
      throw mapError(error)
    }
    return try writePNG(image, prefix: "rei-region")
  }

  /// The best picture format a drop or paste offers, or nil when it is no picture.
  nonisolated static func pictureType(of provider: NSItemProvider) -> String? {
    let types = provider.registeredTypeIdentifiers.filter { UTType($0)?.conforms(to: .image) == true }
    return [UTType.png.identifier, UTType.jpeg.identifier].first { types.contains($0) } ?? types.first
  }

  /// Writes a dropped or pasted picture to a temporary file for upload, as PNG unless it is one or a JPEG already.
  nonisolated static func writePicture(_ data: Data, type: String, prefix: String) throws -> URL {
    let isJPEG = type == UTType.jpeg.identifier
    var output = data
    if !isJPEG && type != UTType.png.identifier {
      guard let tiff = NSImage(data: data)?.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff),
        let png = bitmap.representation(using: .png, properties: [:])
      else { throw BuddyCaptureError.encodeFailed }
      output = png
    }
    let url = try BuddyFiles.url(prefix: prefix, fileExtension: isJPEG ? "jpg" : "png")
    try output.write(to: url, options: .atomic)
    return url
  }

  private static func writePNG(_ image: CGImage, prefix: String) throws -> URL {
    let url = try BuddyFiles.url(prefix: prefix)
    guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
      throw BuddyCaptureError.encodeFailed
    }
    CGImageDestinationAddImage(dest, image, nil)
    guard CGImageDestinationFinalize(dest) else {
      throw BuddyCaptureError.encodeFailed
    }
    return url
  }

  private static func windowScale(for frame: CGRect) -> CGFloat {
    let screen = NSScreen.screens.first { $0.frame.intersects(frame) } ?? NSScreen.main
    return screen?.backingScaleFactor ?? 2
  }

  private static func mapError(_ error: Error) -> Error {
    if let capture = error as? BuddyCaptureError { return capture }
    let ns = error as NSError
    if ns.domain == SCStreamErrorDomain && ns.code == SCStreamError.userDeclined.rawValue {
      return BuddyCaptureError.permissionDenied
    }
    return error
  }

  private static func selectRegion(on screen: NSScreen) async -> CGRect? {
    await withCheckedContinuation { continuation in
      let panel = BuddyRegionPanel(screen: screen) { rect in
        activeRegionPanel?.orderOut(nil)
        activeRegionPanel = nil
        continuation.resume(returning: rect)
      }
      activeRegionPanel = panel
      // The panel takes the mouse and Esc without making Rei the active app, which would bring its window forward.
      panel.makeKeyAndOrderFront(nil)
    }
  }
}

private struct UncheckedFilter: @unchecked Sendable {
  let value: SCContentFilter
}

@MainActor
private final class SystemPickerSession: NSObject, SCContentSharingPickerObserver {
  private var completion: ((Result<UncheckedFilter, Error>) -> Void)?
  private var finished = false

  init(completion: @escaping (Result<UncheckedFilter, Error>) -> Void) {
    self.completion = completion
    super.init()
  }

  func present() {
    let picker = SCContentSharingPicker.shared
    picker.add(self)
    var config = SCContentSharingPickerConfiguration()
    config.allowedPickerModes = [.singleWindow, .singleDisplay]
    picker.defaultConfiguration = config
    picker.isActive = true
    picker.present()
  }

  private func finish(_ result: Result<UncheckedFilter, Error>) {
    guard !finished else { return }
    finished = true
    let picker = SCContentSharingPicker.shared
    picker.remove(self)
    picker.isActive = false
    let cb = completion
    completion = nil
    cb?(result)
  }

  nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker, didUpdateWith filter: SCContentFilter, for stream: SCStream?) {
    let wrapped = UncheckedFilter(value: filter)
    Task { @MainActor in
      self.finish(.success(wrapped))
    }
  }

  nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) {
    Task { @MainActor in
      self.finish(.failure(BuddyCaptureError.cancelled))
    }
  }

  nonisolated func contentSharingPickerStartDidFailWithError(_ error: Error) {
    Task { @MainActor in
      self.finish(.failure(error))
    }
  }
}

@MainActor
private final class BuddyRegionPanel: NSPanel {
  init(screen: NSScreen, completion: @escaping (CGRect?) -> Void) {
    super.init(
      contentRect: screen.frame,
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    level = .screenSaver
    isOpaque = false
    backgroundColor = .clear
    hasShadow = false
    ignoresMouseEvents = false
    collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    let view = RegionOverlayView(frame: NSRect(origin: .zero, size: screen.frame.size)) { [weak self] localRect in
      guard let self else {
        completion(nil)
        return
      }
      guard let localRect, localRect.width >= 6, localRect.height >= 6 else {
        completion(nil)
        return
      }
      let globalRect = CGRect(
        x: self.frame.minX + localRect.minX,
        y: self.frame.minY + localRect.minY,
        width: localRect.width,
        height: localRect.height
      )
      completion(globalRect)
    }
    contentView = view
    makeFirstResponder(view)
  }

  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }
}

private final class RegionOverlayView: NSView {
  private let completion: (CGRect?) -> Void
  private var startPoint: CGPoint?
  private var currentPoint: CGPoint?

  init(frame: NSRect, completion: @escaping (CGRect?) -> Void) {
    self.completion = completion
    super.init(frame: frame)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  override var acceptsFirstResponder: Bool { true }

  override func resetCursorRects() {
    addCursorRect(bounds, cursor: .crosshair)
  }

  override func keyDown(with event: NSEvent) {
    if event.keyCode == 53 { // Escape
      completion(nil)
    } else {
      super.keyDown(with: event)
    }
  }

  override func mouseDown(with event: NSEvent) {
    startPoint = convert(event.locationInWindow, from: nil)
    currentPoint = startPoint
    needsDisplay = true
  }

  override func mouseDragged(with event: NSEvent) {
    currentPoint = convert(event.locationInWindow, from: nil)
    needsDisplay = true
  }

  override func mouseUp(with event: NSEvent) {
    guard let start = startPoint else {
      completion(nil)
      return
    }
    let end = convert(event.locationInWindow, from: nil)
    let rect = CGRect(
      x: min(start.x, end.x),
      y: min(start.y, end.y),
      width: abs(end.x - start.x),
      height: abs(end.y - start.y)
    )
    completion(rect)
  }

  override func draw(_ dirtyRect: NSRect) {
    NSColor.black.withAlphaComponent(0.24).setFill()
    bounds.fill()
    guard let start = startPoint, let current = currentPoint else { return }
    let rect = CGRect(
      x: min(start.x, current.x),
      y: min(start.y, current.y),
      width: abs(current.x - start.x),
      height: abs(current.y - start.y)
    )
    NSColor.clear.setFill()
    rect.fill(using: .copy)
    NSColor.white.withAlphaComponent(0.95).setStroke()
    let border = NSBezierPath(rect: rect.insetBy(dx: 0.5, dy: 0.5))
    border.lineWidth = 1.5
    border.stroke()
  }
}

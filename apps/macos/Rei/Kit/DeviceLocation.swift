import CoreLocation
import Foundation

enum DeviceLocationError: LocalizedError {
  case denied
  case unavailable
  case timedOut

  var errorDescription: String? {
    switch self {
    case .denied: return "Location permission was denied."
    case .unavailable: return "Could not get your current location."
    case .timedOut: return "Timed out waiting for location."
    }
  }
}

@MainActor
final class DeviceLocationManager: NSObject, CLLocationManagerDelegate {
  static let shared = DeviceLocationManager()

  private let manager = CLLocationManager()
  private var continuation: CheckedContinuation<CLLocation, Error>?
  private var pendingPrecision = "fine"
  private var waitingForAuth = false
  private var timeoutTask: Task<Void, Never>?

  private override init() {
    super.init()
    manager.delegate = self
  }

  var isAuthorized: Bool {
    switch manager.authorizationStatus {
    case .authorizedAlways, .authorized: return true
    default: return false
    }
  }

  func requestLocation(precision: String = "fine", timeoutSeconds: Double = 12) async throws -> LocationPointData {
    if manager.authorizationStatus == .denied || manager.authorizationStatus == .restricted {
      throw DeviceLocationError.denied
    }
    if continuation != nil {
      continuation?.resume(throwing: CancellationError())
      continuation = nil
    }
    pendingPrecision = precision
    manager.desiredAccuracy = precision == "coarse" ? kCLLocationAccuracyKilometer : kCLLocationAccuracyBest

    let location: CLLocation = try await withCheckedThrowingContinuation { cont in
      continuation = cont
      timeoutTask?.cancel()
      timeoutTask = Task { [weak self] in
        try? await Task.sleep(for: .seconds(timeoutSeconds))
        guard !Task.isCancelled else { return }
        await MainActor.run {
          self?.finish(throwing: DeviceLocationError.timedOut)
        }
      }
      if isAuthorized {
        waitingForAuth = false
        manager.requestLocation()
      } else {
        waitingForAuth = true
        manager.requestWhenInUseAuthorization()
      }
    }

    let raw = LocationPointData(
      latitude: location.coordinate.latitude,
      longitude: location.coordinate.longitude,
      accuracyMeters: max(0, location.horizontalAccuracy),
      capturedAt: Int64(location.timestamp.timeIntervalSince1970 * 1000),
      precision: precision == "coarse" ? "coarse" : "fine"
    )
    return precision == "coarse" ? raw.roundCoarse() : raw
  }

  private func finish(with location: CLLocation) {
    timeoutTask?.cancel()
    timeoutTask = nil
    waitingForAuth = false
    guard let cont = continuation else { return }
    continuation = nil
    cont.resume(returning: location)
  }

  private func finish(throwing error: Error) {
    timeoutTask?.cancel()
    timeoutTask = nil
    waitingForAuth = false
    guard let cont = continuation else { return }
    continuation = nil
    cont.resume(throwing: error)
  }

  nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    let status = manager.authorizationStatus
    Task { @MainActor [weak self] in
      guard let self, self.waitingForAuth else { return }
      switch status {
      case .authorizedAlways, .authorized:
        self.waitingForAuth = false
        self.manager.requestLocation()
      case .denied, .restricted:
        self.finish(throwing: DeviceLocationError.denied)
      default:
        break
      }
    }
  }

  nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard let latest = locations.last else { return }
    Task { @MainActor [weak self] in
      self?.finish(with: latest)
    }
  }

  nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
    Task { @MainActor [weak self] in
      self?.finish(throwing: error)
    }
  }
}

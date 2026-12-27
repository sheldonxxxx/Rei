import AppKit
import SwiftUI

@MainActor private var attemptedMacAutoFulfill = Set<String>()

struct LocationRequestCard: View {
  let request: LocationRequestItem
  let onResolve: (String, LocationPointData?) async throws -> Void

  @State private var approximate = false
  @State private var busy = false
  @State private var error: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        Image(systemName: "location.fill")
          .foregroundStyle(Ink.accent)
        Text("Location requested")
          .font(.callout.weight(.semibold))
      }
      Text(request.purpose)
        .font(.body)
        .fixedSize(horizontal: false, vertical: true)
      Toggle("Approximate (~1 km)", isOn: $approximate)
        .font(.caption)
        .disabled(busy)
      if let error {
        Text(error)
          .font(.caption)
          .foregroundStyle(Ink.error)
      }
      HStack(spacing: 8) {
        Button(busy ? "Getting location…" : "Share once") {
          share(decision: "allow_once")
        }
        .buttonStyle(.borderedProminent)
        .disabled(busy)

        Button("For this chat") {
          share(decision: "allow_chat")
        }
        .buttonStyle(.bordered)
        .disabled(busy)

        Button("Deny") {
          deny()
        }
        .buttonStyle(.plain)
        .foregroundStyle(Ink.support)
        .disabled(busy)
      }
    }
    .padding(12)
    .frame(maxWidth: ChatMetrics.column, alignment: .leading)
    .background(Ink.card, in: RoundedRectangle(cornerRadius: 14))
    .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Ink.control).allowsHitTesting(false) }
    .padding(.horizontal, 16)
    .padding(.bottom, 6)
    .onAppear {
      approximate = request.precision == "coarse"
      attemptAutoFulfill()
    }
  }

  private func attemptAutoFulfill() {
    guard request.autoFulfill,
      request.status == "pending",
      NSApp.isActive,
      DeviceLocationManager.shared.isAuthorized,
      !attemptedMacAutoFulfill.contains(request.id)
    else { return }
    attemptedMacAutoFulfill.insert(request.id)
    busy = true
    Task {
      defer { busy = false }
      do {
        let loc = try await DeviceLocationManager.shared.requestLocation(precision: request.precision)
        try await onResolve("allow_once", loc)
      } catch {
        self.error = error.localizedDescription
      }
    }
  }

  private func share(decision: String) {
    guard !busy else { return }
    busy = true
    error = nil
    Task {
      defer { busy = false }
      do {
        let loc = try await DeviceLocationManager.shared.requestLocation(precision: approximate ? "coarse" : "fine")
        try await onResolve(decision, loc)
      } catch {
        self.error = error.localizedDescription
      }
    }
  }

  private func deny() {
    guard !busy else { return }
    busy = true
    error = nil
    Task {
      defer { busy = false }
      do {
        try await onResolve("deny", nil)
      } catch {
        self.error = error.localizedDescription
      }
    }
  }
}

import SwiftUI

// Workstream foundation: replace this stub with the native screen. See PARITY.md.
struct DeveloperSettings: View {
  let model: Workspace
  var body: some View {
    LegacyAreas(ids: ["advanced", "imports"], model: model)
  }
}

import SwiftUI

/// Settings → General → Buddy: local preferences for the floating desktop companion on this Mac.
struct BuddySettingsView: View {
  private var controller: BuddyController { BuddyController.shared }
  private var preferences: BuddyPreferences { controller.preferences }

  var body: some View {
    Form {
      Section {
        Toggle(
          isOn: Binding(
            get: { preferences.enabled },
            set: { controller.setEnabled($0) }
          )
        ) {
          GeneralLabel(
            "Show floating buddy",
            help: "Keeps your Companion agent perched on screen for quick chat, status, and approvals."
          )
        }
        .toggleStyle(.switch)

        Picker(
          selection: Binding(
            get: { preferences.summonShortcut },
            set: { controller.updateSummonShortcut($0) }
          )
        ) {
          ForEach(BuddyShortcut.presets, id: \.self) { preset in
            Text(preset.label).tag(preset)
          }
        } label: {
          GeneralLabel(
            "Summon shortcut",
            help: "Opens or closes quick chat from any app. \(BuddyShortcut.toggleVisibility.label) hides Buddy. While Buddy is hidden, both shortcuts are free for other apps; show it again here or in the Buddy menu."
          )
        }
        if !controller.refusedShortcuts.isEmpty {
          Label(
            "\(controller.refusedShortcuts.map(\.label).joined(separator: " and ")) could not be set, because another app uses it. Quit that app or choose another shortcut.",
            systemImage: "exclamationmark.triangle"
          )
          .font(.callout)
          .foregroundStyle(Ink.attentionText)
        }
      } header: {
        Text("Companion")
      }

      Section {
        Picker(
          selection: Binding(
            get: { preferences.perchMode },
            set: { controller.setPerchMode($0) }
          )
        ) {
          ForEach(BuddyPerchMode.allCases) { mode in
            Text(mode.title).tag(mode)
          }
        } label: {
          GeneralLabel("Perch style", help: preferences.perchMode.help)
        }

        Toggle(
          isOn: Binding(
            get: { preferences.hideInFullscreen },
            set: {
              preferences.hideInFullscreen = $0
              controller.repositionSprite(animated: false)
            }
          )
        ) {
          GeneralLabel(
            "Hide in fullscreen apps",
            help: "Tucks Buddy away when the frontmost app fills the screen Buddy is on."
          )
        }
        .toggleStyle(.switch)

        Picker(
          selection: Binding(
            get: { preferences.sleepSeconds },
            set: { preferences.sleepSeconds = $0 }
          )
        ) {
          ForEach(BuddySleepDelay.allCases) { delay in
            Text(delay.title).tag(delay.rawValue)
          }
        } label: {
          GeneralLabel(
            "Rest after",
            help: "Buddy settles into a quiet nap when idle, and wakes immediately if anything needs you."
          )
        }
      } header: {
        Text("Behavior")
      }

      Section {
        HStack(spacing: 10) {
          Button("Summon Buddy") {
            controller.summonCard()
          }
          .disabled(AppModel.shared.workspace == nil)
          Button("Reset Position") {
            controller.resetPosition()
          }
        }
      } footer: {
        Text("Kept on this Mac. Buddy starts with your Companion agent from the Assistant tab; switch agents anytime from Buddy’s header.")
          .font(.callout)
          .foregroundStyle(Ink.support)
      }
    }
    .generalForm()
  }
}

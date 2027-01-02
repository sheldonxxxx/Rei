#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -f "$tmp/checks"; rmdir "$tmp"' EXIT
swiftc -swift-version 6 ReiLink/BrowserPairing.swift ReiLink/LinkClient.swift ReiLink/McpServers.swift ReiLink/SandboxProfile.swift ReiLink/EnvStreams.swift ReiLink/StatusMenu.swift Shared/FolderConfig.swift Shared/McpServerConfig.swift Rei/App/Presence.swift Rei/Chat/BotArt.swift Rei/Chat/ChatDraftText.swift Rei/Chat/VoiceWire.swift Rei/Buddy/BuddySettings.swift Rei/Buddy/BuddyState.swift Rei/Buddy/BuddyPerchEngine.swift Rei/Buddy/BuddyPose.swift Rei/Buddy/BuddyRules.swift Rei/Settings/SettingsRules.swift Rei/Chat/Markdown.swift Rei/Surfaces/Bindings.swift Shared/Value.swift Shared/LinkWire.swift Shared/LinkService.swift Rei/Kit/Catalog.swift Rei/Kit/PinSchedule.swift Rei/API.swift Rei/Protocol.swift Rei/Areas/KnowledgeModels.swift Rei/Generated/APIModels.swift Rei/Workspace.swift Tests/Checks.swift Tests/LinkChecks.swift Tests/ViewChecks.swift Tests/SettingsChecks.swift Tests/VoiceChecks.swift -o "$tmp/checks"
"$tmp/checks"

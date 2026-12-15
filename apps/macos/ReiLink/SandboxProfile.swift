import Darwin
import Foundation

/// Builds the macOS Seatbelt (SBPL) profile that bounds `pi-env` on the `env` channel (ADR 0033 §4.4, ticket 09).
/// Every sensitive location (`~/.ssh`, Keychains, Mail, Messages, browser profiles, Rei's own state) is absent from
/// this allow-list profile, so the sandbox refuses reads there even when a build tool or prompt tries to reach them.
enum SandboxProfile {
  /// Sensitive locations that are never permitted in `extraReadable` or `buildCaches`.
  static func deniedPrefixes(home: String) -> [String] {
    let resolvedHome = resolve(home, home: home)
    return [
      "/.ssh",
      "/.gnupg",
      "/.aws",
      "/Library/Keychains",
      "/Library/Mail",
      "/Library/Messages",
      "/Library/Cookies",
      "/Library/Containers",
      "/Library/Group Containers",
      "/Library/Safari",
      "/Library/Application Support/Rei",
      "/Library/Application Support/Google/Chrome",
      "/Library/Application Support/Firefox",
      "/Library/Application Support/Arc",
      "/Library/Application Support/BraveSoftware",
    ].map { resolvedHome + $0 }
  }

  /// Generates the SBPL text for the current settings.
  static func generate(
    folders: [FolderConfig],
    extraReadable: [String],
    buildCaches: [String],
    sandboxNetwork: Bool,
    piEnvBinary: String,
    home: String = NSHomeDirectory(),
    tempDir: String = NSTemporaryDirectory(),
    user: String = NSUserName()
  ) -> String {
    let denied = deniedPrefixes(home: home)
    var lines: [String] = [
      "(version 1)",
      "(deny default)",
      "(import \"system.sb\")",
      "(allow process-exec)",
      "(allow process-fork)",
      "(allow signal (target same-sandbox))",
      "(allow process-info* (target same-sandbox))",
      "(allow file-read-metadata)",
      "(allow file-ioctl (literal \"/dev/tty\") (literal \"/dev/null\") (literal \"/dev/zero\") (literal \"/dev/urandom\") (literal \"/dev/random\") (regex #\"^/dev/ttys[0-9]+$\"))",
      "(allow pseudo-tty)",
      "(allow ipc-posix-shm-read-data ipc-posix-shm-write-data ipc-posix-shm-write-create)",
      "(allow user-preference-read)",
      "(allow mach-lookup",
      "  (global-name \"com.apple.CoreServices.coreservicesd\")",
      "  (global-name \"com.apple.FSEvents\")",
      "  (global-name \"com.apple.distributed_notifications@Uv3\")",
      "  (global-name \"com.apple.lsd.mapdb\")",
      "  (global-name \"com.apple.SecurityServer\")",
      ")",
    ]

    let piEnvDir = URL(fileURLWithPath: resolve(piEnvBinary, home: home)).deletingLastPathComponent().path
    var sysReads = [
      "/System",
      "/usr",
      "/bin",
      "/sbin",
      "/Library",
      "/Applications",
      "/opt",
      "/private/etc",
      "/private/var/db/timezone",
      "/private/var/select",
      "/dev",
    ]
    if !piEnvDir.isEmpty, piEnvDir != "/" { sysReads.append(piEnvDir) }
    for path in unique(sysReads) {
      lines.append("(allow file-read* file-map-executable (subpath \"\(escape(path))\"))")
    }

    // Temp folder + /private/tmp + clang/Swift module cache beside per-user TMPDIR (`../C/clang`).
    let resolvedTmp = resolve(tempDir, home: home)
    for path in unique([resolvedTmp, "/private/tmp"]) {
      lines.append("(allow file-read* file-write* file-map-executable (subpath \"\(escape(path))\"))")
    }
    let tmpURL = URL(fileURLWithPath: resolvedTmp)
    let darwinCaches = tmpURL.deletingLastPathComponent().appending(path: "C")
    if FileManager.default.fileExists(atPath: darwinCaches.path) {
      var cacheNames = ["clang", "org.llvm.clang"]
      if !user.isEmpty { cacheNames.append("org.llvm.clang.\(user)") }
      for name in cacheNames {
        let path = darwinCaches.appending(path: name).path
        lines.append("(allow file-read* file-write* (subpath \"\(escape(path))\"))")
      }
    }
    lines.append(
      "(allow file-write* (literal \"/dev/null\") (literal \"/dev/zero\") (literal \"/dev/tty\") (literal \"/dev/dtracehelper\") (regex #\"^/dev/ttys[0-9]+$\") (subpath \"/dev/fd\"))")

    // Git user configuration (read-only).
    for gitPath in ["~/.gitconfig", "~/.config/git"] {
      let resolved = resolve(gitPath, home: home)
      if allowed(resolved, denied: denied, home: home) {
        lines.append("(allow file-read* (subpath \"\(escape(resolved))\"))")
      }
    }

    // Build caches (read + write).
    for raw in buildCaches {
      let resolved = resolve(raw, home: home)
      if allowed(resolved, denied: denied, home: home) {
        lines.append("(allow file-read* file-write* file-map-executable (subpath \"\(escape(resolved))\"))")
      }
    }

    // Extra readable paths (read-only).
    for raw in extraReadable {
      let resolved = resolve(raw, home: home)
      if allowed(resolved, denied: denied, home: home) {
        lines.append("(allow file-read* file-map-executable (subpath \"\(escape(resolved))\"))")
      }
    }

    // Added folders: all readable, non-readOnly writable, readOnly explicitly denied write.
    let validFolders = folders.filter(\.valid)
    for folder in validFolders {
      let resolved = resolve(folder.path, home: home)
      lines.append("(allow file-read* file-map-executable (subpath \"\(escape(resolved))\"))")
    }
    for folder in validFolders where !folder.readOnly {
      let resolved = resolve(folder.path, home: home)
      lines.append("(allow file-read* file-write* file-map-executable (subpath \"\(escape(resolved))\"))")
    }
    for folder in validFolders where folder.readOnly {
      let resolved = resolve(folder.path, home: home)
      lines.append("(deny file-write* (subpath \"\(escape(resolved))\"))")
    }

    // Local sockets for build tools and dev servers.
    lines.append("(allow system-socket)")
    lines.append("(allow network* (local unix-socket))")
    lines.append("(allow network-bind (local ip \"localhost:*\"))")
    lines.append("(allow network-inbound (local ip \"localhost:*\"))")
    lines.append("(allow network-outbound (remote ip \"localhost:*\"))")

    if sandboxNetwork {
      lines.append("(allow network-outbound)")
      lines.append("(allow network-inbound (local ip \"*:*\"))")
      lines.append("(allow file-read* (literal \"/private/var/run/mDNSResponder\"))")
      lines.append(
        "(allow mach-lookup (global-name \"com.apple.SystemConfiguration.configd\") (global-name \"com.apple.dnssd.service\") (global-name \"com.apple.ocspd\") (global-name \"com.apple.nehelper\") (global-name \"com.apple.TrustEvaluationAgent\"))")
    }

    return lines.joined(separator: "\n") + "\n"
  }

  /// Writes a profile to a `0600` temporary file for `sandbox-exec -f`.
  static func writeTempFile(_ profile: String) throws -> URL {
    let url = FileManager.default.temporaryDirectory.appending(path: "rei-sandbox-\(UUID().uuidString).sb")
    let data = Data(profile.utf8)
    guard FileManager.default.createFile(atPath: url.path, contents: data, attributes: [.posixPermissions: 0o600]) else {
      throw NSError(domain: NSPOSIXErrorDomain, code: Int(EIO))
    }
    return url
  }

  /// Expands `~` and resolves symlinks via `realpath(3)`, walking up to the deepest existing ancestor.
  static func resolve(_ raw: String, home: String = NSHomeDirectory()) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let expanded: String
    if trimmed == "~" {
      expanded = home
    } else if trimmed.hasPrefix("~/") {
      expanded = home + String(trimmed.dropFirst(1))
    } else {
      expanded = trimmed
    }
    if expanded.isEmpty { return "" }
    if let real = realpath(expanded, nil) {
      defer { free(real) }
      return String(cString: real)
    }
    let url = URL(fileURLWithPath: expanded).standardized
    var missing: [String] = []
    var cursor = url
    while cursor.path != "/" {
      if let real = realpath(cursor.path, nil) {
        defer { free(real) }
        var base = URL(fileURLWithPath: String(cString: real))
        for component in missing.reversed() { base.appendPathComponent(component) }
        return base.path
      }
      missing.append(cursor.lastPathComponent)
      cursor.deleteLastPathComponent()
    }
    return url.path
  }

  /// Escapes `\` and `"` and strips control characters so an unescaped quote or newline cannot inject SBPL rules.
  static func escape(_ path: String) -> String {
    var out = ""
    out.reserveCapacity(path.count)
    for scalar in path.unicodeScalars {
      if scalar == "\n" || scalar == "\r" || scalar == "\0" { continue }
      if scalar == "\\" {
        out += "\\\\"
      } else if scalar == "\"" {
        out += "\\\""
      } else {
        out.unicodeScalars.append(scalar)
      }
    }
    return out
  }

  /// Refuses root, home itself, or any sensitive location (or parent of a sensitive location like `~/Library`).
  private static func allowed(_ resolved: String, denied: [String], home: String) -> Bool {
    guard !resolved.isEmpty, resolved != "/" else { return false }
    let resolvedHome = resolve(home, home: home)
    let library = resolvedHome + "/Library"
    if resolved == resolvedHome || resolved == library { return false }
    for prefix in denied {
      if resolved == prefix || resolved.hasPrefix(prefix + "/") { return false }
    }
    return true
  }

  private static func unique(_ items: [String]) -> [String] {
    var seen = Set<String>()
    return items.filter { !$0.isEmpty && seen.insert($0).inserted }
  }
}

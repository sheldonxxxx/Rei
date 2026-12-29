import Darwin
import Foundation

/// Builds the macOS Seatbelt (SBPL) profile that bounds `pi-env` on the `env` channel (ADR 0033 §4.4, ticket 09).
/// Every sensitive location (`~/.ssh`, Keychains, Mail, Messages, browser profiles, Rei's own state) is absent from
/// this allow-list profile, so the sandbox refuses reads there even when a build tool or prompt tries to reach them.
enum SandboxProfile {
  /// Sensitive locations that are never permitted in `extraReadable` or `buildCaches`.
  static func deniedPrefixes(home: String) -> [String] {
    FolderConfig.deniedPrefixes(home: home)
  }

  static func refusal(for raw: String, home: String = NSHomeDirectory()) -> String? {
    FolderConfig.refusal(for: raw, home: home)
  }

  /// Generates the SBPL text for the current settings.
  static func generate(
    folders: [FolderConfig],
    extraReadable: [String],
    buildCaches: [String],
    sandboxNetwork: Bool,
    piEnvBinary: String,
    cacheRoot: String = SandboxProfile.cacheRoot(),
    home: String = NSHomeDirectory(),
    tempDir: String = NSTemporaryDirectory(),
    user: String = NSUserName()
  ) -> String {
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
    var writableRoots: [String] = []
    let resolvedTmp = resolve(tempDir, home: home)
    for path in unique([resolvedTmp, "/private/tmp"]) {
      lines.append("(allow file-read* file-write* file-map-executable (subpath \"\(escape(path))\"))")
      writableRoots.append(path)
    }
    let tmpURL = URL(fileURLWithPath: resolvedTmp)
    let darwinCaches = tmpURL.deletingLastPathComponent().appending(path: "C")
    if FileManager.default.fileExists(atPath: darwinCaches.path) {
      var cacheNames = ["clang", "org.llvm.clang"]
      if !user.isEmpty { cacheNames.append("org.llvm.clang.\(user)") }
      for name in cacheNames {
        let path = darwinCaches.appending(path: name).path
        lines.append("(allow file-read* file-write* (subpath \"\(escape(path))\"))")
        writableRoots.append(path)
      }
    }
    lines.append(
      "(allow file-write* (literal \"/dev/null\") (literal \"/dev/zero\") (literal \"/dev/tty\") (literal \"/dev/dtracehelper\") (regex #\"^/dev/ttys[0-9]+$\") (subpath \"/dev/fd\"))")

    // Git user configuration (read-only).
    for gitPath in ["~/.gitconfig", "~/.config/git"] {
      let resolved = resolve(gitPath, home: home)
      if allowed(resolved, home: home) {
        lines.append("(allow file-read* (subpath \"\(escape(resolved))\"))")
      }
    }

    // The sandbox's own caches (read + write): only sandboxed commands use them, see `cacheEnvironment`.
    let resolvedCacheRoot = resolve(cacheRoot, home: home)
    if allowed(resolvedCacheRoot, home: home) {
      lines.append("(allow file-read* file-write* file-map-executable (subpath \"\(escape(resolvedCacheRoot))\"))")
      writableRoots.append(resolvedCacheRoot)
    }

    // Shared build caches the owner added (read + write).
    for raw in buildCaches {
      let resolved = resolve(raw, home: home)
      if allowed(resolved, home: home) {
        lines.append("(allow file-read* file-write* file-map-executable (subpath \"\(escape(resolved))\"))")
        writableRoots.append(resolved)
      }
    }

    // Extra readable paths (read-only).
    for raw in extraReadable {
      let resolved = resolve(raw, home: home)
      if allowed(resolved, home: home) {
        lines.append("(allow file-read* file-map-executable (subpath \"\(escape(resolved))\"))")
      }
    }

    // Added folders: all readable, non-readOnly writable, readOnly explicitly denied write.
    let validFolders = folders.filter {
      $0.valid && FolderConfig.refusal(for: $0.path, home: home) == nil && !$0.pathChanged(home: home)
    }
    for folder in validFolders {
      let resolved = resolve(folder.path, home: home)
      lines.append("(allow file-read* file-map-executable (subpath \"\(escape(resolved))\"))")
    }
    for folder in validFolders where !folder.readOnly {
      let resolved = resolve(folder.path, home: home)
      lines.append("(allow file-read* file-write* file-map-executable (subpath \"\(escape(resolved))\"))")
      writableRoots.append(resolved)
    }
    for folder in validFolders where folder.readOnly {
      let resolved = resolve(folder.path, home: home)
      lines.append("(deny file-write* (subpath \"\(escape(resolved))\"))")
    }
    // Git files that run commands outside the sandbox (hooks, config) stay read-only in every writable root.
    for root in unique(writableRoots) {
      lines.append(gitRule(writableFolder: root))
    }
    // Block moving or renaming writable folder roots or ancestors holding `.git` entries into another directory.
    var lockedDirs: [String] = []
    for folder in validFolders where !folder.readOnly {
      let resolved = resolve(folder.path, home: home)
      lockedDirs.append(resolved)
      lockedDirs.append(contentsOf: gitRepoAncestors(in: resolved))
    }
    for dir in unique(lockedDirs) {
      lines.append("(deny file-write-unlink (literal \"\(escape(dir))\"))")
    }

    // Local sockets for build tools and dev servers: scope Unix sockets to writable folders, private caches and
    // per-user TMPDIR (never /private/tmp, /var/run or home sockets like SSH_AUTH_SOCK / Docker).
    lines.append("(allow system-socket)")
    let unixSocketRoots = unique(writableRoots.filter { $0 != "/private/tmp" && $0 != "/tmp" })
    for root in unixSocketRoots {
      let escaped = escape(root)
      lines.append("(allow network-bind (local unix-socket (subpath \"\(escaped)\")))")
      lines.append("(allow network-inbound (local unix-socket (subpath \"\(escaped)\")))")
      lines.append("(allow network-outbound (remote unix-socket (subpath \"\(escaped)\")))")
    }
    lines.append("(allow network-bind (local ip \"localhost:*\"))")
    lines.append("(allow network-inbound (local ip \"localhost:*\"))")
    lines.append("(allow network-outbound (remote ip \"localhost:*\"))")

    if sandboxNetwork {
      lines.append("(allow network-outbound (remote ip \"*:*\"))")
      lines.append("(allow network-outbound (remote unix-socket (literal \"/private/var/run/mDNSResponder\")))")
      lines.append("(allow network-inbound (local ip \"*:*\"))")
      lines.append("(allow file-read* (literal \"/private/var/run/mDNSResponder\"))")
      lines.append(
        "(allow mach-lookup (global-name \"com.apple.SystemConfiguration.configd\") (global-name \"com.apple.dnssd.service\") (global-name \"com.apple.ocspd\") (global-name \"com.apple.nehelper\") (global-name \"com.apple.TrustEvaluationAgent\"))")
    }

    return lines.joined(separator: "\n") + "\n"
  }

  /// Where sandboxed commands keep their package and compiler caches: Rei Link's own cache folder, which no tool
  /// outside the sandbox reads, so nothing a sandboxed command puts there runs later without the sandbox.
  static func cacheRoot(home: String = NSHomeDirectory()) -> String {
    home + "/Library/Caches/org.rei.link/sandbox"
  }

  /// Environment that points package managers and compilers at the sandbox's own caches instead of the owner's
  /// shared ones (`~/.npm`, `~/.cache`, `~/.cargo`, `~/go`, `~/Library/Caches/...`), which hold code that runs later
  /// with no sandbox: npx and uvx MCP servers, toolchains, crate and module sources, compiled build outputs.
  static func cacheEnvironment(root: String) -> [String: String] {
    [
      "npm_config_cache": root + "/npm",
      "YARN_CACHE_FOLDER": root + "/yarn",
      "npm_config_store_dir": root + "/pnpm-store",
      "BUN_INSTALL_CACHE_DIR": root + "/bun",
      "XDG_CACHE_HOME": root + "/xdg",
      "PIP_CACHE_DIR": root + "/pip",
      "UV_CACHE_DIR": root + "/uv/cache",
      "UV_TOOL_DIR": root + "/uv/tools",
      "UV_PYTHON_INSTALL_DIR": root + "/uv/python",
      "CARGO_HOME": root + "/cargo",
      "GOPATH": root + "/go",
      "GOMODCACHE": root + "/go/pkg/mod",
      "GOCACHE": root + "/go/build",
    ]
  }

  /// Denies writes to the git files that make git run a command, or read them from elsewhere, under a writable
  /// folder: the `.git` entry itself (a new or swapped repository, or a `.git` file pointing elsewhere), hooks,
  /// `config`, `config.worktree`, their lock files and `commondir`, including submodule and worktree git folders.
  /// Names match in any letter case, because APFS ignores case.
  static func gitRule(writableFolder resolved: String) -> String {
    let regexes = gitPatterns(writableFolder: resolved).map { "(regex \"\(escape($0))\")" }
    return "(deny file-write* \(regexes.joined(separator: " ")))"
  }

  /// The regular expressions of `gitRule`, as the sandbox reads them.
  static func gitPatterns(writableFolder resolved: String) -> [String] {
    let base = "^" + regexEscape(resolved) + "/(.*/)?\\." + anyCase("git")
    let nested = "(" + anyCase("modules") + "/.+/|" + anyCase("worktrees") + "/[^/]+/)?"
    let files = [
      anyCase("hooks") + "(/.*)?",
      anyCase("config") + "(\\." + anyCase("worktree") + ")?(\\." + anyCase("lock") + ")?",
      anyCase("commondir"),
    ].joined(separator: "|")
    return [base + "$", base + "/" + nested + "(" + files + ")$"]
  }

  /// Escapes POSIX extended regular expression metacharacters so a path matches only itself.
  static func regexEscape(_ path: String) -> String {
    var out = ""
    for character in path {
      if ".[]()*+?{}|^$\\".contains(character) { out.append("\\") }
      out.append(character)
    }
    return out
  }

  /// `[gG][iI][tT]` for `git`: letters match in either case, anything else as itself.
  private static func anyCase(_ word: String) -> String {
    word.map { character in
      let lower = character.lowercased(), upper = character.uppercased()
      return lower == upper ? String(character) : "[\(lower)\(upper)]"
    }.joined()
  }

  /// Collects directories containing `.git` entries (and their ancestors up to `writableFolder`) without following
  /// symlinks or descending into `.git`.
  static func gitRepoAncestors(in writableFolder: String, limit: Int = 10_000) -> [String] {
    let root = URL(fileURLWithPath: writableFolder).standardized.path
    var stack: [String] = [root]
    var visited = 0
    var locked = Set<String>()
    while let current = stack.popLast(), visited < limit {
      guard let dir = opendir(current) else { continue }
      defer { closedir(dir) }
      while let entryPtr = readdir(dir), visited < limit {
        visited += 1
        let name = withUnsafePointer(to: entryPtr.pointee.d_name) {
          $0.withMemoryRebound(to: CChar.self, capacity: Int(MAXNAMLEN) + 1) { String(cString: $0) }
        }
        if name == "." || name == ".." { continue }
        let child = current == "/" ? "/" + name : current + "/" + name
        if name.lowercased() == ".git" {
          var cursor = current
          while locked.insert(cursor).inserted {
            if cursor == root || cursor == "/" { break }
            cursor = URL(fileURLWithPath: cursor).deletingLastPathComponent().path
          }
          continue
        }
        var info = stat()
        guard lstat(child, &info) == 0, (info.st_mode & S_IFMT) == S_IFDIR else { continue }
        stack.append(child)
      }
    }
    return locked.sorted()
  }

  /// Private directory outside temp folders (and denied by the sandbox) for generated `.sb` files.
  static func profileDirectory(home: String = NSHomeDirectory()) -> URL {
    URL(fileURLWithPath: home).appending(
      path: "Library/Application Support/Rei/sandbox-profiles", directoryHint: .isDirectory)
  }

  /// Writes a profile to a `0600` file inside a `0700` directory outside temp folders for `sandbox-exec -f`.
  static func writeTempFile(_ profile: String, directory: URL? = nil) throws -> URL {
    let dir = directory ?? profileDirectory()
    try FileManager.default.createDirectory(
      at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
    let url = dir.appending(path: "rei-sandbox-\(UUID().uuidString).sb")
    let data = Data(profile.utf8)
    guard FileManager.default.createFile(atPath: url.path, contents: data, attributes: [.posixPermissions: 0o600]) else {
      throw NSError(domain: NSPOSIXErrorDomain, code: Int(EIO))
    }
    return url
  }

  /// Expands `~` and resolves symlinks via `realpath(3)`, walking up to the deepest existing ancestor.
  static func resolve(_ raw: String, home: String = NSHomeDirectory()) -> String {
    FolderConfig.resolve(raw, home: home)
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

  /// Refuses root, home itself, or any sensitive location (or parent of a sensitive location).
  private static func allowed(_ resolved: String, home: String) -> Bool {
    FolderConfig.refusal(for: resolved, home: home) == nil
  }

  private static func unique(_ items: [String]) -> [String] {
    var seen = Set<String>()
    return items.filter { !$0.isEmpty && seen.insert($0).inserted }
  }
}

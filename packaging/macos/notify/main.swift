// AG15, DI14, DI15: tiny short-lived macOS notification helper inside
// `avioos.app/Contents/Helpers/avioos-notify.app`.
//
// Security invariants:
// - Fixed wording ONLY: title "avioos", body "1 request is waiting" / "N requests are waiting",
//   fixed group identifier "waiting". Never accepts free text, names, reasons, questions, or URLs.
// - Click-to-open userInfo carries ONLY the validated profile slug (`^[a-z][a-z0-9-]{0,31}$`).
// - On click, resolves the profile's own loopback origin strictly from the current user's owned
//   `~/Library/Application Support/avioos/profiles/<profile>/settings.json` (no symlinks,
//   strictly `http://localhost:<port>` or `http://127.0.0.1:<port>`), and opens `<origin>/waiting`.
// - Short-lived (`DI14`): handles one stdin command and exits immediately; on LaunchServices
//   click-activation, handles `didReceive` and terminates immediately (with a 2.5s safety timeout).

import Cocoa
import Darwin
import Foundation
import UserNotifications

private let FIXED_GROUP_ID = "waiting"
private let MAX_STDIN_BYTES = 4096
private let MAX_SETTINGS_BYTES = 65536
private let MAX_COUNT = 1_000_000
private let UN_TIMEOUT_SECS: Double = 4.0
private let CLICK_IDLE_EXIT_SECS: Double = 2.5

private func isValidProfileSlug(_ slug: String) -> Bool {
  let bytes = Array(slug.utf8)
  if bytes.isEmpty || bytes.count > 32 { return false }
  let first = bytes[0]
  if first < 97 || first > 122 { return false } // 'a'..'z'
  for b in bytes.dropFirst() {
    let isLower = b >= 97 && b <= 122
    let isDigit = b >= 48 && b <= 57
    let isDash = b == 45
    if !(isLower || isDigit || isDash) { return false }
  }
  return true
}

private func isSafeOwnedDir(_ path: String, uid: uid_t) -> Bool {
  var st = stat()
  guard lstat(path, &st) == 0 else { return false }
  if (st.st_mode & S_IFMT) != S_IFDIR { return false }
  if st.st_uid != uid { return false }
  if (st.st_mode & 0o022) != 0 { return false }
  return true
}

private func readOwnedSettingsFile(_ path: String, uid: uid_t) -> Data? {
  var st = stat()
  guard lstat(path, &st) == 0 else { return nil }
  if (st.st_mode & S_IFMT) != S_IFREG { return nil }
  if st.st_uid != uid { return nil }
  if (st.st_mode & 0o022) != 0 { return nil }
  if st.st_size <= 0 || st.st_size > MAX_SETTINGS_BYTES { return nil }

  let fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
  guard fd >= 0 else { return nil }
  defer { close(fd) }

  var fst = stat()
  guard fstat(fd, &fst) == 0 else { return nil }
  if (fst.st_mode & S_IFMT) != S_IFREG { return nil }
  if fst.st_uid != uid { return nil }
  if (fst.st_mode & 0o022) != 0 { return nil }
  if fst.st_size <= 0 || fst.st_size > MAX_SETTINGS_BYTES { return nil }

  var data = Data()
  var buf = [UInt8](repeating: 0, count: 4096)
  while true {
    let n = read(fd, &buf, buf.count)
    if n < 0 {
      if errno == EINTR { continue }
      return nil
    }
    if n == 0 { break }
    if data.count + n > MAX_SETTINGS_BYTES { return nil }
    data.append(contentsOf: buf[0..<n])
  }
  return data
}

/// Validates strictly `http://localhost:<port>` or `http://127.0.0.1:<port>` (no userinfo/path/query/fragment).
private func parseStrictLoopbackOrigin(_ raw: String) -> URL? {
  let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
  guard let comps = URLComponents(string: trimmed) else { return nil }
  guard comps.scheme?.lowercased() == "http" else { return nil }
  guard comps.user == nil && comps.password == nil else { return nil }
  guard comps.query == nil && comps.fragment == nil else { return nil }
  guard comps.path.isEmpty || comps.path == "/" else { return nil }
  guard let host = comps.host?.lowercased(), host == "localhost" || host == "127.0.0.1" else { return nil }
  guard let port = comps.port, port >= 1 && port <= 65535 else { return nil }
  return URL(string: "http://\(host):\(port)")
}

private func resolveProfileWaitingURL(_ profile: String) -> URL? {
  guard isValidProfileSlug(profile) else { return nil }
  let uid = getuid()
  let home = FileManager.default.homeDirectoryForCurrentUser.path
  let libraryDir = (home as NSString).appendingPathComponent("Library")
  let appSupportDir = (libraryDir as NSString).appendingPathComponent("Application Support")
  let dataDir = (appSupportDir as NSString).appendingPathComponent("avioos")
  let profilesDir = (dataDir as NSString).appendingPathComponent("profiles")
  let profileDir = (profilesDir as NSString).appendingPathComponent(profile)
  guard isSafeOwnedDir(libraryDir, uid: uid),
        isSafeOwnedDir(appSupportDir, uid: uid),
        isSafeOwnedDir(dataDir, uid: uid),
        isSafeOwnedDir(profilesDir, uid: uid),
        isSafeOwnedDir(profileDir, uid: uid) else {
    return nil
  }
  let settingsPath = (profileDir as NSString).appendingPathComponent("settings.json")
  guard let data = readOwnedSettingsFile(settingsPath, uid: uid),
        let obj = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
    return nil
  }

  // Never open remote, PostgreSQL, memory, fronted, or TLS-configured profiles from a local notification click.
  if obj["store_file"] != nil {
    return nil
  }
  if let store = obj["store"] as? String {
    let lowerStore = store.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if lowerStore == ":memory:" || lowerStore.hasPrefix("postgres://") || lowerStore.hasPrefix("postgresql://") {
      return nil
    }
  }
  if obj["cert"] != nil || obj["cert_key"] != nil {
    return nil
  }
  if let frontArr = obj["front"] as? [Any], !frontArr.isEmpty {
    return nil
  }
  if let frontStr = obj["front"] as? String, !frontStr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
    return nil
  }

  var origin: URL? = nil
  if let rawOrigin = obj["origin"] {
    guard let originStr = rawOrigin as? String, !originStr.isEmpty else { return nil }
    origin = parseStrictLoopbackOrigin(originStr)
  } else if let portNum = obj["port"] as? NSNumber {
    let portVal = portNum.intValue
    // Reject booleans and non-integers.
    if CFGetTypeID(portNum) != CFBooleanGetTypeID(), Double(portVal) == portNum.doubleValue, portVal >= 1 && portVal <= 65535 {
      origin = URL(string: "http://localhost:\(portVal)")
    }
  }
  guard let base = origin else { return nil }
  return URL(string: "\(base.absoluteString)/waiting")
}

private func writeJSON(_ dict: [String: Any]) {
  if let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
     let line = String(data: data, encoding: .utf8) {
    FileHandle.standardOutput.write(Data((line + "\n").utf8))
  }
}

private func mapAuthStatus(_ status: UNAuthorizationStatus) -> String {
  switch status {
  case .authorized, .provisional:
    return "allowed"
  case .denied:
    return "denied"
  case .notDetermined:
    return "not_asked"
  @unknown default:
    return "denied"
  }
}

private func readBoundedStdin() -> Data? {
  var data = Data()
  var buf = [UInt8](repeating: 0, count: 1024)
  while true {
    let n = read(STDIN_FILENO, &buf, buf.count)
    if n < 0 {
      if errno == EINTR { continue }
      return nil
    }
    if n == 0 { break }
    if data.count + n > MAX_STDIN_BYTES { return nil }
    data.append(contentsOf: buf[0..<n])
  }
  return data
}

private func runStdinMode() -> Int32 {
  guard let raw = readBoundedStdin(),
        let obj = try? JSONSerialization.jsonObject(with: raw, options: []) as? [String: Any],
        let op = obj["op"] as? String else {
    writeJSON(["ok": false, "error": "invalid_input"])
    return 1
  }

  let allowedKeys: Set<String>
  switch op {
  case "status", "request", "clear", "clear-all":
    allowedKeys = ["op"]
  case "notify":
    allowedKeys = ["op", "count", "profile", "silent"]
  default:
    writeJSON(["ok": false, "error": "unknown_op"])
    return 1
  }
  for k in obj.keys {
    if !allowedKeys.contains(k) {
      writeJSON(["ok": false, "error": "unexpected_field"])
      return 1
    }
  }

  // Validate `notify` parameters BEFORE touching `UNUserNotificationCenter.current()` so invalid
  // stdin payloads never contact `usernoted` or implicitly register test bundles.
  var notifyCount = 0
  var notifyProfile = ""
  var notifySilent = false
  if op == "notify" {
    guard let countNum = obj["count"] as? NSNumber,
          CFGetTypeID(countNum) != CFBooleanGetTypeID(),
          let profile = obj["profile"] as? String,
          isValidProfileSlug(profile) else {
      writeJSON(["ok": false, "error": "invalid_notify"])
      return 1
    }
    let count = countNum.intValue
    if Double(count) != countNum.doubleValue || count < 1 || count > MAX_COUNT {
      writeJSON(["ok": false, "error": "invalid_count"])
      return 1
    }
    if let s = obj["silent"] {
      // Strictly require a JSON boolean (reject NSNumber 0/1 bridging).
      guard let sNum = s as? NSNumber, CFGetTypeID(sNum) == CFBooleanGetTypeID() else {
        writeJSON(["ok": false, "error": "invalid_silent"])
        return 1
      }
      notifySilent = sNum.boolValue
    }
    notifyCount = count
    notifyProfile = profile
  }

  let center = UNUserNotificationCenter.current()
  let sem = DispatchSemaphore(value: 0)
  var response: [String: Any] = ["ok": false, "error": "timeout"]
  var exitCode: Int32 = 1

  switch op {
  case "status":
    center.getNotificationSettings { settings in
      response = ["ok": true, "status": mapAuthStatus(settings.authorizationStatus)]
      exitCode = 0
      sem.signal()
    }

  case "request":
    center.requestAuthorization(options: [.alert, .sound]) { granted, err in
      if err != nil {
        response = ["ok": false, "error": "request_failed"]
        exitCode = 1
        sem.signal()
        return
      }
      if granted {
        response = ["ok": true, "status": "allowed"]
        exitCode = 0
        sem.signal()
      } else {
        center.getNotificationSettings { settings in
          response = ["ok": true, "status": mapAuthStatus(settings.authorizationStatus)]
          exitCode = 0
          sem.signal()
        }
      }
    }

  case "notify":
    // AG15: strictly fixed words (zero names, zero reasons, zero atom titles, zero URLs).
    let content = UNMutableNotificationContent()
    content.title = "avioos"
    content.body = notifyCount == 1 ? "1 request is waiting" : "\(notifyCount) requests are waiting"
    content.sound = notifySilent ? nil : .default
    content.userInfo = ["profile": notifyProfile]

    let request = UNNotificationRequest(identifier: FIXED_GROUP_ID, content: content, trigger: nil)
    center.add(request) { err in
      if err != nil {
        response = ["ok": false, "error": "deliver_failed"]
        exitCode = 1
      } else {
        response = ["ok": true]
        exitCode = 0
      }
      sem.signal()
    }

  case "clear":
    center.removeDeliveredNotifications(withIdentifiers: [FIXED_GROUP_ID])
    center.removePendingNotificationRequests(withIdentifiers: [FIXED_GROUP_ID])
    // Ordered XPC round-trip barrier so usernoted processes removal before exit.
    center.getDeliveredNotifications { _ in
      response = ["ok": true]
      exitCode = 0
      sem.signal()
    }

  case "clear-all":
    center.removeAllDeliveredNotifications()
    center.removeAllPendingNotificationRequests()
    center.getDeliveredNotifications { _ in
      response = ["ok": true]
      exitCode = 0
      sem.signal()
    }

  default:
    break
  }

  _ = sem.wait(timeout: .now() + UN_TIMEOUT_SECS)
  writeJSON(response)
  return exitCode
}

private final class ClickDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
  private var handled = false

  func applicationDidFinishLaunching(_ notification: Notification) {
    UNUserNotificationCenter.current().delegate = self
    // DI14: never linger if launched without a notification click event.
    DispatchQueue.main.asyncAfter(deadline: .now() + CLICK_IDLE_EXIT_SECS) { [weak self] in
      if self?.handled == false {
        NSApp.terminate(nil)
      }
    }
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    handled = true
    if response.actionIdentifier == UNNotificationDefaultActionIdentifier,
       let profile = response.notification.request.content.userInfo["profile"] as? String,
       let url = resolveProfileWaitingURL(profile) {
      NSWorkspace.shared.open(url)
    }
    completionHandler()
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
      NSApp.terminate(nil)
    }
  }
}

let args = CommandLine.arguments
if args.contains("--stdin") {
  exit(runStdinMode())
} else {
  let app = NSApplication.shared
  let delegate = ClickDelegate()
  app.delegate = delegate
  app.run()
}

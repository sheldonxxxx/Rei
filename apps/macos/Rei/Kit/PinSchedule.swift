import Foundation

/// When a pinned Space shows in the sidebar: the same rule as `packages/protocol/src/pin-schedule.ts`.
enum PinSchedule {
  /// True without a schedule, or inside its window. A schedule that cannot be read shows nothing. `zone` is used when
  /// the schedule names no time zone.
  static func isActive(_ json: String?, now: Date = .now, zone: TimeZone = .current) -> Bool {
    guard let json, !json.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return true }
    guard let data = json.data(using: .utf8), let schedule = try? JSONDecoder().decode(Value.self, from: data),
      case .object = schedule
    else { return false }
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = zone
    let named = schedule["timeZone"].text.trimmingCharacters(in: .whitespaces)
    if !named.isEmpty {
      guard let known = TimeZone(identifier: named) else { return false }
      calendar.timeZone = known
    }
    let today = calendar.dateComponents([.hour, .minute], from: now)
    let minute = (today.hour ?? 0) * 60 + (today.minute ?? 0)

    func minutes(_ key: String) -> Int? {
      let pieces = schedule[key].text.split(separator: ":").compactMap { Int($0) }
      return pieces.count == 2 ? pieces[0] * 60 + pieces[1] : nil
    }
    let from = minutes("startTime"), until = minutes("endTime")
    var day = now
    if let from, let until, until <= from {
      // An overnight window (22:00 to 06:00; the same time twice is a full day). The hours after midnight are still the
      // night that began the day before, so the days and dates are tested against that day.
      if minute < until {
        day = calendar.date(byAdding: .day, value: -1, to: calendar.startOfDay(for: now)) ?? now
      } else if minute < from {
        return false
      }
    } else {
      if let from, minute < from { return false }
      if let until, minute >= until { return false }
    }

    let parts = calendar.dateComponents([.year, .month, .day, .weekday], from: day)
    let date = String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    let first = schedule["startDate"].text, last = schedule["endDate"].text
    if !first.isEmpty && date < first { return false }
    if !last.isEmpty && date > last { return false }
    let days = schedule["days"].list.map { Int($0.numeric) }
    return days.isEmpty || days.contains((parts.weekday ?? 1) - 1)
  }
}

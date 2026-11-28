// Your newsletters, for the Sources page (docs/phase-3.md A2). Read-only: changes go through `broadsheet source`.
import Foundation

public enum SourceFormat: String, CaseIterable, Sendable, Identifiable {
    case normal, roundup, multiSection = "multi-section"
    public var id: Self { self }
    public var label: String {
        switch self {
        case .normal: "One article per email"
        case .roundup: "Roundup: each story a brief"
        case .multiSection: "Multi-section: each piece an article"
        }
    }
}

/// Which of a roundup or multi-section newsletter's emails are split; nil on the source means every one.
public struct SplitWhen: Sendable, Hashable, Codable {
    public var subject: String?
    public var weekend: Bool?
    public var looksLike: Bool?
    public init(subject: String? = nil, weekend: Bool? = nil, looksLike: Bool? = nil) {
        self.subject = subject
        self.weekend = weekend
        self.looksLike = looksLike
    }
    /// Only the conditions that are set; nil if none is (then every email is split).
    public var cleaned: SplitWhen? {
        let s = subject?.trimmingCharacters(in: .whitespaces)
        let c = SplitWhen(subject: (s?.isEmpty ?? true) ? nil : s, weekend: weekend == true ? true : nil, looksLike: looksLike == true ? true : nil)
        return c.subject == nil && c.weekend == nil && c.looksLike == nil ? nil : c
    }
    /// The --split-when argument.
    public var argument: String {
        let enc = JSONEncoder()
        enc.outputFormatting = [.sortedKeys]
        return String(decoding: (try? enc.encode(self)) ?? Data("{}".utf8), as: UTF8.self)
    }
}

public struct SectionRecord: Sendable, Equatable, Identifiable, Hashable {
    public var id: String
    public var name: String
}

public struct SourceRecord: Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    /// The name you gave it, if any (otherwise the name comes from the sender).
    public var customName: String?
    public var channel: String
    /// "new" (found by the agent), "enabled" or "muted".
    public var status: String
    public var format: SourceFormat
    public var looksLikeRoundup: Bool
    public var fixedSection: String?
    public var lastPost: Date?
    public var postsLast30Days: Int
    /// -1…1 (👎…👍), over `ratings` ratings.
    public var averageRating: Double?
    public var ratings: Int
    /// Sender, domain, list or feed address: how it's recognised.
    public var address: String
    public var fromConfigFile: Bool
    /// From its List-Unsubscribe header: a web page or a mailto: address.
    public var unsubscribeURL: String?
    /// Which emails are split, for a roundup or multi-section newsletter; nil: every one.
    public var splitWhen: SplitWhen? = nil
    /// Its newest post is always shown, at the top, until you've read it.
    public var alwaysShow: Bool = false
    /// Its emails' cartoon of the day ("Today's Cartoon, by …") goes at the top of Everything Else.
    public var cartoon: Bool = false
    /// A followed feed: seconds between checks (nil: every hour).
    public var checkEvery: Int? = nil
    /// You pay for it: its posts rank higher.
    public var paid: Bool = false

    public var muted: Bool { status == "muted" }
    /// You rate it 👎 often (3 or more ratings, averaging below −0.3): the unsubscribe helper suggests it.
    public var unsubscribeCandidate: Bool { ratings >= 3 && (averageRating ?? 0) <= -0.3 }

    /// No post for this many days or more: worth turning off?
    public static let silentAfterDays = 30
    public func silentDays(now: Date = .now) -> Int? {
        guard let lastPost else { return nil }
        let days = Int(now.timeIntervalSince(lastPost) / 86_400)
        return days >= Self.silentAfterDays ? days : nil
    }
}

extension Database {
    public func sections() throws -> [SectionRecord] {
        try query("SELECT id, name FROM sections ORDER BY sort_order").compactMap { r in
            guard let id = r["id"]?.string, let name = r["name"]?.string else { return nil }
            return SectionRecord(id: id, name: name)
        }
    }

    public func sources(now: Date = .now) throws -> [SourceRecord] {
        let since = (now.addingTimeInterval(-30 * 86_400)).ISO8601Format()
        return try query(
            """
            SELECT s.id, coalesce(s.display_name, s.id) AS name, s.display_name, s.channel, s.status, s.format, s.looks_like,
                   s.fixed_section_id, s.last_post_at, s.origin, s.match_json, s.feed_url, s.site_url, s.unsubscribe_url, s.split_when, s.always_show, s.cartoon, s.check_every_s, s.paid,
                   (SELECT count(*) FROM source_posts p WHERE p.source_id = s.id AND p.published_at >= ?) AS posts30,
                   (SELECT avg(rating) FROM preference_records r WHERE r.source_id = s.id AND r.rating IS NOT NULL) AS avg_rating,
                   (SELECT count(rating) FROM preference_records r WHERE r.source_id = s.id) AS ratings
            FROM sources s ORDER BY lower(coalesce(s.display_name, s.id))
            """,
            [since]
        ).compactMap(SourceRecord.init(row:))
    }
}

extension SourceRecord {
    init?(row: Row) {
        guard let id = row["id"]?.string else { return nil }
        self.id = id
        name = row["name"]?.string ?? id
        customName = row["display_name"]?.string
        channel = row["channel"]?.string ?? "email"
        status = row["status"]?.string ?? "enabled"
        format = SourceFormat(rawValue: row["format"]?.string ?? "normal") ?? .normal
        looksLikeRoundup = row["looks_like"]?.string == "roundup" && format == .normal
        fixedSection = row["fixed_section_id"]?.string
        lastPost = row["last_post_at"]?.string.flatMap(parseISODate)
        postsLast30Days = row["posts30"]?.int ?? 0
        averageRating = row["avg_rating"]?.double
        ratings = row["ratings"]?.int ?? 0
        fromConfigFile = row["origin"]?.string == "config"
        unsubscribeURL = row["unsubscribe_url"]?.string
        alwaysShow = row["always_show"]?.int == 1
        cartoon = row["cartoon"]?.int == 1
        checkEvery = row["check_every_s"]?.int
        paid = row["paid"]?.int == 1
        splitWhen = row["split_when"]?.string.flatMap { try? JSONDecoder().decode(SplitWhen.self, from: Data($0.utf8)) }?.cleaned
        if channel == "feed" {
            address = row["site_url"]?.string ?? row["feed_url"]?.string ?? ""
        } else {
            let match = (try? JSONSerialization.jsonObject(with: Data((row["match_json"]?.string ?? "{}").utf8))) as? [String: String] ?? [:]
            address = match["listId"] ?? match["sender"] ?? match["domain"].map { "@\($0)" } ?? ""
        }
    }
}

/// The `broadsheet source` arguments for what changed in the editor; empty when nothing did.
public func sourceEditArguments(from old: SourceRecord, name: String, section: String?, format: SourceFormat, included: Bool, splitWhen: SplitWhen? = nil, alwaysShow: Bool? = nil, cartoon: Bool? = nil, checkEvery: Int? = nil, paid: Bool? = nil) -> [String] {
    var args: [String] = []
    if let alwaysShow, alwaysShow != old.alwaysShow { args.append(alwaysShow ? "--always-show" : "--not-always-show") }
    if let cartoon, cartoon != old.cartoon { args.append(cartoon ? "--cartoon" : "--no-cartoon") }
    if let paid, paid != old.paid { args.append(paid ? "--paid" : "--not-paid") }
    if let checkEvery, checkEvery != old.checkEvery ?? CheckEvery.hour { args += ["--check-every", CheckEvery.argument(checkEvery)] }
    let split = splitWhen?.cleaned
    if format != .normal && split != old.splitWhen { args += ["--split-when", split?.argument ?? "always"] }
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed != old.name && !trimmed.isEmpty { args += ["--name", trimmed] }
    if section != old.fixedSection { args += ["--section", section ?? "none"] }
    if format != old.format { args += ["--format", format.rawValue] }
    if included == old.muted { args.append(included ? "--unmute" : "--mute") }
    return args.isEmpty ? [] : ["source", old.id] + args
}

// ---- Following (docs/phase-3.md A5) ------------------------------------------------------------------

/** What `broadsheet follow --preview --json` and `switch-to-feed --preview --json` answer. */
public struct FeedPreview: Sendable, Decodable, Equatable {
    public struct Entry: Sendable, Decodable, Equatable { public var title: String; public var publishedAt: String; public var url: String? }
    public var feedUrl: String
    public var title: String
    public var siteUrl: String?
    public var entries: [Entry]
    /// The site address it was found from (switch-to-feed's guess).
    public var site: String?
}

public struct FollowResult: Sendable, Decodable, Equatable { public var id: String; public var name: String }
public struct SwitchResult: Sendable, Decodable, Equatable { public var feedUrl: String; public var unsubscribe: String? }

/// How often a followed feed is checked: the choices Admin offers, and how they're written.
public enum CheckEvery {
    public static let hour = 3600
    public static let choices = [3600, 6 * 3600, 12 * 3600, 24 * 3600]

    /// 43200 → "Every 12 hours".
    public static func label(_ seconds: Int) -> String {
        if seconds % 86_400 == 0 { return seconds == 86_400 ? "Once a day" : "Every \(seconds / 86_400) days" }
        if seconds % 3600 == 0 { return seconds == 3600 ? "Every hour" : "Every \(seconds / 3600) hours" }
        return "Every \(seconds / 60) minutes"
    }

    /// 43200 → "12h", for `broadsheet follow/source --check-every`.
    public static func argument(_ seconds: Int) -> String {
        seconds % 86_400 == 0 ? "\(seconds / 86_400)d" : seconds % 3600 == 0 ? "\(seconds / 3600)h" : "\(seconds / 60)m"
    }

    /// The choices, plus a feed's own setting if it was set to something else from Terminal.
    public static func options(including current: Int?) -> [Int] {
        let c = current ?? hour
        return choices.contains(c) ? choices : (choices + [c]).sorted()
    }
}

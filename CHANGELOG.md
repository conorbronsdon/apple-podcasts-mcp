# Changelog

User-visible changes per release. Releases before 0.3.1 are described in their release pull requests and the [GitHub releases](https://github.com/conorbronsdon/apple-podcasts-mcp/releases).

## Unreleased

### Added
- `apple_podcasts_summary` returns per-show totals in `shows` when the vendor number covers more than one show, and `apple_podcasts_episodes` adds `showName`. Before, several shows were added together with nothing saying so.
- `listenersNote` says when a listener total counts the same device more than once, and `withheldNote` says when Apple left small values blank.
- Each entry in `missing` and `missingPeriods` carries Apple's `code` and its own reason: past the retention window (209), temporarily unavailable (211), or not published (213).

### Changed
- When a report is delayed (code 117) partway through a range, the periods already fetched are returned instead of being thrown away. The error now says the reports are delayed and quotes Apple's retry time, instead of blaming throttling.
- Every tool refuses an argument it does not know, before any request to Apple, with an error that names it and lists the valid ones. Unknown arguments used to be ignored, so a mistyped filter returned an unfiltered answer. `tools/list` now advertises `additionalProperties: false`.
- HTTP 429 and 503 are reported under their own status instead of as Reporter code 117.
- `apple_podcasts_check_access` returns `configuredVendorHint` for a UUID-shaped vendor number even when the vendor list comes back empty. `configuredVendorIsAuthorized` stays absent in that case. (#35)

### Fixed
- Engaged listeners, time listened and episode IDs are read from the column names Apple documents (`Total Engaged Listeners`, `Total Listening Hours`, `Episode Identifier`). They were not recognised before, so those metrics were missing, ranking by engaged listeners did nothing, and episodes with the same title were merged.
- `schemaNote` names a metric that matched no column even when others did.
- A metric Apple left blank, because its value is under 5, is no longer returned as 0.
- A web page or other non-report reply to `Sales.getReport` is an error that quotes the start of the body, with tokens redacted. It used to be parsed as a report, blamed on renamed columns, and shown unredacted.
- Account errors point to Reporter's `Sales.getAccounts` command, which lists account numbers, instead of `viewToken`, which does not. Code 216 is handled like 215.
- The error for a `Sales.getVendors` reply that is not a vendor list points to Reporter's `viewToken` command, which is how Apple documents checking a token, instead of App Store Connect. (#36)

## 0.3.1

Fixes and clearer setup errors. No tool was added, removed or renamed, and no input changed.

### Changed
- With no dates, a Monthly call covers exactly six calendar months: from the first of the month five months before the end month, through the end's partial month. A fixed 180-day span could reach into a seventh month when the end fell early in its month. (#32)
- The "credentials are not configured" error and the startup warning name only the variable that is actually missing. When both are missing, both are named. (#32)
- Leading and trailing whitespace is stripped from `APPLE_PODCASTS_ACCESS_TOKEN`, `APPLE_PODCASTS_VENDOR_ID` and `APPLE_PODCASTS_ACCOUNT_ID`. A value that is only whitespace counts as unset, so it is never sent to Apple. (#32)
- A vendor number shaped like a UUID (the account UUID from Podcasts Connect > Account > Details) is refused by `apple_podcasts_summary`, `apple_podcasts_episodes` and `apple_podcasts_followers` before any request to Apple. The error does not repeat the value. Other vendor values still go to Apple. (#32)
- All credential problems found are reported together, so a missing token no longer hides a UUID vendor number. (#32)

### Added
- `apple_podcasts_check_access` returns `configuredVendorHint` when the configured vendor number is not among `authorizedVendors`, and says when the value is the account UUID. The tool needs only the token, so it still runs when the vendor value is wrong. (#32)

### Fixed
- `apple_podcasts_check_access` sets `tokenExpiryNote` whenever `tokenExpires` is absent, including when `Sales.viewToken` answers without a date. Before, that case returned neither field. (#32)

### Docs
- README setup steps are in order, with what each value looks like, a sample working `check_access` response, and a table of setup failure messages with what each means and how to fix it. (#32)

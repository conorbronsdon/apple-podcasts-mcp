# Changelog

User-visible changes per release. Releases before 0.3.1 are described in their release pull requests and the [GitHub releases](https://github.com/conorbronsdon/apple-podcasts-mcp/releases).

## Unreleased

### Changed
- `apple_podcasts_check_access` returns `configuredVendorHint` for a UUID-shaped vendor number even when Apple returns an empty vendor list. `configuredVendorIsAuthorized` stays absent in that case. (#35)

### Fixed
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

# Changelog

## [Unreleased]

### Breaking Changes

- Restricted assistant and tool transcript lifecycle schemas to valid state combinations and terminal items.

### Added

- Added optional structured `authRequired` metadata to failed assistant transcript items so remote hosts can offer the provider's exact interactive login recovery.
- Added transport-neutral CBOR protocol schemas, codecs, and length-prefixed framing for remote pi sessions.

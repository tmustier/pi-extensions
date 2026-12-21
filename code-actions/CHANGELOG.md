# Changelog

## [0.1.7] - 2026-12-21

### Changed
- Ship `UPDATE_NOTES.md` and declare it as `pi.changelogPath`, so Pi 1.5 and later can show this package's startup notes.
- Releases publish from GitHub Actions through npm trusted publishing, with provenance.

## [0.1.6] - 2026-09-22

### Changed
- Update assistant message collection for Pi 0.87's session entry types.

## [0.1.5] - 2026-05-07

### Changed
- Declare the `@earendil-works` Pi peer and development dependencies used by runtime imports.
- Update Pi extension imports to the new `@earendil-works` namespace.

## 0.1.4 - 2026-02-03
- Add preview image metadata for the extension listing.

## 0.1.2 - 2026-01-26
- Add a src entry point so loading `code-actions/src` works with pi extension discovery.

## 0.1.1 - 2026-01-26
- Move extension source files into `code-actions/src` for clearer organization.

## 0.1.0 - 2026-01-13
- Initial release.

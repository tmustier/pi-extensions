# Releasing

This repo hosts multiple extensions. Releases are per extension, not per repo.

## Tag Format

Use `extension-name/vX.Y.Z` (example: `usage-extension/v0.1.2`).

## Changelog entries

Each package sets `pi.changelogPath` to `./UPDATE_NOTES.md`. Pi 1.5 and later
show entries newer than the last seen version, so skipped releases can add up.

- Write short notes about meaningful behaviour changes or required actions, with
  a link to the pull request or issue. Keep implementation detail in `CHANGELOG.md`.
- Use released package versions in `## [x.y.z]` headings. When no notice is needed,
  leave out the entry. Empty headings and Unreleased sections are not notices.
- In the root bundle and Arcade, include only changes affecting every extension.
  Pi cannot filter notes by loaded extensions. Standalone packages have their own
  notes, which do not appear through the root bundle.
- Release changes from the same day as one version to avoid repeated notices.

## Steps

1. Update `CHANGELOG.md` and review `UPDATE_NOTES.md` using the guidance above.
2. Optionally refresh compatibility notes in the extension README.
3. Bump the extension version in its `package.json` and bump the repo version in the root `package.json` (ensure it is not marked `private` when publishing).
4. Run the checks and inspect the exact npm package contents:

```bash
npm run check
mkdir -p /tmp/pi-release-pack
npm pack --json --pack-destination /tmp/pi-release-pack ./<extension-dir>
npm pack --json --pack-destination /tmp/pi-release-pack .
```

Check the JSON file lists and package sizes. The root tarball must not contain any nested `node_modules` directories from package-local development installs.

5. Merge the release to `main`.

6. Tag the merged commit and push the tags. Each tag publishes one package:

```bash
git tag -a usage-extension/v0.1.2 -m "usage-extension v0.1.2"
git tag -a pi-extensions/v0.1.78 -m "pi-extensions v0.1.78"
git push origin usage-extension/v0.1.2 pi-extensions/v0.1.78
```

[`publish.yml`](.github/workflows/publish.yml) publishes through npm trusted publishing, with provenance; no npm token is involved, and npm refuses tokens for these packages. It checks that the tag matches the package's `package.json`, is on `main` and is not yet published, then runs `npm run check`. `pi-extensions/v<version>` publishes the root bundle. The weather bridge's platform packages build and publish from [`weather-native-bridge.yml`](.github/workflows/weather-native-bridge.yml) on a `weather-bridge/v<version>` tag, after the version in each `weather/native/weathr-bridge/npm/*/package.json` is bumped.

A package's first release through a workflow needs a one-time npm link (trusted publisher), which the account owner creates with two-factor authentication. The link must publish within 2 days or it expires:

```bash
npm trust github <package> --repo tmustier/pi-extensions --file publish.yml --env npm --allow-publish
```

Use `--file weather-native-bridge.yml` for the platform packages. `@tmustier/extending-pi` and the weather bridge packages have no link yet: create theirs just before their next release.

7. Create a GitHub release from the tag. Use the changelog entry, and add any detail that is too long for the changelog.


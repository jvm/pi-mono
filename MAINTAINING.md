# Maintaining pi-mono

These are maintainer tasks, not prerequisites for contributing.

## Pi baseline upgrades

Use one stable release for development and contract tests, not floating versions or parallel older-host lanes. Verify the proposed exact release on npm. In a dedicated change, update workspace Pi development pins, the root lockfile, `scripts/test-pi-compat.mjs`, contract tests, CI and current documentation. Keep runtime Pi peers at `*` and historical measurements labeled with their original versions.

Run `npm ci`, `npm run validate` and `npm run test:host` in sequence. Check affected provider, session and UI contracts. Record the version and any remaining compatibility limits.

## Releases

Before releasing `pi-processes`, verify the release revision on a Mac with Node 22.19.0 and 24. Run [macOS process tests](.github/workflows/macos-processes.yml) from Actions on the release branch and verify its commit SHA, or use a clean Mac checkout at that SHA. For **each** Node version, run `npm ci` to reinstall native bindings, `npm run -w packages/pi-processes check` and `npm test -w packages/pi-processes`. Record the revision, versions and results. A missing PTY binding or unassigned runner is not a pass.

1. Verify the intended repository, branch, remote, npm account and package ownership. Keep the root package private. Packages use `pi-<name>` or an agreed `@scope/pi-<name>` in `packages/pi-<name>`. Preserve author and license attribution. Do not reuse a published name without explicit approval.
2. Verify checks on the release revision, review the changelog and run the workspace `pack:dry-run`. Inspect files for credentials, personal data and build paths. Build native assets in a clean environment with path remapping and inspect the resulting binaries and metadata, not just filenames.
3. Use `<package>@<version>` including any scope. The optional Pi command `/release-package <package> <version>` requires a clean `main` checkout with `origin` pointing upstream and the correct `gh` target. It operates directly, without calling a model. Review the commands before confirming. **Esc** during validation stops after the current check and restores unchanged prepared version files. Successful validation automatically starts the non-cancellable commit, push, tag and GitHub release steps.
4. For a new npm package, a maintainer publishes the first version before configuring trusted publishing. This first release has no CI provenance. For subsequent releases the [publish workflow](.github/workflows/publish.yml) checks the version and publishes the public workspace with provenance. It skips an existing version only on matching tarball SHA-512; a mismatch or registry error stops publication.

## Privacy reports

Handle exposure reports privately. Check history, archive tags, attachments and published tarballs separately. Correct current files and future builds first. For exposed credentials, revoke or rotate immediately. Coordinate any history rewrite, tag change or registry action with affected maintainers before proceeding. A new commit or deprecation does not erase previously distributed artifacts.

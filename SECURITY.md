# Security Policy

## Supported versions

Security fixes apply to the latest release of each package in this monorepo.

## Reporting a vulnerability

Do not post a vulnerability report in a public issue or pull request.
If you need a private contact, ask the maintainer on GitHub how to send a private report.
Do not include details in that request.

In the private report, include:

- The package name and affected version or commit, if known.
- The problem and its security impact.
- Steps to reproduce the problem with test data.
- A possible fix or workaround, if you know one.

Remove credentials, personal data, and sensitive output from examples.

The maintainer will acknowledge your report as soon as possible. When a fix or workaround is available, the maintainer will coordinate disclosure with you.

## Security checks

The monorepo runs security checks in GitHub Actions:

- TruffleHog secret scanning;
- Semgrep static analysis for JavaScript/TypeScript/Node.js;
- CodeQL analysis;
- zizmor auditing for GitHub Actions workflows;
- OpenSSF Scorecard supply-chain posture checks;
- pinned GitHub Actions SHAs with version comments for Dependabot visibility;
- `npm audit --omit=dev` for production dependency advisories;
- Dependabot updates for npm and GitHub Actions.

Before opening or merging security-sensitive changes, run the normal validation locally:

```bash
npm run validate
```

Never commit API keys, tokens, auth headers, local Pi settings, provider configuration containing secrets, or machine-specific paths.

CI checks the Git index for common home paths, encoded session directories and local captures, including paths embedded in binary files. It does not inspect history, compressed content, commit identities or screenshots. Review those separately. Report accidental disclosures privately without reposting sensitive content.

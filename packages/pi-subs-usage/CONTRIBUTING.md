# Contributing

## Development setup

Run these commands from the repository root:

```bash
npm install
npm run -w packages/pi-subs-usage check
npm test -w packages/pi-subs-usage
npm run -w packages/pi-subs-usage smoke
npm run -w packages/pi-subs-usage pack:dry-run
```

Pi loads the TypeScript source directly; there is no runtime build step.

## Provider changes

1. Check the endpoint and units against the provider documentation or a pinned reference implementation.
2. Test the parser with synthetic data. Never use real tokens, account responses, local paths, or provider settings as fixtures.
3. Add a regression test that checks credential access through the extension entry point.

Keep usage percentages, monetary balances, credits, and request counts distinct.
Do not infer a quota denominator or reset from session token usage. Do not add
credential fallbacks without an explicit change to the authentication contract.

## Pull request checklist

- Update the README if users will see a change.
- Record release changes in the changelog.
- Update the security policy if the trust boundary changes.
- Run `npm run validate` for security-sensitive changes.
- Inspect the package contents before publication.

## Code of conduct

Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).

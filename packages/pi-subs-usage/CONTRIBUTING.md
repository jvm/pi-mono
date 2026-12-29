# Contributing

Follow the [workspace checks](../../CONTRIBUTING.md#development) for `pi-subs-usage`.
Also run `npm run -w packages/pi-subs-usage smoke` for provider changes. It uses synthetic credentials and mocked HTTP.

## Provider changes

1. Check the endpoint and units against the provider documentation or a pinned reference implementation.
2. Test the parser with synthetic data. Never use real tokens, account responses, local paths, or provider settings as fixtures.
3. Add a regression test that checks credential access through the extension entry point.

Keep usage percentages, monetary balances, credits, and request counts distinct.
Do not infer a quota denominator or reset from session token usage. Do not add
credential fallbacks without an explicit change to the authentication contract.

## Code of conduct

Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).

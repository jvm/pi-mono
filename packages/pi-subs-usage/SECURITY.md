# Security Policy

Security fixes apply to the latest release of `pi-subs-usage`.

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

## Trust boundary

Pi extensions execute with the local user's permissions. Install only extensions
you trust. For eligible non-command configurations this package uses Pi's public
`getApiKeyAndHeaders(model)` resolver and, for the temporary native OpenAI fallback,
`getProviderAuth("openai-codex")`. Pi remains responsible for credential selection,
trusted configuration, and OAuth refresh. The package does not directly read
project configuration, execute processes, or implement its own credential refresh.

Resolving credentials through Pi can execute configured commands synchronously. An isolated
read-only compatibility adapter checks its already-loaded provider/model configuration,
registered extension configuration, and raw credential metadata before quota auth.
Pi's private `ModelRegistry.runtime`, `ModelRuntime.config`/`credentials`, and
`AuthStorage.readLatestData` are needed because public auth resolution hides these
inputs or executes them. No host methods or configuration are patched. Unsupported
Pi major versions, prereleases, and incompatible private shapes fail closed with a fixed status.
Stable Pi 1.x releases are accepted without a minor-version allowlist. Runtime shape
checks cannot detect changed auth behavior that preserves the same private shape;
accepting future minor releases trades individual release verification for compatibility.
This contract is covered by real-host regression and render/smoke tests.

Configured `!command` provider keys, provider/model headers, and stored API keys
are skipped with `[command auth unsupported]`, even on manual refresh. Provider
key commands are conservatively rejected even if another credential could override
them. The check inspects all matching chat model definitions and overrides
separately because header precedence varies across Pi releases. A model-specific
command does not disable safe models of that provider.
No command result is warmed, cached, or borrowed from another model. Checks use
the live runtime/store rather than independently discovering credential files.
Third-party stores must honor Pi's raw credential-read contract; arbitrary blocking
code in third-party auth/store implementations is not sandboxed or prevented.
Pi's own startup checks and inference can still execute credential commands.

Monitoring discovers supported models through Pi's public available-model snapshot.
It resolves eligible credentials and queries their accounts at startup and periodically,
even when another provider, an unsupported provider, or no model is selected.
Consequently Pi may refresh inactive OAuth logins, but command-backed auth is skipped.
No credential stores or project files are scanned to discover providers.

For `mistral`, only models on `https://api.mistral.ai` are eligible. The resolved
key goes to `GET /v1/billing/budget` on that origin. The footer displays
organization-level API and Vibe usage, not monetary balances or plan details.

For `radius`, only models on `https://radius.pi.dev` are eligible. The resolved
bearer goes to `GET /v1/context`, then
`GET /v1/organizations/{organizationId}/billing/membership`, on that origin.
The identity response is used only to name the organization, after its ID is
checked for path characters, and to select the caller's own seat; other members'
seats in the membership response never supply the reading. The footer shows that
seat's monthly allowance share, not a credit balance, budget, or payment state.
The configured Radius gateway origin and any issuer recorded on the active
Pi OAuth grant are checked before resolving quota auth. The extension skips
the membership request if the caller or organization cannot be identified.

Each monitored model's origin and any resolved-auth origin must match the provider's
fixed HTTPS allowlist. Explicit auth removals and conflicting authentication
headers fail closed. Requests forward only the required API key, bearer/GitHub token,
validated Codex account ID, and fixed protocol headers. They never forward arbitrary
Pi headers. Account IDs decoded from legacy JWTs are routing metadata, not locally
verified identity claims; authentication is enforced by the provider.

Copilot's usage API needs the original GitHub token, not its inference token.
Only the stored Pi grant whose access token exactly matches effective inference
authorization can provide it. Enterprise Server credentials are not forwarded to
github.com.

When monitoring configured `openai` models, the package uses an available
Pi `openai-codex` OAuth login for quota reads. Its provider and resolved-auth
origins must also match the Codex allowlist. Only Pi-resolved OAuth is eligible;
raw stored tokens are never used to bypass a failed refresh. The compact display
omits subscription names and fallback labels. These figures may belong to a
different account and do not establish the native app's allowance; see README's
native OpenAI section. This is the only cross-provider fallback.
The selected inference provider and its credentials remain unchanged. Native
OpenAI tokens are never sent to legacy ChatGPT endpoints. No CLI credentials,
browser cookies, or separate usage login are discovered.

All quota traffic uses fixed read-only GET routes documented in README. Redirects
are rejected; each polling cycle is bounded to ten seconds and HTTP bodies
to 512 KiB. A timed-out Pi resolver may finish its own refresh, but its late result
cannot trigger a quota request. No inference probes, billing mutations, allowance
changes, reset redemption, or automatic retries are performed.

Codex reset counts come from the usage response. When a panel is open and the
count is present, the optional breakdown uses the same validated Codex headers
on the fixed `/backend-api/wham/rate-limit-reset-credits` route. GLM personal
reset-card reads use the same regional host as usage and the resolved plan key
without the Bearer prefix on `/api/biz/customer-package-reset/list?targetType=PERSONAL`.
These reads also cover inactive subscriptions. Only counts and normalized expiry
times are kept, never card IDs, grant descriptions or profile information.

Provider/model changes only display cached readings; they do not query, resolve
quota auth, or cancel background work. Reload, shutdown, monitoring off, and offline
checks cancel pending work. Stale generations cannot publish results. Each eligible model's
effective auth is resolved before request deduplication: provider identity alone
cannot safely identify an account when model-specific auth overrides exist.
Only identical requests share a quota response, including the Codex/native fallback.
At most one usage worker per supported provider runs in parallel. Optional
reset reads share the poll deadline and are deduplicated by effective request.

Request-identity digests prevent reusing an earlier account's meter once changed
auth is resolved. Account/configuration changes are observed on the next poll or
manual refresh, not immediately on a model switch. Removed models are evicted then.
Unchanged accounts keep the last reading while the next read is in flight;
failed reads clear their numerical data without clearing other providers' caches.
Window labels and error messages are locally controlled; raw server strings,
account identifiers, auth errors, credentials, prompts, and conversations are never
displayed or logged.

Only normalized model-specific snapshots and identity digests survive a poll.
Raw responses and request credentials are not cached between polls. These values
stay in process memory and are not appended to Pi sessions or persisted. Each Pi
process has its own cache and polling loop. Monitoring operates only in TUI mode and
respects `PI_OFFLINE`. A native OpenAI usage-settings link is documentation only;
the package neither opens a browser nor assumes that its login matches Pi.

## Install telemetry

`@mocito/install-telemetry` reports one successful install/update per package
version to the project's telemetry service, using a five-second timeout.
The report contains package name/version and platform/runtime/architecture from
the User-Agent, not provider credentials, usage, prompts, paths, or settings.
It respects CI, `PI_OFFLINE`, `PI_TELEMETRY`, and global Pi
`enableInstallTelemetry: false`.

The extension directly persists only telemetry's package-version marker in Pi's
agent directory. Pi may update its own credential store during OAuth refresh.
See [CONTRIBUTING.md](./CONTRIBUTING.md) for validation instructions.

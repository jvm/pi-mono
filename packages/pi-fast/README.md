# pi-fast

Request faster processing without changing the model in Pi. Fast mode is off by default. It can cost more or use more of your subscription quota. The provider can still use the default tier.

## Install

```bash
pi install npm:pi-fast
```

1. Select a [supported OpenAI model](#supported-models) in Pi.
2. Run `/fast on` to request Fast mode.
3. To return to normal processing, run `/fast off`.

[Security](./SECURITY.md) · [Changelog](./CHANGELOG.md)

## Features

![pi-fast](./banner.png)

- **On-demand toggle** — use `/fast`, `/fast on`, `/fast off`, or `Ctrl+Shift+R`.
- **API and subscription support** — use `openai` with either authentication method, or keep a legacy `openai-codex` login.
- **Model selection** — Fast mode applies only to allowlisted models. The `openai` provider requires `openai-responses`; legacy `openai-codex` does not check the API identifier.
- **Compact state** — the Pi footer uses Nerd Font lightning icons for on, off, and unavailable.
- **Configurable default** — opt in once to start Fast mode on for every supported model.
- **Session-local overrides** — command and shortcut changes reset to the configured default for each session.

### Footer icons

Start Pi with `PI_MONO_FOOTER=text pi` for `Fast: on`, `Fast: off` or
`Fast: unavailable`. The default icons need **Nerd Font 3 or later**.
Pi does not detect missing glyphs.

| Icon | Shape | State | Nerd Font glyph |
| --- | --- | --- | --- |
| 󰉁 | Filled lightning bolt | Fast on | `nf-md-flash` (`U+F0241`) |
| 󰛕 | Outline lightning bolt | Fast off | `nf-md-flash_outline` (`U+F06D5`) |
| 󰉃 | Crossed-out lightning bolt | Fast unavailable for the current model | `nf-md-flash_off` (`U+F0243`) |

Icons use the terminal's current default text color, not stored ANSI colors.
Their shapes distinguish states without relying on color. Theme changes cannot
leave an old warning/muted palette behind. Toggle notifications and billing
warnings remain in text.

## Supported models

Fast requests are enabled for these models on `openai` (`openai-responses`)
and legacy `openai-codex`:

- `gpt-6.3-astra`
- `gpt-6.2-sol`
- `gpt-6.2-astra`
- `gpt-6.1-sol`
- `gpt-6.1-terra`
- `gpt-6-astra`
- `gpt-6-sol`
- `gpt-6-luna`
- `gpt-5.4`
- `gpt-5.5`
- `gpt-5.6-luna`
- `gpt-5.6-sol`
- `gpt-5.6-terra`

This is the extension's allowlist, not a guarantee of provider availability.
Account, region, and plan restrictions apply. Other models and requests marked
for experimental persistent reasoning are left unchanged.
When `pi-goal` advertises OpenAI or Codex persistence for the current turn, Fast skips that request regardless of extension order. The toggle remains enabled for subsequent ordinary requests. No companion extension is required.

With `pi-openai-transport`, an automatic steering response inherits the
original request's tier. If you toggle Fast during a response, subsequent
steering waits for Pi to make a fresh request with the new setting.

For subscription access, run `/login openai` and select **Sign in with ChatGPT**.
Both OpenAI API-key and ChatGPT OAuth
requests use `openai-responses` at `https://api.openai.com/v1/responses`
by default. The extension checks only Pi's OAuth status to select the request
tier; it does not read credentials.
Existing `openai-codex` logins remain supported.
Pi labels that provider **OpenAI Codex**; its default endpoint
remains `https://chatgpt.com/backend-api/codex/responses`.

### Request tier by authentication

| Provider / API | Login / models | Fallback and billing |
| --- | --- | --- |
| `openai` / `openai-responses` | API key; allowlisted models above | `fast`; API charges, no subscription fallback |
| `openai` / `openai-responses` | `/login openai`, Sign in with ChatGPT; same allowlist | `priority`; plan usage, no API-key fallback |
| Legacy `openai-codex` / any API identifier | Existing Codex OAuth; same allowlist | `priority`; subscription usage |
| Other providers, `openai` with another API, or non-allowlisted models | Any | Payload unchanged; footer shows the crossed-out bolt |

Live checks with ChatGPT OAuth rejected `fast` with HTTP 400
(`Unsupported service_tier: fast`), while `priority` completed successfully.
The account catalog advertised Fast as `priority`, so subscription requests
use that spelling directly. The extension checks authentication on each request,
including ordinary requests with server-side compaction, so a change in authentication changes
the requested tier without another toggle. It does not send a rejected request
first or retry it with a different tier.

Those live OAuth checks used GPT-6.1 Sol and GPT-6 Astra on Pi 1.0.0.
Both `priority` requests returned `service_tier: "default"`, so they confirmed
request acceptance, not delivery of Fast processing or a specific usage multiplier.
GPT-6.1 Sol was not listed in that account's model catalog despite successful
inference. No API key was available for live API-key checks; automated tests
cover its Pi transport, and the API `fast` parameter follows the official docs.

Virtual-model selections are not eligible for this extension's Fast tier, even
if they route to an allowlisted OpenAI model. The virtual selection alone does
not identify the authenticated request. The extension leaves the tier unchanged rather than guessing
from the payload or the previous response. Select a supported physical model
to use this feature.

### Charges and effective processing

Fast mode can increase API charges or subscription usage. API-key requests use
API pricing; ChatGPT OAuth requests use the authorized ChatGPT plan.
Public API dollar prices and Pi's token-cost estimates are not your ChatGPT credit bill. Consult
[API Fast documentation](https://developers.openai.com/api/docs/guides/fast-mode) and
[Codex speed documentation](https://developers.openai.com/codex/speed)
for rates and availability. Do not assume ChatGPT plan sharing and legacy Codex
use the same Fast usage multiplier.

The filled bolt means the extension requests Fast processing. It does not certify the
tier delivered by the server. OpenAI may return `default` even when `fast` or
`priority` was requested. No latency or billing multiplier guarantee is made.

### Using Fast mode with compaction

With `pi-codex-compaction` installed, the same Fast toggle applies to ordinary
public OpenAI requests that enable server-side compaction. No separate
direct-compaction event-bus adapter is needed or provided.

## Usage

Start a supported OpenAI model, then use either:

```text
/fast
```

or press `Ctrl+Shift+R`.

`/fast` toggles the current state. `/fast on`, `/fast off`, and `/fast toggle` select it explicitly. When active, supported requests include `service_tier: "fast"` for API keys or `service_tier: "priority"` for subscriptions.

## Configuration

Fast mode remains off by default. To start every session with Fast mode enabled for all supported models, add this setting to Pi's global `settings.json` (normally `~/.pi/agent/settings.json`, or the configured agent directory):

```json
{
  "pi-fast": {
    "enabledByDefault": true
  }
}
```

Enable this setting only if you accept higher API charges or subscription usage. It does not affect unsupported providers or models.

Run `/fast off` to disable Fast mode for this session. Pi restores the configured default when you start, switch, or reload a session.

Install/update telemetry can be disabled with `PI_OFFLINE=1` or `PI_TELEMETRY=0`.

## Development

```bash
npm ci
npm run -w packages/pi-fast check
npm test -w packages/pi-fast
npm run -w packages/pi-fast pack:dry-run
```

To test a Pi installation with native OpenAI OAuth support without using
real credentials, pass its installed package directory:

```bash
npm run -w packages/pi-fast smoke:native-openai -- /path/to/node_modules/@earendil-works/pi-coding-agent
```

This command uses only synthetic in-memory credentials and mocked HTTP. It
checks subscription/API-key tier selection, toggles, and authentication switches
without changing the monorepo's pinned dependencies or making live requests.
It is separate from `test` for the explicit native-auth smoke test.

Live smoke test: sign in with ChatGPT on `openai`, select a supported model,
enable `/fast on`, and send a short prompt. Check the filled bolt. Repeat
with a legacy `openai-codex` login if available.
Switch to an OpenAI API-key session or a different provider and check
the filled bolt for supported OpenAI Responses models and the crossed-out bolt for
unsupported provider/API/model pairs. Run `/fast off` and check the outline bolt.
With a Nerd Font Mono selected in the terminal, check all three icons at narrow
and wide terminal widths and after switching between light and dark Pi themes.
The icons should remain aligned, distinct, and free of stale colors.
When inspecting responses, distinguish the requested tier from the returned
`service_tier`; a successful request alone does not prove Fast processing.
Check the outgoing request for `fast` with API keys and `priority` with OAuth
or legacy Codex. Change authentication with Fast still enabled and check that
the next request uses the new authentication's tier.
Automated tests use mocked HTTP responses and do not certify live account
access or billing.

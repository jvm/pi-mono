# pi-codex-sound

Create sound effects, ambience, or instrumental music from a prompt in Pi. The tools use your ChatGPT plan's Sound limits. You do not need the Codex CLI or an API key. The tools do not switch to API billing.

## Install

Use Node.js 22.19.0 or later and a paid ChatGPT plan with Sound enabled.

```bash
pi install npm:pi-codex-sound
```

1. In Pi, run `/login openai-codex` and sign in to ChatGPT.
2. To check access without generating audio, ask: “Use `codex_sound_list` to list my latest sound.” This can put a prompt preview in your Pi session and send it to your chat provider. Skip this step if your history is private.
3. When you want to use your plan quota, ask: “Generate a two-second sound of a wooden door clicking shut.”

This package uses the private service behind Sound in ChatGPT and Codex. OpenAI does not offer it as a public API, and it can change or stop working without notice. Check that your use follows OpenAI's terms.

[Usage](#usage) · [Tools](#tools) · [Limitations](#limitations) · [Troubleshooting](#troubleshooting) · [Security](./SECURITY.md) · [Changelog](./CHANGELOG.md)

## Features

![pi-codex-sound](./banner.png)

- **Generate audio in conversation** — describe an effect, a place, or a piece of music and get a stereo WAV file.
- **Place sounds in time** — add timed sections, such as thunder 12 seconds into a rain clip.
- **Guide the music** — set genres, instruments, and a seed for similar takes.
- **Recover without generating again** — save an earlier clip by task ID or find it in your Sound history.
- **Use your Pi login** — Pi stores and refreshes the `openai-codex` credentials.

## Usage

Try these requests:

- “Generate 30 seconds of steady rain on a metal roof, with thunder at 12 seconds.”
- “Generate a 15-second instrumental jazz cue with brushed drums and upright bass.”
- “List my recent sounds and save the door clip.”

### Saved files

Pi saves clips in `generated-sounds/<session>/` in its agent directory, usually `~/.pi/agent`. Pi can copy a WAV into your project and leaves the original in place. An existing file with different contents is never replaced.

Sound usually also returns a `.dat` or `.latents` file with the continuation state. Keep that file private. This package does not use it yet. If Pi cannot save it, you still get the WAV and a warning.

### Recover a clip

If a request times out or you cancel it, the clip can still finish and count toward usage. Do not request a replacement until you check the original.

- If you have the task ID, ask Pi to use `codex_sound_result` with that ID.
- Otherwise, use `codex_sound_list` to find the task ID in the same ChatGPT account and workspace.
- If the task is pending, wait before checking again. Stop checking after 16 minutes.

## Tools

| Tool | Purpose | Generates audio |
| --- | --- | --- |
| `codex_sound_generate` | Create one clip. | Yes |
| `codex_sound_result` | Check a task and save its files. | No |
| `codex_sound_list` | List clips in your Sound history. | No |

### `codex_sound_generate`

| Parameter | Type | Description |
| --- | --- | --- |
| `description` | string | What to hear, up to 4,000 characters. Required. |
| `seconds` | number | Duration from 0.1 to 180 seconds, rounded to the nearest tenth. Required. |
| `sections` | object[] | Up to 64 cues with `description`, `start`, and `end` in seconds. Each cue must start before it ends and fit within the rounded duration. Cues can overlap. |
| `genres` | string[] | Up to five genres. |
| `instruments` | string[] | Up to five instruments. |
| `seed` | integer | From 0 to 9,007,199,254,740,991. Reuse a seed for similar takes. |
| `retryTaskId` | string | Resume a task that Sound reports as unconfirmed. Use it once, within ten minutes, with the original arguments. |

### `codex_sound_result`

| Parameter | Type | Description |
| --- | --- | --- |
| `taskId` | string | Task ID from an earlier result or `codex_sound_list`. Required. |

### `codex_sound_list`

| Parameter | Type | Description |
| --- | --- | --- |
| `limit` | integer | Clips per page, from 1 to 20. The default is 5. |
| `cursor` | string | Cursor from the previous page. |

## How it works

1. Resolves the `openai-codex` OAuth login through Pi.
2. Sends one request to the Sound tools that ChatGPT hosts. It never submits a generation again after a lost connection.
3. Checks the returned file names, sizes, and download host.
4. Downloads the files to private temporary files, then saves them without replacing existing files.
5. Returns the local paths and task ID, never signed download links.

## Limitations

- Speech, saved voices, clip extension, singing, and audio input are not supported.
- Each generation counts toward your ChatGPT plan's usage limits. OpenAI does not publish the numbers.
- OpenAI screens requests and results, and adds a SynthID watermark.

See OpenAI's [Sound help](https://help.openai.com/en/articles/20001764-generating-sound-in-chatgpt-and-codex) and [system card](https://deploymentsafety.openai.com/sound).

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| "Sound needs a ChatGPT login" | No `openai-codex` OAuth login. API keys do not work. | Run `/login openai-codex`. |
| "ChatGPT denied access to Sound" | Your plan or workspace does not include Sound. | Check your plan, or ask your workspace administrator. |
| "usage or rate limit reached" | You reached a Sound limit. | Wait before you try again. |
| "Lost contact with Sound" | The connection ended before the result arrived. | Check `codex_sound_list` before you generate the clip again. |
| "No audio yet" | The task is not complete. | Use `codex_sound_result` with the task ID. |
| "A different file already exists" | The saved clip was changed. | Move the changed file, then use `codex_sound_result`. |

## Development

From the monorepo root:

```bash
npm ci
npm run -w packages/pi-codex-sound check
npm test -w packages/pi-codex-sound
npm run -w packages/pi-codex-sound pack:dry-run
```

Automated tests use mocked HTTP responses. See [Contributing](./CONTRIBUTING.md#local-testing) to check live access.

Install/update telemetry is disabled in CI and can be disabled with `PI_OFFLINE=1`, `PI_TELEMETRY=0`, or Pi's `enableInstallTelemetry: false` setting. See [SECURITY.md](./SECURITY.md).

## License

MIT. See [LICENSE](./LICENSE).

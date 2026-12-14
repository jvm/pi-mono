# pi-openai-media

Inspect a recording locally in Pi. To find when a menu disappears or two speakers talk at once, request video or audio analysis. Each analysis sends media to OpenAI and requires your approval.

## Install

```bash
pi install npm:pi-openai-media
```

1. Install FFmpeg and ffprobe. See [Requirements](#requirements).
2. Put a recording you trust in a trusted working directory.
3. Ask Pi: “Use `inspect_media` to check the duration of demo.mp4.”

This check does not upload the recording or require an API key.

[Security](./SECURITY.md) · [Changelog](./CHANGELOG.md)

## Requirements

![pi-openai-media](./banner.png)

Use Node.js 22.19.0 or later and FFmpeg with ffprobe in `/usr/bin`, `/opt/homebrew/bin` or `/usr/local/bin`. For GPT-6.3 Astra analysis, set `PI_OPENAI_MEDIA_API_KEY` in your environment. Never paste the key into chat.

Only use trusted recordings inside a trusted working directory. Analysis requires Pi's interactive TUI, explicit confirmation per call and **separately billed OpenAI API access**, even when chat uses a subscription. No automatic retries or credential fallback.

## Examples

- `inspect_media` reports local metadata, measured audio duration, decoded bytes and separate token estimates for context (10/second) and billing (20/second).
- “Use `analyze_audio` on call.wav. When do the speakers overlap?” Sends the first audio track as mono 24 kHz PCM WAV, not the original video. By default the WAV is inline. Request `hosted: true` to upload the WAV through Files instead, with deletion and expiry as for hosted video. There is no automatic upload fallback.
- “Use `analyze_video` on demo.mp4. When does the menu first disappear?” By default, the model requests metadata and samples from the local recording. Up to 32 frames, 120 seconds of audio, 12 reads and six Responses requests. Earlier samples can be billed again on replay.
- “Review the entire demo.mp4 using hosted video.” With `hosted: true`, the original MP4 goes to OpenAI Files. The tool requests one-hour expiry and attempts immediate deletion after analysis, including failure or cancellation.

## Limits

| Input | Limit |
| --- | --- |
| File formats | MP4, WebM, M4A, WAV, MP3, Ogg |
| Source file | 64 MiB |
| Audio-only recording | 20 minutes |
| Inline WAV | 50 MiB **including base64**, about 13½ minutes |
| Local sampling | 64 MiB of decoded audio across the request history, including previous reads |

If the audio exceeds the inline limit, shorten it or explicitly request hosted audio. Pi estimates duration from decoded samples, not file metadata.

Video is limited to 10 minutes, 4096 × 2160 pixels in total and 240 fps. Requires readable duration and frame rate. Client reads support up to 30 fps, with output dimensions up to 1280 pixels. Extraction seeks by timestamp; verify findings against the recording. Each call has a three-minute deadline including approval. Hosted video reads are managed by OpenAI, not subject to the local sampling budget.

Audio estimates count unique samples added to the review, not subsequent replay charges. `estimatedAudioTokens` estimates billable input, not context occupancy. Use `estimatedAudioContextTokens` for context. Rejected audio produces a local diagnostic, not another request. A new review starts with fresh history.

Responses use `store: false`. Tool details include reported token totals when available, not an invoice. This separate usage is not part of Pi's native chat ledger or a goal budget. See [SECURITY.md](SECURITY.md) before sharing sensitive media.

References: [audio](https://developers.openai.com/api/docs/guides/audio-understanding), [video](https://developers.openai.com/api/docs/guides/tools-video-understanding).

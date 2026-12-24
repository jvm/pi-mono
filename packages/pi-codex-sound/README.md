# pi-codex-sound

Generate sound effects, ambience and instrumental music in Pi with your ChatGPT subscription. Pi saves each clip as a stereo WAV file. You do not need the Codex CLI or an API key.

## Install

```bash
pi install npm:pi-codex-sound
```

1. In Pi, run `/login openai-codex` and sign in with a paid ChatGPT plan.
2. Ask Pi: “Generate a two-second sound of a wooden door clicking shut.”

[Security](./SECURITY.md) · [Changelog](./CHANGELOG.md)

> [!IMPORTANT]
> This package uses the private service behind Sound in ChatGPT and Codex. OpenAI does not offer it as a public API. It can change or stop working without notice. Check that your use follows OpenAI's terms.

## Tools

| Tool | Purpose | Generates audio |
| --- | --- | --- |
| `codex_sound_generate` | Create one clip, with optional timed cues, genres, instruments and seed. | Yes |
| `codex_sound_result` | Check a task and save its files. | No |
| `codex_sound_list` | List clips in your account's Sound history. | No |

Try these requests:

- “Generate 30 seconds of steady rain on a metal roof, with thunder at 12 seconds.”
- “Generate a 15-second instrumental jazz cue with brushed drums and upright bass.”
- “List my recent sounds and save the door clip.”

## Files

Clips go to `generated-sounds/<session>/` in Pi's agent directory, usually `~/.pi/agent`. Pi can copy a WAV into your project. Sound usually also returns a `.dat` or `.latents` file with the continuation state. Keep that file private. If Pi cannot save it, you still get the WAV and a warning. This package does not use it yet.

## Limits

- Each clip can last 0.1 to 180 seconds.
- Each generation counts toward your ChatGPT plan's usage limits. OpenAI does not publish the number.
- Speech, saved voices, clip extension, singing and audio input are not supported.
- OpenAI screens requests and results, and adds a SynthID watermark.
- If you cancel or lose the connection, the clip can still finish and count toward usage. Check `codex_sound_list` before you generate it again.

See OpenAI's [Sound help](https://help.openai.com/en/articles/20001764-generating-sound-in-chatgpt-and-codex) and [system card](https://deploymentsafety.openai.com/sound).

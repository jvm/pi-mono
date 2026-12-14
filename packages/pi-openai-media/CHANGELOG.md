# Changelog

## [Unreleased]

### Changed

- Improved the clarity and consistency of user and contributor documentation.

## [0.1.1] - 2026-12-14

- Add a package banner and distinguish local inspection from approval-gated, separately billed analysis.

## [0.1.0] - 2026-12-11

- Add local inspection and approval-gated audio, sampled video and hosted MP4 review with GPT-6.3 Astra.
- Extract frames from the validated first video stream and limit decoded audio to the requested sample window.
- Measure decoded samples, cache durations per session, distinguish context from billable tokens and report actionable audio errors without automatic retries.
- Support explicit hosted WAV analysis and up to 20 minutes of audio-only input.

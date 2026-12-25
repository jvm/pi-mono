# Changelog

All notable changes to this project will be documented in this file.

This project follows the spirit of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and uses semantic versioning for releases.

## [Unreleased]

## [0.1.0] - 2026-12-25

### Added

- Generate sound effects, ambience and instrumental music with a ChatGPT subscription through Pi's `openai-codex` login.
- Save WAV and continuation files, check earlier tasks and list Sound history without generating again.
- Keep a valid WAV when continuation data is malformed, limit downloads to one file of each kind and reject existing symlinks.
- Treat internal service errors as uncertain outcomes and keep raw pending messages out of tool results.

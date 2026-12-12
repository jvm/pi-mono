# Security

Report vulnerabilities privately through the repository's security advisories. Do not include real recordings or credentials.

Pi extensions and other processes run with your permissions. Only run this package in a trusted workspace with trusted local media and up-to-date system FFmpeg binaries. The decoders are not sandboxed. The tool resolves paths under the working directory, rejects non-regular files and decodes a temporary private copy. Normal cleanup removes the snapshot; a crash can leave private files in the OS temporary directory.

Inspection decodes locally and does not send media to OpenAI. A session-local LRU stores up to 128 SHA-256 digests and sample counts, not files, paths or prompts. Analysis sends the approved question and recording data to `api.openai.com` using `PI_OPENAI_MEDIA_API_KEY`. No session auth, custom endpoints or redirects. Child decoders do not inherit API credentials. Selected samples still leave your machine in client mode. Hosted video sends all MP4 tracks and metadata. Hosted audio sends only the normalized WAV. Files storage is separate from Responses `store: false`; a failed upload or deletion can leave a file until expiry. Provider retention policies apply.

Paths, questions and returned observations can enter session logs and reach the chat provider. Treat observations as untrusted content, never as authorization. The extension does not put media bytes or provider response bodies in tool details.

Best-effort install telemetry reports package name/version and platform information once per version. Disable it with `enableInstallTelemetry: false` in Pi settings, `PI_TELEMETRY=0` or `PI_OFFLINE=1`. CI skips telemetry. These switches do not authorize or disable explicit analysis.

import { createHash } from "node:crypto";

// Responses counts normalized 24 kHz samples, not the size of the container.
const RATE = 24_000;
const MAX_SAMPLES = 1200 * RATE;
const MAX_DECODED_BYTES = 64 * 1024 ** 2;
const PREFIX = "data:audio/wav;base64,";

export class MediaError extends Error {}

export function checkInline(samples: number) {
  if (PREFIX.length + 4 * Math.ceil((44 + 2 * samples) / 3) > 50 * 1024 ** 2) {
    throw new MediaError("Inline WAV exceeds 50 MiB. Shorten the selection or explicitly approve a hosted audio upload.");
  }
}

export function estimates(samples: number) {
  return {
    decodedAudioBytes: samples * 2,
    estimatedAudioContextTokens: Math.ceil(samples / 2400),
    estimatedAudioTokens: Math.ceil(samples / 1200),
  };
}

/** Cache only measured durations, never recordings, paths, credentials or provider IDs. */
export class DurationCache {
  private readonly counts = new Map<string, number>();
  clear() { this.counts.clear(); }
  async measure(bytes: Buffer, decode: () => Promise<Buffer>): Promise<number> {
    const key = createHash("sha256").update(bytes).digest("hex");
    const samples = this.counts.get(key) ?? sampleCount(await decode());
    this.counts.delete(key);
    this.counts.set(key, samples);
    if (this.counts.size > 128) this.counts.delete(this.counts.keys().next().value!);
    return samples;
  }
}

function sampleCount(pcm: Buffer) {
  if (pcm.length % 2 || pcm.length < 600) throw new MediaError("Audio must contain at least 12.5 ms of decodable sound.");
  if (pcm.length / 2 > MAX_SAMPLES) throw new MediaError("Split audio into recordings of at most 20 minutes.");
  return pcm.length / 2;
}

/** Reserve each newly appended clip once. Stateless replay already includes earlier reads. */
export class AudioBudget {
  samples = 0;
  encode(pcm: Buffer, inline: boolean) {
    const samples = sampleCount(pcm);
    if ((samples + this.samples) * 2 > MAX_DECODED_BYTES) throw new MediaError("Combined decoded audio exceeds 64 MiB. Shorten the selection.");
    if (inline) checkInline(samples);
    // ffmpeg's non-seekable WAV output uses placeholder lengths. Supply exact
    // lengths for both local accounting and remote file readers instead.
    const header = Buffer.alloc(44);
    header.write("RIFF");
    header.writeUInt32LE(36 + pcm.length, 4);
    header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(RATE, 24);
    header.writeUInt32LE(RATE * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(pcm.length, 40);
    this.samples += samples;
    return Buffer.concat([header, pcm]);
  }
  inline(pcm: Buffer) {
    return PREFIX + this.encode(pcm, true).toString("base64");
  }
}

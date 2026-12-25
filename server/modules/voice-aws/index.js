// voice-aws: Amazon Transcribe streaming as the voice-input backend (mic input only). Inert until MAM_TRANSCRIBE_REGION is set.
// awsTranscribe.js is the whole backend; lib/transcribe.js asks the `transcriber` hook after MAM_WHISPER_URL.
import { awsEnabled, awsTranscribe } from './awsTranscribe.js';

export function setup(ctx) {
  ctx.hooks.on('transcriber', () => (awsEnabled() ? { voice: (wav) => awsTranscribe(wav) } : undefined));
}

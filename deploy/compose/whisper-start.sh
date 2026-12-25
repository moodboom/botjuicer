#!/usr/bin/env bash
# whisper-start.sh: entrypoint of the compose `whisper` profile (runs inside the whisper.cpp image, cwd /app). Fetches the model into
# the whisper_models volume on first start, then serves POST /inference on :8080 with the model kept loaded.
set -e
M="${MAM_WHISPER_MODEL:-base}"
if [ ! -s "/models/ggml-$M.bin" ]; then ./models/download-ggml-model.sh "$M" /models; fi
exec ./build/bin/whisper-server -m "/models/ggml-$M.bin" --host 0.0.0.0 --port 8080 -t "${MAM_WHISPER_THREADS:-3}" --convert   # --convert: ffmpeg (in this image) turns any upload into WAV, so attached audio / video transcribes (lib/transcribe.js transcribeMedia)

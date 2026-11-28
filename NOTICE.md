# Upstream attribution

The voice integration adapts the official Cloudflare Agents voice example at commit 263a5b9e8cd8ff0bb55fe71a6ff8271984633443. It uses the official withVoice mixin, VoiceClient, WorkersAIFluxSTT, WorkersAITTS and Workers AI provider. Source and license are available in the upstream repository.

[Official example](https://github.com/cloudflare/agents/tree/263a5b9e8cd8ff0bb55fe71a6ff8271984633443/examples/voice-agent) · [Upstream license](https://github.com/cloudflare/agents/blob/263a5b9e8cd8ff0bb55fe71a6ff8271984633443/LICENSE)

The waveform and preview authentication are Loopp additions. The visual microphone-level envelope subscribes to the official SDK RMS signal; it opens no second microphone or AudioContext. This is an input-level envelope, not a raw PCM waveform. The SDK owns transmitted capture, STT, TTS, playback and cancellation.

Agents 0.34.0 (MIT) receives a narrow hash-pinned startup cancellation repair through `scripts/patch-voice-client.mjs` and `patches/agents-0.34.0-voice-startup.json`. It guards late permission/worklet results and stale PCM callbacks while retaining the official pipeline. The installer checks original/already-patched bytes and fails on version or byte drift. The patch and installer are included in the source fingerprint. Upstream license and copyright remain with Cloudflare contributors.

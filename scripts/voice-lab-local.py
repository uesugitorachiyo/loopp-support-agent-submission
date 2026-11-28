"""Loopback CPU speech service for the Loopp development voice test."""
import argparse
import io
import json
from pathlib import Path
import wave
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.request import Request, build_opener, ProxyHandler, HTTPRedirectHandler

import numpy as np
import sherpa_onnx
import onnxruntime as ort
from kokoro_onnx import Kokoro
from huggingface_hub import snapshot_download
from huggingface_hub.errors import LocalEntryNotFoundError


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


ASR = ("sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8", "84b478d541cdbf0c296a7ab5f1e20a6f8f998114")


def bundle(source, offline):
    name, revision = source
    return Path(snapshot_download("csukuangfj/" + name, revision=revision, local_files_only=offline,
                                  ignore_patterns=["test_wavs/*"]))


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--prepare", action="store_true")
    args.add_argument("--llama-port", type=int)
    args.add_argument("--key-file", type=Path)
    args.add_argument("--port", type=int, default=8798)
    args.add_argument("--kokoro-dir", type=Path)
    config = args.parse_args()
    if config.prepare:
        try:
            cached = bundle(ASR, offline=True)
            if not all((cached / name).is_file() for name in
                       ("encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt")):
                bundle(ASR, offline=False)
        except LocalEntryNotFoundError:
            bundle(ASR, offline=False)
        return
    if not config.llama_port or not config.kokoro_dir:
        args.error("--llama-port and --kokoro-dir are required when serving")
    key = config.key_file.read_text(encoding="utf-8-sig").splitlines()[0].strip() if config.key_file else None
    opener = build_opener(ProxyHandler({}), NoRedirect())
    base = f"http://127.0.0.1:{config.llama_port}/v1"
    headers = {"Authorization": f"Bearer {key}"} if key else {}
    with opener.open(Request(base + "/models", headers=headers), timeout=5) as response:
        model = json.load(response)["data"][0]["id"]

    asr = bundle(ASR, offline=True)
    recognizer = sherpa_onnx.OfflineRecognizer.from_transducer(
        encoder=str(asr / "encoder.int8.onnx"), decoder=str(asr / "decoder.int8.onnx"),
        joiner=str(asr / "joiner.int8.onnx"), tokens=str(asr / "tokens.txt"),
        model_type="nemo_transducer", num_threads=2, provider="cpu",
    )
    session_options = ort.SessionOptions()
    session_options.intra_op_num_threads = 2
    session_options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    session = ort.InferenceSession(str(config.kokoro_dir / "kokoro-v1.0.int8.onnx"),
                                   sess_options=session_options, providers=["CPUExecutionProvider"])
    speaker = Kokoro.from_session(session, str(config.kokoro_dir / "voices-v1.0.bin"))

    class Handler(BaseHTTPRequestHandler):
        def send_body(self, status, body, media="application/json"):
            if media == "application/json":
                body = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", media)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.headers.get("Host") != f"127.0.0.1:{config.port}" or self.headers.get("Origin"):
                return self.send_body(403, {"error": "Local requests only"})
            if self.path != "/health":
                return self.send_body(404, {"error": "Unknown operation"})
            return self.send_body(200, {"service": "loopp-local-speech", "stt": "parakeet", "tts": "kokoro"})

        def do_POST(self):
            if self.headers.get("Host") != f"127.0.0.1:{config.port}" or self.headers.get("Origin"):
                return self.send_body(403, {"error": "Local requests only"})
            try:
                size = int(self.headers.get("Content-Length", 0))
                if not 0 < size <= (640044 if self.path == "/stt" else 8192):
                    return self.send_body(413, {"error": "Voice test input exceeded its limit"})
                self.connection.settimeout(10)
                body = self.rfile.read(size)
                if self.path == "/stt":
                    with wave.open(io.BytesIO(body)) as wav:
                        if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) != (1, 2, 16000):
                            raise ValueError("Expected 16 kHz mono PCM")
                        samples = np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2").astype("float32") / 32768
                    stream = recognizer.create_stream()
                    stream.accept_waveform(16000, samples)
                    recognizer.decode_stream(stream)
                    return self.send_body(200, {"text": stream.result.text.strip()})
                if self.path not in ("/reply", "/tts"):
                    return self.send_body(404, {"error": "Unknown operation"})
                text = json.loads(body).get("text")
                if not isinstance(text, str) or not text.strip() or len(text) > 1000:
                    raise ValueError("Expected short text")
                if self.path == "/reply":
                    payload = {"model": model, "max_tokens": 96, "temperature": 0,
                               "chat_template_kwargs": {"enable_thinking": False},
                               "messages": [
                                   {"role": "system", "content": "This is an English voice test. Reply plainly in one short sentence."},
                                   {"role": "user", "content": text}]}
                    request = Request(base + "/chat/completions", data=json.dumps(payload).encode(),
                                      headers={**headers, "Content-Type": "application/json"})
                    with opener.open(request, timeout=45) as response:
                        reply = json.load(response)["choices"][0]["message"]["content"].strip()
                    return self.send_body(200, {"text": reply})
                samples, rate = speaker.create(text, voice="af_heart", lang="en-us")
                if not len(samples):
                    return self.send_body(502, {"error": "Kokoro returned empty audio"})
                buffer = io.BytesIO()
                with wave.open(buffer, "wb") as wav:
                    wav.setparams((1, 2, rate, 0, "NONE", "not compressed"))
                    wav.writeframes((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())
                return self.send_body(200, buffer.getvalue(), "audio/wav")
            except (ValueError, EOFError, wave.Error):
                self.send_body(400, {"error": "Invalid audio or text"})
            except ConnectionError:
                # The widget may cancel an in-flight turn when the call ends.
                return
            except Exception as error:
                print(f"Voice test operation failed: {type(error).__name__}", flush=True)
                self.send_body(502, {"error": "Local inference failed"})

    with HTTPServer(("127.0.0.1", config.port), Handler) as server:
        print(f"Local voice service ready on 127.0.0.1:{config.port}", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()

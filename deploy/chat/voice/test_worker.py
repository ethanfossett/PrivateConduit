import asyncio
import base64
import importlib
import io
import os
import struct
import sys
import types
import unittest
import wave
from unittest.mock import AsyncMock, MagicMock, patch


# --- Pure-Python stdlib shims for heavyweight optional voice runtime deps ---

class _FakeArray:
    def __init__(self, data, dtype="float32"):
        self._data = data
        self.dtype = dtype

    def __len__(self):
        return len(self._data)

    def __getitem__(self, item):
        return _FakeArray(self._data[item], self.dtype)

    def astype(self, dtype):
        if dtype == "<i2":
            return _FakeArray([int(v) for v in self._data], "<i2")
        return _FakeArray([float(v) for v in self._data], "float32")

    def __truediv__(self, scalar):
        return _FakeArray([v / scalar for v in self._data], self.dtype)

    def __mul__(self, scalar):
        return _FakeArray([v * scalar for v in self._data], self.dtype)

    def __pow__(self, exp):
        if self._data and isinstance(self._data[0], list):
            return _FakeArray([[x ** exp for x in row] for row in self._data], self.dtype)
        return _FakeArray([v ** exp for v in self._data], self.dtype)

    def __gt__(self, threshold):
        return _FakeArray([v > threshold for v in self._data], "bool")

    def reshape(self, rows, cols):
        total = len(self._data)
        if rows == -1:
            rows = total // cols if cols else 0
        if rows == 0:
            return _FakeArray([], self.dtype)
        return _FakeArray(
            [self._data[i * cols:(i + 1) * cols] for i in range(rows)],
            self.dtype,
        )

    def clip(self, low, high):
        return _FakeArray([max(low, min(high, v)) for v in self._data], self.dtype)

    def tobytes(self):
        if self.dtype == "<i2":
            return struct.pack(f"<{len(self._data)}h", *self._data)
        return b""


def _install_stubs():
    def ensure_pkg(name):
        mod = types.ModuleType(name)
        mod.__path__ = []
        sys.modules[name] = mod
        return mod

    # aioice
    aioice = ensure_pkg("aioice")
    aioice_ice = types.ModuleType("aioice.ice")
    aioice_ice.get_host_addresses = lambda *a, **kw: ["127.0.0.1"]
    aioice.ice = aioice_ice
    sys.modules["aioice.ice"] = aioice_ice

    # httpx
    httpx = types.ModuleType("httpx")

    class HTTPError(Exception):
        pass

    class AsyncClient:
        last_kwargs = None

        def __init__(self, **kwargs):
            AsyncClient.last_kwargs = kwargs
            self.post = AsyncMock()
            self.aclose = AsyncMock()

    httpx.HTTPError = HTTPError
    httpx.AsyncClient = AsyncClient
    sys.modules["httpx"] = httpx

    # numpy pure-Python shim
    np = types.ModuleType("numpy")
    np.float32 = "float32"

    def frombuffer(buf, dtype="<i2"):
        count = len(buf) // 2
        values = list(struct.unpack(f"<{count}h", buf[:count * 2]))
        return _FakeArray(values, dtype)

    def mean(arr, axis=None):
        if axis == 1:
            return _FakeArray(
                [(sum(row) / len(row)) if row else 0.0 for row in arr._data],
                "float32",
            )
        return sum(arr._data) / len(arr._data) if arr._data else 0.0

    def np_sum(arr):
        return sum(1 if v else 0 for v in arr._data) if arr.dtype == "bool" else sum(arr._data)

    np.frombuffer = frombuffer
    np.mean = mean
    np.sum = np_sum
    sys.modules["numpy"] = np

    # uvicorn & loguru
    uvicorn = types.ModuleType("uvicorn")
    uvicorn.run = MagicMock()
    sys.modules["uvicorn"] = uvicorn

    loguru = types.ModuleType("loguru")
    loguru.logger = MagicMock()
    sys.modules["loguru"] = loguru

    # fastapi
    fastapi = types.ModuleType("fastapi")

    class HTTPException(Exception):
        def __init__(self, status_code, detail=None):
            super().__init__(detail or f"HTTP {status_code}")
            self.status_code = status_code
            self.detail = detail

    class FastAPI:
        def get(self, *args, **kwargs):
            return lambda fn: fn

        def post(self, *args, **kwargs):
            return lambda fn: fn

    fastapi.FastAPI = FastAPI
    fastapi.HTTPException = HTTPException
    sys.modules["fastapi"] = fastapi

    # pipecat hierarchy
    ensure_pkg("pipecat")
    ensure_pkg("pipecat.audio")
    ensure_pkg("pipecat.audio.turn")
    ensure_pkg("pipecat.audio.turn.smart_turn")
    ensure_pkg("pipecat.audio.vad")
    ensure_pkg("pipecat.frames")
    ensure_pkg("pipecat.pipeline")
    ensure_pkg("pipecat.processors")
    ensure_pkg("pipecat.processors.audio")
    ensure_pkg("pipecat.transports")
    ensure_pkg("pipecat.transports.smallwebrtc")

    bta = types.ModuleType("pipecat.audio.turn.base_turn_analyzer")

    class EndOfTurnState:
        COMPLETE = "complete"
        INCOMPLETE = "incomplete"

    bta.EndOfTurnState = EndOfTurnState
    sys.modules["pipecat.audio.turn.base_turn_analyzer"] = bta

    smart_mod = types.ModuleType("pipecat.audio.turn.smart_turn.local_smart_turn_v3")

    class LocalSmartTurnAnalyzerV3:
        def __init__(self):
            self.rate = None
            self.cleared = 0
            self.appended = []
            self.next_state = EndOfTurnState.COMPLETE

        def set_sample_rate(self, rate):
            self.rate = rate

        def clear(self):
            self.cleared += 1

        def append_audio(self, data, flag):
            self.appended.append((data, flag))

        async def analyze_end_of_turn(self):
            return self.next_state, {}

    smart_mod.LocalSmartTurnAnalyzerV3 = LocalSmartTurnAnalyzerV3
    sys.modules["pipecat.audio.turn.smart_turn.local_smart_turn_v3"] = smart_mod

    silero = types.ModuleType("pipecat.audio.vad.silero")
    silero.SileroVADAnalyzer = MagicMock()
    sys.modules["pipecat.audio.vad.silero"] = silero

    vad_analyzer = types.ModuleType("pipecat.audio.vad.vad_analyzer")
    vad_analyzer.VADParams = MagicMock()
    sys.modules["pipecat.audio.vad.vad_analyzer"] = vad_analyzer

    frames = types.ModuleType("pipecat.frames.frames")

    class InputAudioRawFrame:
        def __init__(self, audio):
            self.audio = audio

    class VADUserStartedSpeakingFrame:
        pass

    class VADUserStoppedSpeakingFrame:
        pass

    frames.InputAudioRawFrame = InputAudioRawFrame
    frames.VADUserStartedSpeakingFrame = VADUserStartedSpeakingFrame
    frames.VADUserStoppedSpeakingFrame = VADUserStoppedSpeakingFrame
    sys.modules["pipecat.frames.frames"] = frames

    pipeline_mod = types.ModuleType("pipecat.pipeline.pipeline")
    pipeline_mod.Pipeline = lambda stages: stages
    sys.modules["pipecat.pipeline.pipeline"] = pipeline_mod

    runner_mod = types.ModuleType("pipecat.pipeline.runner")

    class PipelineRunner:
        def __init__(self, handle_sigint=False):
            self.handle_sigint = handle_sigint

        async def run(self, task):
            await task.done.wait()

    runner_mod.PipelineRunner = PipelineRunner
    sys.modules["pipecat.pipeline.runner"] = runner_mod

    task_mod = types.ModuleType("pipecat.pipeline.task")

    class PipelineParams:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

    class PipelineTask:
        def __init__(self, pipeline, params=None, enable_rtvi=False):
            self.pipeline = pipeline
            self.params = params
            self.enable_rtvi = enable_rtvi
            self.done = asyncio.Event()
            self.cancelled = False

        async def cancel(self):
            self.cancelled = True
            self.done.set()

    task_mod.PipelineParams = PipelineParams
    task_mod.PipelineTask = PipelineTask
    sys.modules["pipecat.pipeline.task"] = task_mod

    vad_proc = types.ModuleType("pipecat.processors.audio.vad_processor")
    vad_proc.VADProcessor = MagicMock()
    sys.modules["pipecat.processors.audio.vad_processor"] = vad_proc

    fp_mod = types.ModuleType("pipecat.processors.frame_processor")

    class FrameProcessor:
        def __init__(self):
            self.pushed = []

        async def process_frame(self, frame, direction):
            pass

        async def push_frame(self, frame, direction):
            self.pushed.append((frame, direction))

    fp_mod.FrameProcessor = FrameProcessor
    sys.modules["pipecat.processors.frame_processor"] = fp_mod

    bt_mod = types.ModuleType("pipecat.transports.base_transport")
    bt_mod.TransportParams = MagicMock()
    sys.modules["pipecat.transports.base_transport"] = bt_mod

    conn_mod = types.ModuleType("pipecat.transports.smallwebrtc.connection")

    class SmallWebRTCConnection:
        def __init__(self, ice_servers=None):
            self.ice_servers = ice_servers
            self.messages = []
            self.init_calls = []
            self.disconnected = False
            self.answer = {"type": "answer", "sdp": "v=0\r\n"}

        async def initialize(self, sdp, offer_type):
            self.init_calls.append((sdp, offer_type))

        def get_answer(self):
            return self.answer

        def send_app_message(self, msg):
            self.messages.append(msg)

        async def disconnect(self):
            self.disconnected = True

    conn_mod.SmallWebRTCConnection = SmallWebRTCConnection
    sys.modules["pipecat.transports.smallwebrtc.connection"] = conn_mod

    tr_mod = types.ModuleType("pipecat.transports.smallwebrtc.transport")

    class SmallWebRTCTransport:
        last_instance = None

        def __init__(self, connection, params):
            self.connection = connection
            self.params = params
            self.handlers = {}
            SmallWebRTCTransport.last_instance = self

        def input(self):
            return "transport-input"

        def event_handler(self, name):
            def decorator(fn):
                self.handlers[name] = fn
                return fn

            return decorator

    tr_mod.SmallWebRTCTransport = SmallWebRTCTransport
    sys.modules["pipecat.transports.smallwebrtc.transport"] = tr_mod

    pocket = types.ModuleType("pocket_tts")
    pocket.TTSModel = MagicMock()
    sys.modules["pocket_tts"] = pocket


_install_stubs()
import worker  # noqa: E402


class FakeTensorChunk:
    def __init__(self, values):
        self._values = values

    def detach(self):
        return self

    def cpu(self):
        return self

    def numpy(self):
        return _FakeArray(self._values, "float32")


def make_pcm(amplitude, samples):
    return struct.pack(f"<{samples}h", *([amplitude] * samples))


class VoiceWorkerPureTests(unittest.TestCase):
    def tearDown(self):
        worker.current = None
        worker.model = None
        worker.voice = None
        worker.offer_lock = asyncio.Lock()

    def test_stt_port_env_validation(self):
        for valid in ("1024", "9001", "65535"):
            with patch.dict(os.environ, {"CONDUIT_CHAT_STT_PORT": valid}):
                reloaded = importlib.reload(worker)
                self.assertEqual(reloaded.WHISPER, f"http://127.0.0.1:{valid}/inference")

        for invalid in ("0", "1023", "65536", "abc"):
            with patch.dict(os.environ, {"CONDUIT_CHAT_STT_PORT": invalid}):
                with self.assertRaises((RuntimeError, ValueError), msg=invalid):
                    importlib.reload(worker)

        # Restore default cleanly
        with patch.dict(os.environ, {"CONDUIT_CHAT_STT_PORT": "8178"}):
            importlib.reload(worker)

    def test_safe_offer_filters_non_tailnet_non_loopback_and_non_udp_host_candidates(self):
        sdp = "\n".join([
            "v=0",
            "o=- 0 0 IN IP4 127.0.0.1",
            "a=candidate:1 1 UDP 2122260223 100.64.0.1 50000 typ host",
            "a=candidate:2 1 udp 2122260223 100.127.255.254 50001 typ host",
            "a=candidate:3 1 UDP 2122260223 fd7a:115c:a1e0::1 50002 typ host",
            "a=candidate:4 1 udp 2122260223 127.0.0.1 50003 typ host",
            "a=candidate:5 1 udp 2122260223 ::1 50004 typ host",
            # Must be stripped:
            "a=candidate:6 1 udp 2122260223 192.168.1.5 50005 typ host",
            "a=candidate:7 1 udp 2122260223 8.8.8.8 50006 typ host",
            "a=candidate:8 1 udp 2122260223 100.63.255.255 50007 typ host",
            "a=candidate:9 1 udp 2122260223 100.128.0.0 50008 typ host",
            "a=candidate:10 1 udp 2122260223 fd7a:115c:a1e1::1 50009 typ host",
            "a=candidate:11 1 tcp 2122260223 100.64.0.1 50010 typ host",
            "a=candidate:12 1 udp 2122260223 100.64.0.1 50011 typ srflx",
            "a=candidate:13 1 udp 2122260223 100.64.0.1 50012 typ relay",
            "a=candidate:14 1 udp 2122260223 not-an-ip 50013 typ host",
            "a=candidate:15 1 udp 2122260223 100.64.0.1",
        ])
        out = worker.safe_offer(sdp)
        self.assertTrue(out.endswith("\r\n"))
        lines = out.split("\r\n")[:-1]
        self.assertEqual(
            lines,
            [
                "v=0",
                "o=- 0 0 IN IP4 127.0.0.1",
                "a=candidate:1 1 UDP 2122260223 100.64.0.1 50000 typ host",
                "a=candidate:2 1 udp 2122260223 100.127.255.254 50001 typ host",
                "a=candidate:3 1 UDP 2122260223 fd7a:115c:a1e0::1 50002 typ host",
                "a=candidate:4 1 udp 2122260223 127.0.0.1 50003 typ host",
                "a=candidate:5 1 udp 2122260223 ::1 50004 typ host",
            ],
        )

    def test_wav_and_next_audio_clamping(self):
        pcm = make_pcm(1234, 16)
        raw_wav = worker.wav(pcm)
        with wave.open(io.BytesIO(raw_wav), "rb") as stream:
            self.assertEqual(stream.getnchannels(), 1)
            self.assertEqual(stream.getsampwidth(), 2)
            self.assertEqual(stream.getframerate(), worker.RATE)
            self.assertEqual(stream.readframes(16), pcm)

        gen = iter([FakeTensorChunk([-1.5, 0.0, 0.5, 1.5])])
        chunk_bytes = worker.next_audio(gen)
        decoded = struct.unpack("<4h", chunk_bytes)
        self.assertEqual(decoded, (-32767, 0, 16383, 32767))
        self.assertIsNone(worker.next_audio(gen))


class VoiceWorkerAsyncTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        worker.current = None
        worker.model = MagicMock(sample_rate=24_000)
        worker.voice = "stub-voice"
        worker.offer_lock = asyncio.Lock()

    def tearDown(self):
        worker.current = None
        worker.model = None
        worker.voice = None

    async def test_health_and_offer_handlers(self):
        # /health fails 503 when model is None, succeeds when loaded
        worker.model = None
        with self.assertRaises(worker.HTTPException) as ctx:
            await worker.health()
        self.assertEqual(ctx.exception.status_code, 503)

        worker.model = MagicMock(sample_rate=24_000)
        await worker.health()

        # /offer rejects bad type, missing/non-str sdp, >24_000 sdp with 400
        for bad in (
            {"type": "answer", "sdp": "v=0"},
            {"type": "offer"},
            {"type": "offer", "sdp": 123},
            {"type": "offer", "sdp": "x" * 24_001},
        ):
            with self.assertRaises(worker.HTTPException) as ctx:
                await worker.offer(bad)
            self.assertEqual(ctx.exception.status_code, 400)

        # /offer cleans up on initialize failure (ValueError / TimeoutError) and leaves current None
        for err in (ValueError("bad sdp"), asyncio.TimeoutError()):
            with patch.object(worker.SmallWebRTCConnection, "initialize", side_effect=err):
                with self.assertRaises(worker.HTTPException) as ctx:
                    await worker.offer({"type": "offer", "sdp": "v=0\r\n"})
                self.assertEqual(ctx.exception.status_code, 400)
                self.assertIsNone(worker.current)

        # /offer succeeds, sanitizes SDP, sets current, and rejects second concurrent offer with 409
        sdp_with_lan = "v=0\r\na=candidate:1 1 udp 1 192.168.1.2 9 typ host\r\na=candidate:2 1 udp 1 100.64.0.5 9 typ host\r\n"
        answer = await worker.offer({"type": "offer", "sdp": sdp_with_lan})
        self.assertEqual(answer, {"type": "answer", "sdp": "v=0\r\n"})
        self.assertIsNotNone(worker.current)
        sent_sdp, offer_type = worker.current.connection.init_calls[0]
        self.assertEqual(offer_type, "offer")
        self.assertNotIn("192.168.1.2", sent_sdp)
        self.assertIn("100.64.0.5", sent_sdp)

        with self.assertRaises(worker.HTTPException) as ctx:
            await worker.offer({"type": "offer", "sdp": "v=0\r\n"})
        self.assertEqual(ctx.exception.status_code, 409)

        # Let session.run() start, then close it cleanly
        await asyncio.sleep(0)
        await worker.current.task.cancel()
        await asyncio.sleep(0.02)
        self.assertIsNone(worker.current)

    async def test_voice_input_state_machine_capture_preroll_max_audio_and_stt(self):
        sent = []
        vi = worker.VoiceInput(sent.append)
        self.assertEqual(worker.httpx.AsyncClient.last_kwargs, {"timeout": 15, "trust_env": False})

        # Pre-roll bounded to maxlen=34 and prepended on VADUserStartedSpeakingFrame
        for i in range(40):
            await vi.process_frame(worker.InputAudioRawFrame(bytes([i]) * 2), "down")
        self.assertEqual(len(vi.pre_roll), 34)
        await vi.process_frame(worker.VADUserStartedSpeakingFrame(), "down")
        self.assertEqual(sent[-1], {"kind": "speech-start"})
        self.assertEqual(len(vi.audio), 68)

        # set_capture(False) increments epoch, clears buffers, and passes subsequent frames through
        vi.partial_text.append("stale")
        vi.set_capture(False)
        self.assertEqual(vi.capture_epoch, 1)
        self.assertIsNone(vi.audio)
        self.assertEqual(vi.partial_text, [])
        await vi.process_frame(worker.VADUserStartedSpeakingFrame(), "down")
        self.assertIsNone(vi.audio)

        # Re-enable capture and test silent PCM skipping HTTP POST
        vi.set_capture(True)
        vi.partial_text.append("prior phrase")
        silent = make_pcm(0, 320 * 10)
        await vi.transcribe(silent, vi.capture_epoch)
        vi.http.post.assert_not_awaited()
        self.assertEqual(sent[-1], {"kind": "transcript", "text": "prior phrase"})
        self.assertEqual(vi.partial_text, [])

        # Voiced PCM calls Whisper, filters segments, strips [BLANK_AUDIO], and truncates to 24_000
        voiced = make_pcm(4000, 320 * 10)
        mock_resp = MagicMock()
        mock_resp.raise_for_status = MagicMock()
        mock_resp.json.return_value = {
            "segments": [
                {"text": "Hello", "no_speech_prob": 0.1, "avg_logprob": -0.2},
                {"text": "noise", "no_speech_prob": 0.9, "avg_logprob": -0.2},
                {"text": "lowconf", "no_speech_prob": 0.1, "avg_logprob": -1.5},
                {"text": "world " + ("z" * 25_000), "no_speech_prob": 0.1, "avg_logprob": -0.1},
            ]
        }
        vi.http.post = AsyncMock(return_value=mock_resp)
        vi.last_stop = 0.0
        await vi.transcribe(voiced, vi.capture_epoch)
        self.assertEqual(sent[-1]["kind"], "transcript")
        self.assertEqual(len(sent[-1]["text"]), 24_000)
        self.assertTrue(sent[-1]["text"].startswith("Hello world "))

        # Bracketed hallucination [BLANK_AUDIO] produces empty string
        mock_resp.json.return_value = {
            "segments": [{"text": "[BLANK_AUDIO]", "no_speech_prob": 0.1, "avg_logprob": -0.1}]
        }
        await vi.transcribe(voiced, vi.capture_epoch)
        self.assertEqual(sent[-1], {"kind": "transcript", "text": ""})

        # Stale epoch suppresses transcript and transcript-error
        sent.clear()
        await vi.transcribe(voiced, vi.capture_epoch - 1)
        self.assertEqual(sent, [])

        vi.http.post = AsyncMock(side_effect=worker.httpx.HTTPError("down"))
        await vi.transcribe(voiced, vi.capture_epoch - 1)
        self.assertEqual(sent, [])
        await vi.transcribe(voiced, vi.capture_epoch)
        self.assertEqual(sent, [{"kind": "transcript-error"}])

        # Re-entrant commit() queues exactly one chained commit in finally
        vi.audio = bytearray(silent)
        vi.committing = True
        vi.commit()
        self.assertTrue(vi.commit_requested)

        # MAX_AUDIO cap triggers commit() without overflowing
        vi.committing = False
        vi.commit_requested = False
        vi.speaking = True
        vi.audio = bytearray(worker.MAX_AUDIO - 10)
        with patch.object(vi, "commit") as commit_mock:
            await vi.process_frame(worker.InputAudioRawFrame(b"x" * 100), "down")
            self.assertEqual(len(vi.audio), worker.MAX_AUDIO)
            commit_mock.assert_called_once()

        # finish_when_ready: COMPLETE commits immediately; INCOMPLETE waits and aborts if held
        vi.speaking = False
        vi.held = False
        vi.audio = bytearray(b"\x00\x01" * 100)
        vi.smart.next_state = worker.EndOfTurnState.COMPLETE
        with patch.object(vi, "commit") as commit_mock:
            await vi.finish_when_ready()
            commit_mock.assert_called_once()

        vi.smart.next_state = worker.EndOfTurnState.INCOMPLETE
        vi.held = True
        with patch.object(asyncio, "sleep", new=AsyncMock()) as sleep_mock, patch.object(vi, "commit") as commit_mock:
            await vi.finish_when_ready()
            sleep_mock.assert_awaited_once_with(0.95)
            commit_mock.assert_not_called()

        await vi.close()

    async def test_session_app_messages_tts_synthesis_bounds_and_cleanup(self):
        session = worker.Session()
        worker.current = session

        # Stream a 3000-byte PCM chunk (splits into 2400 + 600 base64 frames) then end
        pcm_samples = [0.25] * 1500  # 1500 int16 samples = 3000 bytes
        worker.model.generate_audio_stream = MagicMock(
            side_effect=lambda _v, text: iter([FakeTensorChunk(pcm_samples)]) if text != "boom" else (_ for _ in ()).throw(ValueError("bad tts"))
        )

        run_task = asyncio.create_task(session.run())
        await asyncio.sleep(0)
        transport = worker.SmallWebRTCTransport.last_instance
        on_message = transport.handlers["on_app_message"]

        # Ignore malformed / wrong-type messages
        await on_message(transport, "not-a-dict", None)
        await on_message(transport, {"type": "other", "kind": "hello"}, None)
        self.assertFalse(session.ready.is_set())

        # hello -> ready + sample rate
        await on_message(transport, {"type": "conduit-voice", "kind": "hello"}, None)
        self.assertTrue(session.ready.is_set())
        self.assertIn({"kind": "ready", "rate": 24_000}, session.connection.messages)

        # speak bounds: reject long id, bool end, non-positive/too-large end, empty/long text
        for bad_speak in (
            {"id": "x" * 41, "end": 5, "text": "hi"},
            {"id": "g1", "end": True, "text": "hi"},
            {"id": "g1", "end": 0, "text": "hi"},
            {"id": "g1", "end": 64_001, "text": "hi"},
            {"id": "g1", "end": 5, "text": ""},
            {"id": "g1", "end": 5, "text": "a" * 421},
        ):
            await on_message(transport, {"type": "conduit-voice", "kind": "speak", **bad_speak}, None)
        self.assertTrue(session.queue.empty())

        # Pause output, enqueue valid speak, verify pause blocks until resumed
        await on_message(transport, {"type": "conduit-voice", "kind": "pause-output", "enabled": True}, None)
        await on_message(transport, {"type": "conduit-voice", "kind": "speak", "id": "gen-1", "end": 12, "text": "Hello"}, None)
        await asyncio.sleep(0.02)
        self.assertFalse(any(m.get("kind") == "audio" for m in session.connection.messages))

        await on_message(transport, {"type": "conduit-voice", "kind": "pause-output", "enabled": False}, None)
        for _ in range(40):
            if any(m.get("kind") == "audio-end" for m in session.connection.messages):
                break
            await asyncio.sleep(0.02)

        audio_frames = [m for m in session.connection.messages if m.get("kind") == "audio"]
        self.assertEqual(len(audio_frames), 2)
        self.assertEqual(len(base64.b64decode(audio_frames[0]["pcm"])), 2400)
        self.assertEqual(len(base64.b64decode(audio_frames[1]["pcm"])), 600)
        self.assertIn({"kind": "audio-end", "id": "gen-1", "end": 12}, session.connection.messages)

        # TTS error emits synthesis-error cleanly
        await on_message(transport, {"type": "conduit-voice", "kind": "speak", "id": "gen-err", "end": 4, "text": "boom"}, None)
        for _ in range(30):
            if {"kind": "synthesis-error", "id": "gen-err"} in session.connection.messages:
                break
            await asyncio.sleep(0.01)
        self.assertIn({"kind": "synthesis-error", "id": "gen-err"}, session.connection.messages)

        # Queue overflow (maxsize=16) emits synthesis-error
        await on_message(transport, {"type": "conduit-voice", "kind": "pause-output", "enabled": True}, None)
        # Fill queue directly to 16 under same generation
        session.generation = "gen-full"
        for i in range(16):
            session.queue.put_nowait(("gen-full", i + 1, "chunk"))
        await on_message(transport, {"type": "conduit-voice", "kind": "speak", "id": "gen-full", "end": 17, "text": "overflow"}, None)
        self.assertIn({"kind": "synthesis-error", "id": "gen-full"}, session.connection.messages)

        # flush clears queue and re-enables output
        await on_message(transport, {"type": "conduit-voice", "kind": "flush"}, None)
        self.assertIsNone(session.generation)
        self.assertTrue(session.queue.empty())
        self.assertTrue(session.output_allowed.is_set())

        # close triggers clean teardown, disconnects WebRTC, and clears worker.current
        await on_message(transport, {"type": "conduit-voice", "kind": "close"}, None)
        await run_task
        self.assertTrue(session.connection.disconnected)
        self.assertIsNone(worker.current)

    async def test_session_run_init_failure_clears_current_and_avoids_409_deadlock(self):
        sdp = "v=0\r\na=candidate:1 1 UDP 1 100.64.1.2 5000 typ host\r\n"

        # 1. SileroVADAnalyzer init error during session.run() must clear worker.current
        with patch.object(worker, "SileroVADAnalyzer", side_effect=RuntimeError("vad init boom")):
            session = worker.Session()
            worker.current = session
            with self.assertRaises(RuntimeError):
                await session.run()
            self.assertIsNone(worker.current)
            self.assertTrue(session.connection.disconnected)

        # 2. SmallWebRTCTransport init error during session.run() via /offer must clear current
        created_tasks = []
        orig_create_task = asyncio.create_task

        def capture_task(coro):
            t = orig_create_task(coro)
            created_tasks.append(t)
            return t

        with patch.object(worker, "SmallWebRTCTransport", side_effect=RuntimeError("transport boom")):
            with patch.object(worker.asyncio, "create_task", side_effect=capture_task):
                answer = await worker.offer({"type": "offer", "sdp": sdp})
                self.assertEqual(answer["type"], "answer")
                self.assertEqual(len(created_tasks), 1)
                with self.assertRaises(RuntimeError):
                    await created_tasks[0]
        self.assertIsNone(worker.current)

        # 3. Subsequent /offer succeeds cleanly instead of deadlocking with HTTP 409
        created_tasks.clear()
        with patch.object(worker.asyncio, "create_task", side_effect=capture_task):
            answer2 = await worker.offer({"type": "offer", "sdp": sdp})
            self.assertEqual(answer2["type"], "answer")
            self.assertIsNotNone(worker.current)
            await asyncio.sleep(0)
            transport = worker.SmallWebRTCTransport.last_instance
            await transport.handlers["on_app_message"](transport, {"type": "conduit-voice", "kind": "close"}, None)
            await created_tasks[0]
        self.assertIsNone(worker.current)


if __name__ == "__main__":
    unittest.main()

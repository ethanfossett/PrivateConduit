import contextlib
import http.client
import io
import json
import subprocess
import threading
import unittest
from unittest.mock import MagicMock, Mock, patch

import worker

CANARY_QUERY = "canary-secret-query-7f3a"
CANARY_URL = "https://canary-secret-host.example/private-path?token=99a1"
CANARY_HOST = "canary-secret-host.example"
CANARY_KEY = "canary-brave-key-88b2"
CANARY_TOKEN = "a" * 64
CANARY_BAD_AUTH = "canary-bad-bearer-55c3"
CANARY_IP = "198.51.100.77"
CANARY_HEADER_VAL = "canary-header-value-44d4"
CANARY_EXC_MSG = "canary-exception-detail-33e5"
CANARY_TITLE = "canary-page-title-22f6"
CANARY_SNIPPET = "canary-page-snippet-11g7"

ALL_CANARIES = (
    CANARY_QUERY,
    CANARY_URL,
    CANARY_HOST,
    CANARY_KEY,
    CANARY_TOKEN,
    CANARY_BAD_AUTH,
    CANARY_IP,
    CANARY_HEADER_VAL,
    CANARY_EXC_MSG,
    CANARY_TITLE,
    CANARY_SNIPPET,
    "Traceback",
)


def parse_diagnostics(stderr_text):
    lines = [line for line in stderr_text.splitlines() if line.strip()]
    records = [json.loads(line) for line in lines]
    allowed_keys = {
        "event",
        "stage",
        "error_type",
        "status_bucket",
        "elapsed_ms",
        "endpoint",
        "provider",
        "result_count",
        "attempt",
    }
    for record in records:
        if not set(record.keys()).issubset(allowed_keys):
            raise AssertionError(f"Unexpected diagnostic keys: {set(record.keys()) - allowed_keys}")
        if record["event"] not in worker.ALLOWED_EVENTS and record["event"] != "unknown":
            raise AssertionError(f"Invalid event: {record['event']}")
        if record["stage"] not in worker.ALLOWED_STAGES and record["stage"] != "unknown":
            raise AssertionError(f"Invalid stage: {record['stage']}")
        if record["error_type"] not in worker.ALLOWED_ERROR_TYPES and record["error_type"] != "unknown":
            raise AssertionError(f"Invalid error_type: {record['error_type']}")
        if record["status_bucket"] not in worker.ALLOWED_STATUS_BUCKETS and record["status_bucket"] != "unknown":
            raise AssertionError(f"Invalid status_bucket: {record['status_bucket']}")
    return records


def make_popen_mock(output=b"", returncode=0, *, wait_exc=None, enter_exc=None):
    proc = MagicMock()
    proc.stdin = MagicMock()
    proc.stdout = MagicMock()
    proc.stdout.read.return_value = output
    if wait_exc is not None:
        proc.wait.side_effect = wait_exc
    else:
        proc.wait.return_value = returncode
    ctx = MagicMock()
    if enter_exc is not None:
        ctx.__enter__.side_effect = enter_exc
    else:
        ctx.__enter__.return_value = proc
    ctx.__exit__.return_value = False
    return ctx


class SearchWorkerTest(unittest.TestCase):
    def assert_zero_leak(self, stdout_text, stderr_text, extra_canaries=()):
        self.assertEqual(stdout_text, "")
        for canary in (*ALL_CANARIES, *extra_canaries):
            self.assertNotIn(canary, stderr_text, msg=f"Leaked canary {canary!r} in stderr: {stderr_text}")

    def test_no_query_or_page_resolution_if_exit_check_fails(self):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            with patch.object(worker, "proxy_get", return_value=(b'{"mullvad_exit_ip":false}', b"application/json")) as request:
                with self.assertRaises(ValueError):
                    worker.search("private query", "test-key")
                with self.assertRaises(ValueError):
                    worker.read_page("https://example.org/")
        self.assertEqual([call.args[0] for call in request.call_args_list], [worker.EXIT_CHECK, worker.EXIT_CHECK])
        self.assertEqual(out.getvalue(), "")
        records = parse_diagnostics(err.getvalue())
        self.assertEqual(len(records), 2)
        self.assertTrue(all(r["stage"] == "exit_check" and r["error_type"] == "exit_unverified" for r in records))

    def test_worker_search_uses_only_explicit_query(self):
        calls = [
            (b'{"mullvad_exit_ip":true}', b"application/json"),
            (b'{"web":{"results":[{"url":"https://example.org/","title":"Example &amp; more","description":"Public text"}]}}', b"application/json"),
        ]
        with patch.object(worker, "proxy_get", side_effect=calls) as request:
            sources = worker.search("reviewed query", "test-key")
        self.assertIn("q=reviewed+query", request.call_args.args[0])
        self.assertEqual(sources[0]["title"], "Example & more")

    def test_keyless_search_checks_exit_before_querying_local_engine(self):
        with patch.object(worker, "verify_exit", side_effect=ValueError), patch.object(worker, "HTTPConnection") as engine:
            with self.assertRaises(ValueError):
                worker.search("reviewed", "", "searxng")
            engine.assert_not_called()

        response = Mock(status=200)
        response.read.return_value = json.dumps({
            "results": [
                {"url": "https://example.org/", "title": "Example", "content": "Snippet"},
                {"url": "http://example.invalid/", "title": "Skip", "content": "Snippet"},
            ],
        }).encode()
        with patch.object(worker, "verify_exit") as verify, patch.object(worker, "HTTPConnection") as engine:
            engine.return_value.getresponse.return_value = response
            results = worker.search("reviewed", "", "searxng")
            verify.assert_called_once()
            engine.assert_called_once_with("127.0.0.1", 8988, timeout=12)
            args = engine.return_value.request.call_args.args
            self.assertEqual(args[:2], ("POST", "/search"))
            self.assertIn("q=reviewed", args[2])
            self.assertEqual(results, [{"url": "https://example.org/", "title": "Example", "snippet": "Snippet"}])

    def test_disallows_local_url_and_any_nonpublic_address_in_dns_result(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            for url in (
                "http://example.org",
                "https://127.0.0.1",
                "https://example.org:8443/",
                "https://username@example.org/",
                "https://instance.internal/",
                "https://example.org\\@www.example.com/",
            ):
                with self.assertRaises(ValueError, msg=url):
                    worker.validate_page(url)
            for private in ("127.0.0.1", "10.0.0.1", "169.254.169.254", "192.0.2.5", "224.0.0.1", "100.64.0.1"):
                dns = {"Status": 0, "Answer": [{"type": 1, "data": "93.184.216.34"}, {"type": 1, "data": private}]}
                with patch.object(worker, "proxy_get", return_value=(json.dumps(dns).encode(), b"application/dns-json")):
                    with self.assertRaises(ValueError, msg=private):
                        worker.resolve_public_ipv4("example.org")
        records = parse_diagnostics(err.getvalue())
        self.assertTrue(any(r["stage"] == "page_validate" and r["error_type"] == "invalid_url" for r in records))
        self.assertTrue(any(r["stage"] == "dns_lookup" and r["error_type"] == "non_public_ip" for r in records))

    def test_page_dials_the_validated_address_and_extracts_only_text(self):
        dns = {"Status": 0, "Answer": [{"type": 1, "data": "93.184.216.34"}]}
        calls = [
            (b'{"mullvad_exit_ip":true}', b"application/json"),
            (json.dumps(dns).encode(), b"application/dns-json"),
            (b"<head><title>Hide</title></head><main><p>Example</p><script>Hide</script><p>Page</p></main>", b"text/html"),
        ]
        with patch.object(worker, "proxy_get", side_effect=calls) as request:
            self.assertEqual(worker.read_page("https://example.org/"), "Example Page")
        self.assertEqual(request.call_args.kwargs["connect_to"], "::93.184.216.34:443")

    def test_emit_diagnostic_coerces_unknown_fields_and_blocks_canaries(self):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            worker.emit_diagnostic(
                CANARY_QUERY,
                CANARY_URL,
                error_type=CANARY_EXC_MSG,
                status_bucket=CANARY_HEADER_VAL,
                endpoint=CANARY_HOST,
                provider=CANARY_KEY,
                elapsed_ms=-5,
                result_count=True,  # bool is subclass of int; must be rejected
            )
        self.assert_zero_leak(out.getvalue(), err.getvalue())
        records = parse_diagnostics(err.getvalue())
        self.assertEqual(len(records), 1)
        self.assertEqual(
            records[0],
            {
                "endpoint": "unknown",
                "error_type": "unknown",
                "event": "unknown",
                "provider": "unknown",
                "stage": "unknown",
                "status_bucket": "unknown",
            },
        )

    def test_proxy_get_diagnostics_never_leak_url_headers_or_exception_text(self):
        cases = [
            ("timeout_exc", make_popen_mock(wait_exc=subprocess.TimeoutExpired(["curl", CANARY_URL], 7)), "timeout", "none"),
            ("os_error", make_popen_mock(enter_exc=OSError(CANARY_EXC_MSG)), "subprocess_error", "none"),
            ("curl_429", make_popen_mock(output=f"{CANARY_SNIPPET}\n429\ntext/plain".encode(), returncode=22), "http_error", "429"),
            ("curl_503", make_popen_mock(output=f"{CANARY_SNIPPET}\n503\ntext/html".encode(), returncode=22), "http_error", "5xx"),
            ("curl_proxy", make_popen_mock(output=b"\n000\n", returncode=7), "proxy_connect_error", "none"),
            ("curl_timeout", make_popen_mock(output=b"\n000\n", returncode=28), "timeout", "none"),
            ("curl_tls", make_popen_mock(output=b"\n000\n", returncode=60), "tls_error", "none"),
            ("curl_redirect", make_popen_mock(output=b"moved\n302\ntext/html", returncode=0), "redirect_rejected", "3xx"),
            ("curl_oversize", make_popen_mock(output=b"x" * (1024 + 1024), returncode=0), "size_limit", "none"),
            ("curl_malformed", make_popen_mock(output=CANARY_SNIPPET.encode(), returncode=0), "invalid_response", "none"),
        ]
        for label, popen_ctx, expected_err, expected_bucket in cases:
            with self.subTest(label=label):
                out, err = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    with patch.object(worker.subprocess, "Popen", return_value=popen_ctx):
                        with self.assertRaises(worker.UpstreamError) as raised:
                            worker.proxy_get(
                                CANARY_URL,
                                headers=(f"X-Subscription-Token: {CANARY_KEY}", f"X-Test: {CANARY_HEADER_VAL}"),
                                connect_to=f"::{CANARY_IP}:443",
                                limit=1024,
                            )
                self.assertEqual(raised.exception.error_type, expected_err)
                self.assertEqual(raised.exception.status_bucket, expected_bucket)
                self.assert_zero_leak(out.getvalue(), str(raised.exception))
                self.assert_zero_leak(out.getvalue(), err.getvalue())

    def test_stage_diagnostics_cover_all_worker_failure_modes_without_leaks(self):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            # verify_exit: invalid JSON containing canary, OSError containing canary
            with patch.object(worker, "proxy_get", return_value=(f"not-json-{CANARY_TITLE}".encode(), b"application/json")):
                with self.assertRaises(worker.StageError) as exc:
                    worker.verify_exit()
                self.assertEqual((exc.exception.stage, exc.exception.error_type), ("exit_check", "invalid_response"))

            with patch.object(worker, "proxy_get", side_effect=OSError(CANARY_EXC_MSG)):
                with self.assertRaises(worker.StageError) as exc:
                    worker.verify_exit()
                self.assertEqual((exc.exception.stage, exc.exception.error_type), ("exit_check", "proxy_connect_error"))

            # Brave search: 429 UpstreamError, TimeoutError, malformed JSON
            with patch.object(worker, "verify_exit"):
                with patch.object(worker, "proxy_get", side_effect=worker.UpstreamError("rate", error_type="http_error", status_bucket="429")):
                    with self.assertRaises(worker.StageError) as exc:
                        worker.search(CANARY_QUERY, CANARY_KEY, "brave")
                    self.assertEqual((exc.exception.stage, exc.exception.error_type, exc.exception.status_bucket), ("brave_search", "http_error", "429"))

                with patch.object(worker, "proxy_get", side_effect=TimeoutError(CANARY_EXC_MSG)):
                    with self.assertRaises(worker.StageError) as exc:
                        worker.search(CANARY_QUERY, CANARY_KEY, "brave")
                    self.assertEqual((exc.exception.stage, exc.exception.error_type), ("brave_search", "timeout"))

                with patch.object(worker, "proxy_get", return_value=(f"{{{CANARY_SNIPPET}".encode(), b"application/json")):
                    with self.assertRaises(worker.StageError) as exc:
                        worker.search(CANARY_QUERY, CANARY_KEY, "brave")
                    self.assertEqual((exc.exception.stage, exc.exception.error_type), ("brave_search", "invalid_response"))

                # SearXNG search: BadStatusLine, ConnectionRefusedError, TimeoutError, HTTP 429, unresponsive_engines
                for side_effect, expected_err in (
                    (http.client.BadStatusLine(CANARY_EXC_MSG), "invalid_response"),
                    (ConnectionRefusedError(CANARY_EXC_MSG), "proxy_connect_error"),
                    (TimeoutError(CANARY_EXC_MSG), "timeout"),
                ):
                    with patch.object(worker, "HTTPConnection") as conn_cls:
                        conn_cls.return_value.getresponse.side_effect = side_effect
                        with self.assertRaises(worker.StageError) as exc:
                            worker.search(CANARY_QUERY, "", "searxng")
                        self.assertEqual((exc.exception.stage, exc.exception.error_type), ("searxng_search", expected_err))

                with patch.object(worker, "HTTPConnection") as conn_cls:
                    resp = Mock(status=429)
                    resp.read.return_value = CANARY_SNIPPET.encode()
                    conn_cls.return_value.getresponse.return_value = resp
                    with self.assertRaises(worker.StageError) as exc:
                        worker.search(CANARY_QUERY, "", "searxng")
                    self.assertEqual((exc.exception.stage, exc.exception.error_type, exc.exception.status_bucket), ("searxng_search", "http_error", "429"))

                with patch.object(worker, "HTTPConnection") as conn_cls:
                    resp = Mock(status=200)
                    resp.read.return_value = json.dumps({"results": [], "unresponsive_engines": [[CANARY_HOST, "timeout"]]}).encode()
                    conn_cls.return_value.getresponse.return_value = resp
                    with self.assertRaises(worker.StageError) as exc:
                        worker.search(CANARY_QUERY, "", "searxng")
                    self.assertEqual((exc.exception.stage, exc.exception.error_type), ("searxng_search", "engines_unresponsive"))

            # validate_page with canary URLs
            for bad_url in (
                f"http://{CANARY_HOST}/",
                f"https://{CANARY_HOST}:8443/",
                f"https://user@{CANARY_HOST}/",
                f"https://{CANARY_HOST}.internal/",
            ):
                with self.assertRaises(worker.StageError) as exc:
                    worker.validate_page(bad_url)
                self.assertEqual((exc.exception.stage, exc.exception.error_type), ("page_validate", "invalid_url"))

            # resolve_public_ipv4: bad IPv4, Status=2, TC=True
            for dns_payload, expected_err in (
                ({"Status": 0, "Answer": [{"type": 1, "data": f"bad-ipv4-{CANARY_HOST}"}]}, "invalid_response"),
                ({"Status": 2, "Answer": []}, "dns_error"),
                ({"Status": 0, "TC": True, "Answer": [{"type": 1, "data": "93.184.216.34"}]}, "dns_error"),
            ):
                with patch.object(worker, "proxy_get", return_value=(json.dumps(dns_payload).encode(), b"application/dns-json")):
                    with self.assertRaises(worker.StageError) as exc:
                        worker.resolve_public_ipv4(CANARY_HOST)
                    self.assertEqual((exc.exception.stage, exc.exception.error_type), ("dns_lookup", expected_err))

            # read_page: page_fetch error, unsupported_content, empty_page
            with patch.object(worker, "verify_exit"), patch.object(worker, "resolve_public_ipv4", return_value=CANARY_IP):
                with patch.object(worker, "proxy_get", side_effect=worker.UpstreamError("bad", error_type="http_error", status_bucket="5xx")):
                    with self.assertRaises(worker.StageError) as exc:
                        worker.read_page(CANARY_URL)
                    self.assertEqual((exc.exception.stage, exc.exception.error_type, exc.exception.status_bucket), ("page_fetch", "http_error", "5xx"))

                with patch.object(worker, "proxy_get", return_value=(CANARY_SNIPPET.encode(), b"application/pdf")):
                    with self.assertRaises(worker.StageError) as exc:
                        worker.read_page(CANARY_URL)
                    self.assertEqual((exc.exception.stage, exc.exception.error_type), ("page_extract", "unsupported_content"))

                with patch.object(worker, "proxy_get", return_value=(f"<script>{CANARY_SNIPPET}</script>".encode(), b"text/html")):
                    with self.assertRaises(worker.StageError) as exc:
                        worker.read_page(CANARY_URL)
                    self.assertEqual((exc.exception.stage, exc.exception.error_type), ("page_extract", "empty_page"))

        self.assert_zero_leak(out.getvalue(), err.getvalue())
        records = parse_diagnostics(err.getvalue())
        self.assertGreaterEqual(len(records), 16)
        self.assertTrue(all(r["event"] == "stage_error" for r in records))

    def test_http_server_endpoints_and_handle_error_zero_leak(self):
        server = worker.create_server(CANARY_TOKEN, CANARY_KEY, "brave", bind="127.0.0.1", port=0)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()
        out, err = io.StringIO(), io.StringIO()

        def post(path, body, headers):
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
            try:
                conn.request("POST", path, body=body, headers=headers)
                resp = conn.getresponse()
                return resp.status, resp.read()
            finally:
                conn.close()

        auth_headers = {
            "Authorization": f"Bearer {CANARY_TOKEN}",
            "Content-Type": "application/json",
        }
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                # 401 unauthorized
                status, _ = post("/search", json.dumps({"query": CANARY_QUERY}).encode(), {
                    "Authorization": f"Bearer {CANARY_BAD_AUTH}",
                    "Content-Type": "application/json",
                })
                self.assertEqual(status, 401)

                # 404 unknown path with canary query string
                status, _ = post(f"/{CANARY_HOST}?q={CANARY_QUERY}", b"{}", auth_headers)
                self.assertEqual(status, 404)

                # 429 concurrency limit (4 concurrent slots)
                for _ in range(4):
                    server._slots.acquire()
                try:
                    status, _ = post("/status", b"{}", auth_headers)
                    self.assertEqual(status, 429)
                finally:
                    for _ in range(4):
                        server._slots.release()

                # 503 invalid Content-Length / malformed JSON containing canaries
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
                try:
                    conn.putrequest("POST", "/search")
                    conn.putheader("Authorization", f"Bearer {CANARY_TOKEN}")
                    conn.putheader("Content-Type", "application/json")
                    conn.putheader("Content-Length", CANARY_HEADER_VAL)
                    conn.endheaders()
                    resp = conn.getresponse()
                    self.assertEqual(resp.status, 503)
                    resp.read()
                finally:
                    conn.close()

                status, _ = post("/search", f"{{{CANARY_QUERY}:{CANARY_URL}".encode(), auth_headers)
                self.assertEqual(status, 503)

                # 200 /status
                with patch.object(worker, "verify_exit"):
                    status, body = post("/status", b"{}", auth_headers)
                    self.assertEqual(status, 200)
                    self.assertEqual(json.loads(body), {"mullvad": True, "provider": "brave"})

                # 200 /search
                with patch.object(
                    worker,
                    "search",
                    return_value=[{"url": CANARY_URL, "title": CANARY_TITLE, "snippet": CANARY_SNIPPET}],
                ):
                    status, body = post("/search", json.dumps({"query": CANARY_QUERY}).encode(), auth_headers)
                    self.assertEqual(status, 200)
                    self.assertEqual(len(json.loads(body)["sources"]), 1)

                # 200 /read (must not emit excerpt length)
                with patch.object(worker, "read_page", return_value=CANARY_SNIPPET):
                    status, body = post("/read", json.dumps({"url": CANARY_URL}).encode(), auth_headers)
                    self.assertEqual(status, 200)
                    self.assertEqual(json.loads(body), {"excerpt": CANARY_SNIPPET})

                # Unhandled RuntimeError -> QuietHTTPServer.handle_error (zero traceback/canary/address)
                with patch.object(worker, "verify_exit", side_effect=RuntimeError(CANARY_EXC_MSG)):
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
                    try:
                        conn.request("POST", "/status", body=b"{}", headers=auth_headers)
                        with self.assertRaises((http.client.HTTPException, OSError)):
                            conn.getresponse()
                    finally:
                        conn.close()
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)

        self.assert_zero_leak(out.getvalue(), err.getvalue(), extra_canaries=("127.0.0.1",))
        records = parse_diagnostics(err.getvalue())
        self.assertTrue(any(r["event"] == "request_rejected" and r["stage"] == "http_auth" and r["error_type"] == "auth_failed" for r in records))
        self.assertTrue(any(r["event"] == "request_rejected" and r["stage"] == "http_route" and r["endpoint"] == "unknown" for r in records))
        self.assertTrue(any(r["event"] == "request_rejected" and r["stage"] == "http_concurrency" and r["status_bucket"] == "429" for r in records))
        self.assertTrue(any(r["event"] == "stage_error" and r["stage"] == "http_parse" and r["error_type"] == "invalid_request" for r in records))
        self.assertTrue(any(r["event"] == "request_ok" and r["endpoint"] == "search" and r["result_count"] == 1 and r["provider"] == "brave" for r in records))
        read_ok = [r for r in records if r["event"] == "request_ok" and r.get("endpoint") == "read"]
        self.assertEqual(len(read_ok), 1)
        self.assertNotIn("result_count", read_ok[0])
        self.assertTrue(any(r["event"] == "stage_error" and r["stage"] == "http_server" and r["error_type"] == "unexpected_error" for r in records))

    def test_validate_page_normalizes_case_and_default_port_443(self):
        self.assertEqual(worker.validate_page("https://Example.COM/article"), "example.com")
        self.assertEqual(worker.validate_page("https://example.com:443/article"), "example.com")
        self.assertEqual(worker.validate_page("https://EXAMPLE.COM:443/article?q=1"), "example.com")

        for bad_url in (
            "https://example.com:8443/article",
            "https://example.com:0443/article",
            "https://example.com:/article",
            "https://user:pass@example.com/article",
            "https://EXAMPLE.LOCAL/article",
            "https://example.com:99999/article",
            "https://host.example.ts.net/article",
            "https://HOST.EXAMPLE.TS.NET/article",
        ):
            with self.assertRaises(worker.StageError, msg=f"Should reject {bad_url}"):
                worker.validate_page(bad_url)

    def test_read_page_supports_markdown_and_preserves_code_newlines(self):
        dns = {"Status": 0, "Answer": [{"type": 1, "data": "93.184.216.34"}]}
        md_body = b"# Guide\n\n\n\n```python\ndef add(a, b):\n    return a + b\n```\n\n\nEnd\n"
        with patch.object(
            worker,
            "proxy_get",
            side_effect=[
                (b'{"mullvad_exit_ip":true}', b"application/json"),
                (json.dumps(dns).encode(), b"application/dns-json"),
                (md_body, b"text/markdown"),
            ],
        ):
            excerpt = worker.read_page("https://example.org/guide.md")
        self.assertEqual(
            excerpt,
            "# Guide\n\n```python\ndef add(a, b):\n    return a + b\n```\n\nEnd",
        )

        html_body = (
            b"<main><p>Use <code>foo()</code> here.</p>"
            b"<pre><code>const a = 1;\n  const b = 2;\n\n\n\nreturn a + b;</code></pre>"
            b"<p>Done.</p></main>"
        )
        with patch.object(
            worker,
            "proxy_get",
            side_effect=[
                (b'{"mullvad_exit_ip":true}', b"application/json"),
                (json.dumps(dns).encode(), b"application/dns-json"),
                (html_body, b"text/html"),
            ],
        ):
            html_excerpt = worker.read_page("https://example.org/docs")
        self.assertEqual(
            html_excerpt,
            "Use foo() here.\nconst a = 1;\n  const b = 2;\n\nreturn a + b;\nDone.",
        )

    def test_read_page_max_chars_bounds_and_http_validation(self):
        dns = {"Status": 0, "Answer": [{"type": 1, "data": "93.184.216.34"}]}
        long_text = ("x" * 7000).encode()

        def read_with_limit(limit):
            with patch.object(
                worker,
                "proxy_get",
                side_effect=[
                    (b'{"mullvad_exit_ip":true}', b"application/json"),
                    (json.dumps(dns).encode(), b"application/dns-json"),
                    (long_text, b"text/plain"),
                ],
            ):
                return worker.read_page("https://example.org/long", max_chars=limit)

        self.assertEqual(len(read_with_limit(2400)), 2400)
        self.assertEqual(len(read_with_limit(5000)), 5000)
        # Direct call clamps below 200 and above 6000
        self.assertEqual(len(read_with_limit(50)), 200)
        self.assertEqual(len(read_with_limit(9999)), 6000)
        # Direct call rejects bool/non-int
        with self.assertRaises(worker.StageError):
            worker.read_page("https://example.org/long", max_chars=True)

        # HTTP POST /read validates max_chars in 200..6000
        server = worker.create_server(CANARY_TOKEN, CANARY_KEY, "brave", bind="127.0.0.1", port=0)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()
        auth_headers = {
            "Authorization": f"Bearer {CANARY_TOKEN}",
            "Content-Type": "application/json",
        }
        try:
            def post_read(payload):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
                try:
                    conn.request("POST", "/read", body=json.dumps(payload).encode(), headers=auth_headers)
                    resp = conn.getresponse()
                    return resp.status, json.loads(resp.read())
                finally:
                    conn.close()

            with patch.object(worker, "read_page", return_value="ok") as read_mock:
                status, data = post_read({"url": "https://example.org/doc", "max_chars": 4500})
                self.assertEqual(status, 200)
                self.assertEqual(data, {"excerpt": "ok"})
                read_mock.assert_called_once_with("https://example.org/doc", max_chars=4500)

            for bad_max in (199, 6001, 0, -10, True, "2400", 2400.5):
                with self.subTest(bad_max=bad_max):
                    status, _ = post_read({"url": "https://example.org/doc", "max_chars": bad_max})
                    self.assertEqual(status, 503)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)

    def test_status_provider_check_backend_and_allowlisted_503_diagnostics(self):
        out, err = io.StringIO(), io.StringIO()

        def run_status_server(provider, key, fn):
            server = worker.create_server(CANARY_TOKEN, key, provider, bind="127.0.0.1", port=0)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
            thread.start()
            auth_headers = {
                "Authorization": f"Bearer {CANARY_TOKEN}",
                "Content-Type": "application/json",
            }
            try:
                def post_status(payload):
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
                    try:
                        conn.request("POST", "/status", body=json.dumps(payload).encode(), headers=auth_headers)
                        resp = conn.getresponse()
                        return resp.status, json.loads(resp.read())
                    finally:
                        conn.close()
                fn(post_status)
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)

        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            # 1. SearXNG provider: check_backend=True probes /healthz (and falls back to HEAD / on 404)
            def check_searxng(post_status):
                with patch.object(worker, "verify_exit"):
                    with patch.object(worker, "HTTPConnection") as conn_cls:
                        resp_ok = Mock(status=200)
                        resp_ok.read.return_value = b"ok"
                        conn_cls.return_value.getresponse.return_value = resp_ok
                        status, data = post_status({"check_backend": True})
                        self.assertEqual(status, 200)
                        self.assertEqual(data, {"mullvad": True, "provider": "searxng"})
                        conn_cls.assert_called_once_with("127.0.0.1", 8988, timeout=2)
                        conn_cls.return_value.request.assert_called_once_with(
                            "GET", "/healthz", headers={"X-Forwarded-For": "127.0.0.1"}
                        )

                    # Fallback to HEAD / when /healthz returns 404
                    with patch.object(worker, "HTTPConnection") as conn_cls:
                        resp_404 = Mock(status=404)
                        resp_404.read.return_value = b"not found"
                        resp_200 = Mock(status=200)
                        resp_200.read.return_value = b""
                        conn_cls.return_value.getresponse.side_effect = [resp_404, resp_200]
                        status, data = post_status({"check_backend": True})
                        self.assertEqual(status, 200)
                        self.assertEqual(data, {"mullvad": True, "provider": "searxng"})
                        self.assertEqual(conn_cls.return_value.request.call_count, 2)
                        self.assertEqual(conn_cls.return_value.request.call_args_list[1].args[:2], ("HEAD", "/"))

                    # Backend unreachable -> 503 with allowlisted searxng_search stage & code
                    with patch.object(worker, "HTTPConnection") as conn_cls:
                        conn_cls.return_value.getresponse.side_effect = ConnectionRefusedError(CANARY_EXC_MSG)
                        status, data = post_status({"check_backend": True})
                        self.assertEqual(status, 503)
                        self.assertEqual(data["code"], "proxy_connect_error")
                        self.assertEqual(data["stage"], "searxng_search")
                        self.assertEqual(data["provider"], "searxng")
                        self.assertIn(data["code"], worker.ALLOWED_ERROR_TYPES)
                        self.assertIn(data["stage"], worker.ALLOWED_STAGES)
                        self.assertIn(data["provider"], worker.ALLOWED_PROVIDERS)

                # Exit check failure -> 503 with exit_check stage & zero canary leak
                with patch.object(
                    worker,
                    "verify_exit",
                    side_effect=worker.StageError(
                        CANARY_EXC_MSG, stage="exit_check", error_type="exit_unverified"
                    ),
                ):
                    status, data = post_status({})
                    self.assertEqual(status, 503)
                    self.assertEqual(data["code"], "exit_unverified")
                    self.assertEqual(data["stage"], "exit_check")
                    self.assertEqual(data["provider"], "searxng")

                # Invalid non-bool check_backend -> 503 http_parse/invalid_request
                status, data = post_status({"check_backend": "yes"})
                self.assertEqual(status, 503)
                self.assertEqual(data["stage"], "http_parse")
                self.assertEqual(data["code"], "invalid_request")

            run_status_server("searxng", "", check_searxng)

            # 2. Brave provider: check_backend=True validates key locally without network calls
            def check_brave_valid(post_status):
                with patch.object(worker, "verify_exit"), patch.object(worker, "proxy_get") as proxy_mock:
                    status, data = post_status({"check_backend": True})
                    self.assertEqual(status, 200)
                    self.assertEqual(data, {"mullvad": True, "provider": "brave"})
                    proxy_mock.assert_not_called()

            run_status_server("brave", CANARY_KEY, check_brave_valid)

            def check_brave_missing_key(post_status):
                with patch.object(worker, "verify_exit"), patch.object(worker, "proxy_get") as proxy_mock:
                    status, data = post_status({"check_backend": True})
                    self.assertEqual(status, 503)
                    self.assertEqual(data["code"], "auth_failed")
                    self.assertEqual(data["stage"], "brave_search")
                    self.assertEqual(data["provider"], "brave")
                    proxy_mock.assert_not_called()

            run_status_server("brave", "", check_brave_missing_key)

        self.assert_zero_leak(out.getvalue(), err.getvalue())


if __name__ == "__main__":
    unittest.main()

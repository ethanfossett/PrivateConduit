"""Bounded HTTP worker. Every request leaves through Mullvad's in-tunnel proxy."""

import contextvars
import hmac
import ipaddress
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
from html import unescape
from html.parser import HTMLParser
from http.client import HTTPConnection, HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlencode, urlsplit

EXIT_CHECK = "https://am.i.mullvad.net/json"
BRAVE_SEARCH = "https://api.search.brave.com/res/v1/web/search"
DNS_LOOKUP = "https://cloudflare-dns.com/dns-query"

ALLOWED_EVENTS = frozenset({
    "worker_start",
    "request_ok",
    "request_rejected",
    "stage_error",
    "stage_retry",
})
ALLOWED_STAGES = frozenset({
    "startup",
    "http_auth",
    "http_route",
    "http_concurrency",
    "http_parse",
    "http_request",
    "http_server",
    "exit_check",
    "brave_search",
    "searxng_search",
    "page_validate",
    "dns_lookup",
    "page_fetch",
    "page_extract",
})
ALLOWED_ERROR_TYPES = frozenset({
    "none",
    "auth_failed",
    "not_found",
    "concurrency_limit",
    "invalid_request",
    "client_disconnect",
    "exit_unverified",
    "proxy_connect_error",
    "dns_error",
    "non_public_ip",
    "tls_error",
    "timeout",
    "http_error",
    "redirect_rejected",
    "size_limit",
    "invalid_url",
    "unsupported_content",
    "empty_page",
    "invalid_response",
    "engines_unresponsive",
    "subprocess_error",
    "unexpected_error",
})
ALLOWED_STATUS_BUCKETS = frozenset({"2xx", "3xx", "4xx", "429", "5xx", "none"})
ALLOWED_ENDPOINTS = frozenset({"status", "search", "read", "unknown"})
ALLOWED_PROVIDERS = frozenset({"brave", "searxng"})

_DIAG_LOCK = threading.Lock()
_ENDPOINT_VAR: contextvars.ContextVar[str | None] = contextvars.ContextVar("endpoint", default=None)


def status_to_bucket(code):
    if type(code) is not int:
        return "none"
    if code == 429:
        return "429"
    if 200 <= code <= 299:
        return "2xx"
    if 300 <= code <= 399:
        return "3xx"
    if 400 <= code <= 499:
        return "4xx"
    if 500 <= code <= 599:
        return "5xx"
    return "none"


def _allow(value, allowed, fallback="unknown"):
    return value if isinstance(value, str) and value in allowed else fallback


def _elapsed_ms(started):
    return max(0, int((time.monotonic() - started) * 1000))


def emit_diagnostic(
    event,
    stage,
    *,
    error_type="none",
    status_bucket="none",
    elapsed_ms=None,
    endpoint=None,
    provider=None,
    result_count=None,
    attempt=None,
):
    """Emit a single-line JSON diagnostic to stderr using strictly allowlisted fields."""
    record = {
        "event": _allow(event, ALLOWED_EVENTS),
        "stage": _allow(stage, ALLOWED_STAGES),
        "error_type": _allow(error_type, ALLOWED_ERROR_TYPES),
        "status_bucket": _allow(status_bucket, ALLOWED_STATUS_BUCKETS),
    }
    effective_endpoint = endpoint if endpoint is not None else _ENDPOINT_VAR.get()
    if effective_endpoint is not None:
        record["endpoint"] = _allow(effective_endpoint, ALLOWED_ENDPOINTS)
    if provider is not None:
        record["provider"] = _allow(provider, ALLOWED_PROVIDERS)
    if type(elapsed_ms) is int and elapsed_ms >= 0:
        record["elapsed_ms"] = elapsed_ms
    if type(result_count) is int and result_count >= 0:
        record["result_count"] = result_count
    if type(attempt) is int and attempt >= 0:
        record["attempt"] = attempt
    line = json.dumps(record, separators=(",", ":"), sort_keys=True)
    try:
        with _DIAG_LOCK:
            sys.stderr.write(line + "\n")
            sys.stderr.flush()
    except OSError:
        pass


class UpstreamError(ValueError):
    def __init__(self, message, *, error_type="subprocess_error", status_bucket="none"):
        super().__init__(message)
        self.error_type = _allow(error_type, ALLOWED_ERROR_TYPES, "unexpected_error")
        self.status_bucket = _allow(status_bucket, ALLOWED_STATUS_BUCKETS, "none")


class StageError(ValueError):
    def __init__(self, message, *, stage, error_type, status_bucket="none"):
        super().__init__(message)
        self.stage = _allow(stage, ALLOWED_STAGES, "http_request")
        self.error_type = _allow(error_type, ALLOWED_ERROR_TYPES, "unexpected_error")
        self.status_bucket = _allow(status_bucket, ALLOWED_STATUS_BUCKETS, "none")


def _raise_stage_error(stage, message, *, error_type, status_bucket="none", elapsed_ms=None, provider=None):
    emit_diagnostic(
        "stage_error",
        stage,
        error_type=error_type,
        status_bucket=status_bucket,
        elapsed_ms=elapsed_ms,
        provider=provider,
    )
    raise StageError(message, stage=stage, error_type=error_type, status_bucket=status_bucket) from None


def _classify_curl_exit(returncode):
    if returncode == 28:
        return "timeout"
    if returncode in (7, 97):
        return "proxy_connect_error"
    if returncode == 6:
        return "dns_error"
    if returncode in (35, 51, 58, 60):
        return "tls_error"
    if returncode == 63:
        return "size_limit"
    if returncode == 22:
        return "http_error"
    return "subprocess_error"


def _parse_trailing_status_bucket(output):
    parts = output.rsplit(b"\n", 2)
    if len(parts) == 3 and len(parts[1]) == 3 and parts[1].isdigit():
        return status_to_bucket(int(parts[1]))
    return "none"


def _classify_exception(exc):
    if isinstance(exc, UpstreamError):
        return exc.error_type, exc.status_bucket
    if isinstance(exc, (TimeoutError, subprocess.TimeoutExpired)):
        return "timeout", "none"
    if isinstance(exc, (BrokenPipeError, ConnectionResetError)):
        return "client_disconnect", "none"
    if isinstance(exc, OSError):
        return "proxy_connect_error", "none"
    if isinstance(exc, HTTPException):
        return "invalid_response", "none"
    if isinstance(exc, subprocess.SubprocessError):
        return "subprocess_error", "none"
    if isinstance(exc, (ValueError, KeyError, TypeError, AttributeError)):
        return "invalid_response", "none"
    return "unexpected_error", "none"


def proxy_get(url, *, headers=(), connect_to=None, limit=128_000):
    # -q ignores .curlrc. With socks5h, DNS runs at the Mullvad proxy. A blank
    # --noproxy overrides environment bypass rules. No redirects are followed.
    config = [f"url = {json.dumps(url, ensure_ascii=False)}"]
    config += [f"header = {json.dumps(header)}" for header in headers]
    if connect_to:
        config.append(f"connect-to = {json.dumps(connect_to)}")
    oversized = False
    try:
        with subprocess.Popen(
            [
                "/usr/bin/curl", "-q", "--silent", "--fail", "--globoff", "--proto", "=https",
                "--proxy", "socks5h://10.64.0.1:1080", "--noproxy", "",
                "--connect-timeout", "3", "--max-time", "6", "--max-filesize", str(limit),
                "--write-out", "\n%{response_code}\n%{content_type}", "--config", "-",
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env={},
        ) as process:
            try:
                process.stdin.write("\n".join(config).encode())
                process.stdin.close()
            except BrokenPipeError:
                pass
            output = process.stdout.read(limit + 1024)
            if len(output) == limit + 1024:
                oversized = True
                process.kill()
            returncode = process.wait(timeout=7)
    except subprocess.TimeoutExpired:
        raise UpstreamError("Upstream request timed out", error_type="timeout", status_bucket="none") from None
    except (OSError, subprocess.SubprocessError):
        raise UpstreamError("Upstream request failed", error_type="subprocess_error", status_bucket="none") from None

    if oversized:
        raise UpstreamError("Upstream response exceeded size limit", error_type="size_limit", status_bucket="none")
    if returncode != 0:
        bucket = _parse_trailing_status_bucket(output)
        raise UpstreamError(
            "Upstream request failed",
            error_type=_classify_curl_exit(returncode),
            status_bucket=bucket,
        )

    parts = output.rsplit(b"\n", 2)
    if len(parts) != 3 or len(parts[1]) != 3 or not parts[1].isdigit():
        raise UpstreamError("Upstream request rejected", error_type="invalid_response", status_bucket="none")
    body, status_bytes, content_type = parts
    status_code = int(status_bytes)
    bucket = status_to_bucket(status_code)
    if 300 <= status_code <= 399:
        raise UpstreamError("Upstream request rejected", error_type="redirect_rejected", status_bucket=bucket)
    if status_code != 200:
        raise UpstreamError("Upstream request rejected", error_type="http_error", status_bucket=bucket)
    if len(body) > limit:
        raise UpstreamError("Upstream request rejected", error_type="size_limit", status_bucket=bucket)
    return body, content_type.lower().split(b";", 1)[0].strip()


def verify_exit():
    started = time.monotonic()
    try:
        body, _ = proxy_get(EXIT_CHECK, limit=8_000)
        payload = json.loads(body)
        if not isinstance(payload, dict) or payload.get("mullvad_exit_ip") is not True:
            _raise_stage_error(
                "exit_check",
                "Unverified Mullvad exit",
                error_type="exit_unverified",
                status_bucket="2xx",
                elapsed_ms=_elapsed_ms(started),
            )
    except StageError:
        raise
    except Exception as exc:
        err_type, bucket = _classify_exception(exc)
        _raise_stage_error(
            "exit_check",
            "Unverified Mullvad exit",
            error_type=err_type,
            status_bucket=bucket,
            elapsed_ms=_elapsed_ms(started),
        )


def verify_search_backend(provider, key):
    started = time.monotonic()
    if provider == "searxng":
        for method, path in (("GET", "/healthz"), ("HEAD", "/")):
            engine = HTTPConnection("127.0.0.1", 8988, timeout=2)
            try:
                try:
                    engine.request(method, path, headers={"X-Forwarded-For": "127.0.0.1"})
                    response = engine.getresponse()
                    response.read(4096)
                except TimeoutError:
                    _raise_stage_error(
                        "searxng_search",
                        "Search engine timed out",
                        error_type="timeout",
                        elapsed_ms=_elapsed_ms(started),
                        provider="searxng",
                    )
                except OSError:
                    _raise_stage_error(
                        "searxng_search",
                        "Search engine unavailable",
                        error_type="proxy_connect_error",
                        elapsed_ms=_elapsed_ms(started),
                        provider="searxng",
                    )
                except HTTPException:
                    _raise_stage_error(
                        "searxng_search",
                        "Search engine unavailable",
                        error_type="invalid_response",
                        elapsed_ms=_elapsed_ms(started),
                        provider="searxng",
                    )
                if 200 <= response.status <= 299:
                    return
                if method == "GET" and response.status in (404, 405):
                    continue
                _raise_stage_error(
                    "searxng_search",
                    "Search engine unavailable",
                    error_type="http_error",
                    status_bucket=status_to_bucket(response.status),
                    elapsed_ms=_elapsed_ms(started),
                    provider="searxng",
                )
            finally:
                engine.close()
        return

    if provider == "brave":
        if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{8,256}", key):
            _raise_stage_error(
                "brave_search",
                "Brave search API key not configured",
                error_type="auth_failed",
                status_bucket="none",
                elapsed_ms=_elapsed_ms(started),
                provider="brave",
            )
        return

    _raise_stage_error(
        "http_request",
        "Unsupported search provider",
        error_type="invalid_request",
        status_bucket="none",
        elapsed_ms=_elapsed_ms(started),
    )


def search(query, key, provider="brave"):
    verify_exit()
    if provider == "searxng":
        return search_searxng(query)
    started = time.monotonic()
    url = BRAVE_SEARCH + "?" + urlencode(
        {"q": query, "count": 5, "result_filter": "web", "text_decorations": "false"}
    )
    try:
        body, _ = proxy_get(url, headers=("Accept: application/json", f"X-Subscription-Token: {key}"))
        payload = json.loads(body)
        if not isinstance(payload, dict):
            raise ValueError("Invalid search response")
        web = payload.get("web", {})
        if not isinstance(web, dict):
            raise ValueError("Invalid search response")
        results = web.get("results", [])
        if not isinstance(results, list):
            raise ValueError("Invalid search response")
    except StageError:
        raise
    except Exception as exc:
        err_type, bucket = _classify_exception(exc)
        _raise_stage_error(
            "brave_search",
            "Brave search failed",
            error_type=err_type,
            status_bucket=bucket,
            elapsed_ms=_elapsed_ms(started),
            provider="brave",
        )
    return [
        {
            "url": item["url"][:2048],
            "title": unescape(item["title"])[:240],
            "snippet": unescape(item["description"])[:1200],
        }
        for item in results[:5]
        if isinstance(item, dict) and all(isinstance(item.get(field), str) for field in ("url", "title", "description"))
    ]


def search_searxng(query):
    # The engine is reachable only within the VPN namespace. POST keeps the
    # query out of access-log URLs. SearXNG sends its own traffic via SOCKS5h.
    started = time.monotonic()
    engine = HTTPConnection("127.0.0.1", 8988, timeout=12)
    try:
        try:
            engine.request(
                "POST", "/search",
                urlencode({"q": query, "format": "json", "categories": "general"}),
                {"Content-Type": "application/x-www-form-urlencoded", "X-Forwarded-For": "127.0.0.1"},
            )
            response = engine.getresponse()
            data = response.read(256_001)
        except TimeoutError:
            _raise_stage_error(
                "searxng_search",
                "Search engine timed out",
                error_type="timeout",
                elapsed_ms=_elapsed_ms(started),
                provider="searxng",
            )
        except OSError:
            _raise_stage_error(
                "searxng_search",
                "Search engine unavailable",
                error_type="proxy_connect_error",
                elapsed_ms=_elapsed_ms(started),
                provider="searxng",
            )
        except HTTPException:
            _raise_stage_error(
                "searxng_search",
                "Search engine unavailable",
                error_type="invalid_response",
                elapsed_ms=_elapsed_ms(started),
                provider="searxng",
            )
        if response.status != 200:
            _raise_stage_error(
                "searxng_search",
                "Search engine unavailable",
                error_type="http_error",
                status_bucket=status_to_bucket(response.status),
                elapsed_ms=_elapsed_ms(started),
                provider="searxng",
            )
        if len(data) > 256_000:
            _raise_stage_error(
                "searxng_search",
                "Search engine unavailable",
                error_type="size_limit",
                status_bucket="2xx",
                elapsed_ms=_elapsed_ms(started),
                provider="searxng",
            )
    finally:
        engine.close()

    try:
        payload = json.loads(data)
        if not isinstance(payload, dict) or not isinstance(payload.get("results"), list):
            raise ValueError("Invalid search response")
        results = payload["results"]
    except StageError:
        raise
    except Exception:
        _raise_stage_error(
            "searxng_search",
            "Search engine unavailable",
            error_type="invalid_response",
            status_bucket="2xx",
            elapsed_ms=_elapsed_ms(started),
            provider="searxng",
        )

    if not results and payload.get("unresponsive_engines"):
        _raise_stage_error(
            "searxng_search",
            "Search engines unavailable",
            error_type="engines_unresponsive",
            status_bucket="2xx",
            elapsed_ms=_elapsed_ms(started),
            provider="searxng",
        )
    return [
        {"url": item["url"][:2048], "title": unescape(item["title"])[:240],
         "snippet": unescape(item["content"])[:1200]}
        for item in results
        if isinstance(item, dict)
        and str(item.get("url", "")).startswith("https://")
        and all(isinstance(item.get(field), str) for field in ("url", "title", "content"))
    ][:5]


def validate_page(url):
    if not isinstance(url, str) or len(url) > 2048 or any(ord(char) < 33 for char in url):
        _raise_stage_error("page_validate", "Invalid page URL", error_type="invalid_url")
    try:
        target = urlsplit(url)
        port = target.port
    except ValueError:
        _raise_stage_error("page_validate", "Invalid page URL", error_type="invalid_url")
    name = (target.hostname or "").lower()
    expected_netloc = f"{name}:443" if port == 443 else name
    if (
        target.scheme != "https" or not name
        or target.username is not None or target.password is not None
        or (port is not None and port != 443)
        or target.netloc.lower() != expected_netloc
        or not re.fullmatch(r"(?=.{1,253}$)(?:[a-z0-9-]{1,63}\.)+[a-z][a-z0-9-]{1,62}", name)
        or name.endswith((".local", ".internal", ".localhost", ".home", ".test", ".invalid", ".onion", ".ts.net"))
    ):
        _raise_stage_error("page_validate", "Unsupported page URL", error_type="invalid_url")
    return name


def resolve_public_ipv4(name):
    started = time.monotonic()
    url = DNS_LOOKUP + "?" + urlencode({"name": name, "type": "A"})
    try:
        body, _ = proxy_get(url, headers=("Accept: application/dns-json",), limit=16_000)
        response = json.loads(body)
        if not isinstance(response, dict):
            raise ValueError("Invalid DNS response")
    except StageError:
        raise
    except Exception as exc:
        err_type, bucket = _classify_exception(exc)
        _raise_stage_error(
            "dns_lookup",
            "DNS lookup failed",
            error_type=err_type,
            status_bucket=bucket,
            elapsed_ms=_elapsed_ms(started),
        )

    if response.get("Status") != 0 or response.get("TC") is True:
        _raise_stage_error(
            "dns_lookup",
            "DNS lookup failed",
            error_type="dns_error",
            status_bucket="2xx",
            elapsed_ms=_elapsed_ms(started),
        )
    answer = response.get("Answer", [])
    if not isinstance(answer, list):
        _raise_stage_error(
            "dns_lookup",
            "DNS lookup failed",
            error_type="invalid_response",
            status_bucket="2xx",
            elapsed_ms=_elapsed_ms(started),
        )
    try:
        addresses = [
            ipaddress.IPv4Address(record["data"])
            for record in answer
            if isinstance(record, dict) and record.get("type") == 1
        ]
    except (ValueError, KeyError, TypeError):
        _raise_stage_error(
            "dns_lookup",
            "DNS lookup failed",
            error_type="invalid_response",
            status_bucket="2xx",
            elapsed_ms=_elapsed_ms(started),
        )
    if not addresses:
        _raise_stage_error(
            "dns_lookup",
            "DNS lookup failed",
            error_type="dns_error",
            status_bucket="2xx",
            elapsed_ms=_elapsed_ms(started),
        )
    if any(not ip.is_global or ip.is_multicast for ip in addresses):
        _raise_stage_error(
            "dns_lookup",
            "Page did not resolve exclusively to public addresses",
            error_type="non_public_ip",
            status_bucket="2xx",
            elapsed_ms=_elapsed_ms(started),
        )
    return str(addresses[0])


DEFAULT_READ_MAX_CHARS = 2400
MIN_READ_MAX_CHARS = 200
MAX_READ_MAX_CHARS = 6000


class PageText(HTMLParser):
    SKIP = {"head", "script", "style", "noscript", "template", "svg", "canvas", "iframe"}
    BREAK = {"p", "div", "br", "li", "article", "h1", "h2", "h3", "section", "main", "tr"}
    CODE = {"pre", "code"}

    def __init__(self):
        super().__init__()
        self.skipped = []
        self.code_stack = []
        self.parts = []

    def handle_starttag(self, tag, _):
        if tag in self.SKIP:
            self.skipped.append(tag)
            return
        if self.skipped:
            return
        if tag == "pre":
            if not self.code_stack:
                self.parts.append(("code", "\n"))
            self.code_stack.append("pre")
        elif tag == "code":
            self.code_stack.append("code")
        elif tag == "br" and self.code_stack:
            self.parts.append(("code", "\n"))
        elif tag in self.BREAK and not self.code_stack:
            self.parts.append(("prose", " "))

    def handle_endtag(self, tag):
        if self.skipped:
            if tag == self.skipped[-1]:
                self.skipped.pop()
            return
        if tag in self.CODE and self.code_stack and tag == self.code_stack[-1]:
            self.code_stack.pop()
            if tag == "pre" and not self.code_stack:
                self.parts.append(("code", "\n"))
        elif tag in self.BREAK and not self.code_stack:
            self.parts.append(("prose", " "))

    def handle_data(self, data):
        if not self.skipped:
            kind = "code" if self.code_stack else "prose"
            self.parts.append((kind, data))


def _normalize_html_parts(parts):
    merged = []
    for kind, text in parts:
        if not text:
            continue
        if merged and merged[-1][0] == kind:
            merged[-1] = (kind, merged[-1][1] + text)
        else:
            merged.append((kind, text))

    normalized = []
    for kind, text in merged:
        if kind == "prose":
            cleaned = re.sub(r"\s+", " ", text)
        else:
            cleaned = text.replace("\r\n", "\n").replace("\r", "\n")
            cleaned = re.sub(r"[ \t]+\n", "\n", cleaned)
            cleaned = re.sub(r"\n{3,}", "\n\n", cleaned)
        if cleaned:
            normalized.append((kind, cleaned))

    if not normalized:
        return ""

    if normalized[0][0] == "prose":
        normalized[0] = ("prose", normalized[0][1].lstrip())
    if normalized[-1][0] == "prose":
        normalized[-1] = ("prose", normalized[-1][1].rstrip())

    out = []
    for kind, chunk in normalized:
        if not chunk:
            continue
        if kind == "code" and chunk.startswith("\n") and out:
            out[-1] = out[-1].rstrip(" \t")
        elif kind == "prose" and out and out[-1].endswith("\n"):
            chunk = chunk.lstrip(" \t")
            if not chunk:
                continue
        out.append(chunk)

    result = "".join(out)
    result = re.sub(r"\n{3,}", "\n\n", result)
    return result.strip("\n")


def _normalize_plain_text(text):
    cleaned = text.replace("\r\n", "\n").replace("\r", "\n")
    cleaned = re.sub(r"[ \t]+\n", "\n", cleaned)
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned)
    return cleaned.strip("\n")


def read_page(url, max_chars=DEFAULT_READ_MAX_CHARS):
    if type(max_chars) is not int:
        _raise_stage_error("page_extract", "Invalid max_chars", error_type="invalid_request")
    clamped_max_chars = max(MIN_READ_MAX_CHARS, min(MAX_READ_MAX_CHARS, max_chars))
    name = validate_page(url)
    verify_exit()
    address = resolve_public_ipv4(name)
    fetch_started = time.monotonic()
    try:
        body, content_type = proxy_get(url, connect_to=f"::{address}:443", limit=512_000)
    except StageError:
        raise
    except Exception as exc:
        err_type, bucket = _classify_exception(exc)
        _raise_stage_error(
            "page_fetch",
            "Page fetch failed",
            error_type=err_type,
            status_bucket=bucket,
            elapsed_ms=_elapsed_ms(fetch_started),
        )

    extract_started = time.monotonic()
    if content_type not in (b"text/html", b"application/xhtml+xml", b"text/plain", b"text/markdown"):
        _raise_stage_error(
            "page_extract",
            "Unsupported page content",
            error_type="unsupported_content",
            status_bucket="2xx",
            elapsed_ms=_elapsed_ms(extract_started),
        )
    try:
        text = body.decode("utf-8", errors="replace")
        if content_type in (b"text/html", b"application/xhtml+xml"):
            extractor = PageText()
            extractor.feed(text)
            extractor.close()
            extracted = _normalize_html_parts(extractor.parts)
        else:
            extracted = _normalize_plain_text(text)
    except Exception:
        _raise_stage_error(
            "page_extract",
            "Page extraction failed",
            error_type="invalid_response",
            status_bucket="2xx",
            elapsed_ms=_elapsed_ms(extract_started),
        )
    excerpt = extracted[:clamped_max_chars]
    if not excerpt.strip():
        _raise_stage_error(
            "page_extract",
            "Empty page",
            error_type="empty_page",
            status_bucket="2xx",
            elapsed_ms=_elapsed_ms(extract_started),
        )
    return excerpt


class QuietHTTPServer(ThreadingHTTPServer):
    """ThreadingHTTPServer that never writes tracebacks or client addresses to stderr."""

    def handle_error(self, request, client_address):
        emit_diagnostic("stage_error", "http_server", error_type="unexpected_error")


def create_server(token, key, provider, bind="127.0.0.1", port=8754):
    slots = threading.BoundedSemaphore(4)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            # Never write private queries, result URLs, or headers to logs.
            pass

        def respond(self, status, data):
            body = json.dumps(data).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def setup(self):
            self.request.settimeout(3)
            super().setup()

        def do_POST(self):
            started = time.monotonic()
            endpoint = self.path.lstrip("/") if self.path in ("/search", "/read", "/status") else "unknown"
            authorized = hmac.compare_digest(
                self.headers.get("Authorization", "").encode(), f"Bearer {token}".encode()
            )
            if not authorized:
                emit_diagnostic(
                    "request_rejected",
                    "http_auth",
                    endpoint=endpoint,
                    error_type="auth_failed",
                    status_bucket="4xx",
                    elapsed_ms=_elapsed_ms(started),
                )
                self.respond(401, {})
                return
            if endpoint == "unknown":
                emit_diagnostic(
                    "request_rejected",
                    "http_route",
                    endpoint="unknown",
                    error_type="not_found",
                    status_bucket="4xx",
                    elapsed_ms=_elapsed_ms(started),
                )
                self.respond(404, {})
                return
            if not slots.acquire(blocking=False):
                emit_diagnostic(
                    "request_rejected",
                    "http_concurrency",
                    endpoint=endpoint,
                    error_type="concurrency_limit",
                    status_bucket="429",
                    elapsed_ms=_elapsed_ms(started),
                )
                self.respond(429, {})
                return
            ctx_token = _ENDPOINT_VAR.set(endpoint)
            try:
                try:
                    size = int(self.headers.get("Content-Length", "0"))
                    if size < 2 or size > 4096 or self.headers.get("Content-Type") != "application/json":
                        raise ValueError("Invalid request")
                    request = json.loads(self.rfile.read(size))
                    if not isinstance(request, dict):
                        raise ValueError("Invalid request")
                    if endpoint == "status":
                        check_backend = False
                        if "check_backend" in request and request["check_backend"] is not None:
                            if type(request["check_backend"]) is not bool:
                                raise ValueError("Invalid check_backend")
                            check_backend = request["check_backend"]
                    elif endpoint == "read":
                        target_url = request["url"]
                        max_chars = DEFAULT_READ_MAX_CHARS
                        if "max_chars" in request and request["max_chars"] is not None:
                            raw_max_chars = request["max_chars"]
                            if (
                                type(raw_max_chars) is not int
                                or raw_max_chars < MIN_READ_MAX_CHARS
                                or raw_max_chars > MAX_READ_MAX_CHARS
                            ):
                                raise ValueError("Invalid max_chars")
                            max_chars = raw_max_chars
                    elif endpoint == "search":
                        query = request["query"]
                        if not isinstance(query, str) or not query.strip() or len(query) > 400:
                            raise ValueError("Invalid query")
                except (ValueError, KeyError, TypeError, AttributeError):
                    _raise_stage_error(
                        "http_parse",
                        "Invalid request",
                        error_type="invalid_request",
                        status_bucket="5xx",
                        elapsed_ms=_elapsed_ms(started),
                    )

                safe_provider = _allow(provider, ALLOWED_PROVIDERS)
                if endpoint == "status":
                    verify_exit()
                    if check_backend:
                        verify_search_backend(provider, key)
                    result = {"mullvad": True, "provider": safe_provider}
                elif endpoint == "read":
                    result = {"excerpt": read_page(target_url, max_chars=max_chars)}
                else:
                    result = {"sources": search(query, key, provider)}
            except StageError as err:
                self.respond(
                    503,
                    {
                        "message": "Private search unavailable.",
                        "code": _allow(err.error_type, ALLOWED_ERROR_TYPES, "unexpected_error"),
                        "stage": _allow(err.stage, ALLOWED_STAGES, "http_request"),
                        "provider": _allow(provider, ALLOWED_PROVIDERS),
                    },
                )
                return
            except (ValueError, KeyError, TypeError, AttributeError, OSError, HTTPException, subprocess.SubprocessError) as exc:
                err_type, _ = _classify_exception(exc)
                emit_diagnostic(
                    "stage_error",
                    "http_request",
                    endpoint=endpoint,
                    error_type=err_type,
                    status_bucket="5xx",
                    elapsed_ms=_elapsed_ms(started),
                )
                self.respond(503, {"message": "Private search unavailable."})
                return
            finally:
                _ENDPOINT_VAR.reset(ctx_token)
                slots.release()

            emit_diagnostic(
                "request_ok",
                "http_request",
                endpoint=endpoint,
                status_bucket="2xx",
                elapsed_ms=_elapsed_ms(started),
                provider=provider if endpoint == "search" else None,
                result_count=len(result["sources"]) if endpoint == "search" else None,
            )
            self.respond(200, result)

    server = QuietHTTPServer((bind, port), Handler)
    server._slots = slots
    return server


def serve(token, key, provider, bind="127.0.0.1"):
    emit_diagnostic("worker_start", "startup", provider=provider)
    create_server(token, key, provider, bind=bind).serve_forever()


if __name__ == "__main__":
    worker_token = os.environ.get("CONDUIT_CHAT_SEARCH_TOKEN", "")
    search_key = os.environ.get("BRAVE_SEARCH_API_KEY", "")
    provider = os.environ.get("CONDUIT_CHAT_SEARCH_PROVIDER", "brave")
    if not re.fullmatch(r"[0-9a-f]{64}", worker_token):
        raise SystemExit("Set a random 64-character hex worker token.")
    if provider not in ("brave", "searxng"):
        raise SystemExit("Select brave or searxng in CONDUIT_CHAT_SEARCH_PROVIDER.")
    if provider == "brave" and not re.fullmatch(r"[A-Za-z0-9_.-]{8,256}", search_key):
        raise SystemExit("Set the Brave Search API key.")
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    serve(worker_token, search_key, provider, os.environ.get("CONDUIT_CHAT_SEARCH_BIND", "127.0.0.1"))

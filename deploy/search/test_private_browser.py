import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

SEARCH_DIR = Path(__file__).resolve().parent
PRIVATE_BROWSER = SEARCH_DIR / "private-browser"
BROWSER_PROXY = SEARCH_DIR / "browser-proxy"


def make_executable(path: Path, content: str = "#!/bin/sh\nexit 0\n"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return path


class PrivateBrowserLauncherTest(unittest.TestCase):
    def run_bash(self, script: str, env_overrides=None):
        env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": os.environ.get("HOME", "/tmp"),
        }
        if env_overrides:
            env.update(env_overrides)
        return subprocess.run(
            ["bash", "-c", script],
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
        )

    def test_bash_syntax_valid_for_launcher_and_proxy(self):
        for path in (PRIVATE_BROWSER, BROWSER_PROXY):
            res = subprocess.run(["bash", "-n", str(path)], capture_output=True, text=True, timeout=5)
            self.assertEqual(res.returncode, 0, msg=f"{path.name}: {res.stderr}")

    def test_unknown_cli_args_fail_closed(self):
        res = subprocess.run([str(PRIVATE_BROWSER), "--bogus"], capture_output=True, text=True, timeout=5)
        self.assertEqual(res.returncode, 2)
        self.assertIn("Usage:", res.stderr)

    def test_private_browser_bin_accepts_valid_and_fails_closed_on_invalid_or_snap_or_chrome(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            good_ff = make_executable(root / "opt" / "firefox" / "firefox", "#!/bin/sh\necho firefox\n")
            snap_stub = make_executable(root / "bin" / "firefox", "#!/bin/sh\nexec /snap/bin/firefox \"$@\"\n")
            chrome_bin = make_executable(root / "bin" / "chromium-browser", "#!/bin/sh\necho chrome\n")
            fallback_ff = make_executable(root / "fallback" / "firefox", "#!/bin/sh\necho fallback\n")

            # Valid PRIVATE_BROWSER_BIN resolves to canonical path
            res = self.run_bash(
                f'source "{PRIVATE_BROWSER}"; _BROWSER_FALLBACK_PATHS=("{fallback_ff}"); resolve_browser_bin',
                env_overrides={"PRIVATE_BROWSER_BIN": str(good_ff)},
            )
            self.assertEqual(res.returncode, 0, msg=res.stderr)
            self.assertEqual(res.stdout.strip(), str(good_ff.resolve()))

            # Invalid / missing / Snap stub / Chromium PRIVATE_BROWSER_BIN MUST fail closed (never fall back)
            for bad in (str(root / "missing-firefox"), str(root / "opt"), str(snap_stub), str(chrome_bin)):
                res = self.run_bash(
                    f'source "{PRIVATE_BROWSER}"; _BROWSER_FALLBACK_PATHS=("{fallback_ff}"); resolve_browser_bin',
                    env_overrides={"PRIVATE_BROWSER_BIN": bad},
                )
                self.assertNotEqual(res.returncode, 0, msg=f"Expected rejection for {bad}")
                self.assertEqual(res.stdout.strip(), "")

    def test_path_discovery_skips_ubuntu_snap_wrapper_and_uses_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fake_path = root / "pathbin"
            # Mock Ubuntu /usr/bin/firefox snap wrapper in PATH
            make_executable(fake_path / "firefox", "#!/bin/sh\nexec /snap/bin/firefox \"$@\"\n")
            fallback_ff = make_executable(root / "unwrapped" / "firefox", "#!/bin/sh\necho ok\n")

            res = self.run_bash(
                f'source "{PRIVATE_BROWSER}"; _BROWSER_FALLBACK_PATHS=("{fallback_ff}"); resolve_browser_bin',
                env_overrides={"PATH": f"{fake_path}:/usr/bin:/bin"},
            )
            self.assertEqual(res.returncode, 0, msg=res.stderr)
            self.assertEqual(res.stdout.strip(), str(fallback_ff.resolve()))

    def test_build_bwrap_args_mounts_usr_directly_and_external_under_opt_firefox(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bridge = root / "bridge"
            (bridge / "result").mkdir(parents=True)

            # External binary -> binds dirname to /opt/firefox and executes /opt/firefox/firefox
            res = self.run_bash(
                f'source "{PRIVATE_BROWSER}"; build_bwrap_args "/opt/custom-ff/firefox" "{bridge}" 1 "{root}" "wayland-0"; '
                'printf "ARGS:%s\\n" "${BWRAP_ARGS[*]}"; printf "CMD:%s\\n" "${BROWSER_ARGS[*]}"'
            )
            self.assertEqual(res.returncode, 0, msg=res.stderr)
            self.assertIn("--unshare-all", res.stdout)
            self.assertIn("--clearenv", res.stdout)
            self.assertIn("--die-with-parent", res.stdout)
            self.assertIn("--new-session", res.stdout)
            self.assertIn("--ro-bind /opt/custom-ff /opt/firefox", res.stdout)
            self.assertIn(f"--bind {bridge}/result /result", res.stdout)
            self.assertIn("CMD:/opt/firefox/firefox --no-remote --profile /home/browser/profile --headless --screenshot /result/check.png", res.stdout)

            # /usr binary -> executes directly without /opt/firefox bind
            res_usr = self.run_bash(
                f'source "{PRIVATE_BROWSER}"; build_bwrap_args "/usr/lib/firefox/firefox" "{bridge}" 1 "{root}" "wayland-0"; '
                'printf "ARGS:%s\\n" "${BWRAP_ARGS[*]}"; printf "CMD:%s\\n" "${BROWSER_ARGS[*]}"'
            )
            self.assertEqual(res_usr.returncode, 0, msg=res_usr.stderr)
            self.assertNotIn("/opt/firefox", res_usr.stdout)
            self.assertIn("CMD:/usr/lib/firefox/firefox --no-remote --profile /home/browser/profile --headless --screenshot /result/check.png", res_usr.stdout)

    def test_wayland_display_validation_rejects_traversal_and_missing_socket(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bridge = root / "bridge"
            bridge.mkdir()
            for bad_wayland in ("../wayland-0", "wayland-0/evil", "wayland-0"):
                res = self.run_bash(
                    f'source "{PRIVATE_BROWSER}"; build_bwrap_args "/usr/lib/firefox/firefox" "{bridge}" 0 "{root}" "{bad_wayland}"'
                )
                self.assertNotEqual(res.returncode, 0, msg=f"Expected rejection for {bad_wayland}")

    def test_transport_validation_fails_closed_on_traversal_and_bad_runtime(self):
        # Traversal / flag injection in PRIVATE_BROWSER_NETNS
        for bad_netns in ("../evil", "--flag", "bad name"):
            res = self.run_bash(
                f'source "{PRIVATE_BROWSER}"; resolve_transport',
                env_overrides={"PRIVATE_BROWSER_NETNS": bad_netns},
            )
            self.assertNotEqual(res.returncode, 0, msg=f"Expected netns rejection for {bad_netns}")

        # Disallowed runtime
        res = self.run_bash(
            f'source "{PRIVATE_BROWSER}"; resolve_transport',
            env_overrides={"PRIVATE_BROWSER_RUNTIME": "sh"},
        )
        self.assertNotEqual(res.returncode, 0)

        # Invalid container name
        res = self.run_bash(
            f'source "{PRIVATE_BROWSER}"; resolve_transport',
            env_overrides={"PRIVATE_BROWSER_RUNTIME": "podman", "PRIVATE_BROWSER_CONTAINER": "../bad"},
        )
        self.assertNotEqual(res.returncode, 0)

        # browser-proxy fails closed when env vars are invalid/missing
        res_proxy = subprocess.run(
            [str(BROWSER_PROXY)],
            env={"PATH": "/usr/bin:/bin", "PRIVATE_BROWSER_MODE": "container", "PRIVATE_BROWSER_RUNTIME": "evil"},
            capture_output=True,
            text=True,
            timeout=5,
        )
        self.assertNotEqual(res_proxy.returncode, 0)


if __name__ == "__main__":
    unittest.main()

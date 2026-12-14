#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

root="${PRIVATECONDUIT_RELEASE_ROOT:-$HOME/.local/share/privateconduit}"
repo="${PRIVATECONDUIT_SOURCE_REPO:-$HOME/Projects/PrivateConduit-Testing}"
node_bin="${PRIVATECONDUIT_NODE:-$HOME/.local/bin/node}"
python3_bin="${PRIVATECONDUIT_PYTHON:-$(command -v python3 || true)}"
export PATH="$(dirname "$node_bin"):$PATH"

usage() {
    cat <<'TEXT'
privateconduit-release status
privateconduit-release test <testing-branch-commit>
privateconduit-release promote <running-testing-commit>
privateconduit-release rollback
TEXT
}

git_repo() { git -C "$repo" "$@"; }

channel_head() {
    local channel="$1"
    if [[ -r "$root/channels/$channel/dist/frontend/release.json" ]]; then
        jq -r .commit "$root/channels/$channel/dist/frontend/release.json"
    fi
}

resolve_chromium() {
    if [[ -n "${CONDUIT_TEST_CHROMIUM:-}" ]]; then
        if [[ -f "$CONDUIT_TEST_CHROMIUM" && -x "$CONDUIT_TEST_CHROMIUM" ]]; then
            printf '%s\n' "$CONDUIT_TEST_CHROMIUM"
            return 0
        fi
        echo "CONDUIT_TEST_CHROMIUM is not an executable file: $CONDUIT_TEST_CHROMIUM" >&2
        return 1
    fi

    if [[ "${PLAYWRIGHT_BROWSERS_PATH:-}" != "0" ]]; then
        local pw_cache="${PLAYWRIGHT_BROWSERS_PATH:-${XDG_CACHE_HOME:-$HOME/.cache}/ms-playwright}"
        local pattern candidate
        local -a matches=()
        if [[ -d "$pw_cache" ]]; then
            for pattern in \
                "$pw_cache/chromium-*/chrome-linux64/chrome" \
                "$pw_cache/chromium-*/chrome-linux/chrome" \
                "$pw_cache/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell" \
                "$pw_cache/chromium_headless_shell-*/chrome-linux/headless_shell"; do
                matches=()
                while IFS= read -r candidate; do
                    [[ -f "$candidate" && -x "$candidate" ]] && matches+=("$candidate")
                done < <(compgen -G "$pattern" | sort -Vr || true)
                if [[ ${#matches[@]} -gt 0 ]]; then
                    printf '%s\n' "${matches[0]}"
                    return 0
                fi
            done
        fi
    fi

    local bin resolved
    for bin in chromium chromium-browser google-chrome-stable google-chrome; do
        resolved="$(command -v "$bin" 2>/dev/null || true)"
        if [[ -n "$resolved" && -f "$resolved" && -x "$resolved" ]]; then
            printf '%s\n' "$resolved"
            return 0
        fi
    done
    for resolved in /usr/bin/chromium /usr/bin/chromium-browser /usr/bin/google-chrome-stable /usr/bin/google-chrome; do
        if [[ -f "$resolved" && -x "$resolved" ]]; then
            printf '%s\n' "$resolved"
            return 0
        fi
    done

    echo "No Playwright Chromium or system Chromium binary found. Install Chromium ('pnpm exec playwright install chromium') or set CONDUIT_TEST_CHROMIUM=/path/to/chrome." >&2
    return 1
}

run_playwright_replay() {
    local staging="$1" chromium_bin="$2"
    local e2e_workers="${CONDUIT_E2E_WORKERS:-4}"
    local pw_browsers="${PLAYWRIGHT_BROWSERS_PATH:-${XDG_CACHE_HOME:-$HOME/.cache}/ms-playwright}"
    local -a mullvad_unsets=()
    local var_name
    while IFS= read -r var_name; do
        [[ -n "$var_name" ]] && mullvad_unsets+=(-u "$var_name")
    done < <(compgen -v CONDUIT_MULLVAD_ || true)
    mkdir -p "$staging/e2e-config" "$staging/e2e-artifacts" "$staging/xdg-cache"
    env \
        -u CONDUIT_PIN_HASH \
        -u CONDUIT_DEPLOYMENT_CHANNEL \
        -u CONDUIT_ALLOWED_ROOTS \
        -u CONDUIT_ALLOW_SENSITIVE_FILES \
        -u OPENCODE_SERVER_PASSWORD \
        -u CONDUIT_CHAT_NODECODE_API_KEY \
        -u CONDUIT_CHAT_OPENCODE_URL \
        -u CONDUIT_CHAT_OPENCODE_PASSWORD \
        -u CONDUIT_CHAT_SEARCH_URL \
        -u CONDUIT_CHAT_SEARCH_TOKEN \
        -u CONDUIT_CHAT_VOICE_PORT \
        -u CONDUIT_CHAT_LOCAL_MODEL_PORT \
        -u CONDUIT_CHAT_LOCAL_MODEL_ID \
        -u CONDUIT_MULLVAD_SEARCH_URL \
        -u CONDUIT_MULLVAD_SEARCH_TOKEN \
        -u CONDUIT_MULLVAD_MCP_BRIDGE \
        -u CONDUIT_MULLVAD_MCP_SOCK \
        -u CONDUIT_MULLVAD_MCP_PORT \
        -u CONDUIT_MULLVAD_WIREGUARD_FILE \
        "${mullvad_unsets[@]}" \
        CONDUIT_CONFIG_DIR="$staging/e2e-config" \
        CONDUIT_TEST_CHROMIUM="$chromium_bin" \
        PLAYWRIGHT_BROWSERS_PATH="$pw_browsers" \
        XDG_CACHE_HOME="$staging/xdg-cache" \
        NO_COLOR=1 \
        timeout -k 10s 300s \
        pnpm exec playwright test \
            --config test/e2e/playwright-replay.config.ts \
            --reporter=line \
            --workers="$e2e_workers" \
            --global-timeout=240000 \
            --output="$staging/e2e-artifacts" \
            test/e2e/specs/conversation.spec.ts \
            test/e2e/specs/pin-page.spec.ts \
            test/e2e/specs/smoke.spec.ts \
            test/e2e/specs/chat.spec.ts \
            test/e2e/specs/chat-lifecycle.spec.ts \
            test/e2e/specs/sessions.spec.ts \
            test/e2e/specs/client-recovery.spec.ts \
            test/e2e/specs/terminal.spec.ts \
            test/e2e/specs/permissions.spec.ts \
            test/e2e/specs/track3-ux-privacy.spec.ts \
            test/e2e/specs/track4-workspace.spec.ts \
            test/e2e/specs/coding-workflows.spec.ts \
            test/e2e/specs/privacy-ux-and-audit.spec.ts \
            test/e2e/specs/v2-liquid-glass.spec.ts \
            test/e2e/specs/v2-pruned-ui.spec.ts \
            test/e2e/specs/v2-code-research-mullvad.spec.ts \
            </dev/null
}

smoke_http() {
    local url="$1"
    shift
    curl -q -sS --proto =http --noproxy '*' --connect-timeout 1 --max-time 2 \
        -w '\n%{http_code}' "$@" "$url" 2>/dev/null
}

smoke_check_chat_payload() {
    local body="$1"
    jq -e '
        .enabled == true
        and .contextEnabled == true
        and (.models | type == "array" and length >= 1)
        and (.conversations | type == "array")
    ' >/dev/null 2>&1 <<<"$body"
}

smoke_authenticated_chat() {
    local channel="$1" origin="$2" pin_file="$3"
    local owner mode cookie_jar="" auth_code resp code body
    if [[ ! -f "$pin_file" || ! -r "$pin_file" ]]; then
        echo "Authenticated Chat check failed on $channel." >&2
        return 1
    fi
    owner="$(stat -c '%u' "$pin_file" 2>/dev/null || true)"
    mode="$(stat -c '%a' "$pin_file" 2>/dev/null || true)"
    if [[ "$owner" != "$(id -u)" || ( "$mode" != "600" && "$mode" != "400" ) ]]; then
        echo "Authenticated Chat check failed on $channel." >&2
        return 1
    fi
    cookie_jar="$(mktemp)"
    auth_code="$(
        jq -cn --rawfile p "$pin_file" '{pin: ($p | sub("[\r\n]+$"; ""))}' |
            curl -q -sS --proto =http --noproxy '*' --connect-timeout 1 --max-time 2 \
                -H 'Content-Type: application/json' \
                --data-binary @- \
                -c "$cookie_jar" -o /dev/null -w '%{http_code}' \
                "$origin/auth" 2>/dev/null || true
    )"
    if [[ "$auth_code" != "200" ]]; then
        rm -f -- "$cookie_jar"
        echo "Authenticated Chat check failed on $channel." >&2
        return 1
    fi
    resp="$(smoke_http "$origin/api/chat" -b "$cookie_jar" || true)"
    rm -f -- "$cookie_jar"
    code="${resp##*$'\n'}"
    body="${resp%$'\n'*}"
    if [[ "$code" != "200" ]] || ! smoke_check_chat_payload "$body"; then
        echo "Authenticated Chat check failed on $channel." >&2
        return 1
    fi
}

smoke_ws_code() {
    local url="$1" origin="$2"
    shift 2
    curl -q -sS --http1.1 --proto =http --noproxy '*' --connect-timeout 1 --max-time 1 \
        -H "Origin: $origin" \
        -H 'Connection: Upgrade' \
        -H 'Upgrade: websocket' \
        -H 'Sec-WebSocket-Version: 13' \
        -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
        "$@" \
        -o /dev/null -w '%{http_code}' \
        "$url" 2>/dev/null || true
}

smoke_static_assets() {
    local origin="$1" html_body="$2"
    local asset_path resp code body

    # Verify service worker is served
    resp="$(smoke_http "$origin/sw.js" || true)"
    code="${resp##*$'\n'}"
    body="${resp%$'\n'*}"
    [[ "$code" == "200" && -n "$body" ]] || return 1

    # Extract and probe hashed JS and CSS bundles referenced from index.html
    local found_asset=0
    while IFS= read -r asset_path; do
        [[ -n "$asset_path" ]] || continue
        resp="$(smoke_http "$origin$asset_path" || true)"
        code="${resp##*$'\n'}"
        body="${resp%$'\n'*}"
        [[ "$code" == "200" && -n "$body" ]] || return 1
        found_asset=1
    done < <(grep -oE '/assets/[A-Za-z0-9._-]+\.(js|css)' <<<"$html_body" | sort -u | head -n 4 || true)

    [[ "$found_asset" -eq 1 ]]
}

smoke_once() {
    local channel="$1" commit="$2" port="$3" origin="$4" access_mode="$5" has_pin="$6" projects_status="$7"
    local resp code body index_body="" ws_code

    resp="$(smoke_http "$origin/release.json" || true)"
    code="${resp##*$'\n'}"
    body="${resp%$'\n'*}"
    [[ "$code" == "200" ]] &&
        jq -e --arg sha "$commit" --arg channel "$channel" '.commit == $sha and .channel == $channel' >/dev/null 2>&1 <<<"$body" ||
        return 1

    resp="$(smoke_http "$origin/health" || true)"
    code="${resp##*$'\n'}"
    body="${resp%$'\n'*}"
    [[ "$code" == "200" ]] &&
        jq -e --argjson expected "$has_pin" '.ok == true and .pinEnabled == $expected' >/dev/null 2>&1 <<<"$body" ||
        return 1

    resp="$(smoke_http "$origin/info" || true)"
    code="${resp##*$'\n'}"
    body="${resp%$'\n'*}"
    [[ "$code" == "200" ]] &&
        jq -e '(.version | type == "string") and (.version | length > 0)' >/dev/null 2>&1 <<<"$body" ||
        return 1

    resp="$(smoke_http "$origin/api/auth/status" || true)"
    code="${resp##*$'\n'}"
    body="${resp%$'\n'*}"
    [[ "$code" == "200" ]] &&
        jq -e --argjson expected "$has_pin" '.hasPin == $expected and .authenticated == ($expected | not)' >/dev/null 2>&1 <<<"$body" ||
        return 1

    resp="$(smoke_http "$origin/api/projects" || true)"
    code="${resp##*$'\n'}"
    body="${resp%$'\n'*}"
    [[ "$code" == "$projects_status" ]] || return 1
    local coding_slug=""
    if [[ "$projects_status" == "200" ]]; then
        jq -e '.projects | type == "array"' >/dev/null 2>&1 <<<"$body" || return 1
        coding_slug="$(jq -r '([.projects[] | select(.status == "ready" or .status == "registering")][0].slug // .projects[0].slug) // empty' <<<"$body" 2>/dev/null || true)"
    fi

    if [[ "$access_mode" == "tailnet" ]]; then
        resp="$(smoke_http "$origin/api/status" || true)"
        code="${resp##*$'\n'}"
        body="${resp%$'\n'*}"
        [[ "$code" == "200" ]] &&
            jq -e '.ok == true and (.projects | type == "array")' >/dev/null 2>&1 <<<"$body" ||
            return 1

        if [[ -n "$coding_slug" && "$coding_slug" =~ ^[A-Za-z0-9._-]+$ ]]; then
            resp="$(smoke_http "$origin/p/$coding_slug/api/status" || true)"
            code="${resp##*$'\n'}"
            body="${resp%$'\n'*}"
            [[ "$code" == "200" ]] &&
                jq -e '.status == "ready" or .status == "registering" or .status == "error"' >/dev/null 2>&1 <<<"$body" ||
                return 1

            ws_code="$(smoke_ws_code "$origin/p/$coding_slug/ws" "$origin")"
            [[ "$ws_code" == "101" ]] || return 1
        fi

        resp="$(smoke_http "$origin/api/chat" || true)"
        code="${resp##*$'\n'}"
        body="${resp%$'\n'*}"
        [[ "$code" == "200" ]] && smoke_check_chat_payload "$body" || return 1

        resp="$(smoke_http "$origin/chat" || true)"
        code="${resp##*$'\n'}"
        index_body="${resp%$'\n'*}"
        [[ "$code" == "200" ]] || return 1
    else
        resp="$(smoke_http "$origin/api/status" || true)"
        code="${resp##*$'\n'}"
        body="${resp%$'\n'*}"
        [[ "$code" == "401" ]] &&
            jq -e '.error.code == "AUTH_REQUIRED"' >/dev/null 2>&1 <<<"$body" ||
            return 1

        resp="$(smoke_http "$origin/p/_smoke/api/status" || true)"
        code="${resp##*$'\n'}"
        body="${resp%$'\n'*}"
        [[ "$code" == "401" ]] &&
            jq -e '.error.code == "AUTH_REQUIRED"' >/dev/null 2>&1 <<<"$body" ||
            return 1

        resp="$(smoke_http "$origin/api/chat" || true)"
        code="${resp##*$'\n'}"
        body="${resp%$'\n'*}"
        [[ "$code" == "401" ]] &&
            jq -e '.error.code == "AUTH_REQUIRED"' >/dev/null 2>&1 <<<"$body" ||
            return 1

        resp="$(smoke_http "$origin/chat" || true)"
        code="${resp##*$'\n'}"
        [[ "$code" == "302" ]] || return 1

        resp="$(smoke_http "$origin/auth" || true)"
        code="${resp##*$'\n'}"
        index_body="${resp%$'\n'*}"
        [[ "$code" == "200" ]] || return 1

        # Unauthenticated WS upgrade must be rejected in pin mode
        ws_code="$(smoke_ws_code "$origin/p/_smoke/ws" "$origin")"
        [[ "$ws_code" != "101" ]] || return 1
    fi

    smoke_static_assets "$origin" "$index_body" || return 1

    ss -H -ltn "sport = :$port" |
        awk '$4 == "127.0.0.1:" port { good++ } END { exit !(NR == 1 && good == 1) }' port="$port"
}

smoke() {
    local channel="$1" commit="$2" port=2645 has_pin=true projects_status=401
    local access_mode=pin
    if [[ -r "$HOME/.config/privateconduit/access-mode" ]]; then
        access_mode="$(<"$HOME/.config/privateconduit/access-mode")"
    fi
    case "$access_mode" in
        pin) ;;
        tailnet) has_pin=false; projects_status=200 ;;
        *) echo "Invalid PrivateConduit access mode." >&2; return 1 ;;
    esac
    [[ "$channel" != testing ]] || port=2646
    local origin="http://127.0.0.1:$port"
    local ready=0
    for _ in {1..30}; do
        if smoke_once "$channel" "$commit" "$port" "$origin" "$access_mode" "$has_pin" "$projects_status"; then
            ready=1
            break
        fi
        sleep 0.5
    done
    if [[ "$ready" -ne 1 ]]; then
        echo "Health, authentication, Chat, or Coding check failed on $channel." >&2
        return 1
    fi
    if [[ "$access_mode" == "pin" ]]; then
        local pin_file="${PRIVATECONDUIT_SMOKE_PIN_FILE:-}"
        if [[ -z "$pin_file" && -e "$HOME/.config/privateconduit/smoke-pin" ]]; then
            pin_file="$HOME/.config/privateconduit/smoke-pin"
        fi
        if [[ -n "$pin_file" ]]; then
            smoke_authenticated_chat "$channel" "$origin" "$pin_file"
        else
            echo "WARNING: smoke-pin not found ($HOME/.config/privateconduit/smoke-pin); skipping authenticated Chat smoke on $channel." >&2
        fi
    fi
}

set_link() {
    local link="$1" target="$2" stage="${1}.next.$$"
    ln -s "$target" "$stage"
    mv -Tf "$stage" "$link"
}

active_staging=""

cleanup_staging() {
    local dir="${active_staging:-}"
    active_staging=""
    [[ -n "$dir" && -d "$dir" ]] || return 0
    # Preserve only verification.log on failed builds; remove heavy source/node_modules/artifacts.
    find "$dir" -mindepth 1 -maxdepth 1 ! -name 'verification.log' -exec rm -rf -- {} + 2>/dev/null || true
    if [[ ! -f "$dir/verification.log" ]]; then
        rmdir "$dir" 2>/dev/null || true
    fi
}

prune_releases() {
    local keep="${PRIVATECONDUIT_KEEP_RELEASES:-5}"
    [[ "$keep" =~ ^[0-9]+$ ]] || keep=5
    local -A pinned=()
    local ch link_target rel_dir
    for ch in production testing previous-production; do
        if [[ -L "$root/channels/$ch" ]]; then
            link_target="$(readlink -f "$root/channels/$ch" 2>/dev/null || true)"
            if [[ -n "$link_target" ]]; then
                rel_dir="$(dirname "$link_target")"
                pinned["$rel_dir"]=1
            fi
        fi
    done

    local -a verified_dirs=()
    while IFS= read -r rel_dir; do
        [[ -n "$rel_dir" ]] && verified_dirs+=("$rel_dir")
    done < <(
        for v in "$root/releases"/*/verified; do
            [[ -f "$v" ]] || continue
            d="$(dirname "$v")"
            printf '%s\t%s\n' "$(stat -c '%Y' "$v" 2>/dev/null || echo 0)" "$d"
        done | sort -rn | cut -f2-
    )

    local idx=0
    for rel_dir in "${verified_dirs[@]}"; do
        if (( idx < keep )); then
            pinned["$rel_dir"]=1
        fi
        idx=$((idx + 1))
    done

    local entry
    for entry in "$root/releases"/*; do
        [[ -d "$entry" ]] || continue
        if [[ -z "${pinned[$entry]:-}" ]]; then
            rm -rf -- "$entry"
        fi
    done
}

switch_channel() {
    local channel="$1" target="$2" unit="$3"
    local link="$root/channels/$channel" previous
    previous="$(readlink "$link" || true)"
    set_link "$link" "$target"
    if systemctl --user restart "$unit" && smoke "$channel" "$(basename "$(dirname "$target")")"; then
        return 0
    fi
    if [[ -n "$previous" ]]; then
        set_link "$link" "$previous"
        if ! systemctl --user restart "$unit" || ! smoke "$channel" "$(basename "$(dirname "$previous")")"; then
            echo "CRITICAL: Rollback smoke check failed on $channel ($previous)." >&2
        fi
    fi
    return 1
}

refresh_refs() {
    git_repo fetch origin refs/heads/testing:refs/remotes/origin/testing refs/heads/main:refs/remotes/origin/main
}

build_release() {
    local sha="$1" release="$root/releases/$1" staging chromium_bin
    [[ ! -f "$release/verified" ]] || return 0
    [[ -n "$python3_bin" && -x "$python3_bin" ]] || {
        echo "python3 is required to run Python worker tests (set PRIVATECONDUIT_PYTHON if non-standard)." >&2
        return 1
    }
    chromium_bin="$(resolve_chromium)"
    staging="$(mktemp -d "$root/releases/.build.XXXXXXXX")"
    active_staging="$staging"
    trap cleanup_staging EXIT
    echo "Building $sha. Logs are in $staging/verification.log"
    if ! (
        mkdir "$staging/source" &&
        git_repo archive "$sha" | tar -x -C "$staging/source" &&
        cd "$staging/source" &&
        pnpm install --frozen-lockfile &&
        pnpm check &&
        pnpm lint &&
        pnpm test:unit &&
        "$python3_bin" -B -m unittest discover -s deploy/search -v &&
        "$python3_bin" -B -m unittest discover -s deploy/chat/voice -v &&
        pnpm build &&
        pnpm exec vitest run --config vitest.build.config.ts &&
        env -u OPENCODE_SERVER_PASSWORD -u CONDUIT_ALLOWED_ROOTS -u CONDUIT_ALLOW_SENSITIVE_FILES \
            pnpm exec vitest run --config vitest.integration.config.ts \
            --exclude test/integration/media-generation.integration.ts &&
        run_playwright_replay "$staging" "$chromium_bin" &&
        "$node_bin" "$staging/source/deploy/privateconduit/stamp.mjs" "$staging" "$sha" &&
        touch "$staging/verified"
    ) >"$staging/verification.log" 2>&1; then
        tail -50 "$staging/verification.log" >&2
        cleanup_staging
        echo "Build failed. Both running apps keep their current release." >&2
        return 1
    fi
    # Node resolution follows each release's own frozen dependencies.
    mv -T "$staging" "$release"
    active_staging=""
    prune_releases
    echo "Verification logs are in $release/verification.log"
}

main() {
    mkdir -p "$root/releases" "$root/channels"
    exec 8>"$root/release.lock"
    flock -n 8 || { echo "Another release operation is running." >&2; exit 1; }

    case "${1:-}" in
        status)
            printf 'Production  %s\nTesting     %s\n' "$(channel_head production)" "$(channel_head testing)"
            ;;
        test|promote)
            [[ $# == 2 && "$2" =~ ^[0-9a-f]{7,40}$ ]] || { usage; exit 2; }
            refresh_refs
            local sha release previous
            sha="$(git_repo rev-parse --verify "$2^{commit}")"
            [[ "$sha" == "$(git_repo rev-parse origin/testing)" ]] ||
                { echo "Push this commit to GitHub testing first." >&2; exit 1; }
            release="$root/releases/$sha"
            if [[ "$1" == test ]]; then
                build_release "$sha"
                switch_channel testing "$release/testing" privateconduit-testing.service
                echo "Testing is running $sha."
                exit 0
            fi
            [[ -f "$release/verified" && "$sha" == "$(channel_head testing)" ]] ||
                { echo "Deploy and review this exact commit on Testing first." >&2; exit 1; }
            smoke testing "$sha"
            git_repo merge-base --is-ancestor origin/main "$sha" ||
                { echo "GitHub main has diverged. Reconcile it on testing first." >&2; exit 1; }
            previous="$(readlink "$root/channels/production" || true)"
            switch_channel production "$release/production" conduit-iphone-preview.service
            if ! git_repo push origin "$sha:refs/heads/main"; then
                if [[ -n "$previous" ]]; then
                    set_link "$root/channels/production" "$previous"
                    if systemctl --user restart conduit-iphone-preview.service && smoke production "$(basename "$(dirname "$previous")")"; then
                        echo "GitHub rejected promotion. Restored the previous running release." >&2
                    else
                        echo "CRITICAL: GitHub rejected promotion and rollback smoke check failed on production." >&2
                    fi
                else
                    echo "GitHub rejected promotion. No previous release to restore." >&2
                fi
                exit 1
            fi
            if [[ -n "$previous" && "$previous" != "$release/production" ]]; then
                set_link "$root/channels/previous-production" "$previous"
            fi
            prune_releases
            echo "Production is running $sha and GitHub main matches."
            ;;
        rollback)
            local previous
            previous="$(readlink "$root/channels/previous-production")"
            switch_channel production "$previous" conduit-iphone-preview.service
            echo "Production rolled back to $(channel_head production). GitHub main was preserved for a forward fix."
            ;;
        *) usage; exit 2 ;;
    esac
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    main "$@"
fi

#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

root="${PRIVATECONDUIT_RELEASE_ROOT:-$HOME/.local/share/privateconduit}"
repo="${PRIVATECONDUIT_SOURCE_REPO:-$HOME/Projects/conduit-opencode}"
node_bin="${PRIVATECONDUIT_NODE:-$HOME/.local/bin/node}"
export PATH="$(dirname "$node_bin"):$PATH"

usage() {
    cat <<'TEXT'
privateconduit-release status
privateconduit-release test <testing-branch-commit>
privateconduit-release promote <running-testing-commit>
privateconduit-release rollback
TEXT
}

mkdir -p "$root/releases" "$root/channels"
exec 8>"$root/release.lock"
flock -n 8 || { echo "Another release operation is running." >&2; exit 1; }

git_repo() { git -C "$repo" "$@"; }

channel_head() {
    local channel="$1"
    if [[ -r "$root/channels/$channel/dist/frontend/release.json" ]]; then
        jq -r .commit "$root/channels/$channel/dist/frontend/release.json"
    fi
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
    for _ in {1..30}; do
        if curl -fsS --max-time 2 "$origin/release.json" 2>/dev/null |
            jq -e --arg sha "$commit" --arg channel "$channel" '.commit == $sha and .channel == $channel' >/dev/null &&
            curl -fsS --max-time 2 "$origin/api/auth/status" |
            jq -e --argjson expected "$has_pin" '.hasPin == $expected' >/dev/null &&
            [[ "$(curl -sS --max-time 2 -o /dev/null -w '%{http_code}' "$origin/api/projects")" == "$projects_status" ]] &&
            ss -H -ltn "sport = :$port" | awk '$4 == "127.0.0.1:" port { good++ } END { exit !(NR == 1 && good == 1) }' port="$port"; then
            return
        fi
        sleep 0.5
    done
    echo "Health or authentication check failed on $channel." >&2
    return 1
}

set_link() {
    local link="$1" target="$2" stage="${1}.next.$$"
    ln -s "$target" "$stage"
    mv -Tf "$stage" "$link"
}

switch_channel() {
    local channel="$1" target="$2" unit="$3"
    local link="$root/channels/$channel" previous
    previous="$(readlink "$link" || true)"
    set_link "$link" "$target"
    if systemctl --user restart "$unit" && smoke "$channel" "$(basename "$(dirname "$target")")"; then
        return
    fi
    if [[ -n "$previous" ]]; then
        set_link "$link" "$previous"
        systemctl --user restart "$unit"
    fi
    return 1
}

refresh_refs() {
    git_repo fetch origin refs/heads/testing:refs/remotes/origin/testing refs/heads/main:refs/remotes/origin/main
}

build_release() {
    local sha="$1" release="$root/releases/$1" staging
    [[ ! -f "$release/verified" ]] || return
    staging="$(mktemp -d "$root/releases/.build.XXXXXXXX")"
    echo "Building $sha. Logs are in $staging/verification.log"
    if ! (
        mkdir "$staging/source" &&
        git_repo archive "$sha" | tar -x -C "$staging/source" &&
        cd "$staging/source" &&
        pnpm install --frozen-lockfile &&
        pnpm check &&
        pnpm lint &&
        pnpm test:unit &&
        pnpm build &&
        "$node_bin" "$staging/source/deploy/privateconduit/stamp.mjs" "$staging" "$sha" &&
        touch "$staging/verified"
    ) >"$staging/verification.log" 2>&1; then
        tail -50 "$staging/verification.log" >&2
        echo "Build failed. Both running apps keep their current release." >&2
        return 1
    fi
    # Node resolution follows each release's own frozen dependencies.
    mv -T "$staging" "$release"
    echo "Verification logs are in $release/verification.log"
}

case "${1:-}" in
    status)
        printf 'Production  %s\nTesting     %s\n' "$(channel_head production)" "$(channel_head testing)"
        ;;
    test|promote)
        [[ $# == 2 && "$2" =~ ^[0-9a-f]{7,40}$ ]] || { usage; exit 2; }
        refresh_refs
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
                systemctl --user restart conduit-iphone-preview.service
            fi
            echo "GitHub rejected promotion. Restored the previous running release." >&2
            exit 1
        fi
        if [[ -n "$previous" && "$previous" != "$release/production" ]]; then
            set_link "$root/channels/previous-production" "$previous"
        fi
        echo "Production is running $sha and GitHub main matches."
        ;;
    rollback)
        previous="$(readlink "$root/channels/previous-production")"
        switch_channel production "$previous" conduit-iphone-preview.service
        echo "Production rolled back to $(channel_head production). GitHub main was preserved for a forward fix."
        ;;
    *) usage; exit 2 ;;
esac

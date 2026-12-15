#!/usr/bin/env bash
set -euo pipefail

# Bubblewrap (bwrap) coding workspace launcher for OpenCode.
# Isolates PID/UTS/IPC namespaces, clears host environment, excludes host $HOME
# and credential directories, and mounts only the selected workspace RW plus
# minimal read-only system paths and opt-in toolchain binds.
#
# Network & Loopback Isolation Guidance:
#   - By default (CONDUIT_SANDBOX_NO_NET=0), the sandbox shares the host network
#     namespace so package managers, git remotes, and hosted LLM APIs work. In
#     this mode, processes inside the sandbox can reach other 127.0.0.1 loopback
#     listeners (e.g. relay daemon, Chat OpenCode, private search, or voice
#     workers). Ensure all sibling loopback services enforce authentication
#     (PIN/Basic/Bearer) and do not trust X-Forwarded-For from loopback.
#   - For untrusted repositories or Mullvad-only agent web egress, set
#     CONDUIT_SANDBOX_NO_NET=1 to enable --unshare-net with synthetic DNS
#     (/etc/hosts + hosts: files, omitting host /etc/resolv.conf):
#       * /bridge/code.sock bridges OpenCode to 127.0.0.1:$CONDUIT_CODE_PORT.
#       * Optional CONDUIT_SANDBOX_LLM_TARGET bridges a single LLM upstream
#         (127.0.0.1:<port> or <hostname>:443) via /bridge/llm.sock.
#       * Optional CONDUIT_MULLVAD_MCP_SOCK bind-mounts the host Private Conduit
#         Mullvad MCP UDS read-only at /bridge/mullvad-mcp.sock (or its
#         dedicated 0700 parent directory at /bridge/mullvad-mcp/ so OpenCode
#         can start before the daemon without a boot deadlock) and exposes it
#         inside the netns on 127.0.0.1:${CONDUIT_MULLVAD_MCP_PORT:-8755}.
#       * Read-only OPENCODE_CONFIG=/code-opencode.json denies native
#         webfetch/websearch and sets private_mullvad__* to "ask" with zero
#         writes into $workspace/.opencode/opencode.json.

dry_run="${CONDUIT_SANDBOX_DRY_RUN:-0}"
positional_workspace=""
parsing_options=1

while (($# > 0)); do
  if ((parsing_options)); then
    case "$1" in
      --dry-run)
        dry_run=1
        shift
        continue
        ;;
      --)
        parsing_options=0
        shift
        continue
        ;;
      -*)
        echo "Error: Unknown option: $1" >&2
        exit 1
        ;;
    esac
  fi

  if [[ -n "$positional_workspace" ]]; then
    echo "Error: Unexpected extra argument: $1" >&2
    exit 1
  fi
  positional_workspace="$1"
  shift
done

contains_newline() {
  local val="$1"
  [[ "$val" == *$'\n'* || "$val" == *$'\r'* ]]
}

validate_unprivileged_port() {
  local val="$1"
  [[ "$val" =~ ^[1-9][0-9]{3,4}$ ]] && ((10#$val >= 1024 && 10#$val <= 65535))
}

is_same_or_subpath() {
  local candidate="$1"
  local prefix="$2"
  [[ -n "$prefix" && ("$candidate" == "$prefix" || "$candidate" == "$prefix"/*) ]]
}

script_dir="$(dirname "$(realpath -- "$0")")"

host_home_raw="${HOME:-}"
host_home_real=""
if [[ -n "$host_home_raw" ]]; then
  host_home_real="$(realpath -m -- "$host_home_raw")"
fi

is_sensitive_home_subpath() {
  local candidate="$1"
  local base="$2"
  [[ -z "$base" ]] && return 1
  local rel
  for rel in \
    .ssh \
    .aws \
    .gnupg \
    .kube \
    .config/privateconduit \
    .config/gh \
    .config/gcloud \
    .local/share/opencode \
    .local/state/privateconduit \
    .conduit
  do
    if is_same_or_subpath "$candidate" "$base/$rel"; then
      return 0
    fi
  done
  return 1
}

is_blocked_workspace() {
  local candidate="$1"

  if [[ "$candidate" == "/" ]]; then
    return 0
  fi
  if [[ -n "$host_home_raw" && "$candidate" == "$host_home_raw" ]]; then
    return 0
  fi
  if [[ -n "$host_home_real" && "$candidate" == "$host_home_real" ]]; then
    return 0
  fi

  local sys_blocked
  for sys_blocked in /etc /proc /sys /dev /root; do
    if is_same_or_subpath "$candidate" "$sys_blocked"; then
      return 0
    fi
  done

  if is_sensitive_home_subpath "$candidate" "$host_home_raw" ||
     is_sensitive_home_subpath "$candidate" "$host_home_real"; then
    return 0
  fi

  return 1
}

is_blocked_mcp_sock_dir() {
  local candidate="$1"
  if [[ -z "$candidate" ]]; then
    return 0
  fi
  if is_blocked_ro_bind "$candidate"; then
    return 0
  fi
  case "$candidate" in
    /tmp|/var/tmp|/run|/var/run|/run/user|/var/run/user)
      return 0
      ;;
  esac
  if [[ "$candidate" =~ ^(/var)?/run/user/[0-9]+$ ]]; then
    return 0
  fi
  if [[ -n "${workspace:-}" && "$candidate" == "$workspace" ]]; then
    return 0
  fi
  return 1
}

is_dedicated_mcp_sock_dir_name() {
  local base
  base="$(basename -- "$1")"
  [[ "$base" == "conduit-mullvad-mcp" || "$base" == "mullvad-mcp" || "$base" =~ ^conduit-mullvad-mcp[-._A-Za-z0-9]+$ || "$base" =~ ^[A-Za-z0-9._-]+-mullvad-mcp$ ]]
}

dir_has_only_sockets() {
  local dir="$1"
  local entry
  local had_nullglob=0
  local had_dotglob=0
  shopt -q nullglob && had_nullglob=1
  shopt -q dotglob && had_dotglob=1
  shopt -s nullglob dotglob
  local ok=0
  for entry in "$dir"/*; do
    if [[ ! -S "$entry" ]]; then
      ok=1
      break
    fi
  done
  ((had_nullglob)) || shopt -u nullglob
  ((had_dotglob)) || shopt -u dotglob
  return "$ok"
}

is_blocked_ro_bind() {
  local candidate="$1"

  if [[ "$candidate" == "/" || "$candidate" == "/etc" ]]; then
    return 0
  fi
  if [[ -n "$host_home_raw" && "$candidate" == "$host_home_raw" ]]; then
    return 0
  fi
  if [[ -n "$host_home_real" && "$candidate" == "$host_home_real" ]]; then
    return 0
  fi

  local sys_blocked
  for sys_blocked in \
    /etc/shadow \
    /etc/shadow- \
    /etc/gshadow \
    /etc/gshadow- \
    /etc/sudoers \
    /etc/sudoers.d \
    /proc \
    /sys \
    /dev \
    /root
  do
    if is_same_or_subpath "$candidate" "$sys_blocked"; then
      return 0
    fi
  done

  if is_sensitive_home_subpath "$candidate" "$host_home_raw" ||
     is_sensitive_home_subpath "$candidate" "$host_home_real"; then
    return 0
  fi

  return 1
}

is_blocked_mcp_sock_dir() {
  local candidate="$1"
  if [[ -z "$candidate" ]]; then
    return 0
  fi
  if is_blocked_ro_bind "$candidate"; then
    return 0
  fi
  case "$candidate" in
    /tmp|/var/tmp|/run|/var/run|/run/user|/var/run/user)
      return 0
      ;;
  esac
  if [[ "$candidate" =~ ^(/var)?/run/user/[0-9]+$ ]]; then
    return 0
  fi
  if [[ -n "${workspace:-}" && "$candidate" == "$workspace" ]]; then
    return 0
  fi
  return 1
}

is_dedicated_mcp_sock_dir_name() {
  local base
  base="$(basename -- "$1")"
  [[ "$base" == "conduit-mullvad-mcp" || "$base" == "mullvad-mcp" || "$base" =~ ^conduit-mullvad-mcp[-._A-Za-z0-9]+$ || "$base" =~ ^[A-Za-z0-9._-]+-mullvad-mcp$ ]]
}

dir_has_only_sockets() {
  local dir="$1"
  local entry
  local had_nullglob=0
  local had_dotglob=0
  shopt -q nullglob && had_nullglob=1
  shopt -q dotglob && had_dotglob=1
  shopt -s nullglob dotglob
  local ok=0
  for entry in "$dir"/*; do
    if [[ ! -S "$entry" ]]; then
      ok=1
      break
    fi
  done
  ((had_nullglob)) || shopt -u nullglob
  ((had_dotglob)) || shopt -u dotglob
  return "$ok"
}

# 1. Validate workspace selection
raw_workspace="${positional_workspace:-${CONDUIT_CODE_WORKSPACE:-}}"
if [[ -z "$raw_workspace" ]]; then
  echo "Error: Set CONDUIT_CODE_WORKSPACE or pass a workspace directory." >&2
  exit 1
fi
if contains_newline "$raw_workspace"; then
  echo "Error: Workspace path must not contain newlines." >&2
  exit 1
fi
if [[ ! -d "$raw_workspace" ]]; then
  echo "Error: Workspace directory does not exist: $raw_workspace" >&2
  exit 1
fi
workspace="$(realpath -- "$raw_workspace")"
if [[ ! -d "$workspace" ]]; then
  echo "Error: Resolved workspace is not a directory: $workspace" >&2
  exit 1
fi
if is_blocked_workspace "$workspace"; then
  echo "Error: Workspace path is blocked for sandbox safety: $workspace" >&2
  exit 1
fi

# 2. Validate port
code_port="${CONDUIT_CODE_PORT:-4097}"
if ! validate_unprivileged_port "$code_port"; then
  echo "Error: CONDUIT_CODE_PORT must be an integer from 1024 to 65535." >&2
  exit 1
fi

# 3. Validate OpenCode binary
if [[ -n "${CONDUIT_CODE_OPENCODE_BINARY:-}" ]]; then
  raw_binary="$CONDUIT_CODE_OPENCODE_BINARY"
else
  raw_binary="$(command -v opencode 2>/dev/null || true)"
fi
if [[ -z "$raw_binary" ]]; then
  echo "Error: opencode binary not found; set CONDUIT_CODE_OPENCODE_BINARY." >&2
  exit 1
fi
if contains_newline "$raw_binary"; then
  echo "Error: CONDUIT_CODE_OPENCODE_BINARY must not contain newlines." >&2
  exit 1
fi
if [[ "$dry_run" == "1" ]]; then
  if [[ ! -f "$raw_binary" ]]; then
    echo "Error: CONDUIT_CODE_OPENCODE_BINARY does not exist: $raw_binary" >&2
    exit 1
  fi
else
  if [[ ! -f "$raw_binary" || ! -x "$raw_binary" ]]; then
    echo "Error: CONDUIT_CODE_OPENCODE_BINARY must be an executable file: $raw_binary" >&2
    exit 1
  fi
fi
opencode_bin="$(realpath -- "$raw_binary")"

# 4. Validate optional password secret (must never contain newlines or enter argv)
has_password=0
if [[ -n "${OPENCODE_SERVER_PASSWORD:-}" ]]; then
  if contains_newline "$OPENCODE_SERVER_PASSWORD"; then
    echo "Error: OPENCODE_SERVER_PASSWORD must not contain newlines." >&2
    exit 1
  fi
  has_password=1
fi

# 5. Validate network isolation & read-only policy settings
# When CONDUIT_SANDBOX_NO_NET=0 (default), the host network namespace (including
# 127.0.0.1 loopback services) is shared with the sandbox. Set
# CONDUIT_SANDBOX_NO_NET=1 to isolate the network namespace (--unshare-net) and
# bridge only explicitly configured Unix sockets.
no_net=0
if [[ "${CONDUIT_SANDBOX_NO_NET:-0}" == "1" ]]; then
  no_net=1
fi

mullvad_only=0
if [[ "${CONDUIT_SANDBOX_MULLVAD_ONLY:-0}" == "1" ]]; then
  mullvad_only=1
fi

use_policy=0
policy_file=""
if ((mullvad_only)) || ((no_net)) && [[ "${CONDUIT_SANDBOX_DISABLE_POLICY:-0}" != "1" ]]; then
  use_policy=1
  raw_policy="${CONDUIT_CODE_OPENCODE_POLICY:-$script_dir/opencode-policy.json}"
  if contains_newline "$raw_policy"; then
    echo "Error: CONDUIT_CODE_OPENCODE_POLICY must not contain newlines." >&2
    exit 1
  fi
  if [[ ! -f "$raw_policy" ]]; then
    echo "Error: OpenCode policy file does not exist: $raw_policy" >&2
    exit 1
  fi
  policy_file="$(realpath -- "$raw_policy")"
  if is_blocked_ro_bind "$policy_file"; then
    echo "Error: CONDUIT_CODE_OPENCODE_POLICY rejects sensitive path: $raw_policy" >&2
    exit 1
  fi
fi

# 5a. Validate optional single-destination LLM bridge (only active under --unshare-net)
has_llm_bridge=0
llm_target=""
llm_remote_host=""
llm_local_bind=""
llm_local_port=""

if ((no_net)) && [[ -n "${CONDUIT_SANDBOX_LLM_TARGET:-}" ]]; then
  raw_llm_target="$CONDUIT_SANDBOX_LLM_TARGET"
  if contains_newline "$raw_llm_target"; then
    echo "Error: CONDUIT_SANDBOX_LLM_TARGET must not contain newlines." >&2
    exit 1
  fi

  if [[ "$raw_llm_target" =~ ^127\.0\.0\.1:([1-9][0-9]{0,4})$ ]]; then
    target_port="${BASH_REMATCH[1]}"
    if ((10#$target_port < 1 || 10#$target_port > 65535)); then
      echo "Error: CONDUIT_SANDBOX_LLM_TARGET loopback port must be 1-65535." >&2
      exit 1
    fi
    has_llm_bridge=1
    llm_target="127.0.0.1:$target_port"
    llm_local_bind="127.0.0.1"
    llm_local_port="${CONDUIT_SANDBOX_LLM_LOCAL_PORT:-$target_port}"
  elif [[ "$raw_llm_target" =~ ^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+):443$ ]]; then
    candidate_host="${BASH_REMATCH[1]}"
    # Reject numeric-only dotted strings (IPv4 literals)
    if [[ "$candidate_host" =~ ^[0-9.]+$ ]]; then
      echo "Error: CONDUIT_SANDBOX_LLM_TARGET remote host must be a valid hostname, not an IP literal." >&2
      exit 1
    fi
    has_llm_bridge=1
    llm_remote_host="$candidate_host"
    llm_target="${candidate_host}:443"
    llm_local_bind="127.0.0.2"
    llm_local_port="${CONDUIT_SANDBOX_LLM_LOCAL_PORT:-8443}"
  else
    echo "Error: CONDUIT_SANDBOX_LLM_TARGET must be '127.0.0.1:<port>' or '<hostname>:443'." >&2
    exit 1
  fi

  if ! validate_unprivileged_port "$llm_local_port"; then
    echo "Error: CONDUIT_SANDBOX_LLM_LOCAL_PORT must be an integer from 1024 to 65535." >&2
    exit 1
  fi
  if [[ "$llm_local_bind" == "127.0.0.1" && "$llm_local_port" == "$code_port" ]]; then
    echo "Error: CONDUIT_SANDBOX_LLM_LOCAL_PORT must not collide with CONDUIT_CODE_PORT." >&2
    exit 1
  fi
fi

# 5b. Validate optional Mullvad MCP UDS bridge (only active under --unshare-net)
has_mullvad_mcp=0
mullvad_mcp_mount_mode="file"
mullvad_mcp_sock=""
mullvad_mcp_sock_dir=""
mullvad_mcp_connect_path="/bridge/mullvad-mcp.sock"
mullvad_mcp_port="${CONDUIT_MULLVAD_MCP_PORT:-8755}"

if ((no_net)) && [[ -n "${CONDUIT_MULLVAD_MCP_SOCK:-}" ]]; then
  raw_mcp_sock="$CONDUIT_MULLVAD_MCP_SOCK"
  if contains_newline "$raw_mcp_sock"; then
    echo "Error: CONDUIT_MULLVAD_MCP_SOCK must not contain newlines." >&2
    exit 1
  fi
  if ! validate_unprivileged_port "$mullvad_mcp_port"; then
    echo "Error: CONDUIT_MULLVAD_MCP_PORT must be an integer from 1024 to 65535." >&2
    exit 1
  fi
  if [[ "$mullvad_mcp_port" == "$code_port" ]]; then
    echo "Error: CONDUIT_MULLVAD_MCP_PORT must not collide with CONDUIT_CODE_PORT." >&2
    exit 1
  fi
  if ((has_llm_bridge)) && [[ "$llm_local_bind" == "127.0.0.1" && "$mullvad_mcp_port" == "$llm_local_port" ]]; then
    echo "Error: CONDUIT_MULLVAD_MCP_PORT must not collide with CONDUIT_SANDBOX_LLM_LOCAL_PORT." >&2
    exit 1
  fi

  norm_mcp_sock="$(realpath -m -- "$raw_mcp_sock")"
  if is_blocked_ro_bind "$norm_mcp_sock"; then
    echo "Error: CONDUIT_MULLVAD_MCP_SOCK rejects sensitive path: $raw_mcp_sock" >&2
    exit 1
  fi

  mcp_sock_parent="$(dirname -- "$norm_mcp_sock")"
  mcp_sock_base="$(basename -- "$norm_mcp_sock")"
  if [[ -z "$mcp_sock_base" || "$mcp_sock_base" == "." || "$mcp_sock_base" == ".." || ! "$mcp_sock_base" =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "Error: CONDUIT_MULLVAD_MCP_SOCK has an invalid socket filename: $raw_mcp_sock" >&2
    exit 1
  fi

  if is_dedicated_mcp_sock_dir_name "$mcp_sock_parent"; then
    if is_blocked_mcp_sock_dir "$mcp_sock_parent"; then
      echo "Error: CONDUIT_MULLVAD_MCP_SOCK rejects blocked socket directory: $mcp_sock_parent" >&2
      exit 1
    fi
    mullvad_mcp_mount_mode="dir"
    mullvad_mcp_connect_path="/bridge/mullvad-mcp/${mcp_sock_base}"
    if [[ "$dry_run" == "1" ]]; then
      mullvad_mcp_sock_dir="$mcp_sock_parent"
    else
      if [[ -L "$mcp_sock_parent" ]]; then
        echo "Error: CONDUIT_MULLVAD_MCP_SOCK parent directory must not be a symlink: $mcp_sock_parent" >&2
        exit 1
      fi
      if [[ ! -e "$mcp_sock_parent" ]]; then
        mkdir -p -m 0700 -- "$mcp_sock_parent"
        chmod 700 -- "$mcp_sock_parent"
      fi
      if [[ ! -d "$mcp_sock_parent" ]]; then
        echo "Error: CONDUIT_MULLVAD_MCP_SOCK parent is not a directory: $mcp_sock_parent" >&2
        exit 1
      fi
      real_mcp_sock_dir="$(realpath -- "$mcp_sock_parent")"
      if is_blocked_mcp_sock_dir "$real_mcp_sock_dir"; then
        echo "Error: CONDUIT_MULLVAD_MCP_SOCK rejects blocked socket directory: $real_mcp_sock_dir" >&2
        exit 1
      fi
      if [[ ! -O "$real_mcp_sock_dir" ]]; then
        echo "Error: CONDUIT_MULLVAD_MCP_SOCK parent directory must be owned by current user: $real_mcp_sock_dir" >&2
        exit 1
      fi
      sock_dir_mode="$(stat -c '%a' -- "$real_mcp_sock_dir")"
      if [[ "$sock_dir_mode" != "700" ]]; then
        echo "Error: CONDUIT_MULLVAD_MCP_SOCK parent directory must have mode 0700 (got $sock_dir_mode): $real_mcp_sock_dir" >&2
        exit 1
      fi
      mullvad_mcp_sock_dir="$real_mcp_sock_dir"
    fi
  elif [[ "$dry_run" == "1" ]]; then
    mullvad_mcp_sock="$norm_mcp_sock"
  elif [[ -S "$raw_mcp_sock" ]]; then
    mullvad_mcp_sock="$(realpath -- "$raw_mcp_sock")"
    if is_blocked_ro_bind "$mullvad_mcp_sock"; then
      echo "Error: CONDUIT_MULLVAD_MCP_SOCK rejects sensitive path: $mullvad_mcp_sock" >&2
      exit 1
    fi
  elif [[ -d "$mcp_sock_parent" && ! -L "$mcp_sock_parent" ]]; then
    real_mcp_sock_dir="$(realpath -- "$mcp_sock_parent")"
    if is_blocked_mcp_sock_dir "$real_mcp_sock_dir"; then
      echo "Error: CONDUIT_MULLVAD_MCP_SOCK refuses to bind-mount shared or sensitive parent directory: $real_mcp_sock_dir (use a dedicated 0700 directory such as /run/user/\$UID/conduit-mullvad-mcp/)" >&2
      exit 1
    fi
    if [[ ! -O "$real_mcp_sock_dir" ]]; then
      echo "Error: CONDUIT_MULLVAD_MCP_SOCK parent directory must be owned by current user: $real_mcp_sock_dir" >&2
      exit 1
    fi
    sock_dir_mode="$(stat -c '%a' -- "$real_mcp_sock_dir")"
    if [[ "$sock_dir_mode" != "700" ]]; then
      echo "Error: CONDUIT_MULLVAD_MCP_SOCK parent directory must have mode 0700 (got $sock_dir_mode): $real_mcp_sock_dir" >&2
      exit 1
    fi
    if ! dir_has_only_sockets "$real_mcp_sock_dir"; then
      echo "Error: CONDUIT_MULLVAD_MCP_SOCK parent directory must contain only sockets when socket does not yet exist: $real_mcp_sock_dir" >&2
      exit 1
    fi
    mullvad_mcp_mount_mode="dir"
    mullvad_mcp_sock_dir="$real_mcp_sock_dir"
    mullvad_mcp_connect_path="/bridge/mullvad-mcp/${mcp_sock_base}"
  else
    echo "Error: CONDUIT_MULLVAD_MCP_SOCK must be an existing Unix socket or inside a dedicated 0700 socket directory (e.g. /run/user/\$UID/conduit-mullvad-mcp/mullvad-mcp.sock): $raw_mcp_sock" >&2
    exit 1
  fi
  has_mullvad_mcp=1
fi

# 6. Validate opt-in read-only toolchain binds
ro_bind_args=()
extra_path_dirs=()

append_unique_path_dir() {
  local dir="$1"
  local existing
  for existing in "${extra_path_dirs[@]}"; do
    if [[ "$existing" == "$dir" ]]; then
      return 0
    fi
  done
  extra_path_dirs+=("$dir")
}

dir_contains_executable() {
  local dir="$1"
  local entry
  for entry in "$dir"/*; do
    if [[ -f "$entry" && -x "$entry" ]]; then
      return 0
    fi
  done
  return 1
}

if [[ -n "${CONDUIT_SANDBOX_RO_BINDS:-}" ]]; then
  if contains_newline "$CONDUIT_SANDBOX_RO_BINDS"; then
    echo "Error: CONDUIT_SANDBOX_RO_BINDS must not contain newlines." >&2
    exit 1
  fi
  IFS=':' read -r -a ro_entries <<< "$CONDUIT_SANDBOX_RO_BINDS"
  for raw_entry in "${ro_entries[@]}"; do
    [[ -z "$raw_entry" ]] && continue
    normalized_entry="$(realpath -m -- "$raw_entry")"
    if is_blocked_ro_bind "$normalized_entry"; then
      echo "Error: CONDUIT_SANDBOX_RO_BINDS rejects sensitive path: $raw_entry" >&2
      exit 1
    fi
    if [[ ! -e "$raw_entry" ]]; then
      echo "Error: CONDUIT_SANDBOX_RO_BINDS path does not exist: $raw_entry" >&2
      exit 1
    fi
    real_entry="$(realpath -- "$raw_entry")"
    if is_blocked_ro_bind "$real_entry"; then
      echo "Error: CONDUIT_SANDBOX_RO_BINDS rejects sensitive path: $real_entry" >&2
      exit 1
    fi
    ro_bind_args+=(--ro-bind "$real_entry" "$real_entry")
    if [[ -d "$real_entry" ]]; then
      if [[ -d "$real_entry/bin" ]]; then
        append_unique_path_dir "$real_entry/bin"
      elif [[ "$(basename "$real_entry")" == "bin" ]]; then
        append_unique_path_dir "$real_entry"
      elif dir_contains_executable "$real_entry"; then
        append_unique_path_dir "$real_entry"
      fi
    fi
  done
fi

sandbox_path="/usr/local/bin:/usr/bin:/bin"
if ((${#extra_path_dirs[@]} > 0)); then
  joined_extra_path="$(IFS=':'; printf '%s' "${extra_path_dirs[*]}")"
  sandbox_path="${joined_extra_path}:${sandbox_path}"
fi

# 7. Assemble bwrap arguments
bwrap_args=(
  --unshare-pid
  --unshare-uts
  --unshare-ipc
  --die-with-parent
  --new-session
  --clearenv
)

if ((no_net)); then
  bwrap_args+=(--unshare-net)
fi

bwrap_args+=(--ro-bind /usr /usr)
for sys_path in /bin /sbin /lib /lib64; do
  if [[ -L "$sys_path" ]]; then
    bwrap_args+=(--symlink "$(readlink "$sys_path")" "$sys_path")
  elif [[ -d "$sys_path" ]]; then
    bwrap_args+=(--ro-bind "$sys_path" "$sys_path")
  fi
done

if ((no_net)); then
  # Under --unshare-net, never mount host /etc/resolv.conf, /etc/hosts, or
  # /etc/nsswitch.conf; synthetic DNS hygiene files are mounted below.
  etc_paths=(
    /etc/ssl
    /etc/ca-certificates
    /etc/passwd
    /etc/group
    /etc/localtime
    /etc/alternatives
  )
else
  etc_paths=(
    /etc/ssl
    /etc/ca-certificates
    /etc/resolv.conf
    /etc/hosts
    /etc/nsswitch.conf
    /etc/passwd
    /etc/group
    /etc/localtime
    /etc/alternatives
  )
fi

for etc_path in "${etc_paths[@]}"; do
  if [[ -e "$etc_path" ]]; then
    bwrap_args+=(--ro-bind "$(realpath -- "$etc_path")" "$etc_path")
  fi
done

bwrap_args+=(
  --proc /proc
  --dev /dev
  --tmpfs /tmp
  --tmpfs /home
  --dir /home/coder
  --tmpfs /usr/local/bin
  --ro-bind "$opencode_bin" /usr/local/bin/opencode
  --remount-ro /usr/local/bin
  --bind "$workspace" "$workspace"
  --chdir "$workspace"
)

if ((use_policy)); then
  bwrap_args+=(--ro-bind "$policy_file" /code-opencode.json)
fi

if ((${#ro_bind_args[@]} > 0)); then
  bwrap_args+=("${ro_bind_args[@]}")
fi

code_bridge=""
code_socat=""
code_pids=()

cleanup() {
  if ((${#code_pids[@]} > 0)); then
    kill "${code_pids[@]}" 2>/dev/null || true
    wait "${code_pids[@]}" 2>/dev/null || true
  fi
  if [[ -n "$code_bridge" && -d "$code_bridge" ]]; then
    rm -rf -- "$code_bridge"
  fi
}

if ((no_net)); then
  if [[ "$dry_run" == "1" ]]; then
    code_bridge="/tmp/conduit-code-bridge-dry-run"
  else
    code_socat="$(command -v socat 2>/dev/null || true)"
    if [[ -z "$code_socat" ]]; then
      echo "Error: socat is required when CONDUIT_SANDBOX_NO_NET=1." >&2
      exit 1
    fi
    code_bridge="$(mktemp -d /tmp/conduit-code-XXXXXXXX)"
    chmod 700 "$code_bridge"
    trap cleanup EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM

    if [[ -n "$llm_remote_host" ]]; then
      printf '127.0.0.1 localhost\n127.0.0.2 %s\n' "$llm_remote_host" > "$code_bridge/hosts"
    else
      printf '127.0.0.1 localhost\n' > "$code_bridge/hosts"
    fi
    printf 'hosts: files\n' > "$code_bridge/nsswitch.conf"
  fi

  bwrap_args+=(
    --bind "$code_bridge" /bridge
    --ro-bind "$code_bridge/hosts" /etc/hosts
    --ro-bind "$code_bridge/nsswitch.conf" /etc/nsswitch.conf
  )

  if ((has_mullvad_mcp)); then
    if [[ "$mullvad_mcp_mount_mode" == "dir" ]]; then
      bwrap_args+=(--ro-bind "$mullvad_mcp_sock_dir" /bridge/mullvad-mcp)
    else
      bwrap_args+=(--ro-bind "$mullvad_mcp_sock" /bridge/mullvad-mcp.sock)
    fi
  fi
fi

bwrap_args+=(
  --setenv HOME /home/coder
  --setenv PATH "$sandbox_path"
  --setenv TERM xterm-256color
  --setenv LANG C.UTF-8
  --setenv CONDUIT_SANDBOX bwrap
  --setenv CONDUIT_SANDBOX_NO_NET "$no_net"
)

if ((use_policy)); then
  bwrap_args+=(--setenv OPENCODE_CONFIG /code-opencode.json)
fi

if ((no_net)); then
  bwrap_args+=(--setenv OPENCODE_DISABLE_MODELS_FETCH 1)
  if [[ -n "$llm_remote_host" && -e /etc/ssl/certs/ca-certificates.crt ]]; then
    bwrap_args+=(--setenv NODE_EXTRA_CA_CERTS /etc/ssl/certs/ca-certificates.crt)
  fi
  if ((has_mullvad_mcp)); then
    bwrap_args+=(
      --setenv CONDUIT_MULLVAD_MCP_BRIDGE 1
      --setenv CONDUIT_MULLVAD_MCP_PORT "$mullvad_mcp_port"
    )
  fi
fi

if ((no_net)); then
  inner_cmd=""
  if ((has_password)); then
    inner_cmd+='IFS= read -r OPENCODE_SERVER_PASSWORD; export OPENCODE_SERVER_PASSWORD; '
  fi
  inner_cmd+='socat "UNIX-LISTEN:/bridge/code.sock,mode=0600,fork" "TCP4:127.0.0.1:$1" & '
  if ((has_llm_bridge)); then
    inner_cmd+="socat \"TCP4-LISTEN:${llm_local_port},bind=${llm_local_bind},reuseaddr,fork\" \"UNIX-CONNECT:/bridge/llm.sock\" & "
  fi
  if ((has_mullvad_mcp)); then
    inner_cmd+="socat \"TCP4-LISTEN:${mullvad_mcp_port},bind=127.0.0.1,reuseaddr,fork\" \"UNIX-CONNECT:${mullvad_mcp_connect_path}\" & "
  fi
  inner_cmd+='exec /usr/local/bin/opencode serve --hostname 127.0.0.1 --port "$1" </dev/null'

  bwrap_args+=(
    -- /bin/sh -eu -c
    "$inner_cmd"
    code-opencode "$code_port"
  )
elif ((has_password)); then
  bwrap_args+=(
    -- /bin/sh -eu -c
    'IFS= read -r OPENCODE_SERVER_PASSWORD; export OPENCODE_SERVER_PASSWORD; exec /usr/local/bin/opencode serve --hostname 127.0.0.1 --port "$1" </dev/null'
    code-opencode "$code_port"
  )
else
  bwrap_args+=(
    -- /usr/local/bin/opencode serve --hostname 127.0.0.1 --port "$code_port"
  )
fi

if [[ "$dry_run" == "1" ]]; then
  printf '%s\n' bwrap "${bwrap_args[@]}"
  exit 0
fi

if ! command -v bwrap >/dev/null 2>&1; then
  echo "Error: bwrap (bubblewrap) is required to launch the coding sandbox." >&2
  exit 1
fi

if ((no_net)); then
  env -u OPENCODE_SERVER_PASSWORD "$code_socat" \
    "TCP4-LISTEN:$code_port,bind=127.0.0.1,reuseaddr,fork" \
    "UNIX-CONNECT:$code_bridge/code.sock" &
  code_pids+=("$!")

  if ((has_llm_bridge)); then
    env -u OPENCODE_SERVER_PASSWORD "$code_socat" \
      "UNIX-LISTEN:$code_bridge/llm.sock,mode=0600,fork" \
      "TCP4:$llm_target,connect-timeout=10" &
    code_pids+=("$!")
  fi

  if ((has_password)); then
    bwrap "${bwrap_args[@]}" < <(printf '%s\n' "$OPENCODE_SERVER_PASSWORD") &
  else
    bwrap "${bwrap_args[@]}" &
  fi
  code_pids+=("$!")
  wait -n "${code_pids[@]}"
else
  if ((has_password)); then
    bwrap "${bwrap_args[@]}" < <(printf '%s\n' "$OPENCODE_SERVER_PASSWORD")
  else
    exec bwrap "${bwrap_args[@]}"
  fi
fi

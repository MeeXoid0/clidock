#!/usr/bin/env bash
# ==============================================================================
# CliDock Installer (macOS & Linux)
# Supports BOTH:
#   1. Remote from-scratch install:
#        curl -fsSL https://raw.githubusercontent.com/MeeXoid0/clidock/main/install.sh | bash
#   2. Local clone install:
#        git clone https://github.com/MeeXoid0/clidock.git && cd clidock && ./install.sh
# ==============================================================================
set -euo pipefail

CLIDOCK_REPO="${CLIDOCK_REPO:-MeeXoid0/clidock}"
CLIDOCK_HOME_DEFAULT="${CLIDOCK_HOME:-$HOME/.clidock}"
CLIDOCK_BIN_SHIM_DIR_DEFAULT="${CLIDOCK_INSTALL_BIN:-$HOME/.local/bin}"
MIN_NODE_MAJOR=22
MIN_NODE_MINOR=18

INSTALL_MODE="auto"         # auto | remote | local
TARGET_VERSION="latest"     # latest | vX.Y.Z
PROVIDERS_CHOICE=""         # "" (prompt) | all | claude,codex,agy | none
INSTALL_HOME="$CLIDOCK_HOME_DEFAULT"
SHIM_DIR="$CLIDOCK_BIN_SHIM_DIR_DEFAULT"
RUN_TESTS=1
MODIFY_PATH=1
ASSUME_YES=0
INSTALL_SHIM=1

# --- ANSI styling ---
if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
  C_RESET=$'\033[0m'
  C_BOLD=$'\033[1m'
  C_DIM=$'\033[2m'
  C_CYAN=$'\033[36m'
  C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'
  C_RED=$'\033[31m'
else
  C_RESET=""
  C_BOLD=""
  C_DIM=""
  C_CYAN=""
  C_GREEN=""
  C_YELLOW=""
  C_RED=""
fi

info()  { printf "%s==>%s %s%s%s\n" "$C_CYAN" "$C_RESET" "$C_BOLD" "$*" "$C_RESET"; }
ok()    { printf "  %s✓%s %s\n" "$C_GREEN" "$C_RESET" "$*"; }
warn()  { printf "  %s!%s %s\n" "$C_YELLOW" "$C_RESET" "$*" >&2; }
die()   { printf "%serror:%s %s\n" "$C_RED" "$C_RESET" "$*" >&2; exit 1; }

print_usage() {
  cat <<EOF
CliDock Installer (macOS & Linux)

Usage:
  curl -fsSL https://raw.githubusercontent.com/${CLIDOCK_REPO}/main/install.sh | bash
  curl -fsSL https://raw.githubusercontent.com/${CLIDOCK_REPO}/main/install.sh | bash -s -- [options]
  ./install.sh [options]

Options:
  --providers <list>     Upstream CLIs to install: all, claude, codex, agy, none, or comma-separated (e.g. claude,codex)
  --version <tag>        CliDock release version to install in remote mode (default: latest, e.g. v1.0.0)
  --repo <owner/name>    GitHub repository slug (default: ${CLIDOCK_REPO})
  --install-dir <dir>    Global CliDock home directory (default: ~/.clidock)
  --bin-dir <dir>        Directory for the 'clidock' command shim (default: ~/.local/bin)
  --local                Force local-checkout install mode
  --global               Force global ~/.clidock release install mode
  --no-shim              Do not create ~/.local/bin/clidock shim in local mode
  --no-modify-path       Do not add --bin-dir to shell profile (~/.zshrc, ~/.bashrc, etc.)
  --skip-tests           Skip post-install unit & zero-leak verification suite
  -y, --yes              Non-interactive mode (defaults to --providers all unless specified)
  -h, --help             Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --providers)
      [[ $# -ge 2 ]] || die "--providers requires a value (all|claude|codex|agy|none)"
      PROVIDERS_CHOICE="$2"
      shift 2
      ;;
    --providers=*)
      PROVIDERS_CHOICE="${1#*=}"
      shift
      ;;
    --version)
      [[ $# -ge 2 ]] || die "--version requires a tag (e.g. v1.0.0)"
      TARGET_VERSION="$2"
      shift 2
      ;;
    --version=*)
      TARGET_VERSION="${1#*=}"
      shift
      ;;
    --repo)
      [[ $# -ge 2 ]] || die "--repo requires owner/name"
      CLIDOCK_REPO="$2"
      shift 2
      ;;
    --repo=*)
      CLIDOCK_REPO="${1#*=}"
      shift
      ;;
    --install-dir)
      [[ $# -ge 2 ]] || die "--install-dir requires a path"
      INSTALL_HOME="$2"
      shift 2
      ;;
    --install-dir=*)
      INSTALL_HOME="${1#*=}"
      shift
      ;;
    --bin-dir)
      [[ $# -ge 2 ]] || die "--bin-dir requires a path"
      SHIM_DIR="$2"
      shift 2
      ;;
    --bin-dir=*)
      SHIM_DIR="${1#*=}"
      shift
      ;;
    --local)
      INSTALL_MODE="local"
      shift
      ;;
    --global)
      INSTALL_MODE="global"
      shift
      ;;
    --no-shim)
      INSTALL_SHIM=0
      shift
      ;;
    --no-modify-path)
      MODIFY_PATH=0
      shift
      ;;
    --skip-tests)
      RUN_TESTS=0
      shift
      ;;
    -y|--yes)
      ASSUME_YES=1
      shift
      ;;
    -h|--help)
      print_usage
      exit 0
      ;;
    *)
      die "Unknown option: $1 (run with --help for usage)"
      ;;
  esac
done

TMP_STAGE=""
cleanup() {
  if [[ -n "$TMP_STAGE" && -d "$TMP_STAGE" ]]; then
    rm -rf "$TMP_STAGE"
  fi
}
trap cleanup EXIT

make_temp_dir() {
  mktemp -d 2>/dev/null || mktemp -d -t 'clidock-install'
}

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print tolower($NF)}'
  else
    die "No SHA-256 utility found (expected sha256sum, shasum, or openssl)."
  fi
}

detect_platform() {
  local raw_os raw_arch
  raw_os="$(uname -s 2>/dev/null || echo unknown)"
  raw_arch="$(uname -m 2>/dev/null || echo unknown)"

  case "$raw_os" in
    Darwin) HOST_OS="darwin" ;;
    Linux)  HOST_OS="linux" ;;
    MINGW*|MSYS*|CYGWIN*)
      die "Detected Windows shell (${raw_os}). Use the native PowerShell installer instead: irm https://github.com/${CLIDOCK_REPO}/releases/latest/download/install.ps1 | iex"
      ;;
    *)
      die "Unsupported operating system: ${raw_os}. CliDock supports macOS (darwin) and Linux."
      ;;
  esac

  case "$raw_arch" in
    arm64|aarch64) HOST_ARCH="arm64" ;;
    x86_64|amd64)
      # Detect Apple Silicon running terminal under Rosetta 2 so we install native arm64 binaries
      if [[ "$HOST_OS" == "darwin" ]] && [[ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" == "1" ]]; then
        HOST_ARCH="arm64"
      else
        HOST_ARCH="x64"
      fi
      ;;
    *)
      die "Unsupported CPU architecture: ${raw_arch}. CliDock supports arm64 and x64."
      ;;
  esac

  command -v curl >/dev/null 2>&1 || die "'curl' is required to download verified release archives."
  command -v tar >/dev/null 2>&1  || die "'tar' is required to extract release archives."
}

detect_invocation_context() {
  LOCAL_REPO_DIR=""
  if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
    local candidate_dir
    candidate_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    if [[ -f "$candidate_dir/package.json" && -f "$candidate_dir/src/main.ts" ]] && grep -q '"name": *"clidock"' "$candidate_dir/package.json" 2>/dev/null; then
      case "$candidate_dir" in
        "$INSTALL_HOME"/releases/*) ;;
        *) LOCAL_REPO_DIR="$candidate_dir" ;;
      esac
    fi
  fi

  if [[ "$INSTALL_MODE" == "auto" ]]; then
    if [[ -n "$LOCAL_REPO_DIR" ]]; then
      INSTALL_MODE="local"
    else
      INSTALL_MODE="global"
    fi
  elif [[ "$INSTALL_MODE" == "local" && -z "$LOCAL_REPO_DIR" ]]; then
    die "--local was specified, but install.sh is not running inside a local CliDock repository clone."
  fi
}

node_meets_minimum() {
  local bin="$1"
  [[ -x "$bin" ]] || return 1
  "$bin" -e "const [M,m]=process.versions.node.split('.').map(Number);process.exit(M>${MIN_NODE_MAJOR}||(M===${MIN_NODE_MAJOR}&&m>=${MIN_NODE_MINOR})?0:1)" >/dev/null 2>&1
}

ensure_node_runtime() {
  info "Step 1/5 · Checking platform & Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0 runtime"
  ok "Detected platform: ${HOST_OS}-${HOST_ARCH} (${INSTALL_MODE} install mode)"

  if command -v node >/dev/null 2>&1; then
    local sys_node
    sys_node="$(command -v node)"
    if node_meets_minimum "$sys_node"; then
      NODE_BIN="$sys_node"
      USING_PRIVATE_NODE=0
      ok "Using system Node.js $("$NODE_BIN" -v) (${NODE_BIN})"
      return 0
    fi
  fi

  local private_node="$INSTALL_HOME/runtime/node/bin/node"
  if node_meets_minimum "$private_node"; then
    NODE_BIN="$private_node"
    USING_PRIVATE_NODE=1
    ok "Using isolated CliDock Node.js runtime $("$NODE_BIN" -v) (${NODE_BIN})"
    return 0
  fi

  local node_libc_suffix=""
  if [[ "$HOST_OS" == "linux" ]] && command -v ldd >/dev/null 2>&1; then
    if ldd --version 2>&1 | grep -qi musl; then
      die "System Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0 is required on Alpine/musl Linux (e.g. 'apk add nodejs-current')."
    fi
  fi

  info "Bootstrapping isolated Node.js v22 LTS runtime into ${INSTALL_HOME}/runtime/node (no sudo, host Node untouched)"
  TMP_STAGE="${TMP_STAGE:-$(make_temp_dir)}"
  local sums_file="$TMP_STAGE/NODE_SHASUMS256.txt"
  curl -fsSL --connect-timeout 10 --max-time 60 "https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt" -o "$sums_file"

  local pattern="node-v22\\.[0-9]+\\.[0-9]+-${HOST_OS}-${HOST_ARCH}${node_libc_suffix}\\.tar\\.gz"
  local match_line
  match_line="$(grep -E "  ${pattern}$" "$sums_file" | head -n 1 || true)"
  [[ -n "$match_line" ]] || die "Could not find Node.js v22 tarball for ${HOST_OS}-${HOST_ARCH} in nodejs.org SHASUMS256.txt"

  local expected_sha archive_name
  expected_sha="$(printf "%s" "$match_line" | awk '{print tolower($1)}')"
  archive_name="$(printf "%s" "$match_line" | awk '{print $2}')"

  local archive_path="$TMP_STAGE/$archive_name"
  curl -fsSL --connect-timeout 10 --max-time 240 "https://nodejs.org/dist/latest-v22.x/${archive_name}" -o "$archive_path"

  local actual_sha
  actual_sha="$(compute_sha256 "$archive_path")"
  [[ "$actual_sha" == "$expected_sha" ]] || die "Node.js SHA-256 mismatch: expected ${expected_sha}, got ${actual_sha}"
  ok "Verified official Node.js SHA-256 (${archive_name})"

  local runtime_dir="$INSTALL_HOME/runtime/node"
  local runtime_tmp="$INSTALL_HOME/runtime/node.tmp.$$"
  rm -rf "$runtime_tmp"
  mkdir -p "$runtime_tmp"
  tar -xzf "$archive_path" --strip-components=1 -C "$runtime_tmp"
  rm -rf "$runtime_dir"
  mv "$runtime_tmp" "$runtime_dir"

  NODE_BIN="$runtime_dir/bin/node"
  USING_PRIVATE_NODE=1
  node_meets_minimum "$NODE_BIN" || die "Bootstrapped Node.js binary failed sanity check at ${NODE_BIN}"
  ok "Installed isolated Node.js $("$NODE_BIN" -v) at ${NODE_BIN}"
}

install_core_clidock() {
  info "Step 2/5 · Setting up CliDock core & global 'clidock' command"

  if [[ "$INSTALL_MODE" == "local" ]]; then
    APP_ROOT="$LOCAL_REPO_DIR"
    ACTIVE_BIN_DIR="${CLIDOCK_BIN_DIR:-$APP_ROOT/bin}"
    ACTIVE_STATE_DIR="${CLIDOCK_STATE_DIR:-$APP_ROOT/.state}"

    mkdir -p "$ACTIVE_BIN_DIR"
    mkdir -p "$ACTIVE_STATE_DIR/claude-home" "$ACTIVE_STATE_DIR/codex-home" "$ACTIVE_STATE_DIR/agy-home" \
             "$ACTIVE_STATE_DIR/workdir" "$ACTIVE_STATE_DIR/codex-workdir" "$ACTIVE_STATE_DIR/agy-workdir" \
             "$ACTIVE_STATE_DIR/tmp"
    chmod 0700 "$ACTIVE_STATE_DIR" \
               "$ACTIVE_STATE_DIR/claude-home" "$ACTIVE_STATE_DIR/codex-home" "$ACTIVE_STATE_DIR/agy-home" \
               "$ACTIVE_STATE_DIR/workdir" "$ACTIVE_STATE_DIR/codex-workdir" "$ACTIVE_STATE_DIR/agy-workdir" \
               "$ACTIVE_STATE_DIR/tmp"
    chmod +x "$APP_ROOT/clidock" "$APP_ROOT/bin/clidock.mjs" 2>/dev/null || true

    INSTALLED_VERSION="$("$NODE_BIN" "$APP_ROOT/src/main.ts" --version | awk '{print $2}')"
    ok "Prepared local repository checkout v${INSTALLED_VERSION} at ${APP_ROOT}"

    if [[ "$INSTALL_SHIM" -eq 1 ]]; then
      mkdir -p "$SHIM_DIR"
      local shim_path="$SHIM_DIR/clidock"
      local shim_tmp="$SHIM_DIR/.clidock.tmp.$$"
      cat > "$shim_tmp" <<EOF
#!/usr/bin/env sh
set -eu
export CLIDOCK_CLI_NAME="clidock"
if [ -x "${INSTALL_HOME}/runtime/node/bin/node" ] && ! (command -v node >/dev/null 2>&1 && node -e 'const [M,m]=process.versions.node.split(".").map(Number);process.exit(M>22||(M===22&&m>=18)?0:1)' 2>/dev/null); then
  export CLIDOCK_NODE_BIN="${INSTALL_HOME}/runtime/node/bin/node"
fi
exec "${APP_ROOT}/clidock" "\$@"
EOF
      chmod 0755 "$shim_tmp"
      mv -f "$shim_tmp" "$shim_path"
      ok "Linked global 'clidock' command at ${shim_path} -> ${APP_ROOT}/clidock"
    fi
    return 0
  fi

  # Global remote release installation into ~/.clidock
  TMP_STAGE="${TMP_STAGE:-$(make_temp_dir)}"
  local api_url
  if [[ "$TARGET_VERSION" == "latest" ]]; then
    api_url="https://api.github.com/repos/${CLIDOCK_REPO}/releases/latest"
  else
    local normalized_tag="$TARGET_VERSION"
    [[ "$normalized_tag" == v* ]] || normalized_tag="v${normalized_tag}"
    api_url="https://api.github.com/repos/${CLIDOCK_REPO}/releases/tags/${normalized_tag}"
  fi

  local release_json="$TMP_STAGE/release.json"
  local -a curl_headers=(-H "Accept: application/vnd.github+json" -H "User-Agent: clidock-installer/1.0")
  if [[ -n "${GITHUB_TOKEN:-}" ]]; then
    curl_headers+=(-H "Authorization: Bearer ${GITHUB_TOKEN}")
  fi

  if ! curl -fsSL --connect-timeout 10 --max-time 30 "${curl_headers[@]}" "$api_url" -o "$release_json" 2>/dev/null; then
    if [[ "$TARGET_VERSION" == "latest" ]]; then
      local fallback_list="$TMP_STAGE/releases_list.json"
      if curl -fsSL --connect-timeout 10 --max-time 30 "${curl_headers[@]}" "https://api.github.com/repos/${CLIDOCK_REPO}/releases?per_page=1" -o "$fallback_list" 2>/dev/null; then
        "$NODE_BIN" -e 'const fs=require("node:fs");const a=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(!Array.isArray(a)||!a[0])process.exit(1);fs.writeFileSync(process.argv[2],JSON.stringify(a[0]));' "$fallback_list" "$release_json" || die "No published releases found for ${CLIDOCK_REPO}."
      else
        die "Could not fetch release metadata from ${api_url}. Ensure the repository is public and has a published release (or clone and run ./install.sh)."
      fi
    else
      die "Could not fetch release metadata from ${api_url}. Ensure tag ${TARGET_VERSION} exists."
    fi
  fi

  local parsed_meta
  parsed_meta="$("$NODE_BIN" -e '
    const fs = require("node:fs");
    const rel = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const tag = String(rel.tag_name || "");
    const tarballName = `clidock-${tag}.tar.gz`;
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const tarAsset = assets.find((a) => a.name === tarballName);
    const sumAsset = assets.find((a) => a.name === "SHA256SUMS");
    if (!tag || !tarAsset || !sumAsset) {
      process.exit(2);
    }
    console.log([tag, tarballName, tarAsset.browser_download_url, sumAsset.browser_download_url].join("\n"));
  ' "$release_json")" || die "Release payload for ${CLIDOCK_REPO} is missing clidock-<tag>.tar.gz or SHA256SUMS."

  local release_tag tarball_name tarball_url sums_url
  release_tag="$(printf "%s\n" "$parsed_meta" | sed -n '1p')"
  tarball_name="$(printf "%s\n" "$parsed_meta" | sed -n '2p')"
  tarball_url="$(printf "%s\n" "$parsed_meta" | sed -n '3p')"
  sums_url="$(printf "%s\n" "$parsed_meta" | sed -n '4p')"

  local tarball_file="$TMP_STAGE/$tarball_name"
  local sums_file="$TMP_STAGE/SHA256SUMS"
  curl -fsSL --connect-timeout 10 --max-time 180 "$tarball_url" -o "$tarball_file"
  curl -fsSL --connect-timeout 10 --max-time 30 "$sums_url" -o "$sums_file"

  local expected_hash actual_hash
  expected_hash="$(awk -v target="$tarball_name" '{gsub(/^\*/, "", $2); if ($2 == target) print tolower($1)}' "$sums_file" | head -n 1)"
  [[ -n "$expected_hash" ]] || die "SHA256SUMS did not contain a digest for ${tarball_name}"
  actual_hash="$(compute_sha256 "$tarball_file")"
  [[ "$actual_hash" == "$expected_hash" ]] || die "SHA-256 verification failed for ${tarball_name}: expected ${expected_hash}, got ${actual_hash}"
  ok "Downloaded & SHA-256 verified ${tarball_name} (${actual_hash:0:16}…)"

  mkdir -p "$INSTALL_HOME" "$INSTALL_HOME/releases" "$INSTALL_HOME/bin" \
           "$INSTALL_HOME/state/claude-home" "$INSTALL_HOME/state/codex-home" "$INSTALL_HOME/state/agy-home" \
           "$INSTALL_HOME/state/workdir" "$INSTALL_HOME/state/codex-workdir" "$INSTALL_HOME/state/agy-workdir" \
           "$INSTALL_HOME/state/tmp"
  chmod 0700 "$INSTALL_HOME" "$INSTALL_HOME/state" \
             "$INSTALL_HOME/state/claude-home" "$INSTALL_HOME/state/codex-home" "$INSTALL_HOME/state/agy-home" \
             "$INSTALL_HOME/state/workdir" "$INSTALL_HOME/state/codex-workdir" "$INSTALL_HOME/state/agy-workdir" \
             "$INSTALL_HOME/state/tmp"

  local release_dir="$INSTALL_HOME/releases/$release_tag"
  local release_tmp="${release_dir}.tmp.$$"
  rm -rf "$release_tmp"
  mkdir -p "$release_tmp"
  tar -xzf "$tarball_file" --strip-components=1 -C "$release_tmp"
  chmod +x "$release_tmp/clidock" "$release_tmp/bin/clidock.mjs" "$release_tmp/install.sh" 2>/dev/null || true
  rm -rf "$release_dir"
  mv "$release_tmp" "$release_dir"

  ln -sfn "releases/$release_tag" "$INSTALL_HOME/current.tmp.$$"
  mv -Tf "$INSTALL_HOME/current.tmp.$$" "$INSTALL_HOME/current" 2>/dev/null || {
    rm -f "$INSTALL_HOME/current"
    mv "$INSTALL_HOME/current.tmp.$$" "$INSTALL_HOME/current"
  }

  APP_ROOT="$INSTALL_HOME/current"
  ACTIVE_BIN_DIR="$INSTALL_HOME/bin"
  ACTIVE_STATE_DIR="$INSTALL_HOME/state"

  mkdir -p "$SHIM_DIR"
  local shim_path="$SHIM_DIR/clidock"
  local shim_tmp="$SHIM_DIR/.clidock.tmp.$$"
  cat > "$shim_tmp" <<EOF
#!/usr/bin/env sh
set -eu
export CLIDOCK_HOME="\${CLIDOCK_HOME:-${INSTALL_HOME}}"
export CLIDOCK_CLI_NAME="clidock"
if [ -n "\${HTTP_PROXY:-}\${HTTPS_PROXY:-}\${ALL_PROXY:-}\${http_proxy:-}\${https_proxy:-}\${all_proxy:-}" ]; then
  export NODE_USE_ENV_PROXY="\${NODE_USE_ENV_PROXY:-1}"
fi
if [ -x "\$CLIDOCK_HOME/runtime/node/bin/node" ]; then
  exec "\$CLIDOCK_HOME/runtime/node/bin/node" "\$CLIDOCK_HOME/current/src/main.ts" "\$@"
fi
exec node "\$CLIDOCK_HOME/current/src/main.ts" "\$@"
EOF
  chmod 0755 "$shim_tmp"
  mv -f "$shim_tmp" "$shim_path"

  INSTALLED_VERSION="$("$shim_path" --version | awk '{print $2}')"
  ok "Installed CliDock v${INSTALLED_VERSION} (${INSTALL_HOME}/current) & command ${shim_path}"
}

normalize_providers_list() {
  local raw
  raw="$(printf "%s" "$1" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
  if [[ "$raw" == "all" ]]; then
    SELECTED_PROVIDERS="all"
    return 0
  fi
  if [[ "$raw" == "none" || "$raw" == "skip" ]]; then
    SELECTED_PROVIDERS="none"
    return 0
  fi
  local -a valid=()
  local -a parts=()
  IFS=',' read -r -a parts <<< "$raw"
  if [[ "${#parts[@]}" -gt 0 ]]; then
    local p v seen
    for p in "${parts[@]}"; do
      case "$p" in
        claude|codex|agy)
          seen=0
          if [[ "${#valid[@]}" -gt 0 ]]; then
            for v in "${valid[@]}"; do
              [[ "$v" == "$p" ]] && seen=1
            done
          fi
          [[ "$seen" -eq 0 ]] && valid+=("$p")
          ;;
        "") ;;
        *) die "Invalid CLI provider '${p}'. Expected: all, claude, codex, agy, or none." ;;
      esac
    done
  fi
  if [[ "${#valid[@]}" -eq 0 ]]; then
    SELECTED_PROVIDERS="all"
  elif [[ "${#valid[@]}" -eq 3 ]]; then
    SELECTED_PROVIDERS="all"
  else
    local IFS=','
    SELECTED_PROVIDERS="${valid[*]}"
  fi
}

prompt_cli_selection() {
  info "Step 3/5 · Selecting & installing latest upstream CLI binaries for docking"

  if [[ -n "$PROVIDERS_CHOICE" ]]; then
    normalize_providers_list "$PROVIDERS_CHOICE"
  elif [[ "$ASSUME_YES" -eq 1 ]]; then
    SELECTED_PROVIDERS="all"
  elif [[ -r /dev/tty && -w /dev/tty ]]; then
    printf "\n%sWhich upstream AI CLIs would you like to install latest verified binaries for?%s\n" "$C_BOLD" "$C_RESET" > /dev/tty
    printf "  %s[1]%s All CLIs — Claude Code + OpenAI Codex + Google Antigravity %s(Recommended)%s\n" "$C_CYAN" "$C_RESET" "$C_GREEN" "$C_RESET" > /dev/tty
    printf "  %s[2]%s Claude Code only (claude)\n" "$C_CYAN" "$C_RESET" > /dev/tty
    printf "  %s[3]%s OpenAI Codex only (codex)\n" "$C_CYAN" "$C_RESET" > /dev/tty
    printf "  %s[4]%s Google Antigravity only (agy)\n" "$C_CYAN" "$C_RESET" > /dev/tty
    printf "  %s[5]%s Custom combination (e.g. claude,codex)\n" "$C_CYAN" "$C_RESET" > /dev/tty
    printf "  %s[6]%s Skip binary download for now (run 'clidock update' later)\n\n" "$C_CYAN" "$C_RESET" > /dev/tty

    local answer=""
    printf "%sSelect an option [1-6] (default: 1): %s" "$C_BOLD" "$C_RESET" > /dev/tty
    read -r answer < /dev/tty || answer="1"
    answer="${answer:-1}"

    case "$answer" in
      1|all|ALL) SELECTED_PROVIDERS="all" ;;
      2|claude)  SELECTED_PROVIDERS="claude" ;;
      3|codex)   SELECTED_PROVIDERS="codex" ;;
      4|agy)     SELECTED_PROVIDERS="agy" ;;
      5|custom)
        local custom_raw=""
        printf "%sEnter comma-separated CLIs (claude,codex,agy): %s" "$C_BOLD" "$C_RESET" > /dev/tty
        read -r custom_raw < /dev/tty || custom_raw="all"
        normalize_providers_list "${custom_raw:-all}"
        ;;
      6|none|skip) SELECTED_PROVIDERS="none" ;;
      *)
        normalize_providers_list "$answer"
        ;;
    esac
  else
    warn "No interactive TTY detected and --providers was not specified; defaulting to 'all'."
    SELECTED_PROVIDERS="all"
  fi

  if [[ "$SELECTED_PROVIDERS" == "none" ]]; then
    ok "Skipped upstream binary download (run 'clidock install' anytime to fetch claude, codex, or agy)."
    return 0
  fi

  ok "Selected upstream CLIs: ${SELECTED_PROVIDERS}"
  if [[ "$INSTALL_MODE" == "global" ]]; then
    CLIDOCK_HOME="$INSTALL_HOME" "$NODE_BIN" "$APP_ROOT/scripts/fetch-binaries.ts" --provider "$SELECTED_PROVIDERS"
  else
    CLIDOCK_BIN_DIR="$ACTIVE_BIN_DIR" CLIDOCK_STATE_DIR="$ACTIVE_STATE_DIR" \
      "$NODE_BIN" "$APP_ROOT/scripts/fetch-binaries.ts" --provider "$SELECTED_PROVIDERS"
  fi

  local expected_list="$SELECTED_PROVIDERS"
  [[ "$expected_list" == "all" ]] && expected_list="claude,codex,agy"
  local -a expected_bins=()
  local missing_bins=()
  IFS=',' read -r -a expected_bins <<< "$expected_list"
  local b
  for b in "${expected_bins[@]}"; do
    [[ -n "$b" ]] || continue
    if [[ ! -x "$ACTIVE_BIN_DIR/$b" ]]; then
      missing_bins+=("$b")
    fi
  done
  if [[ "${#missing_bins[@]}" -gt 0 ]]; then
    die "Expected provider binaries were not installed into ${ACTIVE_BIN_DIR}: ${missing_bins[*]}. Run 'clidock install ${SELECTED_PROVIDERS}' to retry."
  fi

  ok "Upstream CLI binaries installed & cryptographically verified in ${ACTIVE_BIN_DIR}"
}

run_verification_suite() {
  info "Step 4/5 · Running automated unit, quarantine & zero-leak verification suite"

  if [[ "$RUN_TESTS" -eq 0 ]]; then
    warn "Skipped test verification (--skip-tests)."
    return 0
  fi

  if compgen -G "$APP_ROOT/test/unit/*.test.ts" >/dev/null 2>&1; then
    "$NODE_BIN" --test --test-concurrency=8 "$APP_ROOT"/test/unit/*.test.ts
    ok "Offline unit, protocol parity & provider quarantine suite passed"
  fi

  if [[ "$SELECTED_PROVIDERS" != "none" ]]; then
    if [[ "$INSTALL_MODE" == "global" ]]; then
      CLIDOCK_HOME="$INSTALL_HOME" \
        "$NODE_BIN" "$APP_ROOT/scripts/verify-upgrade.ts" --provider "$SELECTED_PROVIDERS" --offline-only >/dev/null
    else
      CLIDOCK_BIN_DIR="$ACTIVE_BIN_DIR" CLIDOCK_STATE_DIR="$ACTIVE_STATE_DIR" \
        "$NODE_BIN" "$APP_ROOT/scripts/verify-upgrade.ts" --provider "$SELECTED_PROVIDERS" --offline-only >/dev/null
    fi
    ok "6-vector binary isolation, capability probe & zero-host-leak audit passed (${SELECTED_PROVIDERS})"
  fi

  if [[ "$INSTALL_SHIM" -eq 1 && -x "$SHIM_DIR/clidock" ]]; then
    "$SHIM_DIR/clidock" --version >/dev/null
    "$SHIM_DIR/clidock" --help >/dev/null
    ok "Verified global '${SHIM_DIR}/clidock' CLI command execution"
  fi
}

configure_shell_path() {
  info "Step 5/5 · Finalizing shell PATH & installation summary"

  PATH_UPDATED_PROFILE=""
  if [[ "$INSTALL_SHIM" -eq 0 ]]; then
    return 0
  fi

  case ":${PATH}:" in
    *":${SHIM_DIR}:"*)
      ok "${SHIM_DIR} is already on your PATH"
      return 0
      ;;
  esac

  if [[ "$MODIFY_PATH" -eq 0 ]]; then
    warn "${SHIM_DIR} is not on PATH (--no-modify-path set). Add: export PATH=\"${SHIM_DIR}:\$PATH\""
    return 0
  fi

  local user_shell profile_file=""
  user_shell="$(basename "${SHELL:-sh}")"

  if [[ "$user_shell" == "fish" ]]; then
    profile_file="$HOME/.config/fish/config.fish"
    mkdir -p "$(dirname "$profile_file")"
    touch "$profile_file"
    if ! grep -Fq "# >>> clidock initialize >>>" "$profile_file" 2>/dev/null; then
      cat >> "$profile_file" <<EOF

# >>> clidock initialize >>>
fish_add_path -g "${SHIM_DIR}"
# <<< clidock initialize <<<
EOF
      PATH_UPDATED_PROFILE="$profile_file"
    fi
  else
    case "$user_shell" in
      zsh)  profile_file="$HOME/.zshrc" ;;
      bash)
        if [[ "$HOST_OS" == "darwin" && -f "$HOME/.bash_profile" ]]; then
          profile_file="$HOME/.bash_profile"
        else
          profile_file="$HOME/.bashrc"
        fi
        ;;
      *)    profile_file="$HOME/.profile" ;;
    esac
    touch "$profile_file"
    if ! grep -Fq "# >>> clidock initialize >>>" "$profile_file" 2>/dev/null; then
      cat >> "$profile_file" <<EOF

# >>> clidock initialize >>>
case ":\$PATH:" in
  *":${SHIM_DIR}:"*) ;;
  *) export PATH="${SHIM_DIR}:\$PATH" ;;
esac
# <<< clidock initialize <<<
EOF
      PATH_UPDATED_PROFILE="$profile_file"
    fi
  fi

  if [[ -n "$PATH_UPDATED_PROFILE" ]]; then
    ok "Added ${SHIM_DIR} to ${PATH_UPDATED_PROFILE}"
  else
    ok "PATH entry already present in ${profile_file}"
  fi
}

print_final_summary() {
  local run_cmd="clidock"
  if [[ "$INSTALL_SHIM" -eq 0 ]]; then
    run_cmd="./clidock"
  fi

  printf "\n%s%sCliDock v%s is installed and verified!%s\n" "$C_BOLD" "$C_GREEN" "$INSTALLED_VERSION" "$C_RESET"
  printf "  %sMode:%s         %s\n" "$C_DIM" "$C_RESET" "$INSTALL_MODE"
  printf "  %sCommand:%s      %s\n" "$C_DIM" "$C_RESET" "$( [[ "$INSTALL_SHIM" -eq 1 ]] && echo "${SHIM_DIR}/clidock" || echo "${APP_ROOT}/clidock" )"
  printf "  %sCLI Binaries:%s %s (%s)\n" "$C_DIM" "$C_RESET" "$ACTIVE_BIN_DIR" "$SELECTED_PROVIDERS"
  printf "  %sAuth State:%s   %s (0700 isolated — host ~/.claude, ~/.codex & ~/.gemini untouched)\n" "$C_DIM" "$C_RESET" "$ACTIVE_STATE_DIR"

  if [[ -n "${PATH_UPDATED_PROFILE:-}" ]]; then
    printf "\n%sReload your shell once (or open a new terminal):%s\n" "$C_YELLOW" "$C_RESET"
    printf "  export PATH=\"%s:\$PATH\"\n" "$SHIM_DIR"
  fi

  printf "\n%sQuickstart Commands:%s\n" "$C_BOLD" "$C_RESET"
  printf "  %s%s login claude%s      # Sign in to isolated Claude Code subscription\n" "$C_CYAN" "$run_cmd" "$C_RESET"
  printf "  %s%s login codex%s       # Sign in to isolated OpenAI Codex subscription\n" "$C_CYAN" "$run_cmd" "$C_RESET"
  printf "  %s%s login agy%s         # Sign in to isolated Google Antigravity subscription\n" "$C_CYAN" "$run_cmd" "$C_RESET"
  printf "  %s%s all%s               # Launch interactive TUI + Unified Gateway (:4140) & docks (:4141..:4143)\n" "$C_CYAN" "$run_cmd" "$C_RESET"
  printf "  %s%s --help%s            # See all hosting, quota monitoring, update & self-update options\n\n" "$C_CYAN" "$run_cmd" "$C_RESET"
}

main() {
  detect_platform
  detect_invocation_context
  ensure_node_runtime
  install_core_clidock
  prompt_cli_selection
  run_verification_suite
  configure_shell_path
  print_final_summary
}

main

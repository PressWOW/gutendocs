#!/usr/bin/env bash
# Gutendocs website installer for macOS and Linux.
# Copyright (c) 2026 EVERYWOW AG (PressWOW).
# Dedicated to the public domain under CC0 1.0 Universal (CC0-1.0).
# See https://github.com/PressWOW/gutendocs/blob/main/LICENSE

{
main() {
  set -u

  # Core constants
  REPO_SLUG="PressWOW/gutendocs"
  REPO_HTTPS_URL="https://github.com/PressWOW/gutendocs.git"
  COMMIT_API_BASE="https://api.github.com/repos/PressWOW/gutendocs/commits"
  ARCHIVE_BASE="https://codeload.github.com/PressWOW/gutendocs/tar.gz"
  PKG_NAME="@presswow/gutendocs"
  SCRIPT_URL="https://gutendocs.com/install.sh"
  NODE_MIN="24.18.0"
  NPM_MIN="11.16.0"

  # Runtime state
  PINNED_SHA=""
  TARGET_SHA=""
  REPLACE_SHA_ENV=""
  HAS_REPLACE_SHA_ENV=0
  USED_SESSION_PREFIX=0
  INHERITED_SESSION_PREFIX=0
  PERSISTED_VERIFIED=0
  ORIGINAL_PATH="${PATH:-}"
  USER_NPMRC=""
  ORIG_UMASK=""
  SHELL_KIND="bash"
  SHELL_RC=""
  OS_NAME=""
  CPU_ARCH=""
  LINUX_DISTRO=""
  LINUX_LIBC=""
  NODE_BIN=""
  NODE_VER=""
  NPM_BIN=""
  NPM_VER=""
  GIT_BIN=""
  CURL_BIN=""
  NPM_REGISTRY=""
  NPM_PREFIX=""
  NPM_ROOT=""
  BIN_DIR=""
  SCOPE_DIR=""
  PKG_DIR=""
  LAUNCHER_PATH=""
  STATE_DIR=""
  LOCK_DIR=""
  RECOVERY_DIR=""
  JOURNAL_FILE=""
  WORK_DIR=""
  OLD_SHA=""
  EXISTING_MODE="fresh"
  IN_MUTATION=0
  HANDLING_FAILURE=0
  INSTALL_CHILD_PID=""

  # Collected preflight blockers
  BLOCKERS=""
  NEED_NODE_HELP=0
  NEED_BUN_HELP=0
  NEED_GIT_HELP=0
  NEED_NETWORK_HELP=0

  # Helper functions (Bash 3.2 compatible; no associative arrays or Bash 4+ expansions)
  log_info() {
    printf '%s\n' "$1"
  }

  log_err() {
    printf 'Error: %s\n' "$1" >&2
  }

  add_blocker() {
    if [ -z "$BLOCKERS" ]; then
      BLOCKERS="- $1"
    else
      BLOCKERS="${BLOCKERS}
- $1"
    fi
  }

  to_lower_ascii() {
    printf '%s' "$1" | tr 'A-Z' 'a-z'
  }

  is_hex40() {
    _val="$1"
    if [ "${#_val}" -ne 40 ]; then
      return 1
    fi
    case "$_val" in
      *[!0-9a-fA-F]*) return 1 ;;
      *) return 0 ;;
    esac
  }

  redact_url() {
    printf '%s' "$1" | sed \
      -e 's|://[^/@[:space:]]*@|://[redacted]@|g' \
      -e 's|\([?&][^=&[:space:]]*[Tt][Oo][Kk][Ee][Nn][^=&[:space:]]*\)=[^&[:space:]]*|\1=[redacted]|g' \
      -e 's|\([?&][^=&[:space:]]*[Kk][Ee][Yy][^=&[:space:]]*\)=[^&[:space:]]*|\1=[redacted]|g' \
      -e 's|\([?&][^=&[:space:]]*[Pp][Aa][Ss][Ss][^=&[:space:]]*\)=[^&[:space:]]*|\1=[redacted]|g' \
      -e 's|\([?&][^=&[:space:]]*[Ss][Ee][Cc][Rr][Ee][Tt][^=&[:space:]]*\)=[^&[:space:]]*|\1=[redacted]|g' \
      -e 's|\([?&][^=&[:space:]]*[Aa][Uu][Tt][Hh][^=&[:space:]]*\)=[^&[:space:]]*|\1=[redacted]|g'
  }

  retry_command() {
    if [ -n "$PINNED_SHA" ]; then
      printf 'GUTENDOCS_COMMIT=%s curl -fsSL %s | bash' "$PINNED_SHA" "$SCRIPT_URL"
    else
      printf 'curl -fsSL %s | bash' "$SCRIPT_URL"
    fi
  }

  parse_semver_strict() {
    # Sets PARSED_MAJOR, PARSED_MINOR, PARSED_PATCH. Rejects prereleases, leading v optional via $2.
    _raw="$1"
    _strip_v="${2:-0}"
    PARSED_MAJOR=""
    PARSED_MINOR=""
    PARSED_PATCH=""

    if [ "$_strip_v" = "1" ]; then
      case "$_raw" in
        v*) _raw="${_raw#v}" ;;
        *) return 1 ;;
      esac
    fi

    # Reject anything outside digits and dots, or leading/trailing/consecutive dots
    case "$_raw" in
      ""|.*|*.|*..*|*[!0-9.]*) return 1 ;;
    esac

    _old_ifs="$IFS"
    IFS='.'
    set -- $_raw
    IFS="$_old_ifs"
    if [ "$#" -ne 3 ]; then
      return 1
    fi
    _maj="$1"
    _min="$2"
    _pat="$3"

    for _seg in "$_maj" "$_min" "$_pat"; do
      case "$_seg" in
        ""|*[!0-9]*) return 1 ;;
        0[0-9]*) return 1 ;;
      esac
    done

    PARSED_MAJOR="$_maj"
    PARSED_MINOR="$_min"
    PARSED_PATCH="$_pat"
    return 0
  }

  semver_ge() {
    # Compare $1.$2.$3 >= $4.$5.$6
    if [ "$1" -gt "$4" ]; then return 0; fi
    if [ "$1" -lt "$4" ]; then return 1; fi
    if [ "$2" -gt "$5" ]; then return 0; fi
    if [ "$2" -lt "$5" ]; then return 1; fi
    if [ "$3" -ge "$6" ]; then return 0; fi
    return 1
  }

  strip_trailing_slashes() {
    _p="$1"
    while [ "$_p" != "/" ]; do
      case "$_p" in
        */) _p="${_p%/}" ;;
        *) break ;;
      esac
    done
    printf '%s' "$_p"
  }

  canonical_path() {
    _target="$(strip_trailing_slashes "$1")"
    _depth=0
    while [ -L "$_target" ] && [ "$_depth" -lt 40 ]; do
      _link="$(readlink "$_target" 2>/dev/null || true)"
      if [ -z "$_link" ]; then
        break
      fi
      case "$_link" in
        /*) _target="$_link" ;;
        *) _target="$(dirname "$_target")/$_link" ;;
      esac
      _target="$(strip_trailing_slashes "$_target")"
      _depth=$((_depth + 1))
    done

    _suffix=""
    _cur="$_target"
    while [ ! -d "$_cur" ] && [ "$_cur" != "/" ] && [ "$_cur" != "." ]; do
      _part="$(basename "$_cur")"
      if [ -z "$_suffix" ]; then
        _suffix="$_part"
      else
        _suffix="${_part}/${_suffix}"
      fi
      _cur="$(dirname "$_cur")"
    done

    _base_real="$(cd -P "$_cur" 2>/dev/null && pwd -P || printf '%s' "$_cur")"
    _base_real="$(strip_trailing_slashes "$_base_real")"
    if [ -z "$_suffix" ]; then
      printf '%s\n' "$_base_real"
    else
      case "$_base_real" in
        /) printf '/%s\n' "$_suffix" ;;
        *) printf '%s/%s\n' "$_base_real" "$_suffix" ;;
      esac
    fi
  }

  check_writable_or_parent() {
    # Read-only permission and traversal check without creating probe files.
    _path="$(strip_trailing_slashes "$1")"
    if [ -z "$_path" ]; then
      return 1
    fi

    # Walk up until we find an existing path component.
    _cur="$_path"
    while [ ! -e "$_cur" ] && [ ! -L "$_cur" ] && [ "$_cur" != "/" ]; do
      _cur="$(dirname "$_cur")"
    done

    # Existing target must be a real directory (not a file or dangling link).
    if [ ! -d "$_cur" ]; then
      return 1
    fi

    # Require write and execute (traverse) permissions on nearest existing directory.
    if [ ! -w "$_cur" ] || [ ! -x "$_cur" ]; then
      return 1
    fi

    # Verify traversal permission on all ancestor directories up to root.
    _anc="$_cur"
    while [ "$_anc" != "/" ]; do
      _anc="$(dirname "$_anc")"
      if [ ! -d "$_anc" ] || [ ! -x "$_anc" ]; then
        return 1
      fi
    done
    return 0
  }

  dir_on_path() {
    _wanted="$(canonical_path "$1")"
    _rest="${PATH:-}:"
    while [ -n "$_rest" ]; do
      _entry="${_rest%%:*}"
      _rest="${_rest#*:}"
      if [ -z "$_entry" ]; then
        continue
      fi
      _cand="$(canonical_path "$_entry")"
      if [ "$_cand" = "$_wanted" ]; then
        return 0
      fi
    done
    return 1
  }

  run_git() {
    GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND=/bin/false "$GIT_BIN" "$@"
  }

  run_npm_probe() {
    npm_config_update_notifier=false \
    npm_config_logs_max=0 \
    npm_config_loglevel=silent \
    "$NPM_BIN" "$@"
  }

  is_interactive_tty() {
    if [ -n "${CI:-}" ] && [ "${CI}" != "0" ] && [ "${CI}" != "false" ]; then
      return 1
    fi
    if ! ( : </dev/tty >/dev/tty ) 2>/dev/null; then
      return 1
    fi
    return 0
  }

  prompt_yes_no() {
    _question="$1"
    if ! is_interactive_tty; then
      return 2
    fi
    exec 8>&2 2>/dev/null
    if ! exec 9<>/dev/tty; then
      exec 2>&8 8>&-
      return 2
    fi
    exec 2>&8 8>&-
    printf '%s [y/N]: ' "$_question" >&9
    _ans=""
    _read_rc=0
    if read -r -t 60 _ans <&9; then
      _read_rc=0
    else
      _read_rc=$?
    fi
    exec 9>&- 9<&-
    if [ "$_read_rc" -ne 0 ]; then
      if [ "$_read_rc" -ge 128 ]; then
        log_err "Timed out waiting for response."
      fi
      return 1
    fi
    case "$_ans" in
      [yY]|[yY][eE][sS]) return 0 ;;
      *) return 1 ;;
    esac
  }

  detect_platform() {
    OS_NAME="$(uname -s 2>/dev/null || printf 'unknown')"
    CPU_ARCH="$(uname -m 2>/dev/null || printf 'unknown')"
    if [ "$OS_NAME" = "Linux" ]; then
      if [ -r /etc/os-release ]; then
        LINUX_DISTRO="$(sed -n 's/^ID=//p' /etc/os-release 2>/dev/null | head -n 1 | tr -d '"' | tr 'A-Z' 'a-z')"
      fi
      if command -v ldd >/dev/null 2>&1; then
        if ldd --version 2>&1 | grep -qi 'musl'; then
          LINUX_LIBC="musl"
        else
          LINUX_LIBC="glibc"
        fi
      elif ls /lib/ld-musl-* >/dev/null 2>&1; then
        LINUX_LIBC="musl"
      fi
    fi

    case "${SHELL:-}" in
      */zsh)
        SHELL_KIND="zsh"
        SHELL_RC="${HOME:-~}/.zshrc"
        ;;
      */bash)
        SHELL_KIND="bash"
        if [ "$OS_NAME" = "Darwin" ]; then
          SHELL_RC="${HOME:-~}/.bash_profile"
        else
          SHELL_RC="${HOME:-~}/.bashrc"
        fi
        ;;
      *)
        if [ "$OS_NAME" = "Darwin" ]; then
          SHELL_KIND="zsh"
          SHELL_RC="${HOME:-~}/.zshrc"
        else
          SHELL_KIND="sh"
          SHELL_RC="${HOME:-~}/.profile"
        fi
        ;;
    esac
  }

  node_is_bun_shim() {
    _nbin="$1"
    _resolved="$(canonical_path "$_nbin")"
    _base="$(basename "$_resolved" | tr 'A-Z' 'a-z')"
    case "$_base" in
      bun|bun-*|bunx) return 0 ;;
    esac

    # Inspect script header BEFORE executing the binary so a Bun wrapper is not invoked.
    if [ -r "$_resolved" ] && [ -f "$_resolved" ]; then
      _magic="$(LC_ALL=C dd if="$_resolved" bs=2 count=1 2>/dev/null | LC_ALL=C tr -d '\0' || true)"
      if [ "$_magic" = "#!" ]; then
        if head -n 15 "$_resolved" 2>/dev/null | grep -E '^[[:space:]]*(exec[[:space:]]+)?("([^"]*/)?bun"([[:space:]]|$)|'\''([^'\'']*/)?bun'\''([[:space:]]|$)|([^[:space:]"'\'']*/)?bun([[:space:]]|$))' >/dev/null 2>&1; then
          return 0
        fi
      fi
    fi

    _nver_out="$("$_nbin" -v 2>&1 || true)"
    if printf '%s' "$_nver_out" | grep -qi 'bun'; then
      return 0
    fi

    _probe_out="$("$_nbin" -p "process.versions && process.versions.bun ? 'bun' : ''" 2>/dev/null || true)"
    if [ "$_probe_out" = "bun" ]; then
      return 0
    fi
    return 1
  }

  check_npm_node_compatibility() {
    _nmaj="$1"
    _nmin="$2"
    _npat="$3"
    _pmaj="$4"
    _pmin="$5"
    _ppat="$6"

    # Reviewed npm-to-Node compatibility table matching npm's engines.node metadata.
    # Unknown npm versions or unrecognized manifest engines.node ranges fail closed.
    _expected_range=""
    if [ "$_pmaj" -eq 11 ] && [ "$_pmin" -ge 16 ] && [ "$_pmin" -le 21 ]; then
      _expected_range="^20.17.0 || >=22.9.0"
    elif [ "$_pmaj" -eq 12 ] && [ "$_pmin" -ge 0 ] && [ "$_pmin" -le 2 ]; then
      _expected_range="^22.22.2 || ^24.15.0 || >=26.0.0"
    else
      add_blocker "npm ${NPM_VER} is outside the reviewed npm-to-Node compatibility table (unknown engines.node range; failing closed)."
      NEED_NODE_HELP=1
      return 1
    fi

    # Cross-check real npm package.json engines.node when present beside the resolved npm binary.
    _npm_real="$(canonical_path "$NPM_BIN")"
    _npm_pkg=""
    for _cand_pkg in "$(dirname "$_npm_real")/../package.json" "$(dirname "$_npm_real")/../../package.json"; do
      if [ -f "$_cand_pkg" ] && [ -r "$_cand_pkg" ]; then
        if tr -d '\r\n' < "$_cand_pkg" 2>/dev/null | grep -Eq '"name"[[:space:]]*:[[:space:]]*"npm"'; then
          _npm_pkg="$_cand_pkg"
          break
        fi
      fi
    done

    if [ -n "$_npm_pkg" ]; then
      _manifest_node=""
      if [ -n "$NODE_BIN" ]; then
        _manifest_node="$("$NODE_BIN" -e 'const fs=require("fs");try{const o=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(o&&o.engines&&typeof o.engines.node==="string")process.stdout.write(o.engines.node);}catch{}' "$_npm_pkg" 2>/dev/null || true)"
      fi
      if [ -z "$_manifest_node" ]; then
        _manifest_node="$(tr -d '\r\n' < "$_npm_pkg" 2>/dev/null | sed -n 's/.*"engines"[[:space:]]*:[[:space:]]*{[^}]*"node"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
      fi
      if [ -z "$_manifest_node" ]; then
        add_blocker "npm ${NPM_VER} manifest (${_npm_pkg}) has a missing or unparseable engines.node range. Failing closed."
        NEED_NODE_HELP=1
        return 1
      fi
      if [ "$_manifest_node" != "$_expected_range" ]; then
        add_blocker "npm ${NPM_VER} declares an unreviewed engines.node range (${_manifest_node}; expected ${_expected_range}). Failing closed."
        NEED_NODE_HELP=1
        return 1
      fi
    fi

    # Evaluate numeric compatibility against the reviewed range (combined with Gutendocs Node >= 24.18.0).
    if [ "$_expected_range" = "^20.17.0 || >=22.9.0" ]; then
      if semver_ge "$_nmaj" "$_nmin" "$_npat" 24 18 0; then
        return 0
      fi
    elif [ "$_expected_range" = "^22.22.2 || ^24.15.0 || >=26.0.0" ]; then
      if [ "$_nmaj" -eq 24 ] && [ "$_nmin" -ge 18 ]; then
        return 0
      fi
      if [ "$_nmaj" -ge 26 ]; then
        return 0
      fi
    fi

    add_blocker "Node.js v${NODE_VER} is incompatible with npm ${NPM_VER} (npm requires ${_expected_range}; Node 25 is excluded by npm 12.0-12.2)."
    NEED_NODE_HELP=1
    return 1
  }

  print_node_steps() {
    _arch_label="x64"
    case "$CPU_ARCH" in
      arm64|aarch64) _arch_label="arm64" ;;
      x86_64|amd64) _arch_label="x64" ;;
      *) _arch_label="$CPU_ARCH" ;;
    esac

    _os_label="linux"
    _archive_ext="tar.xz"
    if [ "$OS_NAME" = "Darwin" ]; then
      _os_label="darwin"
      _archive_ext="tar.gz"
    fi

    _node_dir="${HOME:-/tmp}/.local/node"
    _shell_rc="${SHELL_RC:-${HOME:-~}/.bashrc}"

    printf '\nNode.js setup (official archive, user-owned):\n' >&2
    if [ "$NEED_BUN_HELP" -eq 1 ]; then
      printf '  Gutendocs uses WordPress Playground and PHP-WASM, which require real Node.js >=%s.\n' "$NODE_MIN" >&2
      printf '  Bun alone cannot run this supported installation (do not use bun install -g).\n' >&2
    fi
    printf '  1. Download a supported Node.js LTS archive (>= %s with compatible bundled npm) for %s-%s from:\n' "$NODE_MIN" "$_os_label" "$_arch_label" >&2
    printf '     https://nodejs.org/en/download\n' >&2
    printf '  2. Verify the published SHASUMS256.txt checksum for the downloaded .%s archive.\n' "$_archive_ext" >&2
    printf '  3. Extract it into a new user-owned directory such as %s:\n' "$_node_dir" >&2
    printf '     mkdir -p "%s"\n' "$_node_dir" >&2
    if [ "$_archive_ext" = "tar.gz" ]; then
      printf '     tar -xzf node-v<version>-%s-%s.tar.gz --strip-components=1 -C "%s"\n' "$_os_label" "$_arch_label" "$_node_dir" >&2
    else
      printf '     tar -xJf node-v<version>-%s-%s.tar.xz --strip-components=1 -C "%s"\n' "$_os_label" "$_arch_label" "$_node_dir" >&2
    fi
    printf '  4. Prepend %s/bin to PATH in %s and reopen your terminal:\n' "$_node_dir" "$_shell_rc" >&2
    printf '     export PATH="%s/bin:$PATH"\n' "$_node_dir" >&2
  }

  print_git_steps() {
    printf '\nGit setup:\n' >&2
    printf '  Official downloads: https://git-scm.com/downloads\n' >&2
    if [ "$OS_NAME" = "Darwin" ]; then
      printf '  macOS: run `xcode-select --install` to install Apple Command Line Tools with Git HTTPS support.\n' >&2
    else
      case "$LINUX_DISTRO" in
        ubuntu|debian|pop|linuxmint)
          printf '  Debian/Ubuntu (run manually as an administrator): sudo apt-get update && sudo apt-get install -y git\n' >&2
          ;;
        fedora|rhel|centos|rocky|almalinux)
          printf '  Fedora/RHEL (run manually as an administrator): sudo dnf install -y git\n' >&2
          ;;
        arch|manjaro|endeavouros)
          printf '  Arch Linux (run manually as an administrator): sudo pacman -S --needed git\n' >&2
          ;;
        alpine)
          printf '  Alpine Linux (run manually as an administrator): apk add git\n' >&2
          ;;
        opensuse*|sles)
          printf '  openSUSE (run manually as an administrator): sudo zypper install -y git\n' >&2
          ;;
        *)
          printf '  Install Git with HTTPS support (git-remote-https) using your distribution documentation or https://git-scm.com/downloads.\n' >&2
          ;;
      esac
    fi
  }

  resolve_user_npmrc() {
    _rc="$(run_npm_probe config get userconfig 2>/dev/null | tr -d '\r' | head -n 1 || true)"
    if [ -z "$_rc" ] || [ "$_rc" = "undefined" ] || [ "$_rc" = "null" ]; then
      _rc="${NPM_CONFIG_USERCONFIG:-${HOME:-~}/.npmrc}"
    fi
    USER_NPMRC="$_rc"
  }

  print_prefix_manual_steps() {
    _user_prefix="${1:-${HOME:-~}/.local}"
    _user_bin="${_user_prefix}/bin"
    _rc_path="${SHELL_RC:-${HOME:-~}/.bashrc}"
    if [ -z "$USER_NPMRC" ]; then
      resolve_user_npmrc
    fi

    printf '\nManual user-local npm prefix setup (nothing has been installed yet; recommended for ordinary users):\n' >&2
    printf '  For this shell session only:\n' >&2
    printf '    export npm_config_prefix="%s"\n' "$_user_prefix" >&2
    printf '    export PATH="$npm_config_prefix/bin:$PATH"\n' >&2
    printf '    %s\n' "$(retry_command)" >&2
    printf '\n  To persist across future terminals (user npmrc %s + shell startup file):\n' "$USER_NPMRC" >&2
    printf '    1. Set user npm prefix:\n' >&2
    printf '         npm config set prefix "%s" --location=user\n' "$_user_prefix" >&2
    printf '    2. Add this single line once to %s:\n' "$_rc_path" >&2
    printf '         export PATH="%s:$PATH"\n' "$_user_bin" >&2
    printf '    3. Open a fresh terminal.\n' >&2
    printf '    4. Rerun the installer:\n' >&2
    printf '         %s\n' "$(retry_command)" >&2
    printf '    5. Then verify:\n' >&2
    printf '         gutendocs --version\n' >&2
    printf '         gutendocs init my-docs\n' >&2
    printf '  To restore your previous npm prefix later:\n' >&2
    printf '    npm config delete prefix --location=user\n' >&2
  }

  verify_fresh_terminal_resolution() {
    _expected_ver="$1"
    _expected_prefix_canon="$(canonical_path "$NPM_PREFIX")"
    _expected_launcher_canon="$(canonical_path "$LAUNCHER_PATH")"
    _expected_bin_canon="$(canonical_path "$BIN_DIR")"

    # 1. Verify persisted user npmrc prefix without session npm_config_prefix/NPM_CONFIG_PREFIX overrides.
    _persisted_prefix="$(
      unset npm_config_prefix NPM_CONFIG_PREFIX
      export PATH="$ORIGINAL_PATH"
      run_npm_probe prefix -g 2>/dev/null | tr -d '\r' | head -n 1 || true
    )"
    if [ -z "$_persisted_prefix" ] || [ "$(canonical_path "$_persisted_prefix")" != "$_expected_prefix_canon" ]; then
      return 1
    fi

    # 2. Spawn a clean shell matching the user shell startup file with ORIGINAL_PATH and unset prefix env vars.
    _fresh_probe_cmd='p="$(command -v gutendocs 2>/dev/null || true)"; v="$(cd / && gutendocs --version 2>/dev/null | tr -d "\r" | head -n 1 || true)"; printf "GD_FRESH_BIN=%s\nGD_FRESH_VER=%s\n" "$p" "$v"'
    _fresh_out=""
    if [ "$SHELL_KIND" = "zsh" ] && command -v zsh >/dev/null 2>&1; then
      _fresh_out="$(
        unset npm_config_prefix NPM_CONFIG_PREFIX
        export PATH="$ORIGINAL_PATH"
        zsh -ic "$_fresh_probe_cmd" </dev/null 2>/dev/null || true
      )"
    elif [ "$SHELL_KIND" = "bash" ] && [ "$SHELL_RC" = "${HOME}/.bash_profile" ]; then
      _fresh_out="$(
        unset npm_config_prefix NPM_CONFIG_PREFIX
        export PATH="$ORIGINAL_PATH"
        bash -lc "$_fresh_probe_cmd" </dev/null 2>/dev/null || true
      )"
    elif [ "$SHELL_KIND" = "bash" ]; then
      _fresh_out="$(
        unset npm_config_prefix NPM_CONFIG_PREFIX
        export PATH="$ORIGINAL_PATH"
        bash -ic "$_fresh_probe_cmd" </dev/null 2>/dev/null || true
      )"
    else
      _fresh_out="$(
        unset npm_config_prefix NPM_CONFIG_PREFIX
        export PATH="$ORIGINAL_PATH"
        sh -lc "$_fresh_probe_cmd" </dev/null 2>/dev/null || true
      )"
    fi

    _fresh_bin="$(printf '%s\n' "$_fresh_out" | sed -n 's/^GD_FRESH_BIN=//p' | tail -n 1)"
    _fresh_ver="$(printf '%s\n' "$_fresh_out" | sed -n 's/^GD_FRESH_VER=//p' | tail -n 1)"
    if [ -z "$_fresh_bin" ] || [ "$_fresh_ver" != "$_expected_ver" ]; then
      return 1
    fi
    if [ "$(canonical_path "$_fresh_bin")" != "$_expected_launcher_canon" ]; then
      return 1
    fi
    if [ "$(canonical_path "$(dirname "$_fresh_bin")")" != "$_expected_bin_canon" ]; then
      return 1
    fi
    return 0
  }

  offer_and_verify_persistent_prefix() {
    _expected_ver="$1"
    PERSISTED_VERIFIED=0
    _path_line="export PATH=\"${BIN_DIR}:\$PATH\""
    if [ -z "$USER_NPMRC" ]; then
      resolve_user_npmrc
    fi

    printf '\nSession-only prefix used (%s). Without persistent setup, fresh terminals will not find gutendocs.\n' "$NPM_PREFIX"
    printf 'To make gutendocs available in fresh terminals, this installer can apply these exact user-local changes:\n'
    printf '  1. User npm config (%s): npm config set prefix "%s" --location=user\n' "$USER_NPMRC" "$NPM_PREFIX"
    printf '  2. Shell startup file (%s): append one line (only if absent, preserving existing bytes):\n' "$SHELL_RC"
    printf '       %s\n' "$_path_line"
    printf '  Undo later: npm config delete prefix --location=user and remove that line from %s.\n' "$SHELL_RC"

    if prompt_yes_no "Apply these user-local prefix and PATH changes and verify in a fresh shell?"; then
      _persist_ok=1
      _already_present=0

      # Validate shell startup file safety and writability BEFORE mutating user npmrc.
      if [ -L "$SHELL_RC" ]; then
        log_err "Refusing to edit symlinked shell startup file ${SHELL_RC}."
        _persist_ok=0
      elif [ -e "$SHELL_RC" ] && [ ! -f "$SHELL_RC" ]; then
        log_err "Refusing to edit non-regular shell startup file ${SHELL_RC}."
        _persist_ok=0
      elif [ -f "$SHELL_RC" ]; then
        if [ ! -r "$SHELL_RC" ]; then
          log_err "Shell startup file ${SHELL_RC} is not readable."
          _persist_ok=0
        elif grep -Fqx "$_path_line" "$SHELL_RC" 2>/dev/null; then
          _already_present=1
        elif [ ! -w "$SHELL_RC" ]; then
          log_err "Shell startup file ${SHELL_RC} is not writable."
          _persist_ok=0
        fi
      else
        _rc_parent="$(dirname "$SHELL_RC")"
        if ! check_writable_or_parent "$_rc_parent"; then
          log_err "Parent directory of shell startup file (${_rc_parent}) is not writable."
          _persist_ok=0
        fi
      fi

      if [ "$_persist_ok" -eq 1 ]; then
        if ! (
          unset npm_config_prefix NPM_CONFIG_PREFIX
          npm_config_update_notifier=false \
          npm_config_logs_max=0 \
          "$NPM_BIN" config set prefix "$NPM_PREFIX" --location=user
        ); then
          log_err "Failed to save user npm prefix via npm config set prefix --location=user."
          _persist_ok=0
        fi
      fi

      if [ "$_persist_ok" -eq 1 ] && [ "$_already_present" -eq 0 ]; then
        if [ -s "$SHELL_RC" ]; then
          _last_byte="$(tail -c 1 "$SHELL_RC" 2>/dev/null | LC_ALL=C tr -d '\n' || true)"
          if [ -n "$_last_byte" ]; then
            printf '\n' >> "$SHELL_RC" || _persist_ok=0
          fi
        fi
        if [ "$_persist_ok" -eq 1 ]; then
          printf '%s\n' "$_path_line" >> "$SHELL_RC" || _persist_ok=0
        fi
        if [ "$_persist_ok" -ne 1 ]; then
          log_err "Failed to update ${SHELL_RC}. To undo user npm prefix: npm config delete prefix --location=user"
        fi
      fi

      if [ "$_persist_ok" -eq 1 ] && verify_fresh_terminal_resolution "$_expected_ver"; then
        PERSISTED_VERIFIED=1
        return 0
      fi
      log_err "Fresh-terminal verification did not confirm persistent resolution in ${SHELL_RC}."
    fi
    return 0
  }

  print_session_only_remaining_steps() {
    _ver_line="$1"
    _path_line="export PATH=\"${BIN_DIR}:\$PATH\""
    if [ -z "$USER_NPMRC" ]; then
      resolve_user_npmrc
    fi
    printf '\nSession-only installation verified in %s: %s\n' "$NPM_PREFIX" "$_ver_line"
    printf 'Launcher: %s\n' "$LAUNCHER_PATH"
    printf 'Verification scope: current shell PATH only (user npmrc: %s).\n' "$USER_NPMRC"
    printf 'Status: NOT verified for fresh terminals (user npmrc / %s not verified).\n' "$SHELL_RC"
    printf '\nRemaining manual steps required before `gutendocs` works in a fresh terminal:\n'
    printf '  1. npm config set prefix "%s" --location=user\n' "$NPM_PREFIX"
    printf '  2. Add this single line once to %s:\n' "$SHELL_RC"
    printf '       %s\n' "$_path_line"
    printf '  3. Open a fresh terminal and verify:\n'
    printf '       gutendocs --version\n'
    printf '  4. Then start your first project:\n'
    printf '       gutendocs init my-docs\n'
  }

  report_verified_receipt() {
    _ver_line="$1"
    _already_note="${2:-0}"
    if [ "$USED_SESSION_PREFIX" -eq 1 ]; then
      offer_and_verify_persistent_prefix "$_ver_line"
      if [ "$PERSISTED_VERIFIED" -eq 1 ]; then
        if [ "$_already_note" -eq 1 ]; then
          log_info "Gutendocs is already installed and verified at the requested revision."
        fi
        log_info "Installed Gutendocs: ${_ver_line}"
        log_info "Launcher: ${LAUNCHER_PATH}"
        log_info "Verification scope: fresh terminal (${SHELL_RC})"
        log_info "Fresh-terminal verification passed (${SHELL_RC}): ${_ver_line}"
        printf '\nNext step:\n  gutendocs init my-docs\n'
      else
        if [ "$_already_note" -eq 1 ]; then
          log_info "Gutendocs is already installed at the requested revision in this session prefix only (not yet configured for fresh terminals)."
        fi
        print_session_only_remaining_steps "$_ver_line"
      fi
      return 0
    fi

    if [ "$INHERITED_SESSION_PREFIX" -eq 1 ]; then
      _persisted_check="$(
        unset npm_config_prefix NPM_CONFIG_PREFIX
        export PATH="$ORIGINAL_PATH"
        run_npm_probe prefix -g 2>/dev/null | tr -d '\r' | head -n 1 || true
      )"
      if [ -z "$_persisted_check" ] || [ "$(canonical_path "$_persisted_check")" != "$(canonical_path "$NPM_PREFIX")" ]; then
        if [ "$_already_note" -eq 1 ]; then
          log_info "Gutendocs is already installed at the requested revision in this session prefix only (not yet configured for fresh terminals)."
        fi
        print_session_only_remaining_steps "$_ver_line"
        return 0
      fi
    fi

    if [ "$_already_note" -eq 1 ]; then
      log_info "Gutendocs is already installed and verified at the requested revision."
    fi
    log_info "Installed Gutendocs: ${_ver_line}"
    log_info "Launcher: ${LAUNCHER_PATH}"
    log_info "Verification scope: current shell PATH"
    printf '\nNext step:\n  gutendocs init my-docs\n'
    return 0
  }

  print_retry_footer() {
    printf '\nVerify prerequisites in a fresh terminal:\n' >&2
    printf '  node -v && npm -v && git --version\n' >&2
    printf 'Then retry safely:\n' >&2
    printf '  %s\n' "$(retry_command)" >&2
  }

  extract_json_top_sha() {
    # Parse GitHub commit JSON via verified NODE_BIN from stdin (key-order independent);
    # fall back to POSIX sed only if NODE_BIN returns empty output.
    _found=""
    if [ -n "$NODE_BIN" ]; then
      _found="$(printf '%s' "$1" | "$NODE_BIN" -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{const o=JSON.parse(s);if(o&&typeof o.sha==="string")process.stdout.write(o.sha);}catch{}})' 2>/dev/null || true)"
    fi
    if [ -z "$_found" ]; then
      _compact="$(printf '%s' "$1" | tr -d '\r\n')"
      _trimmed="$(printf '%s' "$_compact" | sed -E 's/"(commit|tree|parents)"[[:space:]]*:.*/ /g')"
      _found="$(printf '%s' "$_trimmed" | sed -nE 's/.*"sha"[[:space:]]*:[[:space:]]*"([0-9a-fA-F]{40})".*/\1/p')"
    fi
    to_lower_ascii "$_found"
  }

  probe_https_endpoint() {
    _url="$1"
    _code=0
    "$CURL_BIN" -fsS -I --connect-timeout 15 --max-time 30 "$_url" >/dev/null 2>&1 || _code=$?
    if [ "$_code" -eq 0 ]; then
      return 0
    fi
    # Some servers return 405 to HEAD while succeeding on a bounded 1-byte Range GET.
    if [ "$_code" -eq 22 ]; then
      if "$CURL_BIN" -fsS -r 0-0 --max-filesize 65536 -o /dev/null --connect-timeout 15 --max-time 30 "$_url" >/dev/null 2>&1; then
        return 0
      fi
    fi
    return 1
  }

  is_verified_package_dir() {
    _dir="$1"
    if [ ! -d "$_dir" ] || [ -L "$_dir" ]; then
      return 1
    fi
    if [ -e "${_dir}/.git" ] || [ -L "${_dir}/.git" ]; then
      return 1
    fi
    _pjson="${_dir}/package.json"
    if [ ! -f "$_pjson" ] || [ -L "$_pjson" ]; then
      return 1
    fi
    _compact="$(tr -d '\r\n' < "$_pjson" 2>/dev/null || true)"
    if ! printf '%s' "$_compact" | grep -Eq '"name"[[:space:]]*:[[:space:]]*"@presswow/gutendocs"'; then
      return 1
    fi
    if ! printf '%s' "$_compact" | grep -Eq '"bin"[[:space:]]*:[[:space:]]*\{[^}]*"gutendocs"[[:space:]]*:[[:space:]]*"(\./)?src/cli/index\.js"'; then
      return 1
    fi
    if [ ! -f "${_dir}/src/cli/index.js" ] || [ -L "${_dir}/src/cli/index.js" ]; then
      return 1
    fi
    return 0
  }

  read_marker_sha() {
    _dir="$1"
    _marker="${_dir}/src/cli/public-revision.txt"
    if [ ! -f "$_marker" ] || [ -L "$_marker" ]; then
      return 1
    fi
    # Trim leading/trailing whitespace only (rejecting internal whitespace) to match src/cli/version.js.
    _sha="$(sed 's/^[[:space:]]*//;s/[[:space:]]*$//' "$_marker" 2>/dev/null | tr -d '\r' || true)"
    case "$_sha" in
      *"
"*) return 1 ;;
    esac
    if ! is_hex40 "$_sha"; then
      return 1
    fi
    to_lower_ascii "$_sha"
    return 0
  }

  launcher_targets_pkg() {
    _lpath="$1"
    _pdir="$2"
    if [ ! -L "$_lpath" ]; then
      return 1
    fi
    _ltgt="$(canonical_path "$_lpath")"
    _ptgt="$(canonical_path "${_pdir}/src/cli/index.js")"
    [ "$_ltgt" = "$_ptgt" ]
  }

  is_path_inside_dir() {
    _child="$(canonical_path "$1")"
    _parent="$(canonical_path "$2")"
    case "$_child" in
      "${_parent}/"*) return 0 ;;
      *) return 1 ;;
    esac
  }

  is_entry_inside_dir() {
    # Check that the directory entry itself (without following a leaf symlink) resides inside $2.
    _entry="$(strip_trailing_slashes "$1")"
    _base="$(basename "$_entry")"
    case "$_base" in
      ""|"."|"..") return 1 ;;
    esac
    _ed="$(canonical_path "$(dirname "$_entry")")"
    _parent="$(canonical_path "$2")"
    if [ "$_ed" = "$_parent" ]; then
      return 0
    fi
    case "$_ed" in
      "${_parent}/"*) return 0 ;;
      *) return 1 ;;
    esac
  }

  restore_umask() {
    if [ -n "$ORIG_UMASK" ]; then
      umask "$ORIG_UMASK" 2>/dev/null || true
    fi
  }

  release_lock_and_workdir() {
    restore_umask
    if [ -n "$WORK_DIR" ] && [ -d "$WORK_DIR" ]; then
      rm -rf "$WORK_DIR" 2>/dev/null || true
      WORK_DIR=""
    fi
    if [ -n "$LOCK_DIR" ] && [ -d "$LOCK_DIR" ]; then
      rm -rf "$LOCK_DIR" 2>/dev/null || true
      LOCK_DIR=""
    fi
    if [ -n "$STATE_DIR" ] && [ -d "$STATE_DIR" ]; then
      rmdir "$STATE_DIR" 2>/dev/null || true
    fi
  }

  read_journal_field() {
    _jfile="$1"
    _key="$2"
    sed -n "s/^${_key}=//p" "$_jfile" 2>/dev/null | head -n 1
  }

  restore_from_recovery_journal() {
    _jfile="$1"
    _rec_dir="$2"
    _j_old_sha="$(read_journal_field "$_jfile" "OLD_SHA")"
    _j_pkg_dir="$(read_journal_field "$_jfile" "PKG_DIR")"
    _j_launcher="$(read_journal_field "$_jfile" "LAUNCHER_PATH")"
    _j_bak_pkg="$(read_journal_field "$_jfile" "BACKUP_PKG")"
    _j_bak_launcher="$(read_journal_field "$_jfile" "BACKUP_LAUNCHER")"

    if ! is_hex40 "$_j_old_sha" || [ -z "$_j_pkg_dir" ] || [ -z "$_j_launcher" ] || [ -z "$_j_bak_pkg" ] || [ -z "$_j_bak_launcher" ]; then
      log_err "Recovery journal is incomplete or corrupted. Keeping backup intact at ${_rec_dir} for manual recovery."
      return 1
    fi

    # Validate backup paths stay strictly inside the private recovery directory and target paths match active prefix.
    if ! is_path_inside_dir "$_j_bak_pkg" "$_rec_dir" || ! is_entry_inside_dir "$_j_bak_launcher" "$_rec_dir"; then
      log_err "Backup path is outside recovery directory. Keeping backup intact at ${_rec_dir} for manual recovery."
      return 1
    fi
    if [ -n "$PKG_DIR" ] && [ "$(canonical_path "$_j_pkg_dir")" != "$(canonical_path "$PKG_DIR")" ]; then
      log_err "Journal package path (${_j_pkg_dir}) does not match active prefix package (${PKG_DIR}). Keeping backup intact at ${_rec_dir} for manual recovery."
      return 1
    fi
    if [ -n "$LAUNCHER_PATH" ] && [ "$(canonical_path "$_j_launcher")" != "$(canonical_path "$LAUNCHER_PATH")" ]; then
      log_err "Journal launcher path (${_j_launcher}) does not match active prefix launcher (${LAUNCHER_PATH}). Keeping backup intact at ${_rec_dir} for manual recovery."
      return 1
    fi

    _has_bak_pkg=0
    if [ -e "$_j_bak_pkg" ] || [ -L "$_j_bak_pkg" ]; then
      _has_bak_pkg=1
    fi
    _has_bak_launcher=0
    if [ -e "$_j_bak_launcher" ] || [ -L "$_j_bak_launcher" ]; then
      _has_bak_launcher=1
    fi

    if [ "$_has_bak_pkg" -eq 1 ]; then
      if [ ! -d "$_j_bak_pkg" ] || ! is_verified_package_dir "$_j_bak_pkg"; then
        log_err "Backup ownership is ambiguous (${_j_bak_pkg}). Keeping backup intact at ${_rec_dir} for manual recovery."
        return 1
      fi
      _bak_sha="$(read_marker_sha "$_j_bak_pkg" || true)"
      if [ "$_bak_sha" != "$_j_old_sha" ]; then
        log_err "Backup revision does not match journal (${_j_old_sha}). Keeping backup intact at ${_rec_dir} for manual recovery."
        return 1
      fi
    fi

    # Isolate ONLY proven new files when a matching backup exists; preserve untouched original files from partial moves.
    if [ -e "$_j_launcher" ] || [ -L "$_j_launcher" ]; then
      if [ "$_has_bak_launcher" -eq 1 ]; then
        _proven_new_launcher=0
        if [ -L "$_j_launcher" ]; then
          _cur_ltgt="$(canonical_path "$_j_launcher")"
          _exp_ptgt="$(canonical_path "${_j_pkg_dir}/src/cli/index.js")"
          if [ "$_cur_ltgt" = "$_exp_ptgt" ]; then
            _proven_new_launcher=1
          fi
        fi
        if [ "$_proven_new_launcher" -eq 1 ]; then
          rm -rf "${_rec_dir}/failed-launcher" 2>/dev/null || true
          mv "$_j_launcher" "${_rec_dir}/failed-launcher" || {
            log_err "Could not isolate failed launcher ${_j_launcher}. Keeping backup intact at ${_rec_dir}."
            return 1
          }
        else
          log_err "Ambiguous ownership at ${_j_launcher}. Keeping backup intact at ${_rec_dir} for manual recovery."
          return 1
        fi
      else
        if ! launcher_targets_pkg "$_j_launcher" "$_j_pkg_dir"; then
          log_err "Ambiguous launcher state at ${_j_launcher} without backup. Keeping recovery directory at ${_rec_dir} for manual recovery."
          return 1
        fi
      fi
    fi

    if [ -e "$_j_pkg_dir" ] || [ -L "$_j_pkg_dir" ]; then
      if [ "$_has_bak_pkg" -eq 1 ]; then
        _proven_new_pkg=0
        if is_verified_package_dir "$_j_pkg_dir"; then
          _proven_new_pkg=1
        elif [ -d "$_j_pkg_dir" ] && [ ! -L "$_j_pkg_dir" ] && [ ! -e "${_j_pkg_dir}/.git" ]; then
          # Partial npm extraction inside @presswow/gutendocs with no foreign package name
          if [ ! -e "${_j_pkg_dir}/package.json" ]; then
            _proven_new_pkg=1
          elif tr -d '\r\n' < "${_j_pkg_dir}/package.json" 2>/dev/null | grep -Eq '"name"[[:space:]]*:[[:space:]]*"@presswow/gutendocs"'; then
            _proven_new_pkg=1
          fi
        fi
        if [ "$_proven_new_pkg" -eq 1 ]; then
          rm -rf "${_rec_dir}/failed-package" 2>/dev/null || true
          mv "$_j_pkg_dir" "${_rec_dir}/failed-package" || {
            log_err "Could not isolate failed package ${_j_pkg_dir}. Keeping backup intact at ${_rec_dir}."
            return 1
          }
        else
          log_err "Ambiguous ownership at ${_j_pkg_dir}. Keeping backup intact at ${_rec_dir} for manual recovery."
          return 1
        fi
      else
        # Partial move interrupted before package was moved: verify untouched original package matches oldSha and leave in place.
        _inplace_sha="$(read_marker_sha "$_j_pkg_dir" || true)"
        if ! is_verified_package_dir "$_j_pkg_dir" || [ "$_inplace_sha" != "$_j_old_sha" ]; then
          log_err "Package at ${_j_pkg_dir} does not match expected prior SHA (${_j_old_sha}) and no package backup exists. Keeping recovery directory at ${_rec_dir}."
          return 1
        fi
      fi
    fi

    # Restore saved package and launcher from backup (ensuring parent directories exist).
    if [ "$_has_bak_pkg" -eq 1 ]; then
      mkdir -p "$(dirname "$_j_pkg_dir")" || {
        log_err "Failed to create parent directory for ${_j_pkg_dir}. Backup remains at ${_rec_dir}."
        return 1
      }
      mv "$_j_bak_pkg" "$_j_pkg_dir" || {
        log_err "Failed to restore package to ${_j_pkg_dir}. Backup remains at ${_rec_dir}."
        return 1
      }
    fi
    if [ "$_has_bak_launcher" -eq 1 ]; then
      mkdir -p "$(dirname "$_j_launcher")" || {
        log_err "Failed to create parent directory for ${_j_launcher}. Backup remains at ${_rec_dir}."
        return 1
      }
      mv "$_j_bak_launcher" "$_j_launcher" || {
        log_err "Failed to restore launcher to ${_j_launcher}. Backup remains at ${_rec_dir}."
        return 1
      }
    fi

    # Re-verify restored old SHA.
    _restored_ver="$(cd / && "$_j_launcher" --version 2>/dev/null || true)"
    _expected_old="0.0.0 (github ${REPO_SLUG}#${_j_old_sha})"
    if [ "$_restored_ver" != "$_expected_old" ]; then
      log_err "Restored launcher did not verify as ${_expected_old} (got: ${_restored_ver:-<empty>}). Recovery directory preserved at ${_rec_dir}."
      return 1
    fi

    rm -rf "$_rec_dir" 2>/dev/null || true
    log_info "Restored and verified previous Gutendocs installation: ${_expected_old}"
    return 0
  }

  cleanup_failed_fresh_install() {
    # Remove ONLY proven newly-created @presswow/gutendocs artifacts so retries are not blocked as stale.
    if [ -n "$LAUNCHER_PATH" ] && { [ -e "$LAUNCHER_PATH" ] || [ -L "$LAUNCHER_PATH" ]; }; then
      if [ -L "$LAUNCHER_PATH" ]; then
        _fresh_ltgt="$(canonical_path "$LAUNCHER_PATH")"
        _fresh_ptgt="$(canonical_path "${PKG_DIR}/src/cli/index.js")"
        if [ "$_fresh_ltgt" = "$_fresh_ptgt" ]; then
          rm -f "$LAUNCHER_PATH" 2>/dev/null || true
        else
          log_err "Preserving unrecognized launcher at ${LAUNCHER_PATH} after failed fresh install."
        fi
      else
        log_err "Preserving non-symlink launcher at ${LAUNCHER_PATH} after failed fresh install."
      fi
    fi

    if [ -n "$PKG_DIR" ] && { [ -e "$PKG_DIR" ] || [ -L "$PKG_DIR" ]; }; then
      _proven_fresh_pkg=0
      if is_verified_package_dir "$PKG_DIR"; then
        _proven_fresh_pkg=1
      elif [ -d "$PKG_DIR" ] && [ ! -L "$PKG_DIR" ] && [ ! -e "${PKG_DIR}/.git" ] && [ ! -L "${PKG_DIR}/.git" ]; then
        if [ ! -e "${PKG_DIR}/package.json" ]; then
          _proven_fresh_pkg=1
        elif [ -f "${PKG_DIR}/package.json" ] && [ ! -L "${PKG_DIR}/package.json" ] && tr -d '\r\n' < "${PKG_DIR}/package.json" 2>/dev/null | grep -Eq '"name"[[:space:]]*:[[:space:]]*"@presswow/gutendocs"'; then
          _proven_fresh_pkg=1
        fi
      fi
      if [ "$_proven_fresh_pkg" -eq 1 ]; then
        rm -rf "$PKG_DIR" 2>/dev/null || true
        if [ -n "$SCOPE_DIR" ] && [ -d "$SCOPE_DIR" ]; then
          rmdir "$SCOPE_DIR" 2>/dev/null || true
        fi
      else
        log_err "Preserving unrecognized package entry at ${PKG_DIR} after failed fresh install."
      fi
    fi
  }

  handle_mutation_failure() {
    _reason="$1"
    if [ "$HANDLING_FAILURE" -eq 1 ]; then
      return 1
    fi
    HANDLING_FAILURE=1
    trap - INT TERM HUP

    log_err "$_reason"
    if [ "$IN_MUTATION" -eq 1 ]; then
      if [ -n "$JOURNAL_FILE" ] && [ -f "$JOURNAL_FILE" ]; then
        log_info "Attempting to restore the previous verified Gutendocs installation..."
        if ! restore_from_recovery_journal "$JOURNAL_FILE" "$RECOVERY_DIR"; then
          log_err "Manual recovery required. Backup preserved at: ${RECOVERY_DIR}"
        fi
      elif [ "$EXISTING_MODE" = "fresh" ]; then
        cleanup_failed_fresh_install
      fi
    fi
    IN_MUTATION=0
    release_lock_and_workdir
    return 1
  }

  on_signal() {
    _sig="$1"
    if [ -n "$INSTALL_CHILD_PID" ]; then
      kill -TERM "$INSTALL_CHILD_PID" 2>/dev/null || true
      wait "$INSTALL_CHILD_PID" 2>/dev/null || true
      INSTALL_CHILD_PID=""
    fi
    handle_mutation_failure "Interrupted by ${_sig} during installation."
    exit 130
  }

  # 1. Start read-only preflight from a neutral directory outside any project.
  cd / || {
    log_err "Unable to enter neutral root directory."
    return 1
  }

  if [ -n "${npm_config_prefix:-}" ] || [ -n "${NPM_CONFIG_PREFIX:-}" ]; then
    INHERITED_SESSION_PREFIX=1
  fi

  # 2. Validate GUTENDOCS_COMMIT BEFORE any network call or tool execution.
  if [ -n "${GUTENDOCS_COMMIT+x}" ]; then
    if ! is_hex40 "$GUTENDOCS_COMMIT"; then
      log_err "Invalid GUTENDOCS_COMMIT value. Leave it unset for current main or set an exact 40-character hexadecimal commit SHA."
      return 1
    fi
    PINNED_SHA="$(to_lower_ascii "$GUTENDOCS_COMMIT")"
    TARGET_SHA="$PINNED_SHA"
  fi

  if [ -n "${GUTENDOCS_REPLACE_SHA+x}" ]; then
    HAS_REPLACE_SHA_ENV=1
    if is_hex40 "$GUTENDOCS_REPLACE_SHA"; then
      REPLACE_SHA_ENV="$(to_lower_ascii "$GUTENDOCS_REPLACE_SHA")"
    else
      REPLACE_SHA_ENV="__invalid__"
    fi
  fi

  # 3. Refuse root execution without privilege escalation.
  _uid="$(id -u 2>/dev/null || printf '')"
  if [ "$_uid" = "0" ]; then
    log_err "Do not run this installer as root or with elevated privileges."
    printf 'Run it as an ordinary non-root user:\n  %s\n' "$(retry_command)" >&2
    return 1
  fi

  detect_platform

  # 4. Read-only tool preflight (Node, Bun, npm, npm-to-Node compatibility, Git, curl).
  _has_bun=0
  if command -v bun >/dev/null 2>&1; then
    _has_bun=1
  fi

  NODE_BIN="$(command -v node 2>/dev/null || true)"
  _node_ok=0
  _node_maj=0
  _node_min=0
  _node_pat=0

  if [ -z "$NODE_BIN" ]; then
    if [ "$_has_bun" -eq 1 ]; then
      add_blocker "Bun was found on PATH, but real Node.js >=${NODE_MIN} is missing. WordPress Playground and PHP-WASM require Node.js >=${NODE_MIN}; Bun alone cannot run this supported installation."
      NEED_BUN_HELP=1
      NEED_NODE_HELP=1
    else
      add_blocker "Node.js is not installed or not on PATH (requires >=${NODE_MIN})."
      NEED_NODE_HELP=1
    fi
  elif node_is_bun_shim "$NODE_BIN"; then
    add_blocker "The 'node' command at ${NODE_BIN} points to or shims Bun. WordPress Playground and PHP-WASM require real Node.js >=${NODE_MIN}; Bun alone cannot run this supported installation."
    NEED_BUN_HELP=1
    NEED_NODE_HELP=1
  else
    _raw_node_ver="$("$NODE_BIN" -v 2>/dev/null | tr -d '\r' | head -n 1 || true)"
    if ! parse_semver_strict "$_raw_node_ver" 1; then
      add_blocker "Unsupported or prerelease Node.js version output (${_raw_node_ver:-<empty>}). Requires stable Node.js >=${NODE_MIN}."
      NEED_NODE_HELP=1
    else
      _node_maj="$PARSED_MAJOR"
      _node_min="$PARSED_MINOR"
      _node_pat="$PARSED_PATCH"
      NODE_VER="${_node_maj}.${_node_min}.${_node_pat}"
      if ! semver_ge "$_node_maj" "$_node_min" "$_node_pat" 24 18 0; then
        if [ "$_has_bun" -eq 1 ]; then
          add_blocker "Node.js v${NODE_VER} is too old (requires >=${NODE_MIN}), and Bun alone cannot run WordPress Playground or PHP-WASM."
          NEED_BUN_HELP=1
        else
          add_blocker "Node.js v${NODE_VER} is too old (requires >=${NODE_MIN})."
        fi
        NEED_NODE_HELP=1
      else
        _node_ok=1
      fi
    fi
  fi

  NPM_BIN="$(command -v npm 2>/dev/null || true)"
  _npm_ok=0
  _npm_maj=0
  _npm_min=0
  _npm_pat=0

  if [ -z "$NPM_BIN" ]; then
    add_blocker "npm is not installed or not on PATH (requires >=${NPM_MIN})."
    NEED_NODE_HELP=1
  else
    _raw_npm_ver="$(run_npm_probe -v 2>/dev/null | tr -d '\r' | head -n 1 || true)"
    if ! parse_semver_strict "$_raw_npm_ver" 0; then
      add_blocker "Unsupported or prerelease npm version output (${_raw_npm_ver:-<empty>}). Requires stable npm >=${NPM_MIN}."
      NEED_NODE_HELP=1
    else
      _npm_maj="$PARSED_MAJOR"
      _npm_min="$PARSED_MINOR"
      _npm_pat="$PARSED_PATCH"
      NPM_VER="${_npm_maj}.${_npm_min}.${_npm_pat}"
      if ! semver_ge "$_npm_maj" "$_npm_min" "$_npm_pat" 11 16 0; then
        add_blocker "npm ${NPM_VER} is too old (requires >=${NPM_MIN})."
        NEED_NODE_HELP=1
      else
        _npm_ok=1
      fi
    fi
  fi

  if [ "$_node_ok" -eq 1 ] && [ "$_npm_ok" -eq 1 ]; then
    check_npm_node_compatibility "$_node_maj" "$_node_min" "$_node_pat" "$_npm_maj" "$_npm_min" "$_npm_pat" || true
  fi

  GIT_BIN="$(command -v git 2>/dev/null || true)"
  if [ -z "$GIT_BIN" ]; then
    add_blocker "Git is not installed or not on PATH (requires Git with HTTPS support)."
    NEED_GIT_HELP=1
  else
    _has_https_helper=0
    if command -v git-remote-https >/dev/null 2>&1; then
      _has_https_helper=1
    else
      _git_exec_path="$(run_git --exec-path 2>/dev/null | tr -d '\r' | head -n 1 || true)"
      if [ -n "$_git_exec_path" ] && [ -x "${_git_exec_path}/git-remote-https" ]; then
        _has_https_helper=1
      fi
    fi
    if [ "$_has_https_helper" -ne 1 ]; then
      add_blocker "Git HTTPS transport helper (git-remote-https) was not found."
      NEED_GIT_HELP=1
    fi

    # Check url.*.insteadOf rewrites BEFORE contacting GitHub.
    _effective_url="$(run_git ls-remote --get-url "$REPO_HTTPS_URL" 2>&1 || true)"
    _effective_url="$(printf '%s' "$_effective_url" | tr -d '\r' | head -n 1)"
    if [ "$_effective_url" != "$REPO_HTTPS_URL" ]; then
      _safe_url="$(redact_url "${_effective_url:-<empty>}")"
      add_blocker "Git rewrites ${REPO_HTTPS_URL} to ${_safe_url} (likely via url.*.insteadOf). Inspect with: git config --show-origin --get-regexp '^url\\..*\\.insteadOf$' and allow anonymous HTTPS for public GitHub."
    fi
  fi

  CURL_BIN="$(command -v curl 2>/dev/null || true)"
  if [ -z "$CURL_BIN" ]; then
    add_blocker "curl is not installed or not on PATH (required for anonymous HTTPS verification)."
  fi

  if [ -n "$BLOCKERS" ]; then
    log_err "Preflight failed before making any changes:"
    printf '%s\n' "$BLOCKERS" >&2
    if [ "$NEED_NODE_HELP" -eq 1 ]; then
      print_node_steps
    fi
    if [ "$NEED_GIT_HELP" -eq 1 ]; then
      print_git_steps
    fi
    print_retry_footer
    return 1
  fi

  # 5. Anonymous HTTPS reachability and exact source SHA selection.
  if [ -n "$PINNED_SHA" ]; then
    _commit_json="$("$CURL_BIN" -fsSL --connect-timeout 15 --max-time 30 -H "Accept: application/vnd.github+json" -H "User-Agent: gutendocs-installer" "${COMMIT_API_BASE}/${PINNED_SHA}" 2>/dev/null || true)"
    _verified_sha="$(extract_json_top_sha "$_commit_json")"
    if [ "$_verified_sha" != "$PINNED_SHA" ]; then
      add_blocker "Could not verify commit ${PINNED_SHA} against ${COMMIT_API_BASE}/${PINNED_SHA} (not found, TLS error, or SHA mismatch)."
      NEED_NETWORK_HELP=1
    fi
  else
    _ls_out="$(run_git ls-remote "$REPO_HTTPS_URL" "refs/heads/main" 2>/dev/null || true)"
    _resolved_main="$(printf '%s\n' "$_ls_out" | awk '$2 == "refs/heads/main" { print $1; exit }')"
    if ! is_hex40 "$_resolved_main"; then
      add_blocker "Could not resolve refs/heads/main from ${REPO_HTTPS_URL} over anonymous HTTPS."
      NEED_NETWORK_HELP=1
    else
      TARGET_SHA="$(to_lower_ascii "$_resolved_main")"
    fi
  fi

  if [ -n "$TARGET_SHA" ]; then
    if ! probe_https_endpoint "${ARCHIVE_BASE}/${TARGET_SHA}"; then
      add_blocker "Could not reach GitHub archive host (${ARCHIVE_BASE}/${TARGET_SHA}) over HTTPS."
      NEED_NETWORK_HELP=1
    fi
  fi

  NPM_REGISTRY="$(run_npm_probe config get registry 2>/dev/null | tr -d '\r' | head -n 1 || true)"
  if [ -z "$NPM_REGISTRY" ] || [ "$NPM_REGISTRY" = "undefined" ] || [ "$NPM_REGISTRY" = "null" ]; then
    NPM_REGISTRY="https://registry.npmjs.org/"
  fi
  if ! probe_https_endpoint "$NPM_REGISTRY"; then
    add_blocker "Could not reach configured npm registry ($(redact_url "$NPM_REGISTRY")) over HTTPS."
    NEED_NETWORK_HELP=1
  fi

  if [ -n "$BLOCKERS" ]; then
    log_err "Network or source verification failed before making any changes:"
    printf '%s\n' "$BLOCKERS" >&2
    if [ "$NEED_NETWORK_HELP" -eq 1 ]; then
      printf '\nCheck anonymous HTTPS access, TLS certificates, or proxy configuration for GitHub, codeload.github.com, and your npm registry.\n' >&2
    fi
    print_retry_footer
    return 1
  fi

  # 6. Prefix, pending recovery, permissions, PATH, and collision/shadow checks.
  _preflight_attempts=0
  while true; do
    _preflight_attempts=$((_preflight_attempts + 1))
    if [ "$_preflight_attempts" -gt 4 ]; then
      log_err "Exceeded preflight re-check limit."
      return 1
    fi

    NPM_PREFIX="$(run_npm_probe prefix -g 2>/dev/null | tr -d '\r' | head -n 1 || true)"
    NPM_ROOT="$(run_npm_probe root -g 2>/dev/null | tr -d '\r' | head -n 1 || true)"
    if [ -z "$NPM_PREFIX" ] || [ -z "$NPM_ROOT" ]; then
      log_err "Unable to read global npm prefix or root (npm prefix -g / npm root -g)."
      return 1
    fi
    NPM_PREFIX="$(strip_trailing_slashes "$NPM_PREFIX")"
    NPM_ROOT="$(strip_trailing_slashes "$NPM_ROOT")"
    BIN_DIR="${NPM_PREFIX}/bin"
    SCOPE_DIR="${NPM_ROOT}/@presswow"
    PKG_DIR="${SCOPE_DIR}/gutendocs"
    LAUNCHER_PATH="${BIN_DIR}/gutendocs"
    STATE_DIR="${NPM_PREFIX}/.gutendocs-install-state"
    LOCK_DIR="${STATE_DIR}/lock"
    RECOVERY_DIR="${STATE_DIR}/recovery"
    JOURNAL_FILE="${RECOVERY_DIR}/journal"

    # 6a. Detect pending recovery BEFORE ordinary collision checks.
    if [ -e "$JOURNAL_FILE" ] || [ -L "$JOURNAL_FILE" ]; then
      if [ -L "$JOURNAL_FILE" ] || [ ! -f "$JOURNAL_FILE" ]; then
        log_err "Unsafe or unreadable recovery journal at ${JOURNAL_FILE}. Backup preserved at ${RECOVERY_DIR} for manual recovery."
        return 1
      fi
      _pending_old_sha="$(read_journal_field "$JOURNAL_FILE" "OLD_SHA")"
      _pending_bak_pkg="$(read_journal_field "$JOURNAL_FILE" "BACKUP_PKG")"
      _pending_bak_launcher="$(read_journal_field "$JOURNAL_FILE" "BACKUP_LAUNCHER")"
      if ! is_hex40 "$_pending_old_sha" || [ -z "$_pending_bak_pkg" ] || [ -z "$_pending_bak_launcher" ] || ! is_path_inside_dir "$_pending_bak_pkg" "$RECOVERY_DIR" || ! is_entry_inside_dir "$_pending_bak_launcher" "$RECOVERY_DIR"; then
        log_err "Pending recovery backup ownership is ambiguous. Keeping backup intact at ${RECOVERY_DIR} for manual recovery."
        return 1
      fi
      printf 'Pending Gutendocs recovery detected from an interrupted install in %s.\n' "$NPM_PREFIX" >&2
      printf '  Previous verified SHA: %s\n' "$_pending_old_sha" >&2
      printf '  Backup directory:      %s\n' "$RECOVERY_DIR" >&2
      printf 'Recovery will restore the saved package and launcher, verify %s, and then restart preflight.\n' "$_pending_old_sha" >&2
      if prompt_yes_no "Restore the previous Gutendocs installation now?"; then
        if ! restore_from_recovery_journal "$JOURNAL_FILE" "$RECOVERY_DIR"; then
          return 1
        fi
        continue
      else
        log_err "Recovery requires explicit interactive consent. No files were changed."
        printf 'Inspect %s or rerun interactively in a terminal to recover before installing again.\n' "$RECOVERY_DIR" >&2
        return 1
      fi
    fi

    # 6b. Check effective write & traversal permissions (without creating probe files) and PATH presence.
    _prefix_writable=1
    for _check_dir in "$NPM_PREFIX" "$NPM_ROOT" "$SCOPE_DIR" "$BIN_DIR"; do
      if ! check_writable_or_parent "$_check_dir"; then
        _prefix_writable=0
        break
      fi
    done

    _bin_on_path=0
    if dir_on_path "$BIN_DIR"; then
      _bin_on_path=1
    fi

    if [ "$_prefix_writable" -ne 1 ] || [ "$_bin_on_path" -ne 1 ]; then
      if [ "$_prefix_writable" -ne 1 ]; then
        log_err "Global npm prefix ${NPM_PREFIX} is not writable by the current user."
      fi
      if [ "$_bin_on_path" -ne 1 ]; then
        log_err "Global npm executable directory ${BIN_DIR} is not on PATH."
      fi

      if [ "$USED_SESSION_PREFIX" -eq 0 ] && [ -n "${HOME:-}" ]; then
        _session_prefix="${HOME}/.local"
        printf '\nGutendocs can install into a session-only user prefix without editing ~/.npmrc or shell startup files:\n' >&2
        printf '  npm_config_prefix=%s\n' "$_session_prefix" >&2
        printf '  PATH=%s/bin:$PATH\n' "$_session_prefix" >&2
        print_prefix_manual_steps
        if prompt_yes_no "Use session-only prefix ${_session_prefix} for this install?"; then
          export npm_config_prefix="$_session_prefix"
          export PATH="${npm_config_prefix}/bin:${PATH}"
          USED_SESSION_PREFIX=1
          continue
        else
          log_err "Installation cancelled before making any changes."
          return 1
        fi
      else
        log_err "User-local prefix ${NPM_PREFIX} is still not writable or ${BIN_DIR} is not on PATH. Choose a writable user directory and retry."
        return 1
      fi
    fi

    # 6c. Check ALL gutendocs candidates on PATH and inspect destination without executing unknown binaries.
    _expected_launcher_canon="$(canonical_path "$LAUNCHER_PATH")"
    _expected_bin_canon="$(canonical_path "$BIN_DIR")"
    _expected_exists=0
    if [ -e "$LAUNCHER_PATH" ] || [ -L "$LAUNCHER_PATH" ]; then
      _expected_exists=1
    fi

    _candidates="$(type -aP gutendocs 2>/dev/null || true)"
    if [ -n "$_candidates" ]; then
      _cand_idx=0
      while IFS= read -r _cand; do
        if [ -z "$_cand" ]; then
          continue
        fi
        _cand_idx=$((_cand_idx + 1))
        _cand_canon="$(canonical_path "$_cand")"
        _cand_dir_canon="$(canonical_path "$(dirname "$_cand")")"
        if [ "$_expected_exists" -eq 0 ] || [ "$_cand_canon" != "$_expected_launcher_canon" ] || [ "$_cand_dir_canon" != "$_expected_bin_canon" ]; then
          # Check if the conflicting candidate points into a git checkout.
          _cand_dir="$(dirname "$_cand_canon")"
          _cand_pkg_root="$(dirname "$(dirname "$_cand_dir")")"
          if [ -e "${_cand_pkg_root}/.git" ] || [ -L "${_cand_pkg_root}/.git" ]; then
            log_err "Found a linked or checkout gutendocs installation at ${_cand} (resolves to ${_cand_canon})."
            printf 'Unlink or remove the checkout install before installing from GitHub:\n' >&2
            printf '  npm unlink -g %s\n' "$PKG_NAME" >&2
            printf '  # or remove %s from PATH\n' "$(dirname "$_cand")" >&2
          else
            log_err "Found an existing or shadowing gutendocs command on PATH at ${_cand} (resolves to ${_cand_canon}, expected ${LAUNCHER_PATH})."
            printf 'Remove the conflicting binary or adjust PATH so %s resolves first, then retry:\n  %s\n' "$BIN_DIR" "$(retry_command)" >&2
          fi
          return 1
        fi
      done <<EOF
$_candidates
EOF
    fi

    # Also check shell aliases/functions visible in this bash process (locale-independent).
    _type_kinds="$(type -at gutendocs 2>/dev/null || true)"
    if [ -n "$_type_kinds" ]; then
      while IFS= read -r _tk; do
        case "$_tk" in
          alias|function)
            log_err "A shell ${_tk} named 'gutendocs' shadows the CLI binary."
            printf 'Remove the alias/function and retry in a clean shell:\n  %s\n' "$(retry_command)" >&2
            return 1
            ;;
        esac
      done <<EOF
$_type_kinds
EOF
    fi

    # 6d. Inspect target package directory and launcher path (including off-PATH conflicts).
    _pkg_exists=0
    if [ -e "$PKG_DIR" ] || [ -L "$PKG_DIR" ]; then
      _pkg_exists=1
    fi

    if [ "$_pkg_exists" -eq 0 ] && [ "$_expected_exists" -eq 0 ]; then
      EXISTING_MODE="fresh"
      OLD_SHA=""
      break
    fi

    if [ "$_pkg_exists" -eq 1 ] && { [ -L "$PKG_DIR" ] || [ -e "${PKG_DIR}/.git" ] || [ -L "${PKG_DIR}/.git" ]; }; then
      log_err "Existing gutendocs package at ${PKG_DIR} is a linked contributor checkout."
      printf 'Unlink it first:\n  npm unlink -g %s\nThen retry:\n  %s\n' "$PKG_NAME" "$(retry_command)" >&2
      return 1
    fi

    if [ "$_pkg_exists" -ne 1 ] || [ "$_expected_exists" -ne 1 ]; then
      log_err "Found a stale or incomplete installation (package=${PKG_DIR}, launcher=${LAUNCHER_PATH})."
      printf 'Remove it manually first:\n  npm uninstall -g %s\n  # and inspect %s\nThen retry:\n  %s\n' "$PKG_NAME" "$LAUNCHER_PATH" "$(retry_command)" >&2
      return 1
    fi

    if ! is_verified_package_dir "$PKG_DIR" || ! launcher_targets_pkg "$LAUNCHER_PATH" "$PKG_DIR"; then
      log_err "Existing installation at ${PKG_DIR} / ${LAUNCHER_PATH} is foreign, stale, or not a verified ${PKG_NAME} global install."
      printf 'Inspect and remove the conflicting package or launcher manually before retrying:\n  %s\n' "$(retry_command)" >&2
      return 1
    fi

    OLD_SHA="$(read_marker_sha "$PKG_DIR" || true)"
    if ! is_hex40 "$OLD_SHA"; then
      log_err "Existing ${PKG_NAME} installation at ${PKG_DIR} lacks a valid GD-31 public revision marker."
      printf 'Uninstall it manually first:\n  npm uninstall -g %s\nThen retry:\n  %s\n' "$PKG_NAME" "$(retry_command)" >&2
      return 1
    fi

    # Ownership verified; confirm reported version matches marker exactly.
    _cur_ver="$(cd / && "$LAUNCHER_PATH" --version 2>/dev/null | tr -d '\r' | head -n 1 || true)"
    _expected_old_ver="0.0.0 (github ${REPO_SLUG}#${OLD_SHA})"
    if [ "$_cur_ver" != "$_expected_old_ver" ]; then
      log_err "Existing launcher reported '${_cur_ver:-<empty>}' instead of expected '${_expected_old_ver}'."
      printf 'Uninstall or unlink it manually first:\n  npm uninstall -g %s\nThen retry:\n  %s\n' "$PKG_NAME" "$(retry_command)" >&2
      return 1
    fi

    # Same-SHA rerun: verify through PATH and return 0 without invoking npm install.
    if [ "$OLD_SHA" = "$TARGET_SHA" ]; then
      hash -r 2>/dev/null || true
      _path_cmd="$(command -v gutendocs 2>/dev/null || true)"
      if [ -z "$_path_cmd" ] || [ "$(canonical_path "$_path_cmd")" != "$_expected_launcher_canon" ] || [ "$(canonical_path "$(dirname "$_path_cmd")")" != "$_expected_bin_canon" ]; then
        log_err "PATH resolves 'gutendocs' to '${_path_cmd:-<none>}' instead of ${LAUNCHER_PATH}."
        return 1
      fi
      _path_ver="$(cd / && gutendocs --version 2>/dev/null | tr -d '\r' | head -n 1 || true)"
      if [ "$_path_ver" != "$_expected_old_ver" ]; then
        log_err "PATH verification mismatch: expected '${_expected_old_ver}', got '${_path_ver:-<empty>}'."
        return 1
      fi
      report_verified_receipt "$_expected_old_ver" 1
      return 0
    fi

    # Different-SHA upgrade or rollback: require explicit consent or matching GUTENDOCS_REPLACE_SHA.
    EXISTING_MODE="replace"
    printf 'Existing verified Gutendocs installation found in %s:\n' "$NPM_PREFIX"
    printf '  Current SHA: %s\n' "$OLD_SHA"
    printf '  Target SHA:  %s\n' "$TARGET_SHA"
    printf '  Package:     %s\n' "$PKG_DIR"
    printf '  Launcher:    %s\n' "$LAUNCHER_PATH"
    printf 'Make sure any running `gutendocs edit` or `gutendocs preview` sessions are stopped before replacing.\n'

    if [ "$HAS_REPLACE_SHA_ENV" -eq 1 ]; then
      if [ "$REPLACE_SHA_ENV" != "$OLD_SHA" ]; then
        log_err "GUTENDOCS_REPLACE_SHA does not match the verified installed SHA (${OLD_SHA})."
        printf 'To replace unattended, run:\n  GUTENDOCS_REPLACE_SHA=%s %s\n' "$OLD_SHA" "$(retry_command)" >&2
        return 1
      fi
    else
      if ! prompt_yes_no "Replace Gutendocs ${OLD_SHA} with ${TARGET_SHA}?"; then
        log_err "Replacement requires explicit confirmation. No files were changed."
        printf 'To replace unattended after stopping active sessions, run:\n  GUTENDOCS_REPLACE_SHA=%s %s\n' "$OLD_SHA" "$(retry_command)" >&2
        return 1
      fi
    fi
    break
  done

  # 7. Explain exact changes before any writes.
  log_info "Installing Gutendocs:"
  log_info "  Source:            github:${REPO_SLUG}#${TARGET_SHA}"
  log_info "  Commit SHA:        ${TARGET_SHA}"
  log_info "  Global prefix:     ${NPM_PREFIX}"
  log_info "  Package path:      ${PKG_DIR}"
  log_info "  Launcher path:     ${LAUNCHER_PATH}"
  if [ "$EXISTING_MODE" = "replace" ]; then
    log_info "  Previous revision: ${OLD_SHA}"
  else
    log_info "  Previous revision: none (fresh install)"
  fi

  # 8. Acquire single-writer lock on the prefix filesystem and create private empty work directory.
  ORIG_UMASK="$(umask)"
  umask 077
  if [ -L "$STATE_DIR" ] || { [ -e "$STATE_DIR" ] && [ ! -d "$STATE_DIR" ]; }; then
    restore_umask
    log_err "Refusing to use unsafe state path ${STATE_DIR}."
    return 1
  fi
  mkdir -p "$STATE_DIR" || {
    restore_umask
    log_err "Could not create installer state directory ${STATE_DIR}."
    return 1
  }
  chmod 700 "$STATE_DIR" 2>/dev/null || true

  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    restore_umask
    log_err "Another Gutendocs installation appears to be running (lock exists at ${LOCK_DIR})."
    return 1
  fi
  printf '%s\n' "$$" > "${LOCK_DIR}/pid" 2>/dev/null || true

  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/gutendocs-install.XXXXXX" 2>/dev/null || true)"
  if [ -z "$WORK_DIR" ] || [ ! -d "$WORK_DIR" ]; then
    release_lock_and_workdir
    log_err "Could not create private temporary work directory."
    return 1
  fi
  chmod 700 "$WORK_DIR" 2>/dev/null || true

  trap 'on_signal SIGINT' INT
  trap 'on_signal SIGTERM' TERM
  trap 'on_signal SIGHUP' HUP

  # 9. Preserve previous working installation by rename with a recoverable journal.
  if [ "$EXISTING_MODE" = "replace" ]; then
    # Re-verify ownership immediately before moving.
    if ! is_verified_package_dir "$PKG_DIR" || ! launcher_targets_pkg "$LAUNCHER_PATH" "$PKG_DIR"; then
      release_lock_and_workdir
      trap - INT TERM HUP
      log_err "Existing installation ownership changed before backup. Aborting without modifying files."
      return 1
    fi

    mkdir -p "$RECOVERY_DIR" || {
      release_lock_and_workdir
      trap - INT TERM HUP
      log_err "Could not create recovery directory ${RECOVERY_DIR}."
      return 1
    }
    chmod 700 "$RECOVERY_DIR" 2>/dev/null || true

    _bak_pkg="${RECOVERY_DIR}/package"
    _bak_launcher="${RECOVERY_DIR}/launcher"
    cat > "$JOURNAL_FILE" <<EOF
OLD_SHA=${OLD_SHA}
TARGET_SHA=${TARGET_SHA}
PKG_DIR=${PKG_DIR}
LAUNCHER_PATH=${LAUNCHER_PATH}
BACKUP_PKG=${_bak_pkg}
BACKUP_LAUNCHER=${_bak_launcher}
STAGE=moving
EOF
    if [ ! -f "$JOURNAL_FILE" ]; then
      rm -rf "$RECOVERY_DIR" 2>/dev/null || true
      release_lock_and_workdir
      trap - INT TERM HUP
      log_err "Could not write recovery journal ${JOURNAL_FILE}."
      return 1
    fi

    IN_MUTATION=1
    if ! mv "$LAUNCHER_PATH" "$_bak_launcher"; then
      rm -rf "$RECOVERY_DIR" 2>/dev/null || true
      IN_MUTATION=0
      release_lock_and_workdir
      trap - INT TERM HUP
      log_err "Could not move existing launcher ${LAUNCHER_PATH} into recovery backup."
      return 1
    fi
    if ! mv "$PKG_DIR" "$_bak_pkg"; then
      mv "$_bak_launcher" "$LAUNCHER_PATH" 2>/dev/null || true
      rm -rf "$RECOVERY_DIR" 2>/dev/null || true
      IN_MUTATION=0
      release_lock_and_workdir
      trap - INT TERM HUP
      log_err "Could not move existing package ${PKG_DIR} into recovery backup (restored launcher)."
      return 1
    fi

    cat > "$JOURNAL_FILE" <<EOF
OLD_SHA=${OLD_SHA}
TARGET_SHA=${TARGET_SHA}
PKG_DIR=${PKG_DIR}
LAUNCHER_PATH=${LAUNCHER_PATH}
BACKUP_PKG=${_bak_pkg}
BACKUP_LAUNCHER=${_bak_launcher}
STAGE=installing
EOF
  fi

  # Restore original umask before running npm install and any user-facing file operations.
  restore_umask

  # 10. Execute the verified GD-31 npm global install from the private empty work directory.
  # Run in a background subshell and wait so SIGINT/SIGTERM interrupts immediately.
  IN_MUTATION=1
  _install_status=0
  (
    cd "$WORK_DIR" || exit 1
    GIT_TERMINAL_PROMPT=0 \
    GIT_SSH_COMMAND=/bin/false \
    npm_config_update_notifier=false \
    npm_config_fund=false \
    exec "$NPM_BIN" install -g --allow-git=root "github:${REPO_SLUG}#${TARGET_SHA}"
  ) &
  INSTALL_CHILD_PID=$!
  wait "$INSTALL_CHILD_PID" || _install_status=$?
  INSTALL_CHILD_PID=""

  if [ "$_install_status" -ne 0 ]; then
    handle_mutation_failure "npm install failed with exit status ${_install_status}."
    return 1
  fi

  # 11. Post-install verification (absolute launcher path AND refreshed PATH).
  _expected_ver="0.0.0 (github ${REPO_SLUG}#${TARGET_SHA})"
  if [ ! -e "$LAUNCHER_PATH" ] && [ ! -L "$LAUNCHER_PATH" ]; then
    handle_mutation_failure "Expected installed launcher was not found at ${LAUNCHER_PATH}."
    return 1
  fi

  _abs_ver="$(cd / && "$LAUNCHER_PATH" --version 2>/dev/null | tr -d '\r' | head -n 1 || true)"
  if [ "$_abs_ver" != "$_expected_ver" ]; then
    handle_mutation_failure "Installed launcher verification failed: expected '${_expected_ver}', got '${_abs_ver:-<empty>}'."
    return 1
  fi

  hash -r 2>/dev/null || true
  _path_bin="$(command -v gutendocs 2>/dev/null || true)"
  if [ -z "$_path_bin" ]; then
    handle_mutation_failure "Installed 'gutendocs' command was not found on PATH after installation."
    return 1
  fi

  _path_canon="$(canonical_path "$_path_bin")"
  _launcher_canon="$(canonical_path "$LAUNCHER_PATH")"
  _path_dir_canon="$(canonical_path "$(dirname "$_path_bin")")"
  _bin_dir_canon="$(canonical_path "$BIN_DIR")"
  if [ "$_path_canon" != "$_launcher_canon" ] || [ "$_path_dir_canon" != "$_bin_dir_canon" ]; then
    handle_mutation_failure "PATH resolves 'gutendocs' to ${_path_bin} (${_path_canon}) instead of ${LAUNCHER_PATH} (${_launcher_canon})."
    return 1
  fi

  _path_ver="$(cd / && gutendocs --version 2>/dev/null | tr -d '\r' | head -n 1 || true)"
  if [ "$_path_ver" != "$_expected_ver" ]; then
    handle_mutation_failure "PATH verification failed: expected '${_expected_ver}', got '${_path_ver:-<empty>}'."
    return 1
  fi

  # 12. Verification succeeded: remove recovery backup, lock, and work dir.
  trap - INT TERM HUP
  IN_MUTATION=0
  if [ -d "$RECOVERY_DIR" ]; then
    rm -rf "$RECOVERY_DIR" 2>/dev/null || true
  fi
  release_lock_and_workdir

  report_verified_receipt "$_expected_ver" 0
  return 0
}
main "$@"
}

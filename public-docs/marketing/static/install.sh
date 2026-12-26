#!/usr/bin/env bash
# Gutendocs website installer for macOS and Linux.
# Copyright (c) 2026 EVERYWOW AG (PressWOW).
# Dedicated to the public domain under CC0 1.0 Universal (CC0-1.0).
# See https://github.com/PressWOW/gutendocs/blob/main/LICENSE

{
main() {
  set -u

  REPO_SLUG="PressWOW/gutendocs"
  REPO_HTTPS_URL="https://github.com/PressWOW/gutendocs.git"
  PKG_NAME="@presswow/gutendocs"
  SCRIPT_URL="https://gutendocs.com/install.sh"
  RETRY_CMD="curl -fsSL ${SCRIPT_URL} | bash"
  NODE_MIN="24.18.0"
  NPM_MIN="11.16.0"
  BLOCKERS=""
  NODE_V_HINT=""

  log_err() {
    printf 'Error: %s\n' "$1" >&2
  }

  add_blocker() {
    BLOCKERS="${BLOCKERS:+${BLOCKERS}$'\n'}- $1"
  }

  first_line() {
    FIRST_LINE="${1%%$'\n'*}"
    FIRST_LINE="${FIRST_LINE//$'\r'/}"
  }

  npm_line() {
    first_line "$(npm_config_update_notifier=false npm_config_logs_max=0 npm_config_loglevel=silent "$NPM_BIN" "$@" 2>/dev/null || true)"
  }

  redact_url() {
    printf '%s' "$1" | sed -E \
      -e 's#://[^/@[:space:]]*@#://[redacted]@#g' \
      -e 's#([?&][^=&[:space:]]*([Tt][Oo][Kk][Ee][Nn]|[Kk][Ee][Yy]|[Pp][Aa][Ss][Ss]|[Ss][Ee][Cc][Rr][Ee][Tt]|[Aa][Uu][Tt][Hh])[^=&[:space:]]*)=[^&[:space:]]*#\1=[redacted]#g'
  }

  version_at_least() {
    local _raw="$1" _old_ifs _seg
    if [ "$2" = "1" ]; then
      case "$_raw" in
        v*) _raw="${_raw#v}" ;;
        *) return 1 ;;
      esac
    fi
    case "$_raw" in
      ""|.*|*.|*..*|*[!0-9.]*) return 1 ;;
    esac
    _old_ifs="$IFS"
    IFS='.'
    set -- $_raw "$3" "$4" "$5"
    IFS="$_old_ifs"
    [ "$#" -eq 6 ] || return 1
    for _seg in "$1" "$2" "$3"; do
      case "$_seg" in
        ""|*[!0-9]*|0[0-9]*) return 1 ;;
      esac
    done
    PARSED_MAJOR="$1"
    if [ "$1" -ne "$4" ]; then
      [ "$1" -gt "$4" ]
    elif [ "$2" -ne "$5" ]; then
      [ "$2" -gt "$5" ]
    else
      [ "$3" -ge "$6" ]
    fi
  }

  strip_slash() {
    REPLY="$1"
    while [ "$REPLY" != "/" ] && [ "${REPLY%/}" != "$REPLY" ]; do
      REPLY="${REPLY%/}"
    done
  }

  parent_of() {
    PARENT_DIR="${1%/*}"
    if [ "$PARENT_DIR" = "$1" ]; then
      PARENT_DIR="."
    else
      strip_slash "${PARENT_DIR:-/}"
      PARENT_DIR="$REPLY"
    fi
  }

  resolve_canon() {
    local _target _depth=0 _link _suffix="" _cur _base
    strip_slash "$1"
    _target="$REPLY"
    while [ -L "$_target" ] && [ "$_depth" -lt 40 ]; do
      _link="$(readlink "$_target" 2>/dev/null || true)"
      [ -n "$_link" ] || break
      case "$_link" in
        /*) _target="$_link" ;;
        *)
          parent_of "$_target"
          _target="${PARENT_DIR%/}/${_link}"
          ;;
      esac
      strip_slash "$_target"
      _target="$REPLY"
      _depth=$((_depth + 1))
    done

    _cur="$_target"
    while [ ! -d "$_cur" ] && [ "$_cur" != "/" ] && [ "$_cur" != "." ]; do
      _suffix="${_cur##*/}${_suffix:+/${_suffix}}"
      parent_of "$_cur"
      _cur="$PARENT_DIR"
    done

    if [ "$_cur" = "/" ]; then
      _base="/"
    else
      _base="$(cd -P "$_cur" 2>/dev/null && pwd -P || printf '%s' "$_cur")"
      strip_slash "$_base"
      _base="$REPLY"
    fi
    REPLY="${_base%/}${_suffix:+/${_suffix}}"
    REPLY="${REPLY:-/}"
  }

  matches_launcher() {
    [ -n "$1" ] || return 1
    resolve_canon "$1"
    LAST_CAND_CANON="$REPLY"
    strip_slash "$1"
    parent_of "$REPLY"
    resolve_canon "$PARENT_DIR"
    [ "$LAST_CAND_CANON" = "$CANON_LAUNCHER" ] && [ "$REPLY" = "$CANON_BIN_DIR" ]
  }

  check_writable_or_parent() {
    local _cur
    strip_slash "$1"
    _cur="$REPLY"
    [ -n "$_cur" ] || return 1
    while [ ! -e "$_cur" ] && [ ! -L "$_cur" ] && [ "$_cur" != "/" ]; do
      parent_of "$_cur"
      _cur="$PARENT_DIR"
    done
    [ -d "$_cur" ] && [ -w "$_cur" ] && [ -x "$_cur" ] || return 1
    while [ "$_cur" != "/" ]; do
      parent_of "$_cur"
      _cur="$PARENT_DIR"
      [ -d "$_cur" ] && [ -x "$_cur" ] || return 1
    done
  }

  node_is_bun_shim() {
    local _resolved _magic _nv
    resolve_canon "$1"
    _resolved="$REPLY"
    case "${_resolved##*/}" in
      [Bb][Uu][Nn]|[Bb][Uu][Nn]-*|[Bb][Uu][Nn][Xx]) return 0 ;;
    esac
    if [ -r "$_resolved" ] && [ -f "$_resolved" ]; then
      _magic="$(LC_ALL=C dd if="$_resolved" bs=2 count=1 2>/dev/null | LC_ALL=C tr -d '\0' || true)"
      if [ "$_magic" = "#!" ] && head -n 15 "$_resolved" 2>/dev/null | grep -Eq '^[[:space:]]*(exec[[:space:]]+)?("([^"]*/)?bun"([[:space:]]|$)|'\''([^'\'']*/)?bun'\''([[:space:]]|$)|([^[:space:]"'\'']*/)?bun([[:space:]]|$))'; then
        return 0
      fi
    fi
    _nv="$("$1" -v 2>&1 || true)"
    case "$_nv" in
      *[Bb][Uu][Nn]*) return 0 ;;
    esac
    first_line "$_nv"
    NODE_V_HINT="$FIRST_LINE"
    [ "$("$1" -p "process.versions && process.versions.bun ? 'bun' : ''" 2>/dev/null || true)" = "bun" ]
  }

  check_existing_install() {
    local _tk _launcher_exists=0 _cand _d _pjson _pkg_ok _compact

    while IFS= read -r _tk; do
      case "$_tk" in
        alias|function)
          log_err "A shell ${_tk} named 'gutendocs' shadows the CLI binary. Remove it and retry: ${RETRY_CMD}"
          return 1
          ;;
      esac
    done <<< "$(type -at gutendocs 2>/dev/null || true)"

    [ -e "$LAUNCHER_PATH" ] || [ -L "$LAUNCHER_PATH" ] && _launcher_exists=1

    while IFS= read -r _cand; do
      [ -n "$_cand" ] || continue
      if ! matches_launcher "$_cand" || [ "$_launcher_exists" -eq 0 ]; then
        parent_of "$LAST_CAND_CANON"
        _d="$PARENT_DIR"
        while [ "$_d" != "/" ] && [ "$_d" != "." ]; do
          if [ -e "${_d}/.git" ] || [ -L "${_d}/.git" ]; then
            log_err "Found a linked or checkout gutendocs at ${_cand}. Unlink it first: npm unlink -g ${PKG_NAME}"
            return 1
          fi
          parent_of "$_d"
          _d="$PARENT_DIR"
        done
        log_err "Found a shadowing gutendocs binary at ${_cand} (expected ${LAUNCHER_PATH}). Leaving it untouched."
        return 1
      fi
    done <<< "$(type -aP gutendocs 2>/dev/null || true)"

    if [ -L "$PKG_DIR" ] || [ -e "${PKG_DIR}/.git" ] || [ -L "${PKG_DIR}/.git" ]; then
      log_err "Existing package at ${PKG_DIR} is a linked checkout. Unlink it first: npm unlink -g ${PKG_NAME}"
      return 1
    fi

    if [ -e "$PKG_DIR" ] || [ -L "$PKG_DIR" ]; then
      _pjson="${PKG_DIR}/package.json"
      _pkg_ok=0
      if [ -d "$PKG_DIR" ] && [ -f "$_pjson" ] && [ ! -L "$_pjson" ] && [ -f "${PKG_DIR}/src/cli/index.js" ] && [ ! -L "${PKG_DIR}/src/cli/index.js" ]; then
        _compact="$(tr -d '\r\n' < "$_pjson" 2>/dev/null || true)"
        if printf '%s' "$_compact" | grep -Eq '"name"[[:space:]]*:[[:space:]]*"@presswow/gutendocs"' && \
           printf '%s' "$_compact" | grep -Eq '"bin"[[:space:]]*:[[:space:]]*\{[^}]*"gutendocs"[[:space:]]*:[[:space:]]*"(\./)?src/cli/index\.js"'; then
          _pkg_ok=1
        fi
      fi
      if [ "$_pkg_ok" -ne 1 ]; then
        log_err "Existing package at ${PKG_DIR} is not a verified ${PKG_NAME} install. Leaving it untouched."
        return 1
      fi
    fi

    if [ "$_launcher_exists" -eq 1 ]; then
      resolve_canon "${PKG_DIR}/src/cli/index.js"
      if [ ! -L "$LAUNCHER_PATH" ] || [ "$CANON_LAUNCHER" != "$REPLY" ]; then
        log_err "Existing launcher at ${LAUNCHER_PATH} does not link to ${PKG_DIR}/src/cli/index.js. Leaving it untouched."
        return 1
      fi
    fi
  }

  fresh_shell_has_launcher() {
    local _sh="sh" _flag="-lc" _fb
    if [ "$SHELL_KIND" = "zsh" ] && command -v zsh >/dev/null 2>&1; then
      _sh="zsh"
      _flag="-ic"
    elif [ "$SHELL_KIND" = "bash" ]; then
      _sh="bash"
      [ "$SHELL_RC" = "${HOME:-~}/.bashrc" ] && _flag="-ic"
    fi
    _fb="$("$_sh" "$_flag" 'command -v gutendocs 2>/dev/null || true' </dev/null 2>/dev/null | tail -n 1 || true)"
    matches_launcher "$_fb"
  }

  # 1. Neutral directory, refuse root, detect shell startup file.
  cd / || {
    log_err "Unable to enter neutral root directory."
    return 1
  }
  if [ "$(id -u 2>/dev/null || printf '')" = "0" ]; then
    log_err "Do not run this installer as root. Run as an ordinary user: ${RETRY_CMD}"
    return 1
  fi

  OS_NAME="$(uname -s 2>/dev/null || printf 'unknown')"
  if [ "$OS_NAME" = "Darwin" ]; then
    SHELL_KIND="zsh"
    SHELL_RC="${HOME:-~}/.zshrc"
  else
    SHELL_KIND="sh"
    SHELL_RC="${HOME:-~}/.profile"
  fi
  case "${SHELL:-}" in
    */zsh)
      SHELL_KIND="zsh"
      SHELL_RC="${HOME:-~}/.zshrc"
      ;;
    */bash)
      SHELL_KIND="bash"
      SHELL_RC="${HOME:-~}/.bashrc"
      [ "$OS_NAME" = "Darwin" ] && SHELL_RC="${HOME:-~}/.bash_profile"
      ;;
  esac

  # 2. Tool preflight (Node, npm, Git).
  NODE_BIN="$(command -v node 2>/dev/null || true)"
  _node_maj=0
  if [ -z "$NODE_BIN" ]; then
    if command -v bun >/dev/null 2>&1; then
      add_blocker "Bun was found on PATH, but real Node.js >=${NODE_MIN} is missing. WordPress Playground and PHP-WASM require Node.js (https://nodejs.org/en/download)."
    else
      add_blocker "Node.js is not installed or not on PATH (requires real Node.js >=${NODE_MIN}; see https://nodejs.org/en/download)."
    fi
  elif node_is_bun_shim "$NODE_BIN"; then
    add_blocker "The 'node' command at ${NODE_BIN} points to Bun. WordPress Playground and PHP-WASM require real Node.js >=${NODE_MIN} (https://nodejs.org/en/download)."
  elif version_at_least "$NODE_V_HINT" 1 24 18 0; then
    _node_maj="$PARSED_MAJOR"
  else
    first_line "$("$NODE_BIN" -v 2>/dev/null || true)"
    if version_at_least "$FIRST_LINE" 1 24 18 0; then
      _node_maj="$PARSED_MAJOR"
    else
      add_blocker "Unsupported Node.js version (${FIRST_LINE:-<empty>}). Requires stable Node.js >=${NODE_MIN} (https://nodejs.org/en/download)."
    fi
  fi

  NPM_BIN="$(command -v npm 2>/dev/null || true)"
  _npm_maj=0
  if [ -z "$NPM_BIN" ]; then
    add_blocker "npm is not installed or not on PATH (requires >=${NPM_MIN})."
  else
    npm_line -v
    if version_at_least "$FIRST_LINE" 0 11 16 0; then
      _npm_maj="$PARSED_MAJOR"
    else
      add_blocker "Unsupported npm version (${FIRST_LINE:-<empty>}). Requires stable npm >=${NPM_MIN}."
    fi
  fi

  if [ "$_npm_maj" -eq 12 ] && [ "$_node_maj" -eq 25 ]; then
    add_blocker "Node.js 25.x is incompatible with npm 12.x. Install Node.js 24 LTS (>=${NODE_MIN}) or 26+ with its bundled npm."
  fi

  GIT_BIN="$(command -v git 2>/dev/null || true)"
  if [ -z "$GIT_BIN" ]; then
    add_blocker "Git is not installed or not on PATH (requires Git with HTTPS support; see https://git-scm.com/downloads)."
  else
    first_line "$(GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND=/bin/false "$GIT_BIN" --exec-path 2>/dev/null || true)"
    if ! command -v git-remote-https >/dev/null 2>&1 && { [ -z "$FIRST_LINE" ] || [ ! -x "${FIRST_LINE}/git-remote-https" ]; }; then
      add_blocker "Git HTTPS transport helper (git-remote-https) was not found."
    fi
    first_line "$(GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND=/bin/false "$GIT_BIN" ls-remote --get-url "$REPO_HTTPS_URL" 2>&1 || true)"
    if [ "$FIRST_LINE" != "$REPO_HTTPS_URL" ]; then
      add_blocker "Git rewrites ${REPO_HTTPS_URL} to $(redact_url "${FIRST_LINE:-<empty>}") (inspect: git config --show-origin --get-regexp '^url\\..*\\.insteadOf$')."
    fi
  fi

  if [ -n "$BLOCKERS" ]; then
    log_err "Preflight failed before making any changes:"
    printf '%s\n\nThen retry:\n  %s\n' "$BLOCKERS" "$RETRY_CMD" >&2
    return 1
  fi

  # 3. Resolve npm prefix and verify writability without probe files.
  npm_line prefix -g
  strip_slash "$FIRST_LINE"
  NPM_PREFIX="$REPLY"
  npm_line root -g
  strip_slash "$FIRST_LINE"
  NPM_ROOT="$REPLY"
  if [ -z "$NPM_PREFIX" ] || [ -z "$NPM_ROOT" ]; then
    log_err "Unable to read global npm prefix or root."
    return 1
  fi
  BIN_DIR="${NPM_PREFIX}/bin"
  SCOPE_DIR="${NPM_ROOT}/@presswow"
  PKG_DIR="${SCOPE_DIR}/gutendocs"
  LAUNCHER_PATH="${BIN_DIR}/gutendocs"

  for _dir in "$NPM_PREFIX" "$NPM_ROOT" "$SCOPE_DIR" "$BIN_DIR"; do
    if ! check_writable_or_parent "$_dir"; then
      log_err "Global npm prefix ${NPM_PREFIX} is not writable by the current user."
      printf '\nConfigure a user-local npm prefix and retry:\n' >&2
      printf '  1. npm config set prefix "$HOME/.local" --location=user\n' >&2
      printf '  2. Add this line to %s:\n       export PATH="$HOME/.local/bin:$PATH"\n' "$SHELL_RC" >&2
      printf '  3. Open a fresh terminal.\n' >&2
      printf '  4. Retry:\n       %s\n' "$RETRY_CMD" >&2
      return 1
    fi
  done

  # 4. Destination safety check and direct npm install.
  resolve_canon "$BIN_DIR"
  CANON_BIN_DIR="$REPLY"
  resolve_canon "$LAUNCHER_PATH"
  CANON_LAUNCHER="$REPLY"
  check_existing_install || return 1

  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/gutendocs-install.XXXXXX" 2>/dev/null || true)"
  if [ -z "$WORK_DIR" ] || [ ! -d "$WORK_DIR" ]; then
    log_err "Could not create temporary work directory."
    return 1
  fi
  trap 'rm -rf "$WORK_DIR" 2>/dev/null || true' EXIT
  chmod 700 "$WORK_DIR" 2>/dev/null || true

  _rc=0
  (
    cd "$WORK_DIR" || exit 1
    GIT_TERMINAL_PROMPT=0 \
    GIT_SSH_COMMAND=/bin/false \
    npm_config_update_notifier=false \
    npm_config_fund=false \
    exec "$NPM_BIN" install -g --allow-git=root "github:${REPO_SLUG}"
  ) || _rc=$?

  if [ "$_rc" -ne 0 ]; then
    log_err "npm install failed with exit status ${_rc}. Retry with: ${RETRY_CMD}"
    return 1
  fi

  # 5. Post-install verification.
  if [ ! -e "$LAUNCHER_PATH" ] && [ ! -L "$LAUNCHER_PATH" ]; then
    log_err "Expected launcher not found at ${LAUNCHER_PATH}. Retry with: ${RETRY_CMD}"
    return 1
  fi
  resolve_canon "$LAUNCHER_PATH"
  CANON_LAUNCHER="$REPLY"

  _ver_rc=0
  _raw_ver="$(cd / && "$LAUNCHER_PATH" --version 2>/dev/null)" || _ver_rc=$?
  first_line "$_raw_ver"
  _ver="$FIRST_LINE"
  _ver_prefix="0.0.0 (github ${REPO_SLUG}#"
  _ver_sha="${_ver#"$_ver_prefix"}"
  _ver_sha="${_ver_sha%)}"
  case "$_ver_sha" in
    *[!0-9a-fA-F]*) _ver_sha="" ;;
  esac
  if [ "$_ver_rc" -ne 0 ] || [ "$_ver" != "${_ver_prefix}${_ver_sha})" ] || [ "${#_ver_sha}" -ne 40 ]; then
    log_err "Installed launcher verification failed at ${LAUNCHER_PATH} (got '${_ver:-<empty>}'). Retry with: ${RETRY_CMD}"
    return 1
  fi

  hash -r 2>/dev/null || true
  _path_bin="$(command -v gutendocs 2>/dev/null || true)"
  _cur_ok=0
  if [ -n "$_path_bin" ]; then
    if ! matches_launcher "$_path_bin"; then
      log_err "PATH resolves 'gutendocs' to ${_path_bin} instead of ${LAUNCHER_PATH}."
      return 1
    fi
    _cur_ok=1
  fi

  printf 'Installed Gutendocs: %s\n' "$_ver"
  printf 'Launcher: %s\n' "$LAUNCHER_PATH"
  if [ "$_cur_ok" -ne 1 ] || ! fresh_shell_has_launcher; then
    printf '\nAdd this line to %s and open a fresh terminal:\n  export PATH="%s:$PATH"\n' "$SHELL_RC" "$BIN_DIR"
  fi
  printf '\nNext step: gutendocs init my-docs\n'
}
main "$@"
}

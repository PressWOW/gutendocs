#!/usr/bin/env bash
# Gutendocs website installer for macOS and Linux.
# Copyright (c) 2026 Stefanie Hetjens
# Licensed under the MIT License: https://github.com/PressWOW/gutendocs/blob/main/LICENSE

{
main() {
  set -u

  local ARCHIVE_URL="https://codeload.github.com/PressWOW/gutendocs/tar.gz/refs/heads/main"
  local PKG_NAME="@presswow/gutendocs"
  local SCRIPT_URL="https://gutendocs.com/install.sh"
  local RETRY_CMD="curl -fsSL ${SCRIPT_URL} | bash"
  local NODE_MIN="24.18.0"
  local NPM_MIN="11.16.0"
  local semver_re='(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)'
  local version_pattern="^${semver_re}"
  local install_args=("--@presswow:registry=https://registry.npmjs.org/" "${PKG_NAME}@latest")

  if [ "$#" -eq 1 ] && [ "$1" = "--main" ]; then
    install_args=(--allow-remote=root "$ARCHIVE_URL")
    version_pattern+=' \(github PressWOW/gutendocs#[[:xdigit:]]{40}\)'
    RETRY_CMD+=" -s -- --main"
  elif [ "$#" -ne 0 ]; then
    printf 'Usage: install.sh [--main]\n' >&2
    return 2
  fi
  version_pattern+='$'

  local BLOCKERS="" FIRST_LINE="" PARSED_MAJOR="" PARENT_DIR="" LAST_CAND_CANON="" NODE_VERSION_OUT=""

  fail() {
    printf 'Error: %s\n' "$1" >&2
    exit 1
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

  version_at_least() {
    local re="^${2}${semver_re}\$" rest="${3#*.}"
    [[ "$1" =~ $re ]] || return 1
    PARSED_MAJOR="${BASH_REMATCH[1]}"
    (( PARSED_MAJOR != ${3%%.*} ? PARSED_MAJOR > ${3%%.*} : BASH_REMATCH[2] != ${rest%.*} ? BASH_REMATCH[2] > ${rest%.*} : BASH_REMATCH[3] >= ${rest#*.} ))
  }

  strip_slash() {
    REPLY="$1"
    while [[ "$REPLY" == ?*/ ]]; do
      REPLY="${REPLY%/}"
    done
  }

  parent_of() {
    case "$1" in
      */*)
        strip_slash "${1%/*}"
        PARENT_DIR="${REPLY:-/}"
        ;;
      *) PARENT_DIR="." ;;
    esac
  }

  resolve_canon() {
    local t d=0 l s=""
    strip_slash "$1"
    t="$REPLY"
    while [ -L "$t" ] && [ "$d" -lt 40 ]; do
      l="$(readlink "$t" 2>/dev/null || true)"
      [ -n "$l" ] || break
      if [[ "$l" == /* ]]; then
        t="$l"
      else
        parent_of "$t"
        t="${PARENT_DIR%/}/${l}"
      fi
      strip_slash "$t"
      t="$REPLY"
      d=$((d + 1))
    done

    while [ ! -d "$t" ] && [ "$t" != "/" ] && [ "$t" != "." ]; do
      s="${t##*/}${s:+/${s}}"
      parent_of "$t"
      t="$PARENT_DIR"
    done
    [ "$t" != "/" ] && t="$(cd -P "$t" 2>/dev/null && pwd -P || printf '%s' "$t")"
    REPLY="${t%/}${s:+/${s}}"
    REPLY="${REPLY:-/}"
  }

  matches_launcher() {
    [ -n "$1" ] || return 1
    resolve_canon "$1"
    LAST_CAND_CANON="$REPLY"
    [ "$LAST_CAND_CANON" = "$CANON_LAUNCHER" ] || return 1
    strip_slash "$1"
    parent_of "$REPLY"
    [ "$PARENT_DIR" = "$BIN_DIR" ] && return 0
    resolve_canon "$PARENT_DIR"
    [ "$REPLY" = "$CANON_BIN_DIR" ]
  }

  check_writable_or_parent() {
    local cur stop="${2:-/}"
    strip_slash "$1"
    cur="$REPLY"
    [ -n "$cur" ] || return 1
    while [ ! -e "$cur" ] && [ ! -L "$cur" ] && [ "$cur" != "/" ]; do
      parent_of "$cur"
      cur="$PARENT_DIR"
    done
    [ -d "$cur" ] && [ -w "$cur" ] && [ -x "$cur" ] || return 1
    while [ "$cur" != "/" ] && [ "$cur" != "$stop" ]; do
      parent_of "$cur"
      cur="$PARENT_DIR"
      [ -d "$cur" ] && [ -x "$cur" ] || return 1
    done
  }

  node_is_bun_shim() {
    local resolved line="" n=0 probe
    local bun_re='^[[:space:]]*(exec[[:space:]]+)?("([^"]*/)?bun"([[:space:]]|$)|'\''([^'\'']*/)?bun'\''([[:space:]]|$)|([^[:space:]"'\'']*/)?bun([[:space:]]|$))'
    resolve_canon "$1"
    resolved="$REPLY"
    case "${resolved##*/}" in
      [Bb][Uu][Nn]|[Bb][Uu][Nn]-*|[Bb][Uu][Nn][Xx]) return 0 ;;
    esac
    if [ -r "$resolved" ] && [ -f "$resolved" ]; then
      {
        LC_ALL=C IFS= read -r -n 2 line || true
        if [ "$line" = "#!" ]; then
          while [ "$n" -lt 15 ] && { IFS= read -r line || [ -n "$line" ]; }; do
            [[ "$line" =~ $bun_re ]] && return 0
            n=$((n + 1))
          done
        fi
      } < "$resolved" 2>/dev/null
    fi
    probe="$("$1" -p "process.versions && process.versions.bun ? 'bun' : process.version" 2>&1 || true)"
    case "$probe" in *[Bb][Uu][Nn]*) return 0 ;; esac
    first_line "$probe"
    if [ -z "$FIRST_LINE" ] || [ "$FIRST_LINE" != "$probe" ]; then
      probe="$("$1" -v 2>&1 || true)"
      case "$probe" in *[Bb][Uu][Nn]*) return 0 ;; esac
      first_line "$probe"
      [ "$FIRST_LINE" != "$probe" ] && first_line "$("$1" -v 2>/dev/null || true)"
    fi
    NODE_VERSION_OUT="$FIRST_LINE"
    return 1
  }

  check_existing_install() {
    local types launcher_exists=0 cand dir pjson pjson_txt=""
    local re_name='"name"[[:space:]]*:[[:space:]]*"@presswow/gutendocs"'
    local re_bin='"bin"[[:space:]]*:[[:space:]]*[{][^}]*"gutendocs"[[:space:]]*:[[:space:]]*"(\./)?src/cli/index\.js"'

    if [ -e "$LAUNCHER_PATH" ] || [ -L "$LAUNCHER_PATH" ]; then
      launcher_exists=1
    fi

    types=$'\n'"$(type -at gutendocs 2>/dev/null || true)"$'\n'
    case "$types" in
      *$'\nalias\n'*) fail "A shell alias named 'gutendocs' shadows the CLI binary. Remove it and retry: ${RETRY_CMD}" ;;
      *$'\nfunction\n'*) fail "A shell function named 'gutendocs' shadows the CLI binary. Remove it and retry: ${RETRY_CMD}" ;;
    esac

    if [ "$types" != $'\n\n' ]; then
      while IFS= read -r cand; do
        [ -n "$cand" ] || continue
        if [ "$launcher_exists" -eq 0 ] || ! matches_launcher "$cand"; then
          if [ "$launcher_exists" -eq 0 ]; then
            resolve_canon "$cand"
            LAST_CAND_CANON="$REPLY"
          fi
          parent_of "$LAST_CAND_CANON"
          dir="$PARENT_DIR"
          while [ "$dir" != "/" ] && [ "$dir" != "." ]; do
            if [ -e "${dir}/.git" ] || [ -L "${dir}/.git" ]; then
              fail "Found a linked or checkout gutendocs at ${cand}. Unlink it first: npm unlink -g ${PKG_NAME}"
            fi
            parent_of "$dir"
            dir="$PARENT_DIR"
          done
          fail "Found a shadowing gutendocs binary at ${cand} (expected ${LAUNCHER_PATH}). Leaving it untouched."
        fi
      done <<< "$(type -aP gutendocs 2>/dev/null || true)"
    fi

    if [ -L "$PKG_DIR" ] || [ -e "${PKG_DIR}/.git" ] || [ -L "${PKG_DIR}/.git" ]; then
      fail "Existing package at ${PKG_DIR} is a linked checkout. Unlink it first: npm unlink -g ${PKG_NAME}"
    fi

    if [ -e "$PKG_DIR" ]; then
      pjson="${PKG_DIR}/package.json"
      if [ -d "$PKG_DIR" ] && [ -f "$pjson" ] && [ ! -L "$pjson" ] && [ -r "$pjson" ] \
         && [ -f "${PKG_DIR}/src/cli/index.js" ] && [ ! -L "${PKG_DIR}/src/cli/index.js" ]; then
        pjson_txt="$(<"$pjson")"
      fi
      [[ "$pjson_txt" =~ $re_name && "$pjson_txt" =~ $re_bin ]] \
        || fail "Existing package at ${PKG_DIR} is not a verified ${PKG_NAME} install. Leaving it untouched."
    fi

    if [ "$launcher_exists" -eq 1 ]; then
      resolve_canon "${PKG_DIR}/src/cli/index.js"
      [ -L "$LAUNCHER_PATH" ] && [ "$CANON_LAUNCHER" = "$REPLY" ] \
        || fail "Existing launcher at ${LAUNCHER_PATH} does not link to ${PKG_DIR}/src/cli/index.js. Leaving it untouched."
    fi
  }

  fresh_shell_has_launcher() {
    local sh_bin="sh" flag="-lc" fb
    if [ "$SHELL_KIND" = "zsh" ] && command -v zsh >/dev/null 2>&1; then
      sh_bin="zsh"
      flag="-ic"
    elif [ "$SHELL_KIND" = "bash" ]; then
      sh_bin="bash"
      [ "$SHELL_RC" = "${HOME:-~}/.bashrc" ] && flag="-ic"
    fi
    fb="$("$sh_bin" "$flag" 'command -v gutendocs 2>/dev/null || true' </dev/null 2>/dev/null || true)"
    matches_launcher "${fb##*$'\n'}"
  }

  # 1. Neutral directory, refuse root, detect shell startup file.
  cd / || fail "Unable to enter neutral root directory."
  [ "$(id -u 2>/dev/null || printf '')" != "0" ] \
    || fail "Do not run this installer as root. Run as an ordinary user: ${RETRY_CMD}"

  local SHELL_KIND="sh" SHELL_RC="${HOME:-~}/.profile"
  case "${SHELL:-}:${OSTYPE:-}" in
    */bash:darwin*)
      SHELL_KIND="bash"
      SHELL_RC="${HOME:-~}/.bash_profile"
      ;;
    */bash:*)
      SHELL_KIND="bash"
      SHELL_RC="${HOME:-~}/.bashrc"
      ;;
    */zsh:*|*:darwin*)
      SHELL_KIND="zsh"
      SHELL_RC="${HOME:-~}/.zshrc"
      ;;
  esac

  # 2. Tool preflight (Node, npm).
  local NODE_BIN NPM_BIN _node_maj=0 _npm_maj=0
  NODE_BIN="$(command -v node 2>/dev/null || true)"
  if [ -z "$NODE_BIN" ]; then
    if command -v bun >/dev/null 2>&1; then
      add_blocker "Bun was found on PATH, but real Node.js >=${NODE_MIN} is missing. WordPress Playground and PHP-WASM require Node.js (https://nodejs.org/en/download)."
    else
      add_blocker "Node.js is not installed or not on PATH (requires real Node.js >=${NODE_MIN}; see https://nodejs.org/en/download)."
    fi
  elif node_is_bun_shim "$NODE_BIN"; then
    add_blocker "The 'node' command at ${NODE_BIN} points to Bun. WordPress Playground and PHP-WASM require real Node.js >=${NODE_MIN} (https://nodejs.org/en/download)."
  elif version_at_least "$NODE_VERSION_OUT" "v" "$NODE_MIN"; then
    _node_maj="$PARSED_MAJOR"
  else
    add_blocker "Unsupported Node.js version (${NODE_VERSION_OUT:-<empty>}). Requires stable Node.js >=${NODE_MIN} (https://nodejs.org/en/download)."
  fi

  NPM_BIN="$(command -v npm 2>/dev/null || true)"
  if [ -z "$NPM_BIN" ]; then
    add_blocker "npm is not installed or not on PATH (requires >=${NPM_MIN})."
  else
    npm_line -v
    if version_at_least "$FIRST_LINE" "" "$NPM_MIN"; then
      _npm_maj="$PARSED_MAJOR"
    else
      add_blocker "Unsupported npm version (${FIRST_LINE:-<empty>}). Requires stable npm >=${NPM_MIN}."
    fi
  fi

  if [ "$_npm_maj" -eq 12 ] && [ "$_node_maj" -eq 25 ]; then
    add_blocker "Node.js 25.x is incompatible with npm 12.x. Install Node.js 24 LTS (>=${NODE_MIN}) or 26+ with its bundled npm."
  fi

  if [ -n "$BLOCKERS" ]; then
    printf 'Error: Preflight failed before making any changes:\n%s\n\nThen retry:\n  %s\n' "$BLOCKERS" "$RETRY_CMD" >&2
    exit 1
  fi

  # 3. Resolve npm prefix and verify writability without probe files.
  npm_line prefix -g
  strip_slash "$FIRST_LINE"
  local NPM_PREFIX="$REPLY"
  [ -n "$NPM_PREFIX" ] || fail "Unable to read global npm prefix."
  local NPM_ROOT="${NPM_PREFIX%/}/lib/node_modules"
  local BIN_DIR="${NPM_PREFIX%/}/bin"
  local SCOPE_DIR="${NPM_ROOT}/@presswow"
  local PKG_DIR="${SCOPE_DIR}/gutendocs"
  local LAUNCHER_PATH="${BIN_DIR}/gutendocs"

  local _dir _stop="/"
  for _dir in "$NPM_PREFIX" "$NPM_ROOT" "$SCOPE_DIR" "$BIN_DIR"; do
    if ! check_writable_or_parent "$_dir" "$_stop"; then
      printf 'Error: Global npm prefix %s is not writable by the current user.\n\nConfigure a user-local npm prefix and retry:\n  1. npm config set prefix "$HOME/.local" --location=user\n  2. Add this line to %s:\n       export PATH="$HOME/.local/bin:$PATH"\n  3. Open a fresh terminal.\n  4. Retry:\n       %s\n' \
        "$NPM_PREFIX" "$SHELL_RC" "$RETRY_CMD" >&2
      exit 1
    fi
    _stop="$NPM_PREFIX"
  done

  # 4. Destination safety check and direct npm install.
  resolve_canon "$BIN_DIR"
  local CANON_BIN_DIR="$REPLY" CANON_LAUNCHER
  if [ -L "$LAUNCHER_PATH" ]; then
    resolve_canon "$LAUNCHER_PATH"
    CANON_LAUNCHER="$REPLY"
  else
    CANON_LAUNCHER="${CANON_BIN_DIR%/}/gutendocs"
  fi
  check_existing_install

  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/gutendocs-install.XXXXXX" 2>/dev/null || true)"
  [ -n "$WORK_DIR" ] && [ -d "$WORK_DIR" ] || fail "Could not create temporary work directory."
  trap 'rm -rf "$WORK_DIR" 2>/dev/null || true' EXIT

  local _rc=0
  (
    cd "$WORK_DIR" || exit 1
    npm_config_update_notifier=false \
    npm_config_fund=false \
    exec "$NPM_BIN" install -g "${install_args[@]}"
  ) || _rc=$?
  [ "$_rc" -eq 0 ] || fail "npm install failed with exit status ${_rc}. Retry with: ${RETRY_CMD}"

  # 5. Post-install verification.
  [ -e "$LAUNCHER_PATH" ] || [ -L "$LAUNCHER_PATH" ] \
    || fail "Expected launcher not found at ${LAUNCHER_PATH}. Retry with: ${RETRY_CMD}"
  resolve_canon "$LAUNCHER_PATH"
  CANON_LAUNCHER="$REPLY"

  local _ver_rc=0 _ver
  _ver="$("$LAUNCHER_PATH" --version 2>/dev/null)" || _ver_rc=$?
  [ "$_ver_rc" -eq 0 ] && [[ "$_ver" =~ $version_pattern ]] \
    || fail "Installed launcher verification failed at ${LAUNCHER_PATH} (got '${_ver:-<empty>}'). Retry with: ${RETRY_CMD}"

  hash -r 2>/dev/null || true
  local _path_bin _cur_ok=0
  _path_bin="$(command -v gutendocs 2>/dev/null || true)"
  if [ -n "$_path_bin" ]; then
    matches_launcher "$_path_bin" || fail "PATH resolves 'gutendocs' to ${_path_bin} instead of ${LAUNCHER_PATH}."
    _cur_ok=1
  fi

  printf 'Installed Gutendocs: %s\nLauncher: %s\n' "$_ver" "$LAUNCHER_PATH"
  if [ "$_cur_ok" -ne 1 ] || ! fresh_shell_has_launcher; then
    printf '\nAdd this line to %s and open a fresh terminal:\n  export PATH="%s:$PATH"\n' "$SHELL_RC" "$BIN_DIR"
  fi
  printf '\nNext step: gutendocs init my-docs\n'
}
main "$@"
}

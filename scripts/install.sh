#!/usr/bin/env bash
set -euo pipefail

REPO_URL="https://github.com/trefeon/pi-commandcode-go-provider.git"
EXT_DIR="$HOME/.omp/agent/extensions"
TARGET_DIR="$EXT_DIR/pi-commandcode-go-provider"
LOADER_FILE="$EXT_DIR/commandcode-go.ts"

echo "=== Installing Command Code Go Provider for OMP ==="

# Never write through planted symlinks: a symlinked target/loader would
# redirect the install (and later auto-loads) outside the extensions dir.
if [ -L "$TARGET_DIR" ] || [ -L "$LOADER_FILE" ]; then
  echo "Error: $TARGET_DIR or $LOADER_FILE is a symlink; refusing to proceed." >&2
  exit 1
fi

# Pin to a release tag (latest by default), never floating HEAD.
# Override with COMMANDCODE_GO_INSTALL_REF=<tag|sha|branch>.
INSTALL_REF="${COMMANDCODE_GO_INSTALL_REF:-}"
if [ -z "$INSTALL_REF" ]; then
  INSTALL_REF="$(git ls-remote --tags --sort=-v:refname "$REPO_URL" \
    | grep -v '\^{}$' \
    | head -n 1 \
    | sed -E 's|.*refs/tags/||; s|\^.*$||' || true)"
fi
case "$INSTALL_REF" in
  ""|*[[:space:]]*|-*) echo "Error: could not resolve a safe install ref." >&2; exit 1 ;;
esac
echo "Installing ref: $INSTALL_REF"

mkdir -p "$EXT_DIR"

# Neutralize repo-local git config hooks/fsmonitor for every mutating command:
# a pre-planted .git/config must not execute code during install/update.
GIT_SAFE=(git -c core.hooksPath=/dev/null -c core.fsmonitor=false)

if [ -d "$TARGET_DIR/.git" ]; then
  EXISTING_REMOTE="$(git -C "$TARGET_DIR" remote get-url origin 2>/dev/null || true)"
  case "$EXISTING_REMOTE" in
    "$REPO_URL"|"${REPO_URL%.git}"|"git@github.com:trefeon/pi-commandcode-go-provider.git") ;;
    *) echo "Error: existing $TARGET_DIR origin '$EXISTING_REMOTE' is not $REPO_URL; refusing to update." >&2; exit 1 ;;
  esac
  echo "Existing installation found. Updating to $INSTALL_REF..."
  "${GIT_SAFE[@]}" -C "$TARGET_DIR" fetch --depth 1 origin "tag" "$INSTALL_REF" 2>/dev/null \
    || "${GIT_SAFE[@]}" -C "$TARGET_DIR" fetch --depth 1 origin "$INSTALL_REF"
  "${GIT_SAFE[@]}" -C "$TARGET_DIR" checkout -q FETCH_HEAD
else
  echo "Cloning repository into $TARGET_DIR..."
  git clone --depth 1 "$REPO_URL" "$TARGET_DIR"
  "${GIT_SAFE[@]}" -C "$TARGET_DIR" fetch --depth 1 origin "tag" "$INSTALL_REF" 2>/dev/null \
    || "${GIT_SAFE[@]}" -C "$TARGET_DIR" fetch --depth 1 origin "$INSTALL_REF"
  "${GIT_SAFE[@]}" -C "$TARGET_DIR" checkout -q FETCH_HEAD
fi

echo "Registering auto-loader in $LOADER_FILE..."
# Atomic replace via temp file + rename in the same directory.
LOADER_TMP="$LOADER_FILE.tmp.$$"
cat << 'EOF' > "$LOADER_TMP"
import extension from "./pi-commandcode-go-provider/index.ts";
export default extension;
EOF
mv "$LOADER_TMP" "$LOADER_FILE"

echo ""
echo "=== Installation Complete! ==="
echo "The provider is now automatically loaded by OMP."
echo "Use:"
echo "  omp --model commandcode-go/deepseek-v4.1-flash"
echo "  or inside an interactive session: /model commandcode-go/deepseek-v4.1-flash"
echo "To update anytime, run /commandcode-go-update inside OMP or re-run this script."

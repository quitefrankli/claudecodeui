#!/usr/bin/env bash
# Installs this unofficial modified version of CloudCLI UI
# (https://github.com/siteboon/claudecodeui) on Linux.
#
#   install.sh [--service] [--port 3001] [--host 127.0.0.1]
#
# --service sets up and starts a systemd user service. --port and --host are
# the service's. Without it, only the `cloudcli` command is installed.
set -euo pipefail

PACKAGE="@quitefrankli/claudecodeui"
OFFICIAL="@cloudcli-ai/cloudcli"
TARBALL="${CLOUDCLI_FORK_TARBALL:-https://github.com/quitefrankli/claudecodeui/releases/latest/download/claudecodeui-fork.tgz}"

die() { echo "Error: $*" >&2; exit 1; }

main() {
  local service=0 port=3001 host=127.0.0.1
  while [ $# -gt 0 ]; do
    case $1 in
      --service) service=1 ;;
      --port) port=${2:-}; shift ;;
      --host) host=${2:-}; shift ;;
      -h | --help) echo "Usage: install.sh [--service] [--port 3001] [--host 127.0.0.1]"; return ;;
      *) die "unknown option: $1" ;;
    esac
    shift || die "missing value"
  done
  [[ $port =~ ^[0-9]+$ ]] || die "--port needs a number"
  [[ $host =~ ^[0-9A-Za-z.:-]+$ ]] || die "--host needs an address"

  [ "$(uname -s)" = Linux ] || die "this installer is for Linux"
  [ "$(id -u)" -ne 0 ] || die "run this as your own user, not root: it runs Claude Code as whoever installs it"
  command -v node >/dev/null && command -v npm >/dev/null || die "Node.js 22 or later is needed: https://nodejs.org/"
  [ "$(node -p 'parseInt(process.versions.node)')" -ge 22 ] || die "Node.js 22 or later is needed; this is $(node -v)"
  command -v claude >/dev/null || echo "Note: Claude Code was not found. Install it and log in before you start a chat: https://claude.com/claude-code"

  # A system-wide Node keeps global packages where only root can write.
  local prefix
  prefix=$(npm prefix -g)
  if [ ! -w "$prefix/lib/node_modules" ] && { [ -e "$prefix/lib/node_modules" ] || [ ! -w "$prefix" ]; }; then
    [ ! -d "$prefix/lib/node_modules/$OFFICIAL" ] || die "the official version is installed system-wide; remove it first: sudo npm uninstall -g $OFFICIAL"
    prefix="$HOME/.local"
    mkdir -p "$prefix"
  fi

  # Fetched before anything is removed, so a failed download changes nothing.
  # Global, as the function's locals are gone when the trap runs.
  WORK=$(mktemp -d)
  trap 'rm -rf "$WORK"' EXIT
  echo "Downloading..."
  if [ -f "$TARBALL" ]; then cp "$TARBALL" "$WORK/package.tgz"; else
    curl -fsSL --retry 3 -o "$WORK/package.tgz" "$TARBALL" || die "could not download $TARBALL"
  fi

  if [ -d "$prefix/lib/node_modules/$OFFICIAL" ]; then
    echo "Replacing the official version (your chats and settings are kept)..."
    npm uninstall -g --prefix "$prefix" "$OFFICIAL" >/dev/null
  fi
  echo "Installing into $prefix (this can take a few minutes)..."
  npm install -g --prefix "$prefix" --no-audit --no-fund --loglevel=error "$WORK/package.tgz" ||
    die "npm could not install it. To get the official version back: npm install -g $OFFICIAL"

  local bin="$prefix/bin/cloudcli"
  echo "Installed $PACKAGE $(node -p "require('$prefix/lib/node_modules/$PACKAGE/package.json').version")"

  if [ "$service" = 1 ]; then
    install_service "$bin" "$port" "$host"
    return
  fi
  case ":$PATH:" in
    *":$prefix/bin:"*) echo "Start it with: cloudcli" ;;
    *) echo "Start it with: $bin   (add $prefix/bin to your PATH to run it as cloudcli)" ;;
  esac
  echo "If it already runs as a service, restart that to use this version."
}

install_service() {
  local bin=$1 port=$2 host=$3
  local unit="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/cloudcli.service"
  command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1 ||
    die "installed, but there is no systemd user session here to run the service. Start it with: $bin"
  if [ -e "$unit" ]; then
    cp -p "$unit" "$unit.bak"
    echo "Kept your previous service file as $unit.bak"
  fi
  mkdir -p "$(dirname "$unit")"
  cat > "$unit" <<UNIT
[Unit]
Description=Web UI for Claude Code (modified CloudCLI UI)
After=network.target

[Service]
Environment="PATH=$PATH"
Environment=HOST=$host
ExecStart="$bin" start --port $port
Restart=on-failure

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  systemctl --user enable cloudcli >/dev/null 2>&1
  systemctl --user restart cloudcli
  for _ in $(seq 30); do
    if curl -fs -o /dev/null "http://127.0.0.1:$port/" || curl -fs -o /dev/null "http://$host:$port/"; then
      echo "Running at http://localhost:$port"
      echo "To keep it running while you are logged out: loginctl enable-linger"
      return
    fi
    sleep 1
  done
  die "the service did not answer; see: journalctl --user -u cloudcli"
}

main "$@"

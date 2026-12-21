#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_BIN="$(command -v node)"
ENTRY_JS="$REPO_DIR/packages/desktop-agent/dist/index.js"
SERVICE_DIR="$HOME/.config/systemd/user"
SERVICE_FILE="$SERVICE_DIR/foldersync-agent.service"

if [[ ! -f "$ENTRY_JS" ]]; then
  echo "Building monorepo before installing systemd service..."
  (cd "$REPO_DIR" && pnpm build)
fi

mkdir -p "$SERVICE_DIR"

cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=FolderSync Desktop Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$REPO_DIR
EnvironmentFile=-$REPO_DIR/.env
ExecStart=$NODE_BIN $ENTRY_JS
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now foldersync-agent.service

echo "Installed and started: $SERVICE_FILE"
echo "Check logs: journalctl --user -u foldersync-agent.service -f"

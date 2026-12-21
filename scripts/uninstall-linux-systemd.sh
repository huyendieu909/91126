#!/usr/bin/env bash
set -euo pipefail

SERVICE_FILE="$HOME/.config/systemd/user/foldersync-agent.service"

systemctl --user disable --now foldersync-agent.service 2>/dev/null || true
rm -f "$SERVICE_FILE"
systemctl --user daemon-reload

echo "Removed FolderSync Desktop Agent systemd user service."

---
name: agent-relay-term
description: Work on Agent Relay Term, verify SSH, WSL and Linux terminal behavior, and rebuild its Windows and Linux unpacked distributions after implementation changes.
---

Use the project build policy in [AGENTS.md](../../../AGENTS.md) and the CLI and configuration contract in [README.md](../../../README.md).

- Keep Agent access bound to one terminal tab and its current session. Clicking “交给 Agent” authorizes the holder of the one-time code. The desktop should copy the connect command when Bash confirms readiness.
- Keep the two lifetimes distinct. The adjacent config.yaml is read when a code is issued, and the Agent lease starts at successful claim. Changes to the application must preserve per-tab revocation and independent terminal state.
- Run the native script for each affected platform. On Windows use [rebuild-windows-unpacked.ps1](../../../scripts/rebuild-windows-unpacked.ps1). On Linux use [rebuild-linux-unpacked.sh](../../../scripts/rebuild-linux-unpacked.sh).
- Verify the behavior that changed and report the executable path printed by the script. The scripts preserve the live output config.yaml and stage before publishing. A running build gets a separate sibling build.

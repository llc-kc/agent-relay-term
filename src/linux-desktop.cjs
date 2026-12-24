const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function registerDesktop(icon, executable = process.execPath, dataHome = process.env.XDG_DATA_HOME) {
  const root = dataHome && path.isAbsolute(dataHome) ? dataHome : path.join(os.homedir(), '.local/share');
  const desktop = path.join(root, 'applications/agent-relay-term.desktop');
  const image = path.join(root, 'icons/hicolor/256x256/apps/agent-relay-term.png');
  const marker = 'X-AgentRelayTerm-Managed=true';
  const previous = fs.existsSync(desktop) ? fs.readFileSync(desktop, 'utf8') : undefined;
  if (previous !== undefined && !previous.split('\n').includes(marker)) return;

  // Exec is unescaped twice, first as a desktop string and then as a quoted argument.
  if (/[\r\n]/.test(executable)) throw new Error('Unsupported newline in executable path');
  const command = executable.replace(/["$`\\]/g, '\\$&').replaceAll('\\', '\\\\').replaceAll('%', '%%');
  const entry = `[Desktop Entry]
Type=Application
Name=Agent Relay Term
Exec="${command}"
Icon=agent-relay-term
StartupWMClass=agent-relay-term
Categories=System;TerminalEmulator;
${marker}
`;
  if (!fs.existsSync(image) || !fs.readFileSync(image).equals(icon)) {
    fs.mkdirSync(path.dirname(image), { recursive: true });
    fs.writeFileSync(image, icon);
  }
  if (previous !== entry) {
    fs.mkdirSync(path.dirname(desktop), { recursive: true });
    fs.writeFileSync(desktop, entry);
  }
}

module.exports = { registerDesktop };

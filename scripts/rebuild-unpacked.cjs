const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const project = fs.realpathSync(path.join(__dirname, '..'));

function projectDirectory(name) {
  const directory = path.join(project, name);
  fs.mkdirSync(directory, { recursive: true });
  if (path.relative(project, fs.realpathSync(directory)) !== name) {
    throw new Error('Unexpected output directory: ' + directory);
  }
  return directory;
}

function appIsRunning(executable) {
  if (!fs.existsSync(executable)) return false;
  if (process.platform === 'win32') {
    const command = [
      "$ErrorActionPreference = 'Stop'",
      "Get-CimInstance Win32_Process -Filter \"Name='Agent Relay Term.exe'\"",
      'Where-Object { $_.ExecutablePath -eq $env:ART_BUILD_EXECUTABLE }',
      'Select-Object -ExpandProperty ProcessId'
    ];
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      command[0] + '; ' + command.slice(1).join(' | ')], {
      env: { ...process.env, ART_BUILD_EXECUTABLE: executable }, encoding: 'utf8'
    });
    return output.trim().length > 0;
  }
  for (const pid of fs.readdirSync('/proc').filter(name => /^[0-9]+$/.test(name))) {
    try {
      if (fs.readlinkSync(path.join('/proc', pid, 'exe')) === executable) return true;
    } catch (error) {
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
  return false;
}

async function rename(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (process.platform !== 'win32' || attempt === 7 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      await delay(250);
    }
  }
}

function linuxSandboxHelper(previousBuild) {
  const previous = path.join(previousBuild, 'chrome-sandbox');
  const requested = process.env.ART_LINUX_SANDBOX_HELPER;
  const existingLink = fs.lstatSync(previous, { throwIfNoEntry: false })?.isSymbolicLink();
  const source = requested || (existingLink && fs.existsSync(previous) ? previous : undefined);
  if (!source) return undefined;

  const helper = fs.realpathSync(source);
  const stat = fs.statSync(helper);
  if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o7777) !== 0o4755) {
    throw new Error('Expected a root-owned Chromium sandbox helper with mode 4755: ' + helper);
  }
  for (let directory = path.dirname(helper); ; directory = path.dirname(directory)) {
    const parent = fs.statSync(directory);
    if (parent.uid !== 0 || (parent.mode & 0o022) !== 0) {
      throw new Error('Expected a root-managed directory for the Chromium sandbox helper: ' + directory);
    }
    if (directory === path.parse(directory).root) break;
  }
  return helper;
}

async function rebuild(requestedPlatform) {
  const windows = requestedPlatform === 'win32';
  if (!['win32', 'linux'].includes(requestedPlatform) || process.platform !== requestedPlatform || process.arch !== 'x64') {
    throw new Error('Run this rebuild script on its target x64 platform.');
  }
  const { build, Platform, Arch } = require('electron-builder');
  const platform = windows ? Platform.WINDOWS : Platform.LINUX;
  const name = windows ? 'win-unpacked' : 'linux-unpacked';
  const executable = windows ? 'Agent Relay Term.exe' : 'agent-relay-term';
  const internal = projectDirectory('_int');
  const dist = projectDirectory('dist');
  const existing = path.join(dist, name);
  const sandboxHelper = windows ? undefined : linuxSandboxHelper(existing);
  const stage = fs.mkdtempSync(path.join(internal, 'rebuild-'));
  const candidate = path.join(stage, name);
  console.log('Staging build in ' + stage);

  const config = { directories: { output: stage } };
  if (process.env.ART_ELECTRON_DIST) config.electronDist = path.resolve(process.env.ART_ELECTRON_DIST);
  await build({ projectDir: project, targets: platform.createTarget(['dir'], Arch.x64), publish: 'never', config });

  fs.accessSync(path.join(candidate, executable), fs.constants.X_OK);
  fs.accessSync(path.join(candidate, 'resources', 'app.asar'), fs.constants.R_OK);
  if (sandboxHelper) {
    const bundledHelper = path.join(candidate, 'chrome-sandbox');
    fs.unlinkSync(bundledHelper);
    fs.symlinkSync(sandboxHelper, bundledHelper);
    console.log('Using system Chromium sandbox helper: ' + sandboxHelper);
  }
  const currentConfig = path.join(existing, 'config.yaml');
  const newConfig = path.join(candidate, 'config.yaml');
  if (fs.existsSync(currentConfig)) fs.copyFileSync(currentConfig, newConfig);
  fs.accessSync(newConfig, fs.constants.R_OK);

  const running = appIsRunning(path.join(existing, executable));
  const destination = running ? existing + '-' + path.basename(stage) : existing;
  const backup = path.join(stage, 'previous');
  if (fs.existsSync(destination)) {
    if (fs.realpathSync(destination) !== destination) throw new Error('Unexpected existing build: ' + destination);
    for (const entry of fs.readdirSync(destination, { withFileTypes: true })) {
      if (entry.isFile() && /^relay-.*-[a-f0-9-]{36}\.jsonl$/.test(entry.name)) {
        fs.copyFileSync(path.join(destination, entry.name), path.join(candidate, entry.name), fs.constants.COPYFILE_EXCL);
      }
    }
    const logDirectory = 'agent-relay-term-logs';
    const existingLogs = path.join(destination, logDirectory);
    if (fs.existsSync(existingLogs)) {
      fs.cpSync(existingLogs, path.join(candidate, logDirectory), {
        recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true
      });
    }
    await rename(destination, backup);
  }
  try {
    await rename(candidate, destination);
  } catch (error) {
    if (fs.existsSync(backup)) await rename(backup, destination);
    throw error;
  }
  const stagedPath = fs.realpathSync(stage);
  if (path.dirname(stagedPath) !== internal) throw new Error('Unexpected staging directory: ' + stagedPath);
  fs.rmSync(stagedPath, { recursive: true, maxRetries: 4, retryDelay: 250 });
  if (running) console.log('The current application is running. The new build is in a separate directory.');
  console.log(path.join(destination, executable));
}

rebuild(process.argv[2]).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

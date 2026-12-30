---
name: agent-relay-term
description: Use a copied Agent Relay Term connect command to run and verify commands in an authorized SSH, WSL, or Linux terminal session, or maintain and rebuild Agent Relay Term.
---

## Execute commands after handoff

1. Run the supplied `connect CODE` command once, in a shell on the desktop application's host and under the same OS user. Run the Relay CLI there even when the authorized Bash session is in SSH or WSL. Keep the CLI invocation prefix from the supplied command. It points to the bundled CLI in a packaged build or to `cli/relay.cjs` in a development checkout.
2. Before running `connect`, choose an in-memory runtime that can retain state across turns, such as a persistent Node REPL on the desktop host. Capture the JSON response there and retain the `lease` and CLI invocation prefix for the current conversation. Pass the lease as `RELAY_LEASE` to each subsequent Relay CLI child process. Keep the code and lease out of files and user-visible logs.
3. Run `current` to confirm the authorized session. Submit a non-interactive Bash command with `exec` and read the returned `executionId`. Poll its progress and verify its final result before submitting the next command. Run verification through the same Relay session so its output appears in the Agent execution history.

Reuse the retained lease for later requests in the same conversation, including after returning a result to the user. Finishing a command, replying, or exiting a CLI child process does not end the handoff. Keep the runtime state available while the lease is valid. Before requesting a new handoff, check for the retained lease and use `current` to verify the session. Request a new handoff if the runtime lost the lease, authorization expired or was revoked, or the user wants a different terminal session.

### Poll long-running executions

- Submit the command with `exec` and return from the Node tool call as soon as the CLI returns the `executionId`. Keep the ID and lease in the persistent REPL. Use a separate short tool call for each progress check.
- Query `result EXECUTION_ID`. While the status is `accepted` or `running`, wait a few seconds outside the Node tool call and query again. At termination, verify the status and exit code before reporting completion.
- To read incremental output, call `events EXECUTION_ID AFTER` without `--follow`. Start `AFTER` at `0` and advance it to the last event sequence received so the next query retrieves only new events.
- Before connecting, run `settings` with the supplied CLI prefix and no lease. Use the returned `nodeTimeoutMs` as the outer `mcp__node_repl__js` argument `timeout_ms`, alongside `code` and `title`. If using the Node tool for the settings query or connecting to an older CLI without `settings`, use `180000` milliseconds. The desktop reads `agentNodeTimeoutSeconds` from its `config.yaml` each time `settings` runs. Query it again after a config change.
- Reserve `events --follow` for brief live monitoring expected to end comfortably within that budget. Use short polling for commands with uncertain duration because a Node tool timeout can reset the REPL and discard the in-memory lease.
- If a progress query fails, verify the existing authorization with `current` when available and resume polling the same execution ID. If the REPL reset or the lease is unavailable, request a fresh handoff and inspect the existing execution or its output before deciding whether to retry the command.


### Packaged Windows CLI (`relay.cmd`)

On the Windows desktop host, launch the copied `relay.cmd` path directly through `cmd.exe /d /s /c` from the persistent Node REPL. This captures the batch wrapper's output through pipes. The PowerShell invocation returned exit code 0 with empty stdout in a verified handoff, so use the direct `cmd.exe` invocation for automated capture.

Read the desktop user's roaming directory with `$env:APPDATA` in the host shell. Pass that value as `APPDATA` in the child environment because the REPL may omit it. Pass the retained lease as an explicit argument to the launcher for each authorized call so it reaches the child even when the launcher was defined in an earlier REPL cell.

```js
var relaySpawn = (await import('node:child_process')).spawn;
var relay = {
  cli: String.raw`C:\path\to\resources\relay-cli\relay.cmd`, // Path from the copied command.
  appData: String.raw`C:\Users\YourUser\AppData\Roaming`, // Value of $env:APPDATA.
  lease: undefined,
};

var runRelay = (config, args, lease, stdin) => new Promise((resolve, reject) => {
  // Use fixed CLI flags and simple tokens here. Send Bash command text via stdin.
  const commandLine = '""' + config.cli + '" ' + args.map(arg => '"' + arg + '"').join(' ') + '"';
  const child = relaySpawn('cmd.exe', ['/d', '/s', '/c', commandLine], {
    windowsHide: true,
    windowsVerbatimArguments: true,
    env: { APPDATA: config.appData, ...(lease ? { RELAY_LEASE: lease } : {}) },
    stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.on('error', reject);
  child.on('close', status => resolve({ status, stdout, stderr }));
  if (stdin !== undefined) {
    child.stdin.on('error', reject);
    child.stdin.end(stdin, 'utf8');
  }
});
```

Call `runRelay(relay, ['connect', code])` once. Check the exit status and confirm stdout contains JSON with a nonempty `lease` before storing it in `relay.lease`. Keep the raw response in memory. An empty response may leave the claim outcome uncertain. Verify the launcher with a non-claiming invocation before trying to recover the handoff. If the code has already been consumed and the lease is unavailable, request a new handoff.

Call `runRelay(relay, ['current'], relay.lease)` to verify authorization. For commands, use `runRelay(relay, ['exec', requestId, '--stdin'], relay.lease, bashCommand)`. This keeps pipes, quotes, and other Bash syntax out of the Windows command line. Pass `relay.lease` explicitly when calling `events` and `result` as well.

Append these arguments to the same CLI invocation prefix.

| Arguments | Behavior |
| --- | --- |
| `connect CODE` | Claim the single-use code and return session information and a `lease`. |
| `settings` | Read the configured `nodeTimeoutMs` for the local Node tool. Requires no lease. |
| `current` | Show the authorized session and its connection state. |
| `exec request-1 "pwd"` | Submit a command and return its `executionId`. Use a new request ID for each new command. After an uncertain submission, retry with the same request ID and identical command to retrieve the same execution. |
| `exec request-2 --stdin` | Submit the command text from the CLI process's standard input to avoid host-shell quoting. |
| `upload -- LOCAL_FILE REMOTE_ABSOLUTE_PATH` | Stream a local file via SFTP on the authorized SSH tab. Returns JSON with `status`, `remotePath`, and `bytes` on success. |
| `events EXECUTION_ID AFTER` | Return new JSONL events since the last received `seq` and exit. Start at `0`. |
| `events EXECUTION_ID AFTER --follow` | Stream JSONL events until execution ends. Use the configured Node tool timeout for brief live monitoring. |
| `result EXECUTION_ID` | Query execution status, exit code, and trailing output. |
| `cancel EXECUTION_ID` | Request interruption. Check subsequent events or the result to confirm the outcome. |

Commands must be non-interactive and at most 2800 UTF-8 bytes. The session retains up to about 1 MiB of output per execution. Submitted command text is recorded in the execution history. Keep passwords and tokens out of command text. If the connection drops or cancellation cannot be confirmed, check the recorded outcome before retrying. If access has expired or been revoked and work remains, request a fresh handoff.

For uploads, use a regular file on the desktop host and an absolute destination with an existing parent directory. SFTP uses the tab's original SSH host and login user, regardless of the Bash working directory or any nested login. An existing destination causes the upload to fail. Wait for the upload response before sending the next command. If the response is lost during publication, check the remote destination before retrying.

## Maintain and build the application

Follow the build policy in [AGENTS.md](../../../AGENTS.md). See [README.md](../../../README.md) for the application design.

- Keep Agent access bound to one terminal tab and its current session. Clicking “交给 Agent” authorizes the holder of the one-time code. The desktop should copy the connect command when Bash confirms readiness.
- Keep the two lifetimes distinct. The adjacent config.yaml is read when a code is issued, and the Agent lease starts at successful claim. Changes to the application must preserve per-tab revocation and independent terminal state.
- Use Node.js 24. Run `npm ci` to install dependencies, `npm start` to launch the development app, and `npm test` to run the tests. Building node-pty from source requires the native toolchain. Verifying WSL requires an enabled WSL installation with at least one distribution.
- Run the native script for each affected platform. On Windows use [rebuild-windows-unpacked.ps1](../../../scripts/rebuild-windows-unpacked.ps1). On Linux use [rebuild-linux-unpacked.sh](../../../scripts/rebuild-linux-unpacked.sh).
- Verify the behavior that changed and report the executable path printed by the script. The default paths are `dist/win-unpacked/Agent Relay Term.exe` and `dist/linux-unpacked/agent-relay-term`. The scripts preserve the live output `config.yaml` and stage before publishing. A running build gets a separate sibling build. Keep the entire unpacked directory when distributing it.

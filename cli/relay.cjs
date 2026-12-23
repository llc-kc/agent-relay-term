const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

function dataDirectory() {
  const base = process.platform === 'win32' ? process.env.APPDATA : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return process.env.RELAY_HOME || path.join(base, 'agent-relay-term');
}

function request(payload) {
  const endpoint = JSON.parse(fs.readFileSync(path.join(dataDirectory(), 'endpoint.json'), 'utf8'));
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint.address);
    socket.setEncoding('utf8');
    socket.setTimeout(120_000, () => socket.destroy(new Error('Desktop request timed out')));
    socket.on('connect', () => socket.write(JSON.stringify({ ...payload, clientKey: endpoint.clientKey }) + '\n'));
    let data = '';
    socket.on('data', chunk => { data += chunk; });
    socket.on('error', reject);
    socket.on('end', () => {
      try {
        const response = JSON.parse(data);
        if (!response.ok) throw new Error(response.error);
        resolve(response.value);
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function main() {
  const [operation, first, second, ...rest] = process.argv.slice(2);
  const lease = process.env.RELAY_LEASE;
  if (operation === 'connect' && first) {
    console.log(JSON.stringify(await request({ operation: 'claim', code: first })));
  } else if (operation === 'settings') {
    console.log(JSON.stringify(await request({ operation })));
  } else if (operation === 'current') {
    console.log(JSON.stringify(await request({ operation, lease })));
  } else if (operation === 'exec' && first) {
    const command = second === '--stdin' ? fs.readFileSync(0, 'utf8') : [second, ...rest].filter(value => value !== undefined).join(' ');
    console.log(JSON.stringify(await request({ operation, lease, requestId: first, command })));
  } else if (operation === 'events' && first) {
    let after = Number(second || 0);
    do {
      const result = await request({ operation, lease, executionId: first, after });
      for (const event of result.events) {
        console.log(JSON.stringify(event));
        after = event.seq;
      }
      if (result.done || !rest.includes('--follow')) break;
      await new Promise(resolve => setTimeout(resolve, 200));
    } while (true);
  } else if (['result', 'cancel'].includes(operation) && first) {
    console.log(JSON.stringify(await request({ operation, lease, executionId: first })));
  } else {
    console.error('relay connect CODE | settings | current | exec REQUEST_ID COMMAND | events EXECUTION_ID [AFTER] [--follow] | result EXECUTION_ID | cancel EXECUTION_ID');
    console.error('Set RELAY_LEASE to the lease returned by connect before running session operations.');
    process.exitCode = 2;
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { request, dataDirectory };

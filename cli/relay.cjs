const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { pipeline } = require('node:stream/promises');

function dataDirectory() {
  const base = process.platform === 'win32' ? process.env.APPDATA : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return process.env.RELAY_HOME || path.join(base, 'agent-relay-term');
}

function request(payload, file) {
  const endpoint = JSON.parse(fs.readFileSync(path.join(dataDirectory(), 'endpoint.json'), 'utf8'));
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint.address);
    socket.setEncoding('utf8');
    socket.setTimeout(120_000, () => socket.destroy(new Error('Desktop request timed out')));
    socket.on('connect', () => socket.write(JSON.stringify({ ...payload, clientKey: endpoint.clientKey }) + '\n'));
    let data = '';
    let streaming = false;
    socket.on('data', chunk => {
      data += chunk;
      if (!file || streaming) return;
      const newline = data.indexOf('\n');
      if (newline < 0 || data.slice(0, newline) !== '{"ready":true}') return;
      data = data.slice(newline + 1);
      streaming = true;
      if (payload.bytes === 0) return;
      const source = file.createReadStream({ end: payload.bytes - 1, autoClose: false });
      pipeline(source, socket, { end: false }).then(() => {
        if (source.bytesRead !== payload.bytes && !socket.readableEnded) {
          socket.destroy(new Error('Local file shrank during upload'));
        }
      }, error => socket.destroy(error));
    });
    socket.on('error', reject);
    socket.on('end', () => {
      try {
        const response = JSON.parse(data);
        if (!response.ok) throw new Error(response.error);
        resolve(response.value);
      } catch (error) {
        reject(data ? error : new Error('Desktop connection closed without a result'));
      }
    });
  });
}

async function main() {
  const [operation, ...args] = process.argv.slice(2);
  const [first, second, ...rest] = args;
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
  } else if (operation === 'upload') {
    const paths = first === '--' ? args.slice(1) : args;
    if (paths.length !== 2 || !paths[0] || !paths[1]) {
      throw new Error('Usage: relay upload [--] LOCAL_FILE REMOTE_ABSOLUTE_PATH');
    }
    const [localPath, remotePath] = paths;
    const file = await fs.promises.open(localPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || !Number.isSafeInteger(stat.size)) throw new Error('Upload requires a regular local file');
      console.log(JSON.stringify(await request({ operation, lease, remotePath, bytes: stat.size }, file)));
    } finally {
      await file.close();
    }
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
    console.error('relay connect CODE | settings | current | exec REQUEST_ID COMMAND | upload [--] LOCAL_FILE REMOTE_ABSOLUTE_PATH | events EXECUTION_ID [AFTER] [--follow] | result EXECUTION_ID | cancel EXECUTION_ID');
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

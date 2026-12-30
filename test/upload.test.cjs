const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { Server, utils } = require('ssh2');
const { serveAgent } = require('../src/agent-socket.cjs');
const { Session } = require('../src/session.cjs');
const { SshTerminal } = require('../src/ssh.cjs');

test('upload streams bytes through the authorized SSH connection and cleans up failures', { timeout: 15_000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-upload-'));
  const files = new Map();
  let onWrite = () => {};
  let onRemove = () => {};
  const { STATUS_CODE } = utils.sftp;
  const ssh = new Server({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, client => {
    client.on('error', error => {
      if (error.code !== 'ECONNRESET') throw error;
    });
    client.on('authentication', context => context.accept());
    client.on('ready', () => client.on('session', accept => {
      const sshSession = accept();
      sshSession.on('pty', accept => accept());
      sshSession.on('shell', accept => accept().resume());
      sshSession.on('sftp', accept => {
        const sftp = accept();
        const status = (id, ok) => sftp.status(id, ok ? STATUS_CODE.OK : STATUS_CODE.FAILURE);
        sftp.on('OPEN', (id, filename) => {
          files.set(filename, Buffer.alloc(0));
          sftp.handle(id, Buffer.from(filename));
        });
        sftp.on('WRITE', (id, handle, offset, data) => {
          const name = handle.toString();
          assert.equal(files.get(name).length, offset);
          files.set(name, Buffer.concat([files.get(name), data]));
          onWrite();
          status(id, true);
        });
        sftp.on('CLOSE', id => status(id, true));
        sftp.on('REMOVE', (id, filename) => {
          status(id, files.delete(filename));
          onRemove();
        });
        sftp.on('RENAME', (id, temporary, destination) => {
          if (files.has(destination)) return status(id, false);
          files.set(destination, files.get(temporary));
          status(id, files.delete(temporary));
        });
      });
    }));
  });
  t.after(() => ssh.close());
  ssh.listen(0, '127.0.0.1');
  await once(ssh, 'listening');
  const profile = { id: 'test', name: 'test', user: 'agent', host: '127.0.0.1', port: ssh.address().port };
  const terminal = new SshTerminal(profile, {
    knownHosts: path.join(directory, 'known_hosts'), approve: async () => true, readSecret: () => null
  });
  const session = new Session(profile, directory, () => {});
  session.connect(terminal);
  t.after(() => {
    session.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const ready = once(terminal, 'ready');
  terminal.start();
  await ready;
  const lease = 'test-lease';
  const authorize = () => {
    session.setMode('agent_ready');
    session.grantLease(lease, Date.now() + 60_000);
  };
  authorize();

  const clientKey = 'test-client';
  const relay = net.createServer(socket => serveAgent(socket, (request, transport) => {
    if (request.clientKey !== clientKey || request.lease !== session.lease?.token) throw new Error('Invalid lease');
    return session.upload(request.remotePath, request.bytes, transport);
  }));
  t.after(() => relay.close());
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const address = { host: '127.0.0.1', port: relay.address().port };
  fs.writeFileSync(path.join(directory, 'endpoint.json'), JSON.stringify({ address, clientKey }));
  const local = path.join(directory, 'local patch');
  const bytes = randomBytes(300_000);
  fs.writeFileSync(local, bytes);
  const destination = '/remote path/测试.patch';
  const upload = (filename, remotePath) => promisify(execFile)(process.execPath, [
    path.join(__dirname, '../cli/relay.cjs'), 'upload', '--', filename, remotePath
  ], { env: { ...process.env, RELAY_HOME: directory, RELAY_LEASE: lease } });

  const { stdout } = await upload(local, destination);
  assert.deepEqual(JSON.parse(stdout), { status: 'succeeded', remotePath: destination, bytes: bytes.length });
  assert.deepEqual(files.get(destination), bytes);
  await assert.rejects(upload(local, destination), /Failure/);
  assert.equal(files.size, 1);
  assert.deepEqual(files.get(destination), bytes);
  const empty = path.join(directory, 'empty');
  fs.writeFileSync(empty, '');
  await upload(empty, '/empty');
  assert.equal(files.get('/empty').length, 0);

  onWrite = () => session.release();
  await assert.rejects(upload(local, '/revoked.patch'), /Lease expired or revoked/);
  assert.equal(files.size, 2);
  authorize();
  const socket = net.createConnection(address);
  socket.on('error', () => {});
  await once(socket, 'connect');
  const removed = new Promise(resolve => { onRemove = resolve; });
  onWrite = () => socket.destroy();
  socket.write(JSON.stringify({ operation: 'upload', lease, clientKey, remotePath: '/disconnected', bytes: 1024 }) + '\n');
  await once(socket, 'data');
  socket.write(Buffer.alloc(512));
  await removed;
  assert.equal(files.size, 2);
  const logs = fs.readFileSync(session.logPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(logs.filter(event => event.type === 'upload_succeeded').length, 2);
  assert.ok(logs.some(event => event.type === 'upload_failed' && event.remotePath === '/revoked.patch'));
});

const fs = require('node:fs');
const { safeStorage } = require('electron');

function available() {
  return safeStorage.isEncryptionAvailable() && (
    process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'
  );
}

class Credentials {
  constructor(file) {
    this.file = file;
  }

  entries() {
    return fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {};
  }

  has(id) {
    return Object.hasOwn(this.entries(), id);
  }

  read(id) {
    if (!available()) return null;
    const encrypted = this.entries()[id];
    return encrypted ? JSON.parse(safeStorage.decryptString(Buffer.from(encrypted, 'base64'))) : null;
  }

  save(id, secret) {
    if (!available()) throw new Error('系统密钥库不可用');
    const entries = this.entries();
    entries[id] = safeStorage.encryptString(JSON.stringify({ kind: secret.kind, value: secret.value })).toString('base64');
    this.write(entries);
  }

  clear(id) {
    const entries = this.entries();
    if (!Object.hasOwn(entries, id)) return;
    delete entries[id];
    this.write(entries);
  }

  write(entries) {
    fs.writeFileSync(this.file + '.new', JSON.stringify(entries), { mode: 0o600 });
    fs.renameSync(this.file + '.new', this.file);
  }
}

module.exports = { Credentials, available };

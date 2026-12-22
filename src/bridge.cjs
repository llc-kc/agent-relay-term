const { randomBytes } = require('node:crypto');

function createBridge() {
  const nonce = randomBytes(12).toString('hex');
  const prefix = '~AR' + nonce + ':';
  const shell = [
    '__ar_bridge() {',
    '  local __ar_old __ar_id __ar_data __ar_cmd __ar_rc __ar_interrupted=0',
    '  __ar_old=$(stty -g) || return',
    '  stty -echo || return',
    '  local __ar_int __ar_monitor=0',
    '  [[ $- == *m* ]] && __ar_monitor=1',
    '  set +m',
    '  __ar_int=$(trap -p INT)',
    "  trap '__ar_interrupted=1' INT",
    "  printf '\\n%s\\n' '" + prefix + "R~'",
    '  while IFS=" " read -r __ar_id __ar_data; do',
    '    [[ $__ar_id == leave ]] && break',
    '    [[ $__ar_id =~ ^[0-9a-f]{12}$ ]] || continue',
    '    __ar_interrupted=0',
    '    __ar_cmd=$(printf %s "$__ar_data" | base64 -d) || continue',
    "    printf '\\n%sS:%s~\\n' '" + prefix + "' \"$__ar_id\"",
    '    if (( __ar_interrupted )); then __ar_rc=130; elif builtin eval "$__ar_cmd" </dev/null; then __ar_rc=0; else __ar_rc=$?; fi',
    "    printf '\\n%sD:%s:%s~\\n' '" + prefix + "' \"$__ar_id\" \"$__ar_rc\"",
    '  done',
    '  stty "$__ar_old"',
    '  if [[ -n $__ar_int ]]; then builtin eval "$__ar_int"; else trap - INT; fi',
    "  printf '\\n%s\\n' '" + prefix + "L~'",
    '}; __ar_bridge; unset -f __ar_bridge'
  ].join('\n');
  const bootstrap = 'builtin eval "$(printf %s ' + Buffer.from(shell).toString('base64') + ' | base64 -d)"';
  return { prefix, bootstrap };
}

class FrameParser {
  constructor(prefix, output, frame) {
    this.prefix = prefix;
    this.output = output;
    this.frame = frame;
    this.pending = '';
  }

  write(text) {
    this.pending += text;
    while (this.pending.length) {
      const start = this.pending.indexOf(this.prefix);
      if (start < 0) {
        let keep = Math.min(this.pending.length, this.prefix.length - 1);
        while (keep && !this.prefix.startsWith(this.pending.slice(-keep))) keep--;
        this.output(this.pending.slice(0, this.pending.length - keep));
        this.pending = keep ? this.pending.slice(-keep) : '';
        return;
      }
      if (start) this.output(this.pending.slice(0, start));
      this.pending = this.pending.slice(start);
      const end = this.pending.indexOf('~', this.prefix.length);
      if (end < 0 && this.pending.length <= this.prefix.length + 32) return;
      const payload = end < 0 ? '' : this.pending.slice(this.prefix.length, end);
      const match = /^(R|L|S:([0-9a-f]{12})|D:([0-9a-f]{12}):([0-9]{1,3}))$/.exec(payload);
      if (match) {
        this.pending = this.pending.slice(end + 1);
        this.frame({ kind: payload[0], id: match[2] || match[3], code: match[4] === undefined ? undefined : Number(match[4]) });
      } else {
        this.output(this.pending[0]);
        this.pending = this.pending.slice(1);
      }
    }
  }

  flush() {
    this.output(this.pending);
    this.pending = '';
  }
}

module.exports = { createBridge, FrameParser };

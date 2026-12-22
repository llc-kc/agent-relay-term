const { randomBytes } = require('node:crypto');

const framePrefix = () => '~AR' + randomBytes(12).toString('hex') + ':';

function createAuditBootstrap(prefix) {
  const shell = [
    'if [[ $__ar_audit_prefix != ' + prefix + ' ]]; then',
    '  __ar_audit_prefix=' + prefix,
    '  unset HISTIGNORE HISTCONTROL',
    '  if [[ ${HISTSIZE:-0} == 0 ]]; then HISTSIZE=2; fi',
    '  set -o history',
    '  shopt -s cmdhist lithist',
    '  __ar_audit() {',
    '    local entry',
    '    entry=$(HISTTIMEFORMAT= builtin history 1)',
    "    if [[ $entry =~ ^[[:blank:]]*[0-9]+[[:blank:]][[:blank:]](.*)$ ]]; then",
    "      printf '%sM:' \"$__ar_audit_prefix\"",
    "      printf %s \"${BASH_REMATCH[1]}\" | base64 | tr -d '\\n'",
    "      printf '~'",
    '    fi',
    '  }',
    "  PS0='$( __ar_audit )'${PS0-}",
    "  printf '%sA~' \"$__ar_audit_prefix\"",
    'fi'
  ].join('\n');
  return 'if [ -n "${BASH_VERSION-}" ]; then ' + encodeScript(shell) + '; fi';
}

function encodeScript(shell) {
  return 'builtin eval "$(printf %s ' + Buffer.from(shell).toString('base64') + ' | base64 -d)"';
}

function createBridge(prefix = framePrefix()) {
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
  const bootstrap = encodeScript(shell);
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
      const manual = this.pending.startsWith(this.prefix + 'M:');
      const limit = manual ? 4 * 1024 * 1024 : 32;
      if (end < 0 && this.pending.length <= this.prefix.length + limit) return;
      const payload = end < 0 ? '' : this.pending.slice(this.prefix.length, end);
      const match = /^(A|R|L|S:([0-9a-f]{12})|D:([0-9a-f]{12}):([0-9]{1,3}))$/.exec(payload);
      if (manual && payload.length <= limit && /^M:[A-Za-z0-9+/=]+$/.test(payload)) {
        this.pending = this.pending.slice(end + 1);
        this.frame({ kind: 'M', command: Buffer.from(payload.slice(2), 'base64').toString('utf8') });
      } else if (match) {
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

module.exports = { createAuditBootstrap, createBridge, framePrefix, FrameParser };

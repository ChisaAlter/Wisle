'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { atomicWriteFileSync } = require('../shared/fs-safe');

const MAX_COMMAND_HISTORY = 50;
const MAX_COMMAND_OUTPUT_BYTES = 32 * 1024;
const MAX_RAW_TAIL_BYTES = 32 * 1024;
const MAX_OSC_BUFFER_BYTES = 8 * 1024;

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_OSC_RE = new RegExp(`${ESC}\\][\\s\\S]*?(?:${BEL}|${ESC}\\\\)`, 'g');
const ANSI_CSI_RE = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, 'g');
const ANSI_ESC_RE = new RegExp(`${ESC}[@-Z\\\\-_]`, 'g');
const CONTROL_CHAR_RE = new RegExp(
  `[${String.fromCharCode(0x00)}-${String.fromCharCode(0x08)}${String.fromCharCode(0x0b)}${String.fromCharCode(0x0c)}${String.fromCharCode(0x0e)}-${String.fromCharCode(0x1f)}\\x7f]`,
  'g',
);

/**
 * Strip ANSI escape sequences and non-printable control characters while
 * preserving newlines and tabs.
 * @param {string} text
 * @returns {string}
 */
function stripAnsi(text) {
  if (!text) return '';
  return String(text)
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_ESC_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(CONTROL_CHAR_RE, '');
}

/**
 * Trim a UTF-8 string from the head so its byte length never exceeds `maxBytes`.
 * Aligns to a newline when one is nearby to avoid cutting mid-line.
 * @param {string} text
 * @param {number} maxBytes
 * @returns {string}
 */
function capUtf8Tail(text, maxBytes) {
  if (!text || maxBytes <= 0) return '';
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf8');
  let start = buf.length - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx).
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
    start += 1;
  }
  const sliced = buf.subarray(start).toString('utf8');
  const nl = sliced.indexOf('\n');
  if (nl >= 0 && nl < 256) {
    return sliced.slice(nl + 1);
  }
  return sliced;
}

/**
 * Determine whether OSC 133 shell integration hook injection is enabled.
 * Honors explicit opt-out via input/options, env var, or config flag.
 * @param {{ shellIntegration?: boolean }} [options]
 * @param {Record<string, string | undefined>} [env]
 * @param {boolean} [configEnabled]
 * @returns {boolean}
 */
function isShellIntegrationEnabled(options = {}, env = process.env, configEnabled = true) {
  if (options && options.shellIntegration === false) return false;
  if (configEnabled === false) return false;
  const disabledEnv = String(env?.WISLE_DISABLE_SHELL_INTEGRATION ?? '').trim().toLowerCase();
  if (disabledEnv === '1' || disabledEnv === 'true' || disabledEnv === 'yes') return false;
  return true;
}

/**
 * @param {string} filePath
 * @param {string} content
 */
function writeFileIfChanged(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  try {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8') === content) {
      return;
    }
  } catch {
    // Fall through to write.
  }
  atomicWriteFileSync(filePath, content, { encoding: 'utf8' });
}

const ZSH_ENV_SCRIPT = `# Wisle OSC 133 shell integration (.zshenv)
if [[ -n "\${WISLE_ORIG_ZDOTDIR:-}" ]]; then
  ZDOTDIR="$WISLE_ORIG_ZDOTDIR"
else
  unset ZDOTDIR
fi
if [[ -f "\${ZDOTDIR:-$HOME}/.zshenv" ]]; then
  builtin source "\${ZDOTDIR:-$HOME}/.zshenv"
fi
if [[ -n "\${WISLE_ZDOTDIR:-}" ]]; then
  ZDOTDIR="$WISLE_ZDOTDIR"
fi
`;

const ZSH_PROFILE_SCRIPT = `# Wisle OSC 133 shell integration (.zprofile)
__wisle_user_zdotdir="\${WISLE_ORIG_ZDOTDIR:-$HOME}"
if [[ -f "$__wisle_user_zdotdir/.zprofile" ]]; then
  ZDOTDIR="$__wisle_user_zdotdir"
  builtin source "$__wisle_user_zdotdir/.zprofile"
  ZDOTDIR="$WISLE_ZDOTDIR"
fi
unset __wisle_user_zdotdir
`;

const ZSH_LOGIN_SCRIPT = `# Wisle OSC 133 shell integration (.zlogin)
__wisle_user_zdotdir="\${WISLE_ORIG_ZDOTDIR:-$HOME}"
if [[ -f "$__wisle_user_zdotdir/.zlogin" ]]; then
  ZDOTDIR="$__wisle_user_zdotdir"
  builtin source "$__wisle_user_zdotdir/.zlogin"
  ZDOTDIR="$WISLE_ZDOTDIR"
fi
unset __wisle_user_zdotdir
`;

const ZSH_RC_SCRIPT = `# Wisle OSC 133 shell integration (.zshrc)
__wisle_user_zdotdir="\${WISLE_ORIG_ZDOTDIR:-$HOME}"
if [[ -n "\${WISLE_ORIG_ZDOTDIR:-}" ]]; then
  ZDOTDIR="$WISLE_ORIG_ZDOTDIR"
else
  unset ZDOTDIR
fi
if [[ -f "$__wisle_user_zdotdir/.zshrc" ]]; then
  builtin source "$__wisle_user_zdotdir/.zshrc"
fi
unset __wisle_user_zdotdir WISLE_ZDOTDIR

if [[ -z "\${__WISLE_OSC133_LOADED:-}" ]]; then
  __WISLE_OSC133_LOADED=1
  __wisle_in_cmd=0

  __wisle_escape_osc() {
    local s="$1"
    s="\${s//\\\\/\\\\\\\\}"
    s="\${s//;/\\\\x3b}"
    s="\${s//$'\\n'/\\\\x0a}"
    s="\${s//$'\\r'/}"
    builtin printf '%s' "$s"
  }

  __wisle_precmd() {
    local exit_code="$?"
    if [[ "$__wisle_in_cmd" -eq 1 ]]; then
      builtin printf '\\033]133;D;%s\\007' "$exit_code"
      __wisle_in_cmd=0
    fi
    builtin printf '\\033]133;P;Cwd=%s\\007' "$(__wisle_escape_osc "$PWD")"
    builtin printf '\\033]133;A\\007'
  }

  __wisle_preexec() {
    __wisle_in_cmd=1
    builtin printf '\\033]133;E;%s\\007' "$(__wisle_escape_osc "$1")"
    builtin printf '\\033]133;C\\007'
  }

  autoload -Uz add-zsh-hook 2>/dev/null || true
  if typeset -f add-zsh-hook >/dev/null 2>&1; then
    add-zsh-hook precmd __wisle_precmd
    add-zsh-hook preexec __wisle_preexec
  else
    precmd_functions+=(__wisle_precmd)
    preexec_functions+=(__wisle_preexec)
  fi
fi
`;

const BASH_INIT_SCRIPT = `# Wisle OSC 133 shell integration (bash)
if [[ -f /etc/profile ]]; then
  source /etc/profile
fi
if [[ -f "$HOME/.bashrc" ]]; then
  source "$HOME/.bashrc"
elif [[ -f "$HOME/.bash_profile" ]]; then
  source "$HOME/.bash_profile"
fi

if [[ -z "\${__WISLE_OSC133_LOADED:-}" ]]; then
  __WISLE_OSC133_LOADED=1
  __wisle_in_cmd=0
  __wisle_in_prompt=0

  __wisle_escape_osc() {
    local s="$1"
    s="\${s//\\\\/\\\\\\\\}"
    s="\${s//;/\\\\x3b}"
    s="\${s//$'\\n'/\\\\x0a}"
    s="\${s//$'\\r'/}"
    printf '%s' "$s"
  }

  __wisle_preexec() {
    if [[ "$__wisle_in_prompt" -eq 1 ]]; then
      return
    fi
    if [[ "$__wisle_in_cmd" -eq 0 ]]; then
      __wisle_in_cmd=1
      printf '\\033]133;E;%s\\007' "$(__wisle_escape_osc "$BASH_COMMAND")"
      printf '\\033]133;C\\007'
    fi
  }

  __wisle_precmd() {
    local exit_code="$?"
    __wisle_in_prompt=1
    if [[ "$__wisle_in_cmd" -eq 1 ]]; then
      printf '\\033]133;D;%s\\007' "$exit_code"
      __wisle_in_cmd=0
    fi
    printf '\\033]133;P;Cwd=%s\\007' "$(__wisle_escape_osc "$PWD")"
    printf '\\033]133;A\\007'
    __wisle_in_prompt=0
  }

  if [[ -n "\${PROMPT_COMMAND:-}" ]]; then
    PROMPT_COMMAND="__wisle_precmd;\${PROMPT_COMMAND}"
  else
    PROMPT_COMMAND="__wisle_precmd"
  fi
  trap '__wisle_preexec' DEBUG
fi
`;

const PWSH_INIT_SCRIPT = `# Wisle OSC 133 shell integration (PowerShell)
if (-not $global:__WisleOsc133Loaded) {
  $global:__WisleOsc133Loaded = $true
  $global:__WisleInCmd = $false
  $global:__WisleOriginalPrompt = $function:prompt

  function global:__WisleEscapeOsc([string]$text) {
    if ($null -eq $text) { return '' }
    return $text.Replace('\\', '\\\\').Replace(';', '\\x3b').Replace("\`r", '').Replace("\`n", '\\x0a')
  }

  function global:prompt {
    $lastSuccess = $?
    $exitCode = if ($lastSuccess) { 0 } elseif ($null -ne $global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0) { [int]$global:LASTEXITCODE } else { 1 }
    $esc = [char]27
    $bel = [char]7
    $out = ''
    if ($global:__WisleInCmd) {
      $out += "$esc]133;D;$exitCode$bel"
      $global:__WisleInCmd = $false
    }
    $cwd = __WisleEscapeOsc $executionContext.SessionState.Path.CurrentLocation.ProviderPath
    $out += "$esc]133;P;Cwd=$cwd$bel"
    $out += "$esc]133;A$bel"
    if ($null -ne $global:__WisleOriginalPrompt) {
      $out += (& $global:__WisleOriginalPrompt)
    } else {
      $out += "PS $($executionContext.SessionState.Path.CurrentLocation)> "
    }
    $out += "$esc]133;B$bel"
    return $out
  }

  if (Get-Module -Name PSReadLine -ErrorAction SilentlyContinue) {
    try {
      Set-PSReadLineKeyHandler -Chord Enter -ScriptBlock {
        $line = $null
        $cursor = $null
        [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$line, [ref]$cursor)
        $esc = [char]27
        $bel = [char]7
        $global:__WisleInCmd = $true
        $encoded = __WisleEscapeOsc $line
        [Console]::Write("$esc]133;E;$encoded$bel$esc]133;C$bel")
        [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
      }
    } catch {
      # Preserve default PSReadLine behavior if binding fails.
    }
  }
}
`;

/**
 * @param {string} command
 * @param {string} platform
 */
function shellBasename(command, platform) {
  const normalized = platform === 'win32'
    ? String(command).replaceAll('/', '\\')
    : String(command).replaceAll('\\', '/');
  const parts = normalized.split(platform === 'win32' ? /\\+/ : /\/+/).filter(Boolean);
  return (parts.at(-1) ?? normalized).toLowerCase();
}

/**
 * @param {{ shell: string, args?: string[] }} candidate
 * @param {string[]} baseArgs
 * @param {Record<string, string>} nextEnv
 * @param {string} rootDir
 */
function applyZshIntegration(candidate, baseArgs, nextEnv, rootDir) {
  const zshDir = path.join(rootDir, 'zsh');
  writeFileIfChanged(path.join(zshDir, '.zshenv'), ZSH_ENV_SCRIPT);
  writeFileIfChanged(path.join(zshDir, '.zprofile'), ZSH_PROFILE_SCRIPT);
  writeFileIfChanged(path.join(zshDir, '.zshrc'), ZSH_RC_SCRIPT);
  writeFileIfChanged(path.join(zshDir, '.zlogin'), ZSH_LOGIN_SCRIPT);
  if (nextEnv.ZDOTDIR !== undefined) {
    nextEnv.WISLE_ORIG_ZDOTDIR = nextEnv.ZDOTDIR;
  }
  nextEnv.WISLE_ZDOTDIR = zshDir;
  nextEnv.ZDOTDIR = zshDir;
  nextEnv.WISLE_SHELL_INTEGRATION = '1';
  return { shell: candidate.shell, args: baseArgs, env: nextEnv, injected: true, shellKind: 'zsh' };
}

/**
 * @param {{ shell: string, args?: string[] }} candidate
 * @param {string[]} baseArgs
 * @param {Record<string, string>} nextEnv
 * @param {string} rootDir
 */
function applyBashIntegration(candidate, baseArgs, nextEnv, rootDir) {
  const bashScript = path.join(rootDir, 'bash', 'wisle-bash-init.sh');
  writeFileIfChanged(bashScript, BASH_INIT_SCRIPT);
  nextEnv.WISLE_SHELL_INTEGRATION = '1';
  return {
    shell: candidate.shell,
    args: ['--init-file', bashScript, ...baseArgs],
    env: nextEnv,
    injected: true,
    shellKind: 'bash',
  };
}

/**
 * @param {{ shell: string, args?: string[] }} candidate
 * @param {string[]} baseArgs
 * @param {Record<string, string>} nextEnv
 * @param {string} rootDir
 * @param {string} shellName
 */
function applyPwshIntegration(candidate, baseArgs, nextEnv, rootDir, shellName) {
  const pwshScript = path.join(rootDir, 'pwsh', 'wisle-pwsh-init.ps1');
  writeFileIfChanged(pwshScript, PWSH_INIT_SCRIPT);
  const escaped = pwshScript.replace(/'/g, "''");
  nextEnv.WISLE_SHELL_INTEGRATION = '1';
  return {
    shell: candidate.shell,
    args: [...baseArgs, '-NoExit', '-Command', `& { . '${escaped}' }`],
    env: nextEnv,
    injected: true,
    shellKind: shellName,
  };
}

/**
 * Prepare shell args and env with opt-outable OSC 133 shell integration hooks
 * for zsh, bash, pwsh.exe, and powershell.exe. Preserves user dotfiles and
 * prompt themes.
 * @param {{ shell: string, args?: string[] }} candidate
 * @param {{ env?: Record<string, string> }} spawnOptions
 * @param {{ platform?: string, enabled?: boolean, integrationDir?: string }} [opts]
 * @returns {{ shell: string, args: string[], env: Record<string, string>, injected: boolean, shellKind: string }}
 */
function applyShellIntegration(candidate, spawnOptions = {}, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const baseArgs = Array.isArray(candidate?.args) ? [...candidate.args] : [];
  const nextEnv = { ...(spawnOptions?.env ?? {}) };
  const shellName = shellBasename(candidate?.shell ?? '', platform);
  const fallback = { shell: candidate.shell, args: baseArgs, env: nextEnv, injected: false, shellKind: shellName };

  if (opts.enabled === false) return fallback;

  const rootDir = opts.integrationDir || path.join(os.tmpdir(), 'wisle-shell-integration');
  try {
    if (platform !== 'win32' && shellName === 'zsh') {
      return applyZshIntegration(candidate, baseArgs, nextEnv, rootDir);
    }
    if (platform !== 'win32' && shellName === 'bash') {
      return applyBashIntegration(candidate, baseArgs, nextEnv, rootDir);
    }
    if (shellName === 'pwsh.exe' || shellName === 'powershell.exe' || shellName === 'pwsh') {
      return applyPwshIntegration(candidate, baseArgs, nextEnv, rootDir, shellName);
    }
  } catch {
    // Never prevent PTY spawn if hook files cannot be materialized.
  }
  return fallback;
}

/** @param {unknown} raw */
function unescapeOscField(raw) {
  return String(raw ?? '')
    .replace(/\\x([0-9a-fA-F]{2})/g, (_m, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\\\/g, '\\');
}

/** @param {unknown} raw */
function parseOsc7Cwd(raw) {
  const value = String(raw ?? '').trim();
  if (!value.startsWith('file://')) return '';
  try {
    const parsed = new URL(value);
    let pathname = decodeURIComponent(parsed.pathname || '');
    if (/^\/[A-Za-z]:/.test(pathname)) {
      pathname = pathname.slice(1);
    }
    return pathname;
  } catch {
    return '';
  }
}

/**
 * Streaming parser for OSC 133 (FinalTerm / VS Code / Ghostty shell integration)
 * and OSC 7 (cwd) sequences across arbitrary chunk boundaries.
 *
 * @param {{
 *   onPromptStart?: () => void,
 *   onCommandLine?: (command: string) => void,
 *   onCommandStart?: (info: { command: string }) => void,
 *   onCommandOutput?: (text: string) => void,
 *   onCommandEnd?: (info: { exitCode: number }) => void,
 *   onCwdChange?: (cwd: string) => void,
 * }} callbacks
 */
function createOsc133Parser(callbacks = {}) {
  let state = 'text'; // 'text' | 'esc' | 'osc' | 'osc_esc'
  let oscBuf = '';
  let capturingCommandInput = false;
  let capturedInput = '';
  let explicitCommand = '';
  let inCommandOutput = false;

  /** @param {string} text */
  function emitOutput(text) {
    if (!text) return;
    if (capturingCommandInput) {
      capturedInput += text;
      if (capturedInput.length > MAX_OSC_BUFFER_BYTES) {
        capturedInput = capturedInput.slice(-MAX_OSC_BUFFER_BYTES);
      }
      return;
    }
    if (inCommandOutput && typeof callbacks.onCommandOutput === 'function') {
      callbacks.onCommandOutput(text);
    }
  }

  /** @param {string} param */
  function handleOsc133Property(param) {
    for (const pair of param.split(';')) {
      if (!pair.startsWith('Cwd=')) continue;
      const cwd = unescapeOscField(pair.slice(4)).trim();
      if (cwd) callbacks.onCwdChange?.(cwd);
    }
  }

  /**
   * @param {string} marker
   * @param {string} param
   */
  function handleOsc133Marker(marker, param) {
    if (marker === 'A') {
      capturingCommandInput = false;
      capturedInput = '';
      explicitCommand = '';
      inCommandOutput = false;
      callbacks.onPromptStart?.();
    } else if (marker === 'B') {
      capturingCommandInput = true;
      capturedInput = '';
    } else if (marker === 'E') {
      const cmd = unescapeOscField(param).trim();
      explicitCommand = cmd;
      callbacks.onCommandLine?.(cmd);
    } else if (marker === 'C') {
      capturingCommandInput = false;
      const command = explicitCommand || stripAnsi(capturedInput).trim();
      capturedInput = '';
      explicitCommand = '';
      inCommandOutput = true;
      callbacks.onCommandStart?.({ command });
    } else if (marker === 'D') {
      capturingCommandInput = false;
      inCommandOutput = false;
      const exitToken = param.split(';')[0]?.trim() ?? '';
      const parsedExit = exitToken === '' ? 0 : Number.parseInt(exitToken, 10);
      callbacks.onCommandEnd?.({ exitCode: Number.isFinite(parsedExit) ? parsedExit : 0 });
    } else if (marker === 'P') {
      handleOsc133Property(param);
    }
  }

  /** @param {string} body */
  function handleOsc(body) {
    const semi = body.indexOf(';');
    if (semi < 0) return;
    const code = body.slice(0, semi);
    const rest = body.slice(semi + 1);
    if (code === '7') {
      const cwd = parseOsc7Cwd(rest);
      if (cwd) callbacks.onCwdChange?.(cwd);
      return;
    }
    if (code !== '133' && code !== '633') return;
    const nextSemi = rest.indexOf(';');
    const marker = (nextSemi >= 0 ? rest.slice(0, nextSemi) : rest).trim();
    const param = nextSemi >= 0 ? rest.slice(nextSemi + 1) : '';
    handleOsc133Marker(marker, param);
  }

  return {
    /** @param {unknown} chunk */
    feed(chunk) {
      const text = String(chunk ?? '');
      if (text.length === 0) return;
      let textStart = 0;

      /** @param {number} endIndex */
      const flushText = (endIndex) => {
        if (endIndex > textStart) {
          emitOutput(text.slice(textStart, endIndex));
        }
      };

      for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];

        if (state === 'text') {
          if (ch === '\u001b') {
            flushText(i);
            state = 'esc';
            textStart = i + 1;
          }
          continue;
        }

        if (state === 'esc') {
          if (ch === ']') {
            state = 'osc';
            oscBuf = '';
            textStart = i + 1;
          } else {
            // Not an OSC sequence: emit the ESC and current char as normal output.
            emitOutput(`\u001b${ch}`);
            state = 'text';
            textStart = i + 1;
          }
          continue;
        }

        if (state === 'osc') {
          if (ch === '\u0007') {
            handleOsc(oscBuf);
            oscBuf = '';
            state = 'text';
            textStart = i + 1;
          } else if (ch === '\u001b') {
            state = 'osc_esc';
          } else if (oscBuf.length < MAX_OSC_BUFFER_BYTES) {
            oscBuf += ch;
          }
          continue;
        }

        if (state === 'osc_esc') {
          if (ch === '\\') {
            handleOsc(oscBuf);
            oscBuf = '';
            state = 'text';
            textStart = i + 1;
          } else {
            // Unexpected char after ESC inside OSC; abort OSC and treat as new ESC.
            oscBuf = '';
            if (ch === ']') {
              state = 'osc';
            } else {
              state = 'text';
            }
            textStart = i + 1;
          }
        }
      }

      if (state === 'text') {
        flushText(text.length);
      }
    },
  };
}

module.exports = {
  MAX_COMMAND_HISTORY,
  MAX_COMMAND_OUTPUT_BYTES,
  MAX_RAW_TAIL_BYTES,
  stripAnsi,
  capUtf8Tail,
  isShellIntegrationEnabled,
  applyShellIntegration,
  createOsc133Parser,
};

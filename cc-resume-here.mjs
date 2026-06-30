#!/usr/bin/env node
// cc-resume-here — fork any Claude Code session into the current/target directory.
//
// Claude Code stores session transcripts per-directory under
// ~/.claude/projects/<escaped-cwd>/<session-id>.jsonl, and `claude --resume <id>`
// only looks in the current directory's folder. This tool reads a session from
// anywhere, rewrites its internal cwd/sessionId/gitBranch to a new directory,
// writes it under that directory's projects folder with a fresh session id, and
// launches `claude --resume <newId>` there — achieving "old context + new cwd".

import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import * as readline from 'node:readline';
import { randomUUID } from 'node:crypto';

const PROJECTS_ROOT = join(homedir(), '.claude', 'projects');

// Escape a directory path to the folder name Claude Code uses.
// Verified against real ~/.claude/projects entries: every non-alphanumeric
// char (including '/' and ' ') becomes '-', existing '-' stays.
function escapeDir(dir) {
  return dir.replace(/[^a-zA-Z0-9]/g, '-');
}

function parseArgs(argv) {
  const args = { targetDir: null, dryRun: false, help: false, claudeArgs: [] };
  const positional = [];
  let passthrough = false;
  for (const a of argv) {
    // Everything after a literal `--` is passed straight to claude (handles
    // value-taking flags like `--model sonnet` unambiguously).
    if (passthrough) {
      args.claudeArgs.push(a);
      continue;
    }
    if (a === '--') passthrough = true;
    else if (a === '-h' || a === '--help') args.help = true;
    else if (a === '-n' || a === '--dry-run') args.dryRun = true;
    else if (a.startsWith('-')) {
      // Unknown flag → forward to claude (e.g. --dangerously-skip-permissions).
      args.claudeArgs.push(a);
    } else {
      positional.push(a);
    }
  }
  args.targetDir = positional[0] || process.cwd();
  return args;
}

function printHelp() {
  console.log(`cc-resume-here — fork any Claude Code session into the current/target directory

Usage:
  cc-resume-here [targetDir] [options] [-- claudeArgs...]

Options:
  -n, --dry-run   Write the forked jsonl but don't launch claude; print the command
  -h, --help      Show this help

Passing args to claude:
  Any unrecognized flag is forwarded to the launched 'claude --resume' command,
  e.g.  cc-resume-here --dangerously-skip-permissions
  For flags that take a value, put them after '--' to avoid ambiguity with
  targetDir, e.g.  cc-resume-here . -- --model sonnet

Default targetDir is the current working directory. The selected session is
forked (new session id, cwd rewritten to targetDir) into the projects folder
that corresponds to targetDir, then 'claude --resume <newId>' is launched there.`);
}

function truncate(s, n) {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

// Display width of a string in terminal cells: CJK / fullwidth chars take 2.
function dispWidth(s) {
  let w = 0;
  for (const ch of String(s)) {
    const cp = ch.codePointAt(0);
    const wide =
      (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
      (cp >= 0x2e80 && cp <= 0x303e) || // CJK radicals, Kangxi
      (cp >= 0x3041 && cp <= 0x33ff) || // Hiragana..CJK symbols
      (cp >= 0x3400 && cp <= 0x4dbf) || // CJK ext A
      (cp >= 0x4e00 && cp <= 0x9fff) || // CJK unified
      (cp >= 0xa000 && cp <= 0xa4cf) || // Yi
      (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul syllables
      (cp >= 0xf900 && cp <= 0xfaff) || // CJK compat
      (cp >= 0xfe30 && cp <= 0xfe4f) || // CJK compat forms
      (cp >= 0xff00 && cp <= 0xff60) || // Fullwidth forms
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) || // emoji
      (cp >= 0x20000 && cp <= 0x3fffd); // CJK ext B+
    w += wide ? 2 : 1;
  }
  return w;
}

// Truncate to a max display width (adds … if cut), then pad to that width.
function padDisp(s, width) {
  s = String(s ?? '');
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = dispWidth(ch);
    if (w + cw > width - 1 && dispWidth(s) > width) {
      out += '…';
      w += 1;
      break;
    }
    if (w + cw > width) break;
    out += ch;
    w += cw;
  }
  if (w < width) out += ' '.repeat(width - w);
  return out;
}

function formatTime(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function hasBin(cmd) {
  const r = spawnSync('which', [cmd], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim().length > 0;
}

function gitBranchOf(dir) {
  const r = spawnSync('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], {
    encoding: 'utf8',
  });
  if (r.status !== 0) return null;
  const b = r.stdout.trim();
  return b || null;
}

// One streaming pass over a jsonl: count lines, capture first cwd, last title,
// and the first user prompt text (used as title fallback).
async function scanSession(filePath) {
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;

  let lineCount = 0;
  let firstCwd = null;
  let lastTitle = null;
  let firstUserPrompt = null;

  const src = readFileSync(filePath, 'utf8');
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === lines.length - 1 && line === '') break;
    if (!line.trim()) continue;
    lineCount++;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (!d || typeof d !== 'object') continue;
    if (d.cwd && !firstCwd) firstCwd = d.cwd;
    const t = d.aiTitle || d.slug || d.lastPrompt;
    if (t) lastTitle = t;
    if (!firstUserPrompt && d.type === 'user' && d.message) {
      const c = d.message.content;
      if (typeof c === 'string') firstUserPrompt = c;
      else if (Array.isArray(c)) {
        const txt = c.find((b) => b && b.type === 'text' && b.text);
        if (txt) firstUserPrompt = txt.text;
      }
    }
  }

  const id = basename(filePath).replace(/\.jsonl$/, '');
  return {
    id,
    file: filePath,
    origCwd: firstCwd || '(unknown)',
    mtimeMs: st.mtimeMs,
    lineCount,
    title: truncate(lastTitle || firstUserPrompt || '(no title)', 70),
  };
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

async function scanAllSessions() {
  if (!existsSync(PROJECTS_ROOT)) return [];
  const folders = readdirSync(PROJECTS_ROOT, { withFileTypes: true });
  const files = [];
  for (const ent of folders) {
    if (!ent.isDirectory()) continue;
    const dir = join(PROJECTS_ROOT, ent.name);
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (name.endsWith('.jsonl')) files.push(join(dir, name));
    }
  }
  const results = (await mapLimit(files, 16, scanSession)).filter(Boolean);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

async function pickWithFzf(sessions) {
  // We pre-align the visible columns into ONE display field (field 1) using
  // display-width-aware padding, so CJK/emoji titles stay aligned. id and file
  // ride along in hidden fields 2 and 3. fzf shows only field 1; preview uses {3}.
  const TAB = '\t';
  // Stretch the columns to fill the full terminal width so the list spans the
  // same width as the preview below it (no empty right half). Time and lines
  // are fixed-width; title and cwd split the remaining space.
  const termW = process.stdout.columns || 100;
  const timeW = 16; // "YYYY-MM-DD HH:MM"
  const linesW = 11; // "%5d lines"
  const gaps = 2 + 2 + 2; // three "  " separators
  const margin = 3; // fzf pointer/scrollbar gutter
  const avail = Math.max(40, termW - timeW - linesW - gaps - margin);
  const W_CWD = Math.max(18, Math.floor(avail * 0.42));
  const W_TITLE = Math.max(18, avail - W_CWD);
  const lines = sessions.map((s) => {
    const disp =
      `${formatTime(s.mtimeMs)}  ` +
      `${padDisp(s.title, W_TITLE)}  ` +
      `${padDisp(s.origCwd, W_CWD)}  ` +
      `${String(s.lineCount).padStart(5)} lines`;
    return [disp, s.id, s.file].join(TAB);
  });
  // Write the python preview script to a temp file once. This sidesteps all the
  // quoting hell of embedding python inside a double-quoted `python3 -c "..."`
  // inside an fzf --preview string. fzf substitutes {6} with the file path
  // (auto-single-quote-escaped), which we pass as $1 to the script.
  const py = [
    'import sys, json, shutil',
    'path = sys.argv[1]',
    'cols = shutil.get_terminal_size((80, 24)).columns',
    '',
    'RESET = "\\033[0m"',
    'DIM = "\\033[2m"',
    'BOLD = "\\033[1m"',
    'CYAN = "\\033[36m"',     // user
    'GREEN = "\\033[32m"',    // assistant
    'YELLOW = "\\033[33m"',   // tool
    '',
    'def rule():',
    '    return DIM + ("─" * max(10, cols - 1)) + RESET',
    '',
    'def wrap(text, indent):',
    '    width = max(20, cols - indent - 1)',
    '    pad = " " * indent',
    '    out = []',
    '    for para in text.split(chr(10)):',
    '        if para == "":',
    '            out.append("")',
    '            continue',
    '        line = ""',
    '        ln = 0',
    '        for word in para.split(" "):',
    '            wl = len(word)',
    '            if ln and ln + 1 + wl > width:',
    '                out.append(pad + line)',
    '                line = word; ln = wl',
    '            else:',
    '                if line:',
    '                    line += " " + word; ln += 1 + wl',
    '                else:',
    '                    line = word; ln = wl',
    '        out.append(pad + line)',
    '    return chr(10).join(out)',
    '',
    'try:',
    '    with open(path, encoding="utf-8", errors="replace") as f:',
    '        rows = [ln for ln in f.read().splitlines() if ln.strip()]',
    'except Exception as e:',
    '    print("Error reading file: " + str(e)); sys.exit(0)',
    '',
    'msgs = []',
    'for line in rows:',
    '    try:',
    '        d = json.loads(line)',
    '    except Exception:',
    '        continue',
    '    t = d.get("type", "")',
    '    if t not in ("user", "assistant"):',
    '        continue',
    '    m = d.get("message", {})',
    '    c = m.get("content", "") if isinstance(m, dict) else ""',
    '    texts = []',
    '    tools = []',
    '    if isinstance(c, list):',
    '        for b in c:',
    '            if not isinstance(b, dict):',
    '                continue',
    '            bt = b.get("type")',
    '            if bt == "text" and b.get("text"):',
    '                texts.append(b["text"])',
    '            elif bt == "tool_use":',
    '                tools.append(b.get("name", "tool"))',
    '            elif bt == "tool_result":',
    '                tools.append("result")',
    '    elif isinstance(c, str):',
    '        texts.append(c)',
    '    body = chr(10).join(x for x in texts if x).strip()',
    '    if not body and not tools:',
    '        continue',
    '    msgs.append((t, body, tools))',
    '',
    'show = msgs[-40:] if len(msgs) > 40 else msgs',
    'if len(msgs) > len(show):',
    '    print(DIM + "... (" + str(len(msgs) - len(show)) + " earlier messages)" + RESET)',
    '    print()',
    'for t, body, tools in show:',
    '    if t == "user":',
    '        print(CYAN + BOLD + "› User" + RESET)',
    '    else:',
    '        print(GREEN + BOLD + "● Assistant" + RESET)',
    '    if body:',
    '        print(wrap(body, 2))',
    '    for name in tools:',
    '        print(YELLOW + "  ⚒ " + name + RESET)',
    '    print(rule())',
  ].join('\n');
  const tmpPy = join(homedir(), '.cc-resume-here-preview.py');
  writeFileSync(tmpPy, py, 'utf8');
  // {3} is the file path; fzf escapes it with single quotes. Pass as $1.
  const preview = `python3 '${tmpPy}' {3}`;
  const r = spawn(
    'fzf',
    [
      `--delimiter=${TAB}`,
      '--with-nth=1',
      '--header=Select a Claude Code session to fork into the current directory (Enter to confirm)',
      '--preview',
      preview,
      // border-top: only a divider line, no side borders, so the preview's
      // content spans the full width and aligns with the list above it.
      '--preview-window=down:65%:wrap:border-top',
      '--no-border',
      '--layout=reverse',
      '--prompt=session> ',
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] }
  );
  r.stdin.write(lines.join('\n'));
  r.stdin.end();
  return new Promise((resolve) => {
    let out = '';
    r.stdout.on('data', (d) => (out += d.toString()));
    r.on('close', (code) => {
      if (code !== 0 || !out.trim()) return resolve(null);
      const sel = out.split('\n').filter(Boolean)[0];
      const fields = sel.split(TAB);
      const id = fields[1];
      resolve(sessions.find((s) => s.id === id) || null);
    });
  });
}

async function pickWithNumbers(sessions) {
  const show = sessions.slice(0, 200);
  console.log('\nAvailable Claude Code sessions (most recent first):\n');
  show.forEach((s, i) => {
    console.log(
      `  ${String(i + 1).padStart(3)}. ${formatTime(s.mtimeMs)}  ${s.title}  [${s.lineCount} lines]`
    );
    console.log(`        cwd: ${s.origCwd}`);
  });
  if (sessions.length > show.length) {
    console.log(`  ... (${sessions.length - show.length} more not shown)`);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question('\nEnter number to fork (blank to cancel): ', (ans) => {
      rl.close();
      const n = parseInt(ans.trim(), 10);
      if (Number.isNaN(n) || n < 1 || n > show.length) return resolve(null);
      resolve(show[n - 1]);
    });
  });
}

// Rewrite a session jsonl into the target directory's projects folder with a
// new session id and rewritten cwd/gitBranch. Non-JSON lines pass through.
// Synchronous full-read + full-write: session files are small (KB–low MB), and
// this avoids the data-loss bugs that streaming write can hit on long lines.
function forkSession(srcFile, targetDir, newId, newBranch) {
  const targetFolder = join(PROJECTS_ROOT, escapeDir(targetDir));
  mkdirSync(targetFolder, { recursive: true });
  const destFile = join(targetFolder, `${newId}.jsonl`);

  const src = readFileSync(srcFile, 'utf8');
  const lines = src.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Preserve trailing newline: the last split element after the final \n is
    // empty; keep it so the output ends with \n when the source does.
    if (i === lines.length - 1 && line === '') {
      out.push('');
      break;
    }
    if (!line.trim()) {
      out.push('');
      continue;
    }
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      out.push(line);
      continue;
    }
    if (d && typeof d === 'object') {
      if ('cwd' in d) d.cwd = targetDir;
      if ('sessionId' in d) d.sessionId = newId;
      if (newBranch) {
        d.gitBranch = newBranch;
      } else if ('gitBranch' in d) {
        delete d.gitBranch;
      }
      out.push(JSON.stringify(d));
    } else {
      out.push(line);
    }
  }
  writeFileSync(destFile, out.join('\n'), 'utf8');
  return destFile;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const targetDir = resolve(args.targetDir);
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    console.error(`Error: target directory does not exist: ${targetDir}`);
    process.exit(1);
  }

  console.error(`Target directory: ${targetDir}`);
  console.error(`Scanning ${PROJECTS_ROOT} for sessions ...`);
  const sessions = await scanAllSessions();
  if (sessions.length === 0) {
    console.error('No sessions found under ~/.claude/projects/');
    process.exit(1);
  }
  console.error(`Found ${sessions.length} session(s).`);

  const picked = hasBin('fzf') ? await pickWithFzf(sessions) : await pickWithNumbers(sessions);
  if (!picked) {
    console.error('Cancelled.');
    return;
  }

  const newId = randomUUID();
  const newBranch = gitBranchOf(targetDir);

  console.error('');
  console.error('Forking session:');
  console.error(`  source : ${picked.file}`);
  console.error(`  orig   : cwd=${picked.origCwd} (${picked.lineCount} lines)`);
  console.error(`  target : ${targetDir}`);
  console.error(`  git    : ${newBranch || '(not a git repo)'}`);
  console.error(`  new id : ${newId}`);

  const destFile = forkSession(picked.file, targetDir, newId, newBranch);
  console.error(`  written: ${destFile}`);

  const resumeArgs = ['--resume', newId, ...args.claudeArgs];
  const cmdStr = `claude ${resumeArgs.join(' ')}`;

  if (args.dryRun) {
    console.error('\n[dry-run] Would run:');
    console.error(`  cd "${targetDir}" && ${cmdStr}`);
    return;
  }

  if (!hasBin('claude')) {
    console.error("\n'claude' not found in PATH. Resume manually:");
    console.error(`  cd "${targetDir}" && ${cmdStr}`);
    process.exit(2);
  }

  console.error(`\nLaunching: ${cmdStr}\n`);
  const r = spawnSync('claude', resumeArgs, {
    cwd: targetDir,
    stdio: 'inherit',
  });
  process.exitCode = r.status ?? 0;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

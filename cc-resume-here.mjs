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
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import * as readline from 'node:readline';
import { randomUUID } from 'node:crypto';

const PROJECTS_ROOT = join(homedir(), '.claude', 'projects');
const CODEX_SESSIONS_ROOT = join(homedir(), '.codex', 'sessions');

// Escape a directory path to the folder name Claude Code uses.
// Verified against real ~/.claude/projects entries: every non-alphanumeric
// char (including '/' and ' ') becomes '-', existing '-' stays.
function escapeDir(dir) {
  return dir.replace(/[^a-zA-Z0-9]/g, '-');
}

function parseArgs(argv) {
  const args = { targetDir: null, dryRun: false, help: false, list: false, claudeArgs: [] };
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
    else if (a === '--list') args.list = true;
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

// --- Codex (OpenAI Codex CLI) session support ---
// Codex stores sessions under ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl.
// Each line is {timestamp, type, payload}. Conversation text lives in
// event_msg records with payload.type = "user_message" | "agent_message"
// (payload.message is the text). session_meta (first line) carries cwd/id.

function scanCodexSession(filePath) {
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;

  const src = readFileSync(filePath, 'utf8');
  const lines = src.split('\n');
  let cwd = null;
  let id = null;
  let firstUserPrompt = null;
  let msgCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === lines.length - 1 && line === '') break;
    if (!line.trim()) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (!d || typeof d !== 'object') continue;
    const t = d.type;
    const p = d.payload;
    if (t === 'session_meta' && p && typeof p === 'object') {
      cwd = cwd || p.cwd;
      id = id || p.id || p.session_id;
    } else if (t === 'event_msg' && p && typeof p === 'object') {
      if (p.type === 'user_message' && typeof p.message === 'string') {
        msgCount++;
        if (!firstUserPrompt) firstUserPrompt = p.message;
      } else if (p.type === 'agent_message' && typeof p.message === 'string') {
        msgCount++;
      }
    }
  }

  return {
    id: id || basename(filePath).replace(/\.jsonl$/, ''),
    file: filePath,
    origCwd: cwd || '(unknown)',
    mtimeMs: st.mtimeMs,
    lineCount: msgCount,
    title: truncate(firstUserPrompt || '(no prompt)', 70),
    source: 'codex',
  };
}

async function scanAllCodexSessions() {
  if (!existsSync(CODEX_SESSIONS_ROOT)) return [];
  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith('.jsonl')) files.push(full);
    }
  };
  walk(CODEX_SESSIONS_ROOT);
  const results = (await mapLimit(files, 16, scanCodexSession)).filter(Boolean);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

// Convert a Codex session jsonl into a Claude Code session jsonl in the target
// directory's projects folder, with a fresh session id. Only conversation text
// (user_message / agent_message) is carried over; tool calls, reasoning, and
// turn_context are dropped — the goal is a readable, resumable conversation,
// not a byte-faithful migration. uuid/parentUuid chain the messages so CC can
// walk the tree.
function convertCodexToCC(srcFile, targetDir, newId, newBranch) {
  const targetFolder = join(PROJECTS_ROOT, escapeDir(targetDir));
  mkdirSync(targetFolder, { recursive: true });
  const destFile = join(targetFolder, `${newId}.jsonl`);

  const src = readFileSync(srcFile, 'utf8');
  const lines = src.split('\n');
  const out = [];
  let parentUuid = null;
  let wroteAny = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === lines.length - 1 && line === '') break;
    if (!line.trim()) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (!d || typeof d !== 'object') continue;
    if (d.type !== 'event_msg') continue;
    const p = d.payload;
    if (!p || typeof p !== 'object') continue;
    let role = null;
    let text = null;
    if (p.type === 'user_message' && typeof p.message === 'string') {
      role = 'user';
      text = p.message;
    } else if (p.type === 'agent_message' && typeof p.message === 'string') {
      role = 'assistant';
      text = p.message;
    } else {
      continue;
    }
    const uuid = randomUUID();
    const rec = {
      parentUuid,
      isSidechain: false,
      type: role,
      message: { role, content: [{ type: 'text', text }] },
      uuid,
      timestamp: d.timestamp || new Date().toISOString(),
      cwd: targetDir,
      sessionId: newId,
      version: '2.0.0',
      gitBranch: newBranch || undefined,
    };
    if (!newBranch) delete rec.gitBranch;
    out.push(JSON.stringify(rec));
    parentUuid = uuid;
    wroteAny = true;
  }

  if (!wroteAny) return null;
  writeFileSync(destFile, out.join('\n') + '\n', 'utf8');
  return destFile;
}

// Format one session as a single fzf list line: "disp\tid\tfile". The visible
// field (disp) is column-aligned with CJK-aware padding so titles line up.
function formatSessionLine(s, termW) {
  const TAB = '\t';
  const timeW = 16; // "YYYY-MM-DD HH:MM"
  const linesW = 11; // "%5d lines"
  const gaps = 2 + 2 + 2; // three "  " separators
  const margin = 5; // list border + pointer/scrollbar gutter
  const avail = Math.max(40, termW - timeW - linesW - gaps - margin);
  const W_CWD = Math.max(18, Math.floor(avail * 0.42));
  const W_TITLE = Math.max(18, avail - W_CWD);
  const disp =
    `${formatTime(s.mtimeMs)}  ` +
    `${padDisp(s.title, W_TITLE)}  ` +
    `${padDisp(s.origCwd, W_CWD)}  ` +
    `${String(s.lineCount).padStart(5)} lines`;
  return [disp, s.id, s.file].join(TAB);
}

// `--list` subcommand: read the source from the state file and print the
// matching session list to stdout (consumed by fzf's reload action). Lets the
// Tab key switch sources and refresh the list without leaving fzf.
async function runList() {
  const sf = process.env.CC_RH_SOURCE_FILE;
  let source = 'claude';
  if (sf) {
    try {
      source = readFileSync(sf, 'utf8').trim() || 'claude';
    } catch {}
  }
  const termW = parseInt(process.env.CC_RH_TERMW || '', 10) || process.stdout.columns || 100;
  const sessions = source === 'codex' ? await scanAllCodexSessions() : await scanAllSessions();
  const lines = sessions.map((s) => formatSessionLine(s, termW));
  process.stdout.write(lines.join('\n') + (lines.length ? '\n' : ''));
}

async function pickWithFzf() {
  // We pre-align the visible columns into ONE display field (field 1) using
  // display-width-aware padding, so CJK/emoji titles stay aligned. id and file
  // ride along in hidden fields 2 and 3. fzf shows only field 1; preview uses {3}.
  const TAB = '\t';
  const termW = process.stdout.columns || 100;

  // Source picker state. A tiny state file holds the current source
  // ("claude" | "codex"); Tab toggles it and reloads the list via the --list
  // subcommand (which reads the same file). Default is Claude Code.
  const sourceFile = join(tmpdir(), `cc-rh-source-${process.pid}`);
  writeFileSync(sourceFile, 'claude', 'utf8');
  const initialSessions = await scanAllSessions();
  const initialLines = initialSessions.map((s) => formatSessionLine(s, termW));
  // Write the python preview script to a temp file once. This sidesteps all the
  // quoting hell of embedding python inside a double-quoted `python3 -c "..."`
  // inside an fzf --preview string. fzf substitutes {6} with the file path
  // (auto-single-quote-escaped), which we pass as $1 to the script.
  const py = [
    'import sys, json, os, shutil, unicodedata',
    'path = sys.argv[1]',
    'cols = int(os.environ.get("FZF_PREVIEW_COLUMNS") or shutil.get_terminal_size((80, 24)).columns)',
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
    'def cw(c):',
    "    return 2 if unicodedata.east_asian_width(c) in ('W', 'F') else 1",
    'def wrap(text, indent):',
    '    width = max(20, cols - indent - 2)',
    '    pad = " " * indent',
    '    out = []',
    '    for para in text.split(chr(10)):',
    '        if para == "":',
    '            out.append("")',
    '            continue',
    '        line = ""',
    '        ln = 0',
    '        for ch in para:',
    '            w = cw(ch)',
    '            if ln + w > width:',
    '                out.append(pad + line)',
    '                line = ch; ln = w',
    '            else:',
    '                line += ch; ln += w',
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
    '    # Claude Code records: type in ("user","assistant") with message.content.',
    '    if t in ("user", "assistant"):',
    '        m = d.get("message", {})',
    '        c = m.get("content", "") if isinstance(m, dict) else ""',
    '        texts = []',
    '        tools = []',
    '        if isinstance(c, list):',
    '            for b in c:',
    '                if not isinstance(b, dict):',
    '                    continue',
    '                bt = b.get("type")',
    '                if bt == "text" and b.get("text"):',
    '                    texts.append(b["text"])',
    '                elif bt == "tool_use":',
    '                    tools.append(b.get("name", "tool"))',
    '                elif bt == "tool_result":',
    '                    tools.append("result")',
    '        elif isinstance(c, str):',
    '            texts.append(c)',
    '        body = chr(10).join(x for x in texts if x).strip()',
    '        if not body and not tools:',
    '            continue',
    '        msgs.append((t, body, tools))',
    '        continue',
    '    # Codex records: type == "event_msg", payload.type in',
    '    # ("user_message","agent_message"), payload.message is the text.',
    '    if t == "event_msg":',
    '        p = d.get("payload", {})',
    '        if not isinstance(p, dict):',
    '            continue',
    '        pt = p.get("type", "")',
    '        msg = p.get("message", "")',
    '        if pt == "user_message" and isinstance(msg, str) and msg.strip():',
    '            msgs.append(("user", msg.strip(), []))',
    '        elif pt == "agent_message" and isinstance(msg, str) and msg.strip():',
    '            msgs.append(("assistant", msg.strip(), []))',
    '',
    'show = msgs[-40:] if len(msgs) > 40 else msgs',
    'out = []',
    'if len(msgs) > len(show):',
    '    out.append(DIM + "... (" + str(len(msgs) - len(show)) + " earlier messages)" + RESET)',
    '    out.append("")',
    'for idx, (t, body, tools) in enumerate(show):',
    '    if idx > 0:',
    '        out.append(rule())',
    '    if t == "user":',
    '        out.append(CYAN + BOLD + "› User" + RESET)',
    '    else:',
    '        out.append(GREEN + BOLD + "● Assistant" + RESET)',
    '    if body:',
    '        out.extend(wrap(body, 2).split(chr(10)))',
    '    for name in tools:',
    '        out.append(YELLOW + "  ⚒ " + name + RESET)',
    '# No trailing rule: the last output line is real conversation text, so',
    '# scrolling to the bottom lands the final message at the window edge.',
    'sys.stdout.write(chr(10).join(out) + chr(10))',
    '# Scroll bookkeeping: fzf clamps preview scroll at "last line reaches the',
    '# top", which overscrolls into empty space. We clamp it ourselves instead,',
    '# so write maxScroll (= total lines - window height) and reset the position',
    '# counter. The down/up key binds read these to stop exactly at the bottom.',
    'if len(sys.argv) > 3:',
    '    try:',
    '        h = int(os.environ.get("FZF_PREVIEW_LINES") or 0)',
    '        maxs = max(0, len(out) - h)',
    '        open(sys.argv[2], "w").write(str(maxs))',
    '        open(sys.argv[3], "w").write("0")',
    '    except Exception:',
    '        pass',
  ].join('\n');
  const tmpPy = join(homedir(), '.cc-resume-here-preview.py');
  writeFileSync(tmpPy, py, 'utf8');

  // Two-mode interaction, since fzf has no native "preview focus". Three
  // per-run state files coordinate it:
  //   modeFile — exists ⇒ "preview mode" (arrows scroll the preview);
  //              absent ⇒ "list mode" (arrows move the selection).
  //   maxFile  — maxScroll for the current preview, written by the preview
  //              script (= total lines − window height).
  //   posFile  — the scroll offset we've tracked ourselves.
  // Why we track scroll: fzf clamps preview-down at "last line reaches the
  // TOP" of the window, not the bottom — so it always overscrolls into empty
  // space (verified on fzf 0.73.1; independent of the `wrap` option). fzf
  // exports no live scroll offset to key binds, so the down/up binds keep the
  // count in posFile and stop emitting preview-down once it reaches maxFile.
  const modeFile = join(tmpdir(), `cc-rh-mode-${process.pid}`);
  const posFile = join(tmpdir(), `cc-rh-pos-${process.pid}`);
  const maxFile = join(tmpdir(), `cc-rh-max-${process.pid}`);
  const mf = `"${modeFile}"`;
  const pf = `"${posFile}"`;
  const xf = `"${maxFile}"`;
  // {3} is the source jsonl path; $2/$3 are the max/pos state-file paths.
  const preview = `python3 '${tmpPy}' {3} ${xf} ${pf}`;
  // Both modes keep the preview bordered at the SAME size (rounded ⇄ bold), so
  // the window height never changes — maxScroll stays valid and the layout
  // doesn't reflow when focus moves. Bold border = preview focused. `follow`
  // pins each freshly rendered preview to the bottom (the newest message), so
  // browsing the list always shows the latest conversation, not the oldest.
  const PV_ON = 'change-preview-window(down,65%,border-bold,follow)';
  const PV_OFF = 'change-preview-window(down,65%,border-rounded,follow)';
  const LABEL_ON = 'change-preview-label( Preview · ↑/↓ scroll · Esc: back )';
  const LABEL_OFF = 'change-preview-label()';
  // transform: uses ':' form (not '(...)') so parentheses/braces inside the
  // emitted action string don't confuse fzf's bracket matching.
  const down = `[ -f ${mf} ] && { p=$(cat ${pf} 2>/dev/null||echo 0); m=$(cat ${xf} 2>/dev/null||echo 0); if [ "$p" -lt "$m" ]; then echo $((p+1)) > ${pf}; echo preview-down; else echo ignore; fi; } || echo down`;
  const up = `[ -f ${mf} ] && { p=$(cat ${pf} 2>/dev/null||echo 0); if [ "$p" -gt 0 ]; then echo $((p-1)) > ${pf}; echo preview-up; else echo ignore; fi; } || echo up`;
  // Tab toggles the source: flip the state file, then swap the header/prompt
  // and reload the list from the --list subcommand (which reads that file).
  // The header doubles as a button bar: the active source is rendered in
  // reverse-video + bold, the inactive one in dim — no ▶ marker. ANSI escapes
  // pass through fzf's change-header arg fine (they contain no ()+ chars).
  const sf = `"${sourceFile}"`;
  const scriptPath = process.argv[1];
  const ESC = '\x1b';
  const R = `${ESC}[7m${ESC}[1m`;   // reverse + bold
  const D = `${ESC}[2m`;            // dim
  const X = `${ESC}[0m`;            // reset
  const SEP = '  ';
  const BTN_CLAUDE = (on) => (on ? R : D) + ' Claude Code ' + X;
  const BTN_CODEX = (on) => (on ? R : D) + ' Codex ' + X;
  const HINT = `${D}Tab: switch source · Space: preview mode · ↑/↓: move / scroll · Esc: back / exit · Enter: fork${X}`;
  const HDR_CLAUDE = `${BTN_CLAUDE(true)}${SEP}${BTN_CODEX(false)}  ${HINT}`;
  const HDR_CODEX = `${BTN_CLAUDE(false)}${SEP}${BTN_CODEX(true)}  ${HINT}`;
  const tab = `cur=$(cat ${sf} 2>/dev/null||echo claude); if [ "$cur" = "claude" ]; then echo codex > ${sf}; echo "change-header(${HDR_CODEX})+change-prompt(codex> )+reload(node \\"${scriptPath}\\" --list)"; else echo claude > ${sf}; echo "change-header(${HDR_CLAUDE})+change-prompt(claude> )+reload(node \\"${scriptPath}\\" --list)"; fi`;
  const binds = [
    `--bind=start:execute-silent(rm -f ${mf}; echo 0 > ${pf})`,
    `--bind=tab:transform:${tab}`,
    `--bind=space:execute-silent(touch ${mf}; cp ${xf} ${pf} 2>/dev/null)+${PV_ON}+${LABEL_ON}+preview-bottom`,
    `--bind=esc:transform:[ -f ${mf} ] && { rm -f ${mf}; echo '${PV_OFF}+${LABEL_OFF}'; } || echo abort`,
    `--bind=up:transform:${up}`,
    `--bind=down:transform:${down}`,
    `--bind=pgup:transform:[ -f ${mf} ] && { echo 0 > ${pf}; echo preview-top; } || echo ignore`,
    `--bind=pgdn:transform:[ -f ${mf} ] && { cp ${xf} ${pf} 2>/dev/null; echo preview-bottom; } || echo ignore`,
  ];
  const r = spawn(
    'fzf',
    [
      `--delimiter=${TAB}`,
      '--with-nth=1',
      `--header=${HDR_CLAUDE}`,
      '--preview',
      preview,
      // Preview stays bordered in both modes (rounded when idle, bold when
      // focused) so its height — and thus maxScroll — never changes. `follow`
      // pins it to the bottom on render so the newest message shows by default.
      '--preview-window=down:65%:border-rounded:follow',
      '--list-border=rounded',
      '--list-label= Sessions ',
      '--no-border',
      '--layout=reverse',
      '--prompt=claude> ',
      ...binds,
    ],
    {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: {
        ...process.env,
        CC_RH_SOURCE_FILE: sourceFile,
        CC_RH_SCRIPT: scriptPath,
        CC_RH_TERMW: String(termW),
      },
    }
  );
  r.stdin.write(initialLines.join('\n'));
  r.stdin.end();
  return new Promise((resolve) => {
    let out = '';
    r.stdout.on('data', (d) => (out += d.toString()));
    r.on('close', (code) => {
      let source = 'claude';
      try {
        source = readFileSync(sourceFile, 'utf8').trim() || 'claude';
      } catch {}
      try {
        rmSync(modeFile, { force: true });
        rmSync(posFile, { force: true });
        rmSync(maxFile, { force: true });
        rmSync(sourceFile, { force: true });
      } catch {}
      if (code !== 0 || !out.trim()) return resolve(null);
      const sel = out.split('\n').filter(Boolean)[0];
      const fields = sel.split(TAB);
      const file = fields[2];
      // Re-scan the picked file to rebuild a session object (the in-memory list
      // may have been replaced by a source switch via reload).
      const sess = source === 'codex' ? scanCodexSession(file) : scanSession(file);
      resolve(sess ? { ...sess, source } : null);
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
  if (args.list) {
    await runList();
    return;
  }

  const targetDir = resolve(args.targetDir);
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    console.error(`Error: target directory does not exist: ${targetDir}`);
    process.exit(1);
  }

  console.error(`Target directory: ${targetDir}`);

  // fzf path: pickWithFzf manages the source toggle itself (Tab to switch
  // between Claude Code and Codex inside the same UI). Numbered-list fallback
  // is Claude Code only.
  const picked = hasBin('fzf') ? await pickWithFzf() : await pickWithNumbers(await scanAllSessions());
  if (!picked) {
    console.error('Cancelled.');
    return;
  }

  const isCodex = picked.source === 'codex';
  let resumeId;
  if (isCodex) {
    // Codex sessions always need conversion into the CC projects folder.
    const newId = randomUUID();
    const newBranch = gitBranchOf(targetDir);
    console.error('');
    console.error('Converting Codex session → Claude Code:');
    console.error(`  source : ${picked.file}`);
    console.error(`  orig   : cwd=${picked.origCwd} (${picked.lineCount} msgs)`);
    console.error(`  target : ${targetDir}`);
    console.error(`  git    : ${newBranch || '(not a git repo)'}`);
    console.error(`  new id : ${newId}`);
    const destFile = convertCodexToCC(picked.file, targetDir, newId, newBranch);
    if (!destFile) {
      console.error('No conversation messages found in this Codex session — nothing to convert.');
      process.exit(1);
    }
    console.error(`  written: ${destFile}`);
    resumeId = newId;
  } else {
    // If the session already belongs to the target directory, its jsonl is
    // already in that directory's projects folder — `claude --resume` will find
    // it there. Skip the fork entirely and resume the original id in place.
    const sameDir = picked.origCwd && resolve(picked.origCwd) === targetDir;
    if (sameDir) {
      resumeId = picked.id;
      console.error('');
      console.error('Session already lives in the target directory — resuming in place (no fork):');
      console.error(`  source : ${picked.file}`);
      console.error(`  target : ${targetDir}`);
      console.error(`  id     : ${resumeId} (${picked.lineCount} lines)`);
    } else {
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
      resumeId = newId;
    }
  }

  const resumeArgs = ['--resume', resumeId, ...args.claudeArgs];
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

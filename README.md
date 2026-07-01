# cc-resume-here

**English** | [简体中文](README.zh-CN.md)

Resume any [Claude Code](https://claude.com/claude-code) or [Codex](https://github.com/openai/codex) session in the current (or any) directory — "old conversation context, new working directory".

---

## Why

Claude Code stores each session transcript **per working directory**:

```
~/.claude/projects/<escaped-cwd>/<session-id>.jsonl
```

`claude --resume <id>` only looks inside the folder for the **current** directory. A session created in directory `A` can't be resumed from directory `B` — the picker won't show it.

The usual workaround is three fiddly steps: figure out the escaped folder name, copy the `.jsonl`, `cd` into the target, then `claude --resume <id>`. `cc-resume-here` collapses all of that into one interactive command — and also lets you pull a **Codex** session into Claude Code.

## What it does

1. Opens straight on the session list. A button bar at the top shows both sources — press **Tab** to switch between **Claude Code** and **Codex** (the active one is highlighted); the list reloads in place.
2. Scans the active source: `~/.claude/projects/*/` for Claude Code, `~/.codex/sessions/**/*.jsonl` for Codex.
3. Pick a session interactively (`fzf` with a chat-style preview, or a numbered list fallback).
4. **Fork / convert** the selected session into the target directory's Claude Code projects folder:
   - **Claude Code source**: fresh session id, internal `cwd`/`gitBranch` rewritten, jsonl copied over.
   - **Codex source**: the Codex transcript (`user_message` / `agent_message` records) is converted into Claude Code `user` / `assistant` records with a fresh session id, so it resumes inside Claude Code. Tool calls and reasoning are dropped — only the readable conversation is carried over.
5. Launches `claude --resume <newId>` right there.

If a Claude Code session already belongs to the target directory, nothing is forked — it resumes the original id in place.

The **original session file is never touched** — this is a copy/fork (or format conversion), not a move.

## Requirements

- **Node.js** ≥ 16 (zero runtime dependencies — only built-in modules).
- **Claude Code** on your `PATH` (the `claude` command).
- *Optional:* [`fzf`](https://github.com/junegunn/fzf) for the fuzzy picker with live preview.
- *Optional:* `python3` for the conversation-style preview inside `fzf`.

Without `fzf`, a numbered text list is used (Claude Code source only).

## Install

```bash
git clone https://github.com/TZONELXY/cc-resume-here.git
cd cc-resume-here
chmod +x cc-resume-here.mjs

# ~/.local/bin is on most PATHs and needs no sudo
mkdir -p ~/.local/bin
ln -sf "$PWD/cc-resume-here.mjs" ~/.local/bin/cc-resume-here
```

Verify:

```bash
which cc-resume-here
cc-resume-here --help
```

The symlink points at the source file, so edits take effect immediately — no reinstall. If you move/rename the cloned directory, just re-run the `ln -sf` line.

## Usage

```
cc-resume-here [targetDir] [options] [-- claudeArgs...]
```

| Option | Description |
| --- | --- |
| `targetDir` | Directory to fork/resume into. Defaults to the current directory. |
| `-n`, `--dry-run` | Write the forked/converted `.jsonl` and print the command, but don't launch `claude`. |
| `-h`, `--help` | Show help. |

### Examples

Resume a session into the current directory:

```bash
cd ~/projects/my-app
cc-resume-here
```

Fork into a specific directory:

```bash
cc-resume-here ~/projects/other-repo
```

Preview the conversion without launching:

```bash
cc-resume-here --dry-run
```

### Passing arguments to `claude`

Any unrecognized flag is forwarded to the launched `claude --resume`:

```bash
cc-resume-here --dangerously-skip-permissions
# → claude --resume <newId> --dangerously-skip-permissions
```

For value-taking flags, put them after `--` so they aren't mistaken for `targetDir`:

```bash
cc-resume-here . -- --model sonnet
# → claude --resume <newId> --model sonnet
```

## The picker (fzf)

A full-width session list — time, title, original directory, line count — sorted most-recent-first, with a conversation-style preview pane below it.

- **Tab** — switch source (Claude Code ⇄ Codex); the active source is highlighted in the top bar.
- **↑ / ↓** — move the selection (list mode) or scroll the preview (preview mode).
- **Space** — enter preview mode (jumps to the newest message).
- **Esc** — leave preview mode (or exit, if already in list mode).
- **Enter** — fork/convert and resume.
- **PgUp / PgDn** — page the preview to top / bottom.

The preview defaults to the **newest** message in each session and stops at the bottom (no overscroll into blank space).

## How forking works

For a **Claude Code** source, each JSON line is rewritten:

- `cwd` → the target directory
- `sessionId` → a fresh UUID
- `gitBranch` → the target directory's current branch (or removed if not a git repo)

The message chain (`uuid` / `parentUuid`) is preserved. Output:

```
~/.claude/projects/<escaped-targetDir>/<newId>.jsonl
```

Directory-name escaping matches Claude Code exactly: every non-alphanumeric character becomes `-`.

For a **Codex** source, only `event_msg` records with `payload.type` `user_message` or `agent_message` are carried over — each becomes a Claude Code `user` / `assistant` record on a fresh uuid chain. Reasoning, tool calls, and turn-context metadata are dropped.

## Limitations

- Codex → Claude Code conversion keeps the **readable conversation only**. Tool calls, reasoning, and other Codex-specific records are not migrated.
- The numbered-list fallback (no `fzf`) is Claude Code only.
- The tool does not manage, archive, search, or delete sessions — it only forks/converts-and-resumes.

## Uninstall

```bash
rm ~/.local/bin/cc-resume-here
```

Optionally delete the cloned repo and the cached preview script at `~/.cc-resume-here-preview.py`.

## License

MIT

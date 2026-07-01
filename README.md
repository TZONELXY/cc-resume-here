# cc-resume-here

**English** | [简体中文](README.zh-CN.md)

Fork any [Claude Code](https://claude.com/claude-code) session into the current (or any) directory and resume it there — "old conversation context, new working directory".

---

## Why

Claude Code stores each session transcript **per working directory**:

```
~/.claude/projects/<escaped-cwd>/<session-id>.jsonl
```

`claude --resume <id>` only looks inside the folder that corresponds to the **current** directory. So a session created in directory `A` cannot be resumed from directory `B` — the picker simply won't show it.

The usual workaround is three fiddly, error-prone steps:

1. Figure out the escaped folder name and copy the `.jsonl`.
2. `cd` into the target directory.
3. `claude --resume <id>`.

`cc-resume-here` collapses all three into a single interactive command.

## What it does

1. Opens the session list directly (default source: **Claude Code**). The source picker is a button bar at the top of the list — press **Tab** to switch between **Claude Code** and **Codex**; the list reloads in place.
2. Scans sessions from the active source (`~/.claude/projects/*/` for Claude Code, `~/.codex/sessions/**/*.jsonl` for Codex).
3. Lets you pick one interactively (via `fzf`, with a chat-style preview; falls back to a numbered list — Claude Code only).
4. **Forks / converts** the selected session into the target directory's Claude Code projects folder:
   - **Claude Code source**: generates a fresh session id, rewrites the internal `cwd` (and `gitBranch`), writes the jsonl there.
   - **Codex source**: converts the Codex transcript (`user_message` / `agent_message` records) into Claude Code `user` / `assistant` records with a fresh session id, so it can be resumed inside Claude Code. Tool calls and reasoning are dropped — only the readable conversation is carried over.
5. Launches `claude --resume <newId>` right there.

If a Claude Code session already belongs to the target directory, there's nothing to fork — it resumes the original session in place (`claude --resume <originalId>`), no copy made.

The **original session file is never touched** — this is a copy/fork (or format conversion), not a move. Your source session stays fully usable.

## Requirements

- **Node.js** ≥ 16 (uses only built-in modules, zero runtime dependencies).
- **Claude Code** installed and on your `PATH` (the `claude` command).
- *Optional:* [`fzf`](https://github.com/junegunn/fzf) for the fuzzy picker with live preview. Without it, a numbered text list is used.
- *Optional:* `python3` to render the conversation-style preview inside `fzf`.

## Install

Clone the repo, make the script executable, and symlink it onto your `PATH`:

```bash
git clone https://github.com/TZONELXY/cc-resume-here.git
cd cc-resume-here
chmod +x cc-resume-here.mjs

# ~/.local/bin is on most macOS/Linux PATHs and needs no sudo
mkdir -p ~/.local/bin
ln -sf "$PWD/cc-resume-here.mjs" ~/.local/bin/cc-resume-here
```

Verify:

```bash
which cc-resume-here
cc-resume-here --help
```

> The symlink points at the source file, so any edit to `cc-resume-here.mjs` takes effect immediately — no reinstall needed. Don't move/rename the cloned directory, or the symlink breaks (just re-run the `ln -sf` line if it does).

## Usage

```
cc-resume-here [targetDir] [options] [-- claudeArgs...]
```

| Option | Description |
| --- | --- |
| `targetDir` | Directory to fork the session into. Defaults to the current directory. |
| `-n`, `--dry-run` | Write the forked `.jsonl` and print the command, but don't launch `claude`. |
| `-h`, `--help` | Show help. |

### Examples

Fork a session into the **current** directory and resume:

```bash
cd ~/projects/my-app
cc-resume-here
```

Fork into a specific directory:

```bash
cc-resume-here ~/projects/other-repo
```

Preview without launching:

```bash
cc-resume-here --dry-run
```

### Passing arguments to `claude`

Any flag `cc-resume-here` doesn't recognize is **forwarded** to the launched `claude --resume` command. For example, to auto-approve permissions:

```bash
cc-resume-here --dangerously-skip-permissions
# launches: claude --resume <newId> --dangerously-skip-permissions
```

For flags that take a **value**, put them after `--` so they're not mistaken for `targetDir`:

```bash
cc-resume-here . -- --model sonnet
# launches: claude --resume <newId> --model sonnet
```

## The picker

- **With `fzf`:** a full-width list of sessions (time, title, original directory, line count), sorted most-recent-first, with a conversation-style preview pane that mimics the Claude Code UI (colored `User` / `Assistant` headers, wrapped text, tool-call markers).
- **Without `fzf`:** a numbered list (up to the 200 most recent sessions); type a number to select.

## How forking works

For the selected `.jsonl`, the tool reads it fully, then rewrites each JSON line:

- `cwd` → the target directory
- `sessionId` → a freshly generated UUID
- `gitBranch` → the target directory's current branch (or the field is removed if it isn't a git repo)

The message chain (`uuid` / `parentUuid`) is preserved unchanged, so the conversation history stays intact. The result is written to:

```
~/.claude/projects/<escaped-targetDir>/<newId>.jsonl
```

The directory-name escaping matches Claude Code exactly: every non-alphanumeric character becomes `-`.

## Limitations

- **Claude Code only.** The tool hardcodes the `~/.claude/projects` layout, the `.jsonl` schema, and the `claude --resume` command. It does not work with other agents (e.g. Codex stores sessions differently).
- It does not manage, archive, search, or delete sessions — it only forks-and-resumes.

## Uninstall

```bash
rm ~/.local/bin/cc-resume-here
```

(Optionally delete the cloned repo and the cached preview script at `~/.cc-resume-here-preview.py`.)

## License

MIT

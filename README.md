# cc-resume-here

**English** | [简体中文](README.zh-CN.md)

Resume any [Claude Code](https://claude.com/claude-code) or [Codex](https://github.com/openai/codex) session in the current (or any) directory — "old conversation context, new working directory". Codex sessions are converted into Claude Code format on the way in.

---

## What it does

A single interactive command that does one of two things depending on the source you pick:

- **Claude Code source** — fork a session from anywhere into the current directory and resume it there. Claude Code locks each session to the directory it was created in; this tool rewrites the internal `cwd` and writes the transcript into the target directory's projects folder with a fresh session id, so `claude --resume` finds it.
- **Codex source** — **copy a Codex session into Claude Code**. The Codex transcript (`user_message` / `agent_message` records) is converted into Claude Code `user` / `assistant` records with a fresh session id, written into the target directory's projects folder, and resumed with `claude --resume`. You keep the readable conversation; tool calls and reasoning are not migrated.

In both cases the **original session file is never touched** — it's a copy/fork, not a move.

## The picker

The tool opens straight on the session list. A button bar at the top shows both sources; the active one is highlighted in reverse video.

| Key | Action |
| --- | --- |
| **Tab** | Switch source (Claude Code ⇄ Codex); list reloads in place. |
| **↑ / ↓** | Move the selection (list mode) or scroll the preview (preview mode). |
| **Space** | Enter preview mode (jumps to the newest message). |
| **Esc** | Leave preview mode — or exit, if already in list mode. |
| **Enter** | Fork / convert and resume. |
| **PgUp / PgDn** | Jump the preview to the top / bottom. |

The preview pane renders a chat-style view (colored `User` / `Assistant` headers, wrapped text, tool-call markers) for **both** sources. It defaults to the **newest** message in each session and stops at the bottom — no overscroll into blank space.

## Requirements

- **Node.js** ≥ 16 (zero runtime dependencies — only built-in modules).
- **Claude Code** on your `PATH` (the `claude` command).
- *Optional:* [`fzf`](https://github.com/junegunn/fzf) for the fuzzy picker with live preview.
- *Optional:* `python3` for the conversation-style preview inside `fzf`.

Without `fzf`, a numbered text list is used (Claude Code source only — Codex requires `fzf`).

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
| `targetDir` | Directory to fork/convert into. Defaults to the current directory. |
| `-n`, `--dry-run` | Write the forked/converted `.jsonl` and print the command, but don't launch `claude`. |
| `-h`, `--help` | Show help. |

### Examples

Resume a Claude Code session in the current directory:

```bash
cd ~/projects/my-app
cc-resume-here
```

Fork into a specific directory:

```bash
cc-resume-here ~/projects/other-repo
```

**Copy a Codex session into Claude Code** (run from where you want to resume it, press Tab in the picker to switch to Codex, select a session, Enter):

```bash
cd ~/projects/my-app
cc-resume-here
# → Tab → Codex → pick a session → Enter
# → claude --resume <newId>   (the Codex conversation is now a Claude Code session)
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

## How it works

### Claude Code source → fork

For each JSON line in the source transcript:

- `cwd` → the target directory
- `sessionId` → a fresh UUID
- `gitBranch` → the target directory's current branch (or the field is removed if it isn't a git repo)

The message chain (`uuid` / `parentUuid`) is preserved unchanged. Output:

```
~/.claude/projects/<escaped-targetDir>/<newId>.jsonl
```

Directory-name escaping matches Claude Code exactly: every non-alphanumeric character becomes `-`.

**Shortcut:** if the selected session already belongs to the target directory, nothing is forked — it resumes the original id in place.

### Codex source → convert into Claude Code

Codex stores sessions under `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`. Each line is `{timestamp, type, payload}`. The tool walks those lines and, for every `event_msg` record whose `payload.type` is `user_message` or `agent_message`, emits a Claude Code record:

- `type` = `user` or `assistant` (mapped from `user_message` / `agent_message`)
- `message.content` = `[{type:"text", text: payload.message}]`
- a fresh `uuid` and `parentUuid` chaining the messages
- `cwd` = target directory, `sessionId` = fresh UUID, `gitBranch` = target's branch

Reasoning, tool calls, turn-context, and other Codex-specific records are dropped — the goal is a readable, resumable conversation, not a byte-faithful migration. The result is written to the same place a Claude Code fork would go, so `claude --resume <newId>` picks it up like any native session.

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

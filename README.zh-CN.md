# cc-resume-here

[English](README.md) | **简体中文**

在当前（或任意指定）目录恢复任意 [Claude Code](https://claude.com/claude-code) 或 [Codex](https://github.com/openai/codex) 会话——「旧对话上下文 + 新工作目录」。

---

## 为什么需要

Claude Code 按**工作目录**隔离存放每个会话：

```
~/.claude/projects/<转义后的cwd>/<session-id>.jsonl
```

`claude --resume <id>` 只在**当前目录**对应的文件夹里查找。所以在目录 A 里产生的会话，无法在目录 B 里恢复——选择器根本不显示。

通常的做法是三步繁琐操作：算出转义后的文件夹名、复制 `.jsonl`、`cd` 到目标目录、再 `claude --resume <id>`。`cc-resume-here` 把这些合成一条交互命令——还能把 **Codex** 的会话拉进 Claude Code。

## 它做了什么

1. 直接打开会话列表。顶部按钮栏显示两个源——按 **Tab** 在 **Claude Code** 与 **Codex** 间切换（当前源高亮），列表原地刷新。
2. 扫描当前源：Claude Code 在 `~/.claude/projects/*/`，Codex 在 `~/.codex/sessions/**/*.jsonl`。
3. 交互式选择一个（优先用 `fzf` 带对话风格预览，缺失时回退编号列表）。
4. **Fork / 转换** 选中的会话到目标目录的 Claude Code projects 文件夹：
   - **Claude Code 源**：生成新 session id，改写内部 `cwd`/`gitBranch`，复制 jsonl。
   - **Codex 源**：把 Codex 转写（`user_message` / `agent_message` 记录）转换成 Claude Code 的 `user` / `assistant` 记录，配新 session id，这样就能在 Claude Code 里恢复。工具调用与推理过程不迁移，只保留可读对话文本。
5. 直接在该目录拉起 `claude --resume <新id>`。

如果 Claude Code 会话本来就属于目标目录，无需 fork——直接原地恢复原 id。

**原会话文件完全不动**——这是复制/fork（或格式转换），不是移动。

## 环境要求

- **Node.js** ≥ 16（零运行时依赖，仅用内置模块）。
- **Claude Code** 在 `PATH` 中（`claude` 命令）。
- *可选：* [`fzf`](https://github.com/junegunn/fzf) 用于带实时预览的模糊选择器。
- *可选：* `python3` 用于 `fzf` 内的对话风格预览。

没有 `fzf` 时回退到编号列表（仅 Claude Code 源）。

## 安装

```bash
git clone https://github.com/TZONELXY/cc-resume-here.git
cd cc-resume-here
chmod +x cc-resume-here.mjs

# ~/.local/bin 在大多数 PATH 中，且无需 sudo
mkdir -p ~/.local/bin
ln -sf "$PWD/cc-resume-here.mjs" ~/.local/bin/cc-resume-here
```

验证：

```bash
which cc-resume-here
cc-resume-here --help
```

软链指向源文件，改代码立即生效，无需重装。如果移动/重命名了克隆目录，重新执行 `ln -sf` 那行即可。

## 用法

```
cc-resume-here [目标目录] [选项] [-- claude参数...]
```

| 选项 | 说明 |
| --- | --- |
| `目标目录` | fork/恢复到的目录。默认当前目录。 |
| `-n`, `--dry-run` | 只写出生成的 `.jsonl` 并打印命令，不启动 `claude`。 |
| `-h`, `--help` | 显示帮助。 |

### 示例

在当前目录恢复会话：

```bash
cd ~/projects/my-app
cc-resume-here
```

fork 到指定目录：

```bash
cc-resume-here ~/projects/other-repo
```

只预览转换结果不启动：

```bash
cc-resume-here --dry-run
```

### 透传参数给 `claude`

任何未被识别的 flag 都会透传给 `claude --resume`：

```bash
cc-resume-here --dangerously-skip-permissions
# → claude --resume <新id> --dangerously-skip-permissions
```

带值的 flag 放在 `--` 之后，避免被当成目标目录：

```bash
cc-resume-here . -- --model sonnet
# → claude --resume <新id> --model sonnet
```

## 选择器（fzf）

全宽会话列表——时间、标题、原目录、行数——按最近排序，下方是对话风格预览窗。

- **Tab** — 切换源（Claude Code ⇄ Codex），顶部高亮当前源。
- **↑ / ↓** — 列表模式下移动选择，预览模式下滚动预览。
- **Space** — 进入预览模式（跳到最新消息）。
- **Esc** — 退出预览模式（列表模式则退出工具）。
- **Enter** — fork/转换并恢复。
- **PgUp / PgDown** — 预览翻到顶 / 底。

预览默认显示每个会话的**最新**消息，并在底部停住（不会滑出空白）。

## fork 的工作原理

**Claude Code** 源：逐行改写 JSON——

- `cwd` → 目标目录
- `sessionId` → 新 UUID
- `gitBranch` → 目标目录当前分支（非 git 仓库则删除该字段）

消息链（`uuid` / `parentUuid`）保持不变。输出到：

```
~/.claude/projects/<转义后的目标目录>/<新id>.jsonl
```

目录名转义规则与 Claude Code 完全一致：非字母数字字符全部变成 `-`。

**Codex** 源：只迁移 `event_msg` 记录中 `payload.type` 为 `user_message` 或 `agent_message` 的条目——每条转成 Claude Code 的 `user` / `assistant` 记录，串在新的 uuid 链上。推理、工具调用、turn-context 等元数据不迁移。

## 限制

- Codex → Claude Code 转换**只保留可读对话**。工具调用、推理、其他 Codex 专有记录不迁移。
- 无 `fzf` 的编号列表回退仅支持 Claude Code 源。
- 工具不管理、归档、搜索或删除会话——只做 fork/转换并恢复。

## 卸载

```bash
rm ~/.local/bin/cc-resume-here
```

可选：删除克隆的仓库和缓存预览脚本 `~/.cc-resume-here-preview.py`。

## 许可证

MIT

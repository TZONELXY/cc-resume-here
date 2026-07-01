# cc-resume-here

[English](README.md) | **简体中文**

在当前（或任意指定）目录恢复任意 [Claude Code](https://claude.com/claude-code) 或 [Codex](https://github.com/openai/codex) 会话——「旧对话上下文 + 新工作目录」。Codex 会话会被转换成 Claude Code 格式后恢复。

---

## 它做什么

一条交互命令，根据所选源做两件事之一：

- **Claude Code 源** —— 把任意目录的会话 fork 到当前目录并恢复。Claude Code 把会话锁在创建它的目录里；本工具改写内部 `cwd`，把转写以新 session id 写入目标目录的 projects 文件夹，`claude --resume` 就能找到。
- **Codex 源** —— **把 Codex 会话复制进 Claude Code**。Codex 转写（`user_message` / `agent_message` 记录）被转换成 Claude Code 的 `user` / `assistant` 记录，配新 session id，写入目标目录的 projects 文件夹，再用 `claude --resume` 恢复。可读对话保留；工具调用和推理不迁移。

两种情况下**原会话文件都不动**——是复制/fork，不是移动。

## 选择器

工具直接打开会话列表。顶部按钮栏显示两个源，当前源用反色高亮。

| 按键 | 动作 |
| --- | --- |
| **Tab** | 切换源（Claude Code ⇄ Codex），列表原地刷新。 |
| **↑ / ↓** | 列表模式下移动选择，预览模式下滚动预览。 |
| **Space** | 进入预览模式（跳到最新消息）。 |
| **Esc** | 退出预览模式——列表模式则退出工具。 |
| **Enter** | fork / 转换并恢复。 |
| **PgUp / PgDn** | 预览翻到顶 / 底。 |

预览窗对**两个源**都渲染对话风格视图（带颜色的 `User` / `Assistant` 标头、自动换行、工具调用标记）。每个会话默认显示**最新**消息，并在底部停住——不会滑出空白。

## 环境要求

- **Node.js** ≥ 16（零运行时依赖，仅用内置模块）。
- **Claude Code** 在 `PATH` 中（`claude` 命令）。
- *可选：* [`fzf`](https://github.com/junegunn/fzf) 用于带实时预览的模糊选择器。
- *可选：* `python3` 用于 `fzf` 内的对话风格预览。

没有 `fzf` 时回退到编号列表（仅 Claude Code 源——Codex 必须用 `fzf`）。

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
| `目标目录` | fork/转换到的目录。默认当前目录。 |
| `-n`, `--dry-run` | 只写出生成的 `.jsonl` 并打印命令，不启动 `claude`。 |
| `-h`, `--help` | 显示帮助。 |

### 示例

在当前目录恢复 Claude Code 会话：

```bash
cd ~/projects/my-app
cc-resume-here
```

fork 到指定目录：

```bash
cc-resume-here ~/projects/other-repo
```

**把 Codex 会话复制进 Claude Code**（在你想恢复到的目录运行，选择器里按 Tab 切到 Codex，选会话，Enter）：

```bash
cd ~/projects/my-app
cc-resume-here
# → Tab → Codex → 选会话 → Enter
# → claude --resume <新id>   （Codex 对话现在是 Claude Code 会话了）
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

## 工作原理

### Claude Code 源 → fork

逐行改写源转写的 JSON：

- `cwd` → 目标目录
- `sessionId` → 新 UUID
- `gitBranch` → 目标目录当前分支（非 git 仓库则删除该字段）

消息链（`uuid` / `parentUuid`）保持不变。输出到：

```
~/.claude/projects/<转义后的目标目录>/<新id>.jsonl
```

目录名转义规则与 Claude Code 完全一致：非字母数字字符全部变成 `-`。

**快捷路径：** 如果选中的会话本来就属于目标目录，无需 fork——直接原地恢复原 id。

### Codex 源 → 转换成 Claude Code

Codex 把会话存在 `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`，每行是 `{timestamp, type, payload}`。工具遍历这些行，对每个 `payload.type` 为 `user_message` 或 `agent_message` 的 `event_msg` 记录，输出一条 Claude Code 记录：

- `type` = `user` 或 `assistant`（由 `user_message` / `agent_message` 映射）
- `message.content` = `[{type:"text", text: payload.message}]`
- 新 `uuid`，用 `parentUuid` 串起消息链
- `cwd` = 目标目录，`sessionId` = 新 UUID，`gitBranch` = 目标目录分支

推理、工具调用、turn-context、其他 Codex 专有记录都不迁移——目标是可读、可恢复的对话，不是逐字节迁移。结果写到和 Claude Code fork 相同的位置，`claude --resume <新id>` 像对待原生会话一样加载它。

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

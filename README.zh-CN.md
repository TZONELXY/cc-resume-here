# cc-resume-here

[English](README.md) | **简体中文**

把任意 [Claude Code](https://claude.com/claude-code) 会话 fork 到当前（或任意指定）目录并在那里恢复——实现「旧对话上下文 + 新工作目录」。

---

## 为什么需要它

Claude Code 把每个会话记录**按工作目录隔离**存放：

```
~/.claude/projects/<转义后的cwd>/<session-id>.jsonl
```

`claude --resume <id>` 只在「**当前**目录对应的文件夹」里查找。因此在目录 `A` 里产生的会话，无法在目录 `B` 里直接恢复——选择列表根本不会显示它。

常规的手动办法是三步，繁琐且易错：

1. 算出转义后的文件夹名，复制 `.jsonl`；
2. `cd` 到目标目录；
3. `claude --resume <id>`。

`cc-resume-here` 把这三步融合成一条交互式命令。

## 它做了什么

1. 直接打开会话列表（默认源为 **Claude Code**）。源选择是列表顶部的按钮栏——按 **Tab** 在 **Claude Code** 与 **Codex** 间切换，列表原地刷新；
2. 扫描当前源的会话（Claude Code 在 `~/.claude/projects/*/`，Codex 在 `~/.codex/sessions/**/*.jsonl`）；
3. 交互式选择一个（优先用 `fzf`，带对话风格预览；缺失时回退到编号列表——仅 Claude Code）；
4. **Fork / 转换** 选中的会话到目标目录的 Claude Code projects 文件夹：
   - **Claude Code 源**：生成新的 session id，改写内部 `cwd`（及 `gitBranch`），写入 jsonl；
   - **Codex 源**：把 Codex 转写（`user_message` / `agent_message` 记录）转换成 Claude Code 的 `user` / `assistant` 记录，配新 session id，这样就能在 Claude Code 里恢复。工具调用与推理过程不迁移，只保留可读的对话文本；
5. 直接在该目录拉起 `claude --resume <新id>`。

如果选中的 Claude Code 会话本来就属于目标目录，就无需 fork——直接原地恢复原会话（`claude --resume <原id>`），不做任何复制。

**原会话文件完全不动**——这是复制/fork（或格式转换），不是移动。源会话仍可正常使用。

## 环境要求

- **Node.js** ≥ 16（仅使用内置模块，零运行时依赖）；
- 已安装 **Claude Code** 且 `claude` 命令在 `PATH` 中；
- *可选：* [`fzf`](https://github.com/junegunn/fzf)，用于带实时预览的模糊选择器。没有它则使用编号文本列表；
- *可选：* `python3`，用于在 `fzf` 中渲染对话风格的预览。

## 安装

克隆仓库，给脚本加可执行权限，并软链到 `PATH`：

```bash
git clone https://github.com/TZONELXY/cc-resume-here.git
cd cc-resume-here
chmod +x cc-resume-here.mjs

# ~/.local/bin 在大多数 macOS/Linux 的 PATH 中，且无需 sudo
mkdir -p ~/.local/bin
ln -sf "$PWD/cc-resume-here.mjs" ~/.local/bin/cc-resume-here
```

验证：

```bash
which cc-resume-here
cc-resume-here --help
```

> 软链指向源文件，因此你对 `cc-resume-here.mjs` 的任何修改都会立即生效，无需重装。不要移动/重命名克隆下来的目录，否则软链会失效（失效时重新执行那行 `ln -sf` 即可）。

## 用法

```
cc-resume-here [目标目录] [选项] [-- 传给claude的参数...]
```

| 选项 | 说明 |
| --- | --- |
| `目标目录` | 把会话 fork 到的目录。默认是当前目录。 |
| `-n`, `--dry-run` | 只生成 fork 后的 `.jsonl` 并打印将执行的命令，不真正启动 `claude`。 |
| `-h`, `--help` | 显示帮助。 |

### 示例

把会话 fork 到**当前**目录并恢复：

```bash
cd ~/projects/my-app
cc-resume-here
```

Fork 到指定目录：

```bash
cc-resume-here ~/projects/other-repo
```

只预览、不启动：

```bash
cc-resume-here --dry-run
```

### 把参数透传给 `claude`

任何 `cc-resume-here` 不认识的 flag 都会被**透传**给最终的 `claude --resume` 命令。例如自动通过权限审查：

```bash
cc-resume-here --dangerously-skip-permissions
# 实际启动：claude --resume <新id> --dangerously-skip-permissions
```

对于**带值**的参数，放在 `--` 之后，避免被误当成目标目录：

```bash
cc-resume-here . -- --model sonnet
# 实际启动：claude --resume <新id> --model sonnet
```

## 选择器

- **有 `fzf`：** 全宽的会话列表（时间、标题、原目录、行数），按最近修改倒序排列；右下方是对话风格的预览窗格，模拟 Claude Code 界面（彩色的 `User` / `Assistant` 标题、自动换行的正文、工具调用标记）。
- **无 `fzf`：** 编号列表（最多显示最近 200 个会话），输入序号选择。

## Fork 的工作原理

对选中的 `.jsonl`，工具会整体读入，然后逐行改写 JSON：

- `cwd` → 目标目录；
- `sessionId` → 新生成的 UUID；
- `gitBranch` → 目标目录当前分支（若不是 git 仓库则删除该字段）。

消息链（`uuid` / `parentUuid`）保持不变，因此对话历史完整无损。结果写入：

```
~/.claude/projects/<转义后的目标目录>/<新id>.jsonl
```

目录名转义规则与 Claude Code 完全一致：每个非字母数字字符都变成 `-`。

## 限制

- **仅支持 Claude Code。** 工具硬编码了 `~/.claude/projects` 的目录结构、`.jsonl` 的字段格式以及 `claude --resume` 命令，不适用于其他 agent（例如 Codex 的会话存储方式不同）。
- 它不负责管理、归档、搜索或删除会话——只做 fork 并恢复。

## 卸载

```bash
rm ~/.local/bin/cc-resume-here
```

（如需彻底清理，可一并删除克隆的仓库，以及缓存的预览脚本 `~/.cc-resume-here-preview.py`。）

## 许可证

MIT

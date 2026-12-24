# Rime Window State

适用于 **GNOME Shell 51 (Wayland)** 与 **ibus-rime** 的独立窗口中英文（`ascii_mode`）状态记忆扩展。

## 功能特性

- **按窗口或按应用记忆状态**：支持 `Per Window`（按窗口 ID 独立记忆）或 `Per Application`（同应用共享状态）两种 `memory-scope` 模式。
- **新窗口默认策略**：可配置未记录状态的新窗口保持当前模式（`keep`）、默认英文（`ascii`）或默认中文（`chinese`）。
- **临时子窗口继承**：对话框、模态弹窗等 transient window 可自动继承父窗口的中英文状态（`inherit-transient-parent`）。
- **按应用自定义默认规则**：通过 `app-default-rules` 为指定应用（规范化后的应用 ID 去掉 `.desktop` 后缀，或 `WM_CLASS`，例如 `org.gnome.ptyxis`、`kitty`、`code`）设置初始英文或中文模式。
- **原生 GTK4 / Libadwaita 首选项界面**：无需重启 GNOME Shell 即可实时生效。

## 工作原理

在 GNOME 51 Wayland 环境下，扩展完全在进程内通过 GNOME Shell 的 `InputSourceManager` 与 `IBusManager` 工作，不依赖外部子进程或模拟按键：

1. **`InputMode` 图标检测**：`ibus-rime` 的 `InputMode` 属性 `state` 始终保持 `UNCHECKED`，因此扩展通过解析属性图标（`abc.png` 对应英文 ASCII、`zh.png` 对应中文、`disabled.png` 对应维护/禁用状态，并以 `label === 'Abc'` 作为回退）判断当前模式；处于禁用状态时不执行切换。
2. **Focus Settle（焦点稳定等待）**：Wayland 下窗口焦点切换（`notify::focus-window`）往往早于客户端 `zwp_text_input_v3` 与 `ibus-daemon` 的 `focus-in` 握手。扩展使用单调递增的焦点代次与可取消的稳定延迟（`focus-settle-delay-ms`，默认 80 ms）等待 IBus 上下文就绪，再校验当前焦点窗口仍一致后执行恢复。
3. **Echo Guard（回声与竞态防护）**：`ibus-rime` 的 `activateProperty('InputMode', ...)` 是纯切换操作（忽略传入状态值）。扩展仅在目标状态与当前状态不同时触发切换，并在预期 `property-updated` 回声窗口内屏蔽自触发事件与旧窗口滞后事件，防止状态反转或污染新窗口记录。
4. **界面状态保护**：在 GNOME Overview 打开、锁屏或存在 Shell 模态抓取（如 Alt+Tab）时暂停状态记录与切换，并仅在当前输入源为 `ibus` + `rime` 时生效。

## 运行环境要求

- GNOME Shell **51**
- **Wayland** 会话
- **ibus-rime**（IBus 输入源 ID 为 `rime`）
- 构建与管理任务依赖 `mise`、`glib-compile-schemas`、`gnome-extensions` 与 `gjs`

## 构建、测试与安装

所有开发与打包命令均通过 `mise` 任务运行：

```bash
# 编译 GSettings schema（严格校验）
mise run compile-schemas

# 运行 GJS 单元测试
mise run test

# 打包扩展至 dist/rime-window-state@ibus-rime.ext.shell-extension.zip
mise run pack

# 安装已打包的扩展
mise run install

# 清理构建产物与已编译的 schema
mise run clean
```

启用、打开首选项与卸载扩展：

```bash
# 启用扩展
gnome-extensions enable rime-window-state@ibus-rime.ext

# 打开首选项窗口
gnome-extensions prefs rime-window-state@ibus-rime.ext

# 禁用或卸载扩展
gnome-extensions disable rime-window-state@ibus-rime.ext
mise run uninstall
```

> **提示**：在 Wayland 下首次安装或升级扩展后，如果 `gnome-extensions enable` 尚未识别新安装的扩展，请注销并重新登录 GNOME 会话。

## 调试与注意事项

### 查看日志

在扩展首选项中开启 **Debug Logging**（或通过 GSettings 开启 `debug-logging`），然后实时查看 GNOME Shell 日志：

```bash
journalctl -f -o cat /usr/bin/gnome-shell
```

### 避免与其他 IBus 状态记忆扩展冲突

请勿同时启用其他同样接管 IBus 输入模式记忆/自动切换功能的扩展，例如 **`customize-ibus`** 中的 **`input-mode-remember`** 功能。由于 `ibus-rime` 的 `InputMode` 切换是无状态 toggle，两个扩展同时响应窗口焦点变化会导致连续两次切换、状态反复反转。

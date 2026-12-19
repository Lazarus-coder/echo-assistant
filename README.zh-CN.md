<div align="center">

# Echo

**运行在你自己 Mac 上的个人助理。**

[从源码运行](#从源码运行) · [1.0.0 版本说明](docs/zh-CN/release-notes-1.0.0.md) · [权限与数据](docs/zh-CN/permissions.md) · [English](README.md)

</div>

Echo 记得你正在做的事，留意你关心的变化，也能在你开口之前准备好草稿或清单。用哪个模型、能读取什么、什么时候可以打扰你，都由你决定。

比如，Echo 记得你要确认周五工作坊的素餐安排。等你再次着手筹备时，Echo 可能已经写好了发给主办方的询问信。Mac 菜单栏会出现一个小圆点。点开 **为你准备好了**，或在 Echo 里打开 **查看进展**，就能核对、复制或忽略草稿。Echo 不会替你发送。

<p align="center">
  <img src="docs/assets/catch-up-zh-CN.png" width="480" alt="查看进展中有一封询问工作坊周五能否提供素餐的草稿，可以复制或忽略" />
  <br />
  <sub>当前源码版界面 · 虚构项目 · 草稿由 Mac 本机模型生成</sub>
</p>

## 选择版本

| 版本 | 包含的功能 |
|---|---|
| **[1.0.0 源码版](#从源码运行)** | 支持提前准备、查看进展、切换应用时提醒、关注话题和本机 Ollama 设置。下文介绍的是这个版本。 |
| **[旧版 macOS 安装包 · alpha.10](https://github.com/Lazarus-coder/echo-assistant/releases/download/v0.1.0-alpha.10/Echo-0.1.0-alpha.10-macos.dmg)** | 较早的预发布版，支持对话、记忆、目标和工作区工具。其中「目标」叫作「主动服务」，尚未包含「提前准备」。打开 DMG，运行 **Install Echo.command**。[安装指南](docs/zh-CN/getting-started.md) · [发布说明](docs/zh-CN/release-notes-0.1.0-alpha.10.md) |

两个版本都支持运行 macOS 13 或更高版本的 Apple 芯片和 Intel Mac。请先安装 **Node.js 22.13 或更高版本**。升级前请[备份个人资料](docs/zh-CN/getting-started.md#升级与卸载)。

1.0.0 可从源码运行，也可以[在本机构建 DMG 和 ZIP](docs/zh-CN/development.md#测试与打包)。本机安装包尚未完成 Developer ID 签名和 Apple 公证，暂无公开的 1.0.0 安装包。

## 从源码运行

```bash
git clone https://github.com/Lazarus-coder/echo-assistant.git
cd echo-assistant
npm ci --omit=dev --ignore-scripts
ECHO_BIND=local npm start
```

打开[本机的 Echo](http://127.0.0.1:8787)。要使用对话功能，可以填写兼容服务的地址、API 密钥和模型，也可以启动 Ollama 并准备好已下载的模型，再选择 **Ollama（本机）→ 测试连接**。在 **设置 → 语言** 中可切换简体中文和英文。

要使用 GPT-6.3 Astra，请选择 OpenAI 并输入 `gpt-6.3-astra`。Echo 通过 Responses API 请求模型，设置 `store: false`。开启思考后，推理强度从低调至高。输出上限包含推理用量。可另选后台模型，控制记忆提取与提前准备的费用。

如需使用 **Mac 菜单栏**，请先安装 Xcode 命令行工具。保持服务运行，再打开一个终端，进入同一份源码目录并运行以下命令。

```bash
npm run menubar:build
./build/EchoBar
```

如需登录后自动启动，请参阅[源码安装说明](docs/zh-CN/development.md#从源码启动)。源码安装脚本和安装包共用服务名称，运行脚本可能会替换已有安装。

## 让 Echo 提前准备

在运行 Echo 的 Mac 上打开 **设置 → 提醒**，开启[**提前准备**](docs/zh-CN/permissions.md#提前准备)。请同时开启主动提醒、长期记忆和「把记忆注入提示词」。

- **不必先写随手记。** Echo 从记忆里寻找尚未完成的项目，再结合近期活动判断。你在不同的两天提到同一个项目，就可能触发准备。如果开启了屏幕感知，两条不同的相关活动摘要也可能足够，无需先和 Echo 对话。
- **一次只留一份结果。** Echo 会考虑静默时段、专注状态和近期活动。拿不准时可以跳过。每 24 小时最多尝试三次，结果最长保留一天。
- **由你核对。** 匹配在本机完成。准备请求只包含一条项目记忆和可用的回复风格偏好，不附带用于匹配的聊天记录或屏幕历史。未配置模型服务时，运行 macOS 26 或更高版本、支持 Apple Intelligence 的 Apple 芯片 Mac 可以使用上面编译的辅助程序在本机准备内容。

## Echo 还能做什么

| 你想做的事 | 从哪里开始 |
|---|---|
| 跟进有截止日期的事项 | 在 **目标** 中新增目标，设置截止日期，写下希望 Echo 准备的内容。之后可以在这里查看草稿、回答待确认的问题。 |
| 关注变化 | 在 **目标 → 关注话题** 里输入「设计周工作坊报名」，再写下「只告诉我周末还有名额、费用低于 300 元的场次」。开启网页搜索和[后台研究](docs/zh-CN/permissions.md#后台研究)后，Echo 可以查找公开信息，带回附有来源链接的结果。 |
| 回到某个应用时提醒自己 | 按 **⌥⌘E** 打开[随手记](docs/zh-CN/permissions.md#源码版随手记)，在「切换到应用时提醒…」中选一个正在运行的应用。还可以勾选「帮我准备」，让 Echo 为这条记录生成一次草稿或清单。下次切换回来时，Echo 会展示内容，不会写入该应用。 |
| 接着上次的进度往下做 | 打开 **查看进展**，检查临近的截止日期、草稿和待回答的问题。在 **目标 → 提醒预览** 中查看候选提醒或将某个话题静音。你可以分别评价内容是否有用、时机是否合适。 |
| 处理本机文件 | 在 **工作区** 选择目录，先用「只读规划」查看代码。如需修改，切换到「执行任务」并按需授权编辑或 Shell。命令执行前可逐条审核。 |

## 数据存在哪里

对话、记忆、随手记和目标保存在本机。你可以在 **记忆** 中查看或删除已保存的事实。后台检查需要 Mac 处于唤醒状态且 Echo 正在运行。

默认只允许本机连接。要在局域网使用 Echo，请在本机[设置密码、开启登录保护并选择局域网监听](docs/zh-CN/permissions.md#登录启动与访问地址)，然后重启服务。

使用远程模型时，服务商会收到本次请求所需的上下文，并可能收取费用。搜索词会发送给搜索服务商。屏幕感知默认关闭，选择深度记忆档位会开启它。屏幕分析可能向模型发送识别出的文字或截图。Echo 不会自动导入收件箱、日历或浏览历史。

工作区访问和后台研究分别授权。后台研究可以读取获准的资料，无法修改文件或运行命令。Shell 和 MCP 调用需要批准。Shell 命令以你的账户权限执行。[查看权限与数据说明](docs/zh-CN/permissions.md)

[安装与卸载](docs/zh-CN/getting-started.md) · [开发与测试](docs/zh-CN/development.md) · [记忆检索评测](benchmarks/README.md) · [设计调研](docs/zh-CN/landscape.md) · [产品页面](site/) · [版本记录](CHANGELOG.md) · [反馈问题](https://github.com/Lazarus-coder/echo-assistant/issues)

本仓库目前没有许可证文件。如需复用，请联系维护者。

# Anywhere

> 面向 uTools 的 AI 智能体（Agent）插件，提供模型接入、MCP、Skill、定时任务、全局追问与数据同步功能。

<p align="center">
  <a href="https://www.u-tools.cn/plugins/detail/AI%20Anywhere/">
    <img src="https://img.shields.io/badge/uTools-Plugin-blue?style=flat-square&logo=utools" alt="uTools Plugin">
  </a>
  <a href="https://github.com/Komorebi-yaodong/anywheredesktop">
    <img src="https://img.shields.io/badge/Desktop-Anywhere%20Desktop-47848F?style=flat-square&logo=electron" alt="Anywhere Desktop">
  </a>
  <img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License">
  <a href="https://github.com/Komorebi-yaodong/Anywhere">
    <img src="https://img.shields.io/github/stars/Komorebi-yaodong/Anywhere?style=flat-square" alt="Stars">
  </a>
</p>

Anywhere 是一款为 **uTools** 打造的深度定制化 AI 智能体（Agent）插件。它不仅仅是一个聚合 API 的聊天窗口，更是一个集成了 **定时任务调度**、**MCP 工具调用**、**Skill 流程编排**、**多模态交互**、**多智能体协同**、**全局追问** 以及 **多端数据同步** 的生产力平台。

无论是日常的划词翻译、变量命名，还是全自动化的每日新闻摘要、系统监控、智能爬虫，它都能成为你最得力的 24 小时智能员工。同时，Anywhere 也可作为 AI 服务商的集成平台，或个人提示词的理想存储与管理工具。如果遇到bug，或者新的功能反馈，欢迎加群讨论（作者喜欢打游戏、聊AI，欢迎闲聊**AI**、**游戏**、**推广自己的项目**，但是**商业推广是禁止的**哦~）

如果希望体验不依赖 uTools 的独立客户端，可以关注 [Anywhere Desktop
](https://github.com/Komorebi-yaodong/anywheredesktop)

---

## 功能预览


### 通过会话 ID 协作

* 对话底部的“会话”打开“当前会话”面板；已保存到本地的会话可点击“当前会话”标题旁的复制图标，复制 `[会话名称-ID](真实会话ID)`。历史列表中聊天按钮右侧的信息按钮也可复制同一引用；未本地保存或仅云端的会话不显示。
* 在输入框任意一行的起始位置输入 `>`，可按项目名/会话名筛选已保存的本地会话，用方向键选择、Tab 插入引用。候选仅供用户选择，不会自动向 AI 披露其他会话 ID。
* `summon_agent({conversation_id: "用户披露的ID"})` 只打开或复用已有会话，返回 `window_id`，不发送初始提示词，也不覆盖历史、草稿、模型或工具设置。随后用 `read_agent_chats` 读取、`continue_agent_chats` 投递任务。新建空白 Agent 仍使用 `agent_name + text`，不能与 `conversation_id` 混用。
* 目标忙碌时，协作来信先进入缓冲区，在完整工具结果后的下一次请求前合并，或本轮结束后续发；Desktop 即使由 Mobile/Remote 控制也可接收，不接管控制权、不启动并发回合。可据此让定时唤醒的路由 AI 将任务投递给用户指定的长期会话。

### 极速交互模式

**快捷输入**：极速启动的悬浮条。适用于划词翻译、变量命名等“阅后即焚，快捷输入”的轻量级任务。支持流式打字机效果，任务结束后自动销毁。

![快捷输入模式](image/快捷输入模式-深色.gif)

### 独立对话窗口 & 全局追问

**独立窗口**：功能完整的对话界面。支持多轮对话、文件拖拽、图片粘贴、语音交互，打造自定义Agent，支持自定义背景。
**消息 Fork**：编辑按钮右侧可复制当前消息及之前的上下文，依次命名为 `fork-原名`、`fork1-原名` 并打开新会话。同端重复打开会复用窗口；跨客户端数据库冲突锁已关闭，请勿同时在插件与桌面编辑同一会话。
**全局追问**：支持在任意系统界面选中文本、图片或文件后，一键“追问”发送到已打开的特定独立窗口中，实现跨应用的无缝工作流协作。

![独立窗口模式](image/独立对话窗口界面.gif)
![独立窗口模式](image/追问展示.gif)
![自定义背景图片](image/背景图片示例.png)

---

## 核心特性

### 定时任务 (24/7 智能员工)

- 每日支持一个任务配置多个时间，例如 `09:00、14:00、18:00`；每月支持独立日期与时间项，例如 `1日 09:00、2日 13:00`，不会交叉组合。按运行电脑本地时区触发，当月不存在的日期跳过，重复时间自动去重。
- 旧任务和备份无需重建。内置 MCP 的 `create_task` / `edit_task` 支持 `daily_times`、`monthly_schedules: [{day, time}]`；旧 `time_param`、`monthly_days` 继续可用，新列表与同类旧参数不能混传，避免误改时间。
- 已有会话忙碌时，定时指令持久入队后在下一次模型请求前并入；工具结果先完整写入，不中断当前请求、不并发生成。每条任务独立记录结果，插入已有回合的任务不会自动关闭用户窗口。


让 Anywhere 成为你的全天候数字员工，无需人工干预即可自动工作。

* **灵活触发**：支持单次 (Single)、间隔 (Interval，可指定生效时间段)、每日 (Daily)、每周 (Weekly)、每月 (Monthly) 等多种触发方式。
* **无人值守**：配合 MCP 工具，自动执行新闻搜集、系统监控、报表生成等任务，并自动保存结果到本地。智能避让系统边缘区域弹出。
* **目标会话**：可互斥选择智能体或已有本地会话；后者需要本地存储，复用窗口和原历史，不重置或额外激活已打开的窗口。空闲直接执行，忙碌时进入持久缓冲队列；指令按序在下一次模型请求前消费，各自保留执行记录，不覆盖草稿；待发队列存在或任务并入用户回合时不自动关闭。队列保存成功即确认受理，任务完成后再记录结果。
* **自我管理**：AI 可以通过内置的 **Task Manager** MCP 工具，自行创建、修改或删除定时任务，实现真正的自我调度。当前会话已保存到本地时，Super-Agent 的 `list_agents` 工具描述会附带本会话 `conversation_id`，可用于 `create_task` / `edit_task` 的会话目标；未保存或仅云端会话不展示该 ID。

![MCP管理界面](image/定时任务界面.png)

### 记忆笔记本（Memory MCP）

* 笔记本独立存在，不绑定 Agent 或名称，也不需要用户分配。AI 根据当前角色、名称和自由文本用途说明，自主选择相关记忆。
* `get_memory_summary` 的工具描述直接列出所有笔记本的名称、用途和稳定 ID；不再提供 `list_memories`。正文按需读取，下一次模型请求会刷新索引，不向聊天历史追加更新记录。
* `create_memory` 支持可选 `description`；`update_memory` 可改名/修改用途且 ID 不变。旧数据无需迁移，备份导入导出保留用途字段。
* 支持章节改名/删除、`replace_memory_text` 字面精确替换及列表项删除；多处命中默认拒绝，列表可使用唯一 `item_identifier` 或刚读取的零基 `item_index`。
* `search_within_memory` 使用 `memory_id` 或 `memory_ids` 明确搜索范围；支持 `limit`、`offset`、`snippet_length`、`max_chars`，返回命中片段及分页/截断状态，不默认搜索全部笔记本。
* 不做后台提炼、自动人格分类或修改历史。插件记忆专项测试：在 `backend` 目录运行 `pnpm run test:memory`。


### 真正的智能 Agent (MCP 支持)

通过引入 **[Model Context Protocol (MCP)](https://modelcontextprotocol.io/)**，Anywhere 让 AI 拥有了“双手”：

* **内置强力工具**：开箱即用，无需配置即可支持 **Python 代码执行**、**全能文件操作** (读/写/精准修改/正则替换/搜索)、**终端命令执行** (Bash/PowerShell)、**联网搜索** (DuckDuckGo)、**任务管理** 以及 **Super-Agent (多智能体编排与子智能体执行)**。
* **Super-Agent 协作**：AI 可在后台召唤专用的 Sub-Agent 处理复杂长流程任务，或直接打开/读取/关闭其他独立窗口中的 Agent，实现多 Agent 协同办公。
* 后台 Sub-Agent 在显式获授 `view_image` 且自身模型支持图像时，可在私有上下文查看单张或一次最多 10 张图。它不能使用内置 Super-Agent 的任务管理和会话协作工具；主 Agent 不受影响。
* **易扩展**：兼容社区成千上万的 MCP 服务 (Stdio/HTTP/SSE)。
* **安全可控**：支持人工审批机制，高风险操作需确认。
* **图片读取与压缩**：`view_image` 支持通过 `file_paths` 一次查看最多 10 张本地或 HTTP(S) 图片，作为一条消息返回，单图仍兼容 `file_path`；远程图片支持 HTTP(S) 链接（含无扩展名下载链接），远程读取使用宿主 fetch 和宿主代理；输入框粘贴/添加的图片与工具图片统一采用原尺寸单轮压缩，保留透明度且不增大体积，模型与会话历史使用相同优化数据，不修改原文件。
* 当前会话启用内置 **File Operations** 时，从本机选取的附件路径会随模型上下文保存；聊天气泡不显示原路径。现有文本/PDF/图片等内容照常发送，ZIP、视频等无法直接解析的文件只发送路径，不上传原件给模型。只附带应用能取得的本机绝对路径，移动或删除原文件后工具可能无法再读。
* **终端输出**：`execute_bash_command` 不再附加容易混淆的启动目录 `[CWD: ...]` 前缀，需要实际目录时显式输出 `Get-Location`。
* **项目目录保护**：本地索引通过统一读改写保护，替换失败保留旧文件；过期目录编辑会要求刷新，避免自动保存覆盖项目归属。定时任务保持独立排队，回合结束及准备状态解除后继续发送，不合并到正在执行的工具轮。

![MCP管理界面](image/MCP管理界面.png)

### Skill 技能库 (SOP 编排)

Skill 可视为单项任务的指导手册。

* **SOP 标准化**：将复杂的任务（如代码审查规范、周报生成模板）封装成技能包。
* **子智能体模式 (Sub-Agent)**：对于复杂任务，Anywhere 可以启动一个独立的 Agent 专注执行该技能，主对话流仅接收最终结果。

![SKILL下载示例](image/skill下载示例.gif)

### 便捷调用与管理

支持通过 uTools 关键字、快捷键、以及选中文本/文件/图片后的超级面板快速调用。

|           指令调用           |               快捷调用               |
| :---------------------------: | :-----------------------------------: |
| ![指令调用](image/指令调用.png) | ![快捷调用方法](image/快捷调用方法.png) |

### 数据与隐私

* **WebDAV 同步**：支持坚果云、Nextcloud 等 WebDAV 服务，实现多台电脑间的配置与对话记录秒级同步。
* **本地隐私优先**：对话记录默认存储在本地 JSON 文件中，支持自动保存。

![云端对话管理页面](image/对话管理界面.png)

---

## 界面概览

<details>
<summary><b>点击展开更多界面截图</b></summary>

|             智能体管理             |            服务商配置            |
| :-----------------------------------: | :-------------------------------: |
| ![智能体（Agent）管理](image/快捷助手界面.png) | ![服务商页面](image/服务商界面.png) |

|           设置中心           |
| :---------------------------: |
| ![设置界面](image/设置界面.png) |

</details>

---

## 详细文档

我们为不同模块提供了详尽的文档，帮助你挖掘 Anywhere 的潜力：

| 模块                   | 说明                                                     | 文档链接                        |
| :--------------------- | :------------------------------------------------------- | :------------------------------ |
| **定时任务**     | 创建自动化任务，让 AI 定时执行并生成报告。               | [查看文档](./docs/task_doc.md)     |
| **历史对话**     | 管理本地与云端对话记录，自动清理与导出。                 | [查看文档](./docs/chat_doc.md)     |
| **智能体（Agent）** | 创建和管理不同类型的智能体，掌握**全局追问**的使用。 | [查看文档](./docs/ai_doc.md)       |
| **MCP 服务**     | **(高阶)** 启用内置工具，接入第三方服务。          | [查看文档](./docs/mcp_doc.md)      |
| **Skill 技能库** | **(高阶)** 编写 SOP，创建SKILL，支持子智能体模式。 | [查看文档](./docs/skill_doc.md)    |
| **服务商管理**   | 配置多模型、负载均衡及自定义模型参数。                   | [查看文档](./docs/provider_doc.md) |
| **设置与同步**   | 全局设置、语音配置及 WebDAV 云同步教程。                 | [查看文档](./docs/setting_doc.md)  |

*所有文档均可以在设置页面左上角的使用指南中查看*

---

## 开发者指南

如果你想参与 Anywhere 的开发，或者想自己编译修改版，请参考以下指南。

### 项目结构

基于 Electron (uTools 环境) 的多窗口应用，主要结构如下：

```text
Anywhere/
├── backend/            # 后端逻辑 (Node.js)，处理文件读写、MCP连接、Preload脚本
├── Anywhere_main/      # 主界面前端 (Vue 3 + Element Plus)，用于设置、管理配置
├── Anywhere_window/    # 独立对话窗口前端 (Vue 3 + Element Plus)，核心交互区
├── Fast_window/        # 快捷输入条及选择器前端 (原生 HTML/JS)，轻量级交互
├── docs/               # 项目文档
├── build/              # 构建脚本与资源
├── plugin.json         # uTools 插件入口配置
└── ...
```

### 开发环境搭建与构建

请确保你的环境已安装 `Node.js` 和 `pnpm`。

1. **克隆项目**

   ```bash
   git clone https://github.com/Komorebi-yaodong/Anywhere.git
   cd Anywhere
   ```
2. **安装依赖并构建前端**
   Anywhere 由三个独立的前端项目组成，需要分别构建：

   * **主界面 (Anywhere_main)**

     ```bash
     cd Anywhere_main
     pnpm install && pnpm build
     cd ..
     ```
   * **对话窗口 (Anywhere_window)**

     ```bash
     cd Anywhere_window
     pnpm install && pnpm build
     cd ..
     ```
   * **后端/Preload (backend)**

     ```bash
     cd backend
     pnpm install && pnpm build
     cd ..
     ```
3. **整合资源**
   项目根目录提供了自动化的脚本，用于将构建好的文件移动到统一的发布目录（命名格式示例 `v2.0.0`）。

   * **Windows 用户**: 运行 `move.bat`
   * **macOS / Linux 用户**: 运行 `move.sh` (需先赋予执行权限 `chmod +x move.sh`)
4. **在 uTools 中加载**

   1. 下载并安装 [uTools 开发者工具](https://www.u-tools.cn/plugins/detail/uTools%20%E5%BC%80%E5%8F%91%E8%80%85%E5%B7%A5%E5%85%B7/)。
   2. 在开发者工具中选择「新建项目」。
   3. 选择第 3 步生成的文件夹（例如 `v2.0.0`）中的 `plugin.json` 文件。
   4. 点击运行即可开始调试。

---

## 推荐 API 资源

如果你还没有 API Key，可以尝试以下渠道：

1. **AI Studio (Google Gemini)**: [免费申请](https://aistudio.google.com/apikey) (需配合支持 Gemini 转 OpenAI 格式的中转使用，仅供测试使用，额度较低)。
2. **DeepSeek**: [官方平台](https://platform.deepseek.com/)，性能强劲，完美支持 Function Calling，且价格亲民。
3. **OpenRouter**: [聚合平台](https://openrouter.ai)，支持几乎所有主流模型。

---

[![Star History Chart](https://api.star-history.com/svg?repos=Komorebi-yaodong/Anywhere&type=Timeline)](https://star-history.com/#Komorebi-yaodong/Anywhere&Timeline)

---

## 社区与支持

Anywhere 是一个持续进化的开源项目，欢迎加入社区交流心得、分享 Skill 或反馈 Bug。

* **GitHub Issues**: [提交反馈与建议](https://github.com/Komorebi-yaodong/Anywhere/issues)
* **Gitee Issues**: [提交反馈与建议](https://gitee.com/Komorebi-yaodong/Anywhere/issues)
* **作者常用提示词**: [Komorebi 的提示词库](https://komorebi.141277.xyz/post?file=posts%2F5.md)

---

## 致谢

感谢以下贡献者对本项目的支持与贡献：

- [@gsy44355](https://github.com/gsy44355) — PR [#17](https://github.com/Komorebi-yaodong/Anywhere/pull/17)：增加聊天记录自动保存
- [@gsy44355](https://github.com/gsy44355) — PR [#20](https://github.com/Komorebi-yaodong/Anywhere/pull/20)：MCP 工具加载逻辑调整
- [@caodaqian](https://github.com/caodaqian) - PR [#24](https://github.com/Komorebi-yaodong/Anywhere/pull/24): MCP 登录认证功能完善(`a8b29a989b72841f52e22373da874d81613e3cd4`)
---

## 许可证

本项目采用 [MIT License](LICENSE) 开源。

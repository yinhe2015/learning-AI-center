# AI 工作台设计

## 系统结构

工作台是一个 Node.js 服务。浏览器通过本机 HTTP 或局域网 HTTP 打开网页。Node.js 负责账户、项目、消息、附件、Agent 调度和预览入口。SQLite 保存账户、项目归属、消息历史和全局 Agent 设置，项目文件保存在宿主机目录中。

```mermaid
flowchart LR
    Browser["浏览器"]
    Server["Node.js 工作台"]
    DB[("SQLite<br/>账户、项目、设置与消息")]
    Files[("项目目录<br/>源码和附件")]
    Codex["Codex CLI<br/>app-server"]
    DSH["DeepSeek Harness<br/>Linux 沙盒"]
    Relay["宿主机模型转发"]
    Provider["DeepSeek 模型服务"]
    Preview["项目预览进程"]

    Browser -->|"网页、API 和 SSE"| Server
    Server --> DB
    Server -->|"按账户和项目定位"| Files
    Server -->|"JSON-RPC"| Codex
    Server -->|"启动任务并读取状态"| DSH
    Codex --> Files
    DSH --> Files
    DSH --> Relay --> Provider
    Server -->|"Unix Socket"| Preview
    Preview --> Files
```

## 项目隔离与数据

每个项目用 UUID 标识，目录是 `.workbench-data/workspaces/<用户 ID>/<项目 ID>/`。服务端先检查项目归属，再计算工作目录。文件浏览、附件、模型任务和预览都使用这个项目 ID。项目上传的资料保存在该项目的 `.workbench-uploads/` 目录。

侧栏以项目为唯一工作入口。数据库保留一个内部运行记录来关联项目消息和 Agent 的原生会话 ID。每个项目最多有一条这样的记录，项目首次打开时创建。旧版升级时，同一项目的消息按原顺序汇入一个历史记录。有多条旧会话的项目从项目历史重新建立原生会话。

Codex 使用自己的命名权限配置。DeepSeek Harness 和 Linux 预览进程使用 Bubblewrap。Agent 的模型凭据由宿主机处理。项目命令的直接联网和权限提升关闭。DeepSeek Harness 通过私有网络中的模型转发入口取得答复，宿主机只转发到配置的模型服务。

## 处理流程图

```mermaid
flowchart TD
    Open["用户打开项目"]
    Access{"登录有效且项目属于该账户？"}
    Deny["返回登录或资源错误"]
    Page["加载项目历史并连接 SSE"]
    Action{"选择操作"}
    Gate{"项目当前空闲？"}
    Busy["告知当前项目已有任务"]
    Agent["读取全局 Agent 设置"]
    Thread{"已有同一 Agent 的原生会话？"}
    Resume["在当前项目目录续接"]
    Init["在当前目录开始，附上项目近期消息"]
    Run["按本轮选择运行规划或执行任务"]
    Progress["通过 SSE 推送状态和文字"]
    Save["保存本轮结果"]
    Files["浏览当前项目文件或上传附件"]
    Preview["新标签页请求启动或复用当前项目预览"]
    Link["打开项目的独立预览地址"]

    Open --> Access
    Access -->|否| Deny
    Access -->|是| Page
    Page --> Action
    Action -->|发消息| Gate
    Gate -->|否| Busy
    Gate -->|是| Agent --> Thread
    Thread -->|是| Resume --> Run
    Thread -->|否| Init --> Run
    Run --> Progress --> Save
    Action -->|项目文件| Files
    Action -->|项目预览| Preview --> Link
```

### Agent 切换与规划

全局设置保存在 SQLite 的 `workbench_settings` 表。只有管理员能保存配置。工作台会向已连接的浏览器广播新设置。每轮任务启动时读取当前 Agent，正在运行的任务完成当前轮。切换 Agent 时，工作台为新 Agent 创建原生会话，并提供当前项目的近期消息。历史回复保留生成时的 Agent 标记。

规划模式随消息提交。Codex 使用原生规划模式，DeepSeek Harness 以只读权限挂载项目目录。确认方案后，取消勾选并发送执行指令。Codex 可在运行中发起结构化提问，工作台把回答送回同一任务。DeepSeek Harness 的文字通过模型流逐步显示，网页同时显示等待模型和执行项目操作等状态。

### 独立预览

一个项目同时运行一个预览。静态预览从项目内选定目录读取文件，前台 Web 服务则通过 Unix Socket 与工作台的预览网关通信。局域网模式下，每个运行的预览占用一个独立 HTTP 端口。同一局域网内的访客可直接打开分享链接。启动和停止预览的接口仍按项目归属授权。网关不会把工作台的登录 Cookie 交给项目后端。

点击「项目预览」后，弹窗通过已登录的项目接口读取运行状态和预览设置。未启动时可选择静态目录或启动命令。启动成功后，从弹窗在新标签页打开独立预览地址。成功应用的自定义启动方式会按项目保存在 SQLite 中。切换到另一个项目不会结束已经启动的预览。「停止预览」只关闭当前项目的预览进程和监听端口。工作台重启后，各项目按需重新启动预览。

## 管理与禁用

`users.role` 区分普通用户和管理员。`admin` 是保留用户名，首次部署通过宿主机初始化。管理页面和 `/api/admin/` 接口都验证当前账户的角色。普通用户只能操作自己所拥有、且未禁用的项目。

项目禁用原因保存在 `projects.disabled_reason`。管理员禁用项目后，服务关闭预览网关、取消下载和运行中的任务，并通过 SSE 通知已打开的项目页。禁用项目的普通用户请求仅返回禁用通知和原因。管理员仍可以审查消息、下载 ZIP 或删除项目。

项目 ZIP 由独立的沙盒进程生成。归档包含项目文件和上传附件，跳过符号链接与沙盒内部目录。项目或账号删除前，工作台先停止对应任务和预览，再将项目目录暂存并清理数据库中的记录。普通用户注销另需提交密码和确认，名下已有禁用项目时由管理员处理。

## 教室打印

主机配置打印队列后，项目默认开启教室打印，管理员可单独关闭。项目预览的「打印菜单」等链接可以带项目内的 PDF 路径进入工作台确认页。工作台校验登录账户、项目归属和打印权限。学生确认后，服务在沙盒内读取并检查项目 PDF，再由主机把一份交给指定 CUPS 队列。工作台记录提交者、项目、文件和队列任务号，并使用同一个请求编号避免重试时重复提交。

## 主要入口

| 浏览器操作 | 对应接口 |
| --- | --- |
| 查看或创建项目 | `GET /api/projects`、`POST /api/projects` |
| 接收项目消息和状态 | `GET /api/projects/<项目 ID>/events` |
| 执行或停止一轮任务 | `POST /api/projects/<项目 ID>/turn`、`POST /api/projects/<项目 ID>/stop` |
| 查看项目文件、管理附件 | `/api/projects/<项目 ID>/files`、`/api/projects/<项目 ID>/file`、`/api/projects/<项目 ID>/uploads` |
| 查询、启动或停止预览 | `/api/projects/<项目 ID>/preview`、`/api/projects/<项目 ID>/preview/stop` |
| 请求教室打印与管理权限 | `/api/projects/<项目 ID>/print`、`POST /api/admin/projects/<项目 ID>/printing` |
| 保存全局 Agent、接收配置变化 | `POST /api/admin/settings`、`GET /api/settings/events` |

部署、登录二维码和环境变量见 [README](README.md)。验收用例见 [项目需求与验收](prompt.txt)。

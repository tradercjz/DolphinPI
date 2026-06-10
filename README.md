# DolphinPI

<p align="center">
  <strong>🐬 基于 <a href="https://pi.dev">pi-coding-agent</a> 的 DolphinDB 智能编程助手</strong>
</p>

<p align="center">
  RAG 文档检索 · WebSocket 脚本执行 · 自动错误修复
</p>

---

## 概述

DolphinPI 是一个 pi-coding-agent 扩展包，专为 **DolphinDB** 开发者设计。它把 DolphinDB 同时当作**运行时**和 agent 自己的**记忆/可观测后端**：

| 能力 | 实现 | 说明 |
|------|------|------|
| **RAG 文档检索** | DolphinMind 知识库 | 编写脚本前自动查询官方 API 文档、函数签名和用法示例 |
| **脚本执行验证** | dolphindb WebSocket | 写完脚本直接在服务器上运行验证，即时反馈结果 |
| **长期记忆**（NEW） | DolphinDB 向量召回 | 用户偏好/项目约定/决策写进 DolphinDB，下次按语义自动召回 |
| **过程可观测**（NEW） | DolphinDB 时序表 | agent 每个 turn/工具/token/报错落库，可直接 SQL 分析 |
| **跨会话记忆**（NEW） | DolphinDB mental model | 会话压缩摘要存库，下次同项目自动续接"上次聊到哪儿" |

LLM 生成每行 DolphinDB 代码前先检索官方文档，不凭记忆编造 API；而 agent 自己的过程与记忆，则全部沉淀进**你自己的 DolphinDB** —— 既是 dogfooding，也让记忆与数据同源。

## 快速开始

### 1. 安装

```bash
npm install -g dolphinpi
```

一条命令完成安装。`pi` 和 `dolphindb` SDK 自动安装。

### 2. 启动

```bash
dolphinpi
```

### 3. 配置

首次启动后需要配置两项，在 pi 交互界面中运行 `/ddb:config` 完成：

**① DolphinDB 服务器连接** — 输入 DolphinDB 服务器的 Host / Port / User / Password。

**② DolphinMind 账户登录** — 在配置流程末尾选择登录，使用 [dolphindb.cn/think](https://dolphindb.cn/think) 注册的账户（手机号 + 密码）。登录后自动获取 Token，后续 RAG 检索无需重复操作。

> 💡 也可以用环境变量一次性配完，见 [环境变量](#环境变量)。

### 4. 验证

```
/ddb:doctor
```

一键检查：DDB WebSocket 连接 → DolphinMind API 状态。

### 5. 开始编程

```
用户: 帮我写一个 DolphinDB 因子回测脚本

LLM 自动流程:
  dolphindb_search("因子回测最佳实践")
       ↓
  基于文档生成脚本
       ↓
  dolphindb_execute(script)
       ↓
  ✅ 执行成功 / ❌ 报错 → dolphindb_search(错误信息) → 修复 → 重新执行
```

## 其他安装方式

```bash
# curl 一键安装
curl -fsSL https://dolphindb.cn/install-dolphinpi.sh | sh

# 开发者本地安装
git clone ... && cd DolphinPI && npm install -g .
```

## 命令

| 命令 | 功能 |
|------|------|
| `/ddb:config` | 交互式配置 DolphinDB 连接 + DolphinMind 登录 + DashScope Key |
| `/ddb:doctor` | 诊断：配置、DDB 连接、DolphinMind、embedding、记忆库状态 |
| `/ddb:mem` | 查看/统计/裁剪/清空本项目的 DolphinDB 长期记忆 |

### `/ddb:config` 交互流程

**首次配置**，依次输入：
1. DolphinDB 连接 — Host / Port / User / Password
2. 保存位置 — 项目级 (`<cwd>/.dolphinpi/config.json`) 或全局级 (`~/.dolphinpi/config.json`)
3. DolphinMind 登录 — [dolphindb.cn/think](https://dolphindb.cn/think) 账户（手机号 + 密码）→ 自动获取 JWT Token

**已有配置**时显示菜单：Modify DDB | Login Mind | View JSON | Test DDB | Cancel

## LLM 工具

| 工具 | 触发场景 | 功能 |
|------|---------|------|
| `dolphindb_search` | 写代码前 / 报错后 / 询问 API | 从 DolphinDB 官方知识库检索文档，返回 Markdown |
| `dolphindb_execute` | 写完脚本需要验证 | WebSocket 在服务器上执行脚本，返回结果 |
| `ddb_retain` | 用户表达持久偏好 / 项目约定 / 重要决策 | 把一条事实写入 DolphinDB 长期记忆（自动 embedding + 去重，按项目隔离） |
| `ddb_recall` | 开始任务 / 需要回忆偏好或过去决策 | 从 DolphinDB 长期记忆按语义召回相关条目（按 weight 加权） |
| `ddb_reflect` | 综合性问题（项目约定全貌、偏好脉络） | 广检长期记忆并汇总，供综合作答 |
| `ddb_task` | 上下文隔离、可委托的子任务 | 派发给一个全新 DolphinPI 子 agent（子进程 `pi -p`），其过程同样落库 |

> 除了 LLM 主动调用，DolphinPI 还会在**每次提问前自动召回**本项目相关记忆并注入上下文（隐藏消息，不占屏），无需 LLM 显式 `ddb_recall`。

## 架构

```
┌─────────────────────────────────────────────────────────┐
│                      DolphinPI                          │
│                                                         │
│  ┌──────────────────┐  ┌─────────────────────────────┐ │
│  │ dolphindb_search │  │      dolphindb_execute      │ │
│  │                  │  │                             │ │
│  │ HTTP multipart   │  │    WebSocket (dolphindb)    │ │
│  │       ↓          │  │             ↓               │ │
│  │ DolphinMind API  │  │    DolphinDB Server         │ │
│  │ :8007            │  │    ws://host:port           │ │
│  └──────────────────┘  └─────────────────────────────┘ │
└─────────────────────────────────────────────────────────┘
```

**设计决策：**
- RAG 逻辑全部在服务端（DolphinMind）— DolphinPI 只做 HTTP 调用和格式化
- JavaScript 原生连接 — 使用 `dolphindb` npm 包（WebSocket），无 Python 依赖
- 只收集文档，不生成答案 — SSE 流中忽略 LLM 生成的 content，只保留 source 文档片段，最终答案由 pi 的 LLM 生成

## DolphinDB 记忆与过程

DolphinPI 把 agent 的过程与记忆全部写进**你配置的那台 DolphinDB**。首次运行时自动建库建表（幂等），按项目（`cwd`）隔离。

| 库 / 表 | 引擎 | 内容 | 何时写 |
|---------|------|------|--------|
| `dfs://dolphinpi` / `events` | TSDB，按天分区 | 过程流水：每个 turn / 工具调用 / 报错 / token / 延迟 | 各 agent 钩子（缓冲非阻塞写） |
| `dfs://dolphinpi_mem` / `facts` | TSDB，按 project 分区 | 长期记忆：`text` + `DOUBLE[]` embedding | `ddb_retain` / 自动抽取 |
| `dfs://dolphinpi_mem` / `session_models` | TSDB，按 project 分区 | 会话压缩出的 mental model | `session_compact` 时 |

**语义召回**完全在 DolphinDB 服务端用内置 `rowDot` 算余弦相似度，无需向量插件：

```sql
// recall 的核心（查询向量 q 由 DashScope embedding 得到）
select id, text, kind,
       rowDot(embedding, q) \ (sqrt(rowDot(embedding, embedding)) * sqrt(dot(q, q))) as score
from loadTable("dfs://dolphinpi_mem", "facts")
where project_id = <当前项目>, dim = <维度>
order by score desc limit <k>
```

agent 的自我可观测也只是一句 SQL：

```sql
select count(*) as calls, sum(is_error) as errors, sum(output_tokens) as out_tok
from loadTable("dfs://dolphinpi", "events")
where date(ts) = today() group by tool_name
```

> **embedding**：语义记忆需要 DashScope Key（`DASHSCOPE_API_KEY` 或 `/ddb:config` 录入），默认 `text-embedding-v3` / 1024 维。未配置时记忆自动降级为 DolphinDB 全文（关键词）召回，功能不中断。

## 配置

### 配置文件

优先级：**项目级 > 全局级 > 默认值**

```
<cwd>/.dolphinpi/config.json    # 项目级
~/.dolphinpi/config.json        # 全局级
```

```json
{
  "host": "127.0.0.1",
  "port": 8848,
  "username": "admin",
  "password": "123456",
  "dolphinmindToken": "eyJ...",
  "dolphinmindBaseUrl": "https://dolphindb.cn:8007"
}
```

### 环境变量

设置后首次启动自动写入配置文件，跳过 `/ddb:config` 交互：

| 变量 | 用途 |
|------|------|
| `DOLPHINPI_DDB_HOST` | DolphinDB 主机 |
| `DOLPHINPI_DDB_PORT` | DolphinDB 端口 |
| `DOLPHINPI_DDB_USER` | DolphinDB 用户名 |
| `DOLPHINPI_DDB_PASS` | DolphinDB 密码 |
| `DOLPHINPI_DOLPHINMIND_TOKEN` | DolphinMind JWT Token（跳过登录） |
| `DASHSCOPE_API_KEY` | 阿里云 DashScope Key，用于语义记忆 embedding（首次启动写入配置） |
| `DOLPHINPI_EMBED_MODEL` | embedding 模型，默认 `text-embedding-v3` |
| `DOLPHINPI_EMBED_DIMS` | embedding 维度，默认 `1024` |
| `DOLPHINPI_TLS_INSECURE` | 设为 `0` 要求有效证书（默认自动允许自签证书） |

```bash
export DOLPHINPI_DDB_HOST=10.0.0.1
export DOLPHINPI_DDB_PORT=8920
export DOLPHINPI_DDB_USER=admin
export DOLPHINPI_DDB_PASS=123456
export DOLPHINPI_DOLPHINMIND_TOKEN=eyJ...

dolphinpi   # 直接启动，无需 /ddb:config
```

## 项目结构

```
DolphinPI/
├── bin/
│   └── dolphinpi.js                 # CLI 启动器 — TLS + env config + pi 启动
├── install.sh                       # curl 一键安装脚本
├── package.json
├── extensions/dolphinpi/
│   ├── index.ts                     # 主扩展 — 注册工具/命令/钩子（过程埋点+记忆注入）
│   ├── config.ts                    # 配置管理 — DDB / DolphinMind / embedding 解析 + TLS
│   ├── ddb.ts                       # DolphinDB 连接池 — WebSocket 单例
│   ├── store.ts                     # DolphinDB agent-store — 事件流 / 记忆 retain+recall / mental model
│   ├── embed.ts                     # DashScope embedding 客户端（语义记忆）
│   └── dolphinmind.ts               # DolphinMind HTTP 客户端 — 登录 + 检索
└── skills/dolphinpi/
    └── SKILL.md                     # LLM 行为引导 — 何时检索 / 记忆 / 执行
```

### 各模块职责

| 文件 | 行数 | 职责 |
|------|------|------|
| `index.ts` | ~1180 | 注册 6 工具 + 3 命令 + 过程埋点/记忆注入钩子 |
| `config.ts` | ~250 | DolphinDB 连接 + DolphinMind + embedding 配置，TLS 兼容 |
| `ddb.ts` | ~70 | DolphinDB WebSocket 连接池 |
| `store.ts` | ~480 | DolphinDB agent-store：事件流 / 记忆 retain+recall+管理 / mental model |
| `embed.ts` | ~105 | DashScope embedding 客户端 |
| `dolphinmind.ts` | ~400 | DolphinMind 登录 + SSE 流解析 + 文档片段收集 |
| `SKILL.md` | ~90 | LLM 行为指令 |
| `dolphinpi.js` | ~95 | CLI 启动器 |

## 依赖

| 包 | 版本 | 用途 |
|----|------|------|
| `@earendil-works/pi-coding-agent` | >=0.74 | pi 运行时 + 交互终端 |
| `typebox` | (pi 内置) | 工具参数 Schema |
| `dolphindb` | ^3.1.48 | DolphinDB WebSocket 客户端 |

## License

MIT

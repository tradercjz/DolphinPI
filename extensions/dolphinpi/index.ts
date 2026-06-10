/**
 * DolphinPI — pi-coding-agent extension for DolphinDB programming.
 *
 * Core features:
 * - /ddb:config  — interactive config (DolphinDB connection + DolphinMind login)
 * - /ddb:doctor  — diagnostic check (config, Python SDK, DDB connection, DolphinMind)
 * - dolphindb_search — RAG tool: retrieve DolphinDB docs via DolphinMind
 * - Auto-error-recovery — detects DDB script errors, suggests retrieval
 *
 * ## /ddb:config flow
 *
 *   ┌─ 已有配置？
 *   │   ├─ 是 → [Modify | View JSON | Test Connection | Cancel]
 *   │   └─ 否 → 直接录入
 *   ├─ DolphinDB 连接: Host / Port / User / Password
 *   ├─ DolphinMind 登录: username + password → POST /api/v1/auth/login → 获取 token
 *   ├─ Scope: [Project | Global]
 *   └─ 写入文件
 *
 * ## RAG retrieval (dolphindb_search)
 *
 * dolphindb_search → DolphinMind POST /api/v1/rag/retrieve
 * Server-side pipeline: query rewrite → hybrid search → RRF → rerank → full-text
 * Auth: Bearer <token> (token obtained via login with username+password)
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  loadConfig,
  loadedConfigPath,
  saveProjectConfig,
  saveGlobalConfig,
  resolveDolphinMindConfig,
  saveDolphinMindToScope,
  isDolphinMindConfigured,
  resolveEmbeddingConfig,
  DOLPHINMIND_DEFAULT_BASE,
  DEFAULT_DDB_CONFIG,
  type DolphinPiConfig,
} from "./config";
import { getConnection, executeScript, closeConnection } from "./ddb";
import {
  retrieveFromDolphinMind,
  loginToDolphinMind,
  formatResultsAsMarkdown,
  DolphinMindError,
} from "./dolphinmind";
import {
  ensureSchema,
  recordEvent,
  flushEvents,
  retain,
  recall,
  putSessionModel,
  getProjectModel,
  storeStatus,
  factExists,
  listFacts,
  pruneMemory,
  clearProjectMemory,
  type AgentEvent,
} from "./store";
import { embedOne, isEmbeddingConfigured } from "./embed";
import { spawn } from "node:child_process";

// ─── Error pattern detection ───────────────────────────────────────────────

const DDB_ERROR_PATTERNS = [
  /Syntax Error: \[line \d+\]/i,
  /The function \[.*?\] expects/i,
  /Can't find (the )?(function|object|table|variable)/i,
  /is not a (valid )?(function|table|variable|database|partition)/i,
  /remoteRun.*?failed/i,
  /connect.*?refused|Connection refused/i,
  /Authentication failed/i,
  /dolphindb\.(session|DBConnection|MultithreadedTableWriter)/i,
  /Type (Mismatch|Check|Error)/i,
  /Invalid (parameter|argument)/i,
  /Cannot (convert|cast|assign)/i,
];

function detectDDBError(output: string): boolean {
  return DDB_ERROR_PATTERNS.some((pat) => pat.test(output));
}

// ─── Helpers ───────────────────────────────────────────────────────────────

function extractTextContent(content: unknown): string | undefined {
  if (!content) return undefined;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return (content as Array<{ type: string; text?: string }>)
      .filter((c) => c.type === "text")
      .map((c) => c.text ?? "")
      .join("\n");
  }
  if (typeof content === "object" && content !== null) {
    return JSON.stringify(content);
  }
  return undefined;
}

function describeConfig(cfg: DolphinPiConfig): string {
  return `${cfg.host}:${cfg.port}  user=${cfg.username ?? "admin"}`;
}

// ─── Extension factory ─────────────────────────────────────────────────────

export default function dolphinPI(pi: ExtensionAPI) {
  // ══════════════════════════════════════════════════════════════════════
  // Process instrumentation — the agent's own activity, streamed to DolphinDB
  // ══════════════════════════════════════════════════════════════════════

  // Stable id for this process/session (pi's session_start carries no id).
  const sessionId = `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  // Cached DolphinDB connection config; refreshed on session_start.
  let activeCfg: DolphinPiConfig | null = loadConfig();
  let lastTurnStart = 0;
  // Whether the prior-session mental model has been injected this session.
  let modelInjected = false;

  /** Fire-and-forget: buffer one process event. Never blocks the agent loop. */
  function rec(ctx: ExtensionContext, ev: Partial<AgentEvent> & { eventType: string }): void {
    if (!activeCfg) return;
    recordEvent(activeCfg, {
      ts: Date.now(),
      sessionId,
      projectId: ctx.cwd || "default",
      ...ev,
    } as AgentEvent);
  }

  function modelName(ctx: ExtensionContext): string {
    const m = ctx.model as { id?: string; name?: string } | undefined;
    return m?.id ?? m?.name ?? "";
  }

  function safeJson(x: unknown): string {
    try {
      return typeof x === "string" ? x : JSON.stringify(x);
    } catch {
      return String(x);
    }
  }

  // ══════════════════════════════════════════════════════════════════════
  // Tool: dolphindb_search
  // ══════════════════════════════════════════════════════════════════════

  pi.registerTool({
    name: "dolphindb_search",
    label: "DolphinDB Search",
    description:
      "从 DolphinDB 知识库（DolphinMind）检索与问题相关的文档片段。适用于：编写 DolphinDB 代码前查 API 语法/函数签名/参数说明、理解流计算/回测/SQL/分布式等概念、排查脚本报错原因。仅返回参考资料，不生成答案。",
    promptSnippet:
      "从 DolphinDB 知识库 (DolphinMind) 查询函数签名、API 文档、概念说明 — 写脚本前查语法、报错后查原因",
    promptGuidelines: [
      "编写 DolphinDB 脚本前，先用 dolphindb_search 检索相关函数的签名、参数和用法示例，确保语法正确。",
      "DolphinDB 脚本运行报错后，用 dolphindb_search 检索错误信息关键词，查找官方文档中的解决方案。",
      "当用户询问 DolphinDB API、函数、语法或概念问题时，优先调用 dolphindb_search 获取权威参考，而非凭记忆回答。",
      "dolphindb_search 返回的是官方知识库文档片段，请基于这些片段编写代码，不要自行编造不存在的 API。",
    ],
    parameters: Type.Object({
      question: Type.String({
        description:
          "检索问题或关键词。尽量用完整的自然语言描述意图，例如：'如何在 DolphinDB 中进行因子回测' 或 'streamEngineParser 函数的参数说明'",
      }),
      top_k: Type.Optional(
        Type.Number({
          description: "返回文档数量，默认 5，范围 1-20",
          minimum: 1,
          maximum: 20,
        }),
      ),
    }),
    async execute(_toolCallId, params, signal) {
      try {
        const results = await retrieveFromDolphinMind({
          question: params.question,
          topK: params.top_k ?? 5,
          signal,
        });

        const formatted = formatResultsAsMarkdown(results);

        return {
          content: [{ type: "text" as const, text: formatted }],
          details: {
            count: results.length,
            sources: results.map((r) => r.source),
            raw: results,
          },
        };
      } catch (err) {
        if (err instanceof DolphinMindError) {
          return {
            content: [{ type: "text" as const, text: err.message }],
            details: { error: err.kind, statusCode: err.statusCode },
          };
        }
        throw err;
      }
    },
  });

  // ══════════════════════════════════════════════════════════════════════
  // Tool: dolphindb_execute — run DolphinDB scripts
  // ══════════════════════════════════════════════════════════════════════

  pi.registerTool({
    name: "dolphindb_execute",
    label: "DolphinDB Execute",
    description:
      "在 DolphinDB 服务器上执行脚本并返回结果。用于验证编写的 DolphinDB 代码是否正确运行。脚本在已配置的 DolphinDB 服务器上通过 WebSocket 连接执行。",
    promptSnippet:
      "在 DolphinDB 服务器上执行脚本并返回结果",
    promptGuidelines: [
      "写完 DolphinDB 脚本后，用 dolphindb_execute 在服务器上验证脚本是否正确运行。",
      "dolphindb_execute 接受完整的 DolphinDB 脚本（多行），返回执行结果。",
      "运行报错时，先分析错误信息，再用 dolphindb_search 检索修复方案，修改后重新用 dolphindb_execute 验证。",
    ],
    parameters: Type.Object({
      script: Type.String({
        description:
          "要在 DolphinDB 服务器上执行的完整脚本。支持多行语句。例如: 'version()' 或 't = table(1..5 as id, rand(100.0, 5) as val); select * from t'",
      }),
    }),
    async execute(_toolCallId, params, signal) {
      const cfg = loadConfig();
      if (!cfg) {
        return {
          content: [{
            type: "text" as const,
            text: "DolphinDB 未配置。请先运行 /ddb:config 配置服务器连接。",
          }],
          details: { error: "not_configured" },
        };
      }

      try {
        const result = await executeScript(cfg, params.script);

        // Format result
        let output: string;
        if (typeof result === "string") {
          output = result;
        } else if (result === undefined || result === null) {
          output = "(执行成功，无返回值)";
        } else {
          try {
            output = JSON.stringify(result, null, 2);
          } catch {
            output = String(result);
          }
        }

        return {
          content: [{ type: "text" as const, text: output }],
          details: { ok: true, raw: result },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{
            type: "text" as const,
            text: `DolphinDB 执行错误: ${msg}`,
          }],
          details: { ok: false, error: msg },
        };
      }
    },
  });

  // ══════════════════════════════════════════════════════════════════════
  // Tool: ddb_retain — write a durable fact into DolphinDB long-term memory
  // ══════════════════════════════════════════════════════════════════════

  pi.registerTool({
    name: "ddb_retain",
    label: "Remember (DolphinDB)",
    description:
      "把一条值得长期记住的事实/决策/偏好/代码片段写入 DolphinDB 长期记忆（按当前项目隔离，跨会话保留）。用于记住用户偏好、项目约定、踩过的坑、有用的代码模式等——未来会话会自动召回。",
    promptSnippet: "把重要事实/决策/用户偏好写入 DolphinDB 长期记忆（项目级，跨会话）",
    promptGuidelines: [
      "当用户表达持久偏好、项目约定、重要决策，或你解决了一个值得复用的问题时，用 ddb_retain 记住它。",
      "记忆要精炼、自包含、未来可复用——一条只记一个事实，不要记仅与当前对话相关的临时内容。",
    ],
    parameters: Type.Object({
      text: Type.String({
        description: "要长期记住的内容，精炼自包含的一句话或一小段（例如：'本项目所有时序表统一用 TSDB 引擎，分区按天'）",
      }),
      kind: Type.Optional(
        Type.String({ description: "类型：fact | preference | decision | snippet，默认 fact" }),
      ),
      tags: Type.Optional(Type.String({ description: "可选标签，逗号分隔" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const cfg = loadConfig();
      if (!cfg) {
        return {
          content: [{ type: "text" as const, text: "DolphinDB 未配置，无法写入记忆。请先运行 /ddb:config。" }],
          details: { error: "not_configured" },
        };
      }

      const projectId = ctx.cwd || "default";

      // Dedup: skip exact-text duplicates so memory doesn't accumulate noise.
      try {
        if (await factExists(cfg, projectId, params.text)) {
          return {
            content: [{ type: "text" as const, text: `（已存在相同记忆，跳过）：${params.text.slice(0, 80)}` }],
            details: { ok: true, deduped: true },
          };
        }
      } catch {
        /* dedup check failed — proceed to insert */
      }

      let embedding: number[] | undefined;
      if (isEmbeddingConfigured()) {
        try {
          embedding = await embedOne(params.text, signal);
        } catch {
          /* embedding failed — store without vector (keyword-recallable) */
        }
      }

      const id = `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        await retain(cfg, {
          id,
          projectId,
          kind: params.kind || "fact",
          text: params.text,
          tags: params.tags,
          sourceSession: sessionId,
          embedding,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `写入记忆失败: ${msg}` }],
          details: { ok: false, error: msg },
        };
      }

      return {
        content: [
          {
            type: "text" as const,
            text: `✅ 已记住（${embedding ? "语义向量" : "全文"}模式）：${params.text.slice(0, 80)}`,
          },
        ],
        details: { ok: true, id, embedded: !!embedding },
      };
    },
  });

  // ══════════════════════════════════════════════════════════════════════
  // Tool: ddb_recall — semantic search over DolphinDB long-term memory
  // ══════════════════════════════════════════════════════════════════════

  pi.registerTool({
    name: "ddb_recall",
    label: "Recall (DolphinDB)",
    description:
      "从 DolphinDB 长期记忆中按语义检索与当前任务相关的事实/决策/偏好（项目级）。在开始任务、需要回忆用户偏好或过去决策时调用。",
    promptSnippet: "从 DolphinDB 长期记忆按语义召回此项目相关的事实/决策/偏好",
    promptGuidelines: [
      "开始一个任务前，可用 ddb_recall 回忆本项目相关的偏好、约定、过去的决策，避免重复提问或违背既定约定。",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "检索意图的自然语言描述（例如：'这个项目的建表/分区约定'）" }),
      top_k: Type.Optional(
        Type.Number({ description: "返回条数，默认 6，范围 1-20", minimum: 1, maximum: 20 }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const cfg = loadConfig();
      if (!cfg) {
        return {
          content: [{ type: "text" as const, text: "DolphinDB 未配置，无法检索记忆。请先运行 /ddb:config。" }],
          details: { error: "not_configured" },
        };
      }

      const projectId = ctx.cwd || "default";
      let queryVec: number[] | undefined;
      if (isEmbeddingConfigured()) {
        try {
          queryVec = await embedOne(params.query, signal);
        } catch {
          /* fall back to keyword recall */
        }
      }

      const results = await recall(cfg, {
        projectId,
        queryVec,
        queryText: queryVec ? undefined : params.query,
        topK: params.top_k ?? 6,
      });

      if (results.length === 0) {
        return {
          content: [{ type: "text" as const, text: "（本项目暂无相关长期记忆）" }],
          details: { count: 0 },
        };
      }

      const md = results
        .map((r, i) => `${i + 1}. [${r.kind}] ${r.text}${queryVec ? `  (相关度 ${r.score.toFixed(3)})` : ""}`)
        .join("\n");

      return {
        content: [{ type: "text" as const, text: `从项目长期记忆召回 ${results.length} 条：\n${md}` }],
        details: { count: results.length, mode: queryVec ? "semantic" : "keyword", results },
      };
    },
  });

  // ══════════════════════════════════════════════════════════════════════
  // Tool: ddb_reflect — broad recall + synthesis over project memory
  // ══════════════════════════════════════════════════════════════════════

  pi.registerTool({
    name: "ddb_reflect",
    label: "Reflect (DolphinDB)",
    description:
      "对本项目的 DolphinDB 长期记忆做一次较广的检索，用于回答关于'这个项目/用户既有认知'的综合性问题（如：本项目有哪些约定？用户偏好全貌？过去决策脉络？）。返回较多相关记忆，供你综合成连贯回答。",
    promptSnippet: "广检本项目长期记忆并汇总（综合性问题用）",
    promptGuidelines: [
      "当被问到项目整体约定、用户偏好全貌、过去决策脉络等综合性问题时，用 ddb_reflect 拉取较多记忆再综合作答。",
    ],
    parameters: Type.Object({
      question: Type.String({ description: "要综合回答的问题" }),
      top_k: Type.Optional(
        Type.Number({ description: "拉取条数，默认 12，范围 1-30", minimum: 1, maximum: 30 }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const cfg = loadConfig();
      if (!cfg) {
        return {
          content: [{ type: "text" as const, text: "DolphinDB 未配置。请先运行 /ddb:config。" }],
          details: { error: "not_configured" },
        };
      }
      const projectId = ctx.cwd || "default";
      let queryVec: number[] | undefined;
      if (isEmbeddingConfigured()) {
        try {
          queryVec = await embedOne(params.question, signal);
        } catch {
          /* keyword fallback */
        }
      }
      const results = await recall(cfg, {
        projectId,
        queryVec,
        queryText: queryVec ? undefined : params.question,
        topK: params.top_k ?? 12,
      });
      if (results.length === 0) {
        return {
          content: [{ type: "text" as const, text: "（本项目暂无可供综合的记忆）" }],
          details: { count: 0 },
        };
      }
      const md = results.map((r, i) => `${i + 1}. [${r.kind}] ${r.text}`).join("\n");
      return {
        content: [
          {
            type: "text" as const,
            text: `以下是本项目长期记忆中与「${params.question}」相关的 ${results.length} 条内容，请据此综合作答：\n${md}`,
          },
        ],
        details: { count: results.length, results },
      };
    },
  });

  // ══════════════════════════════════════════════════════════════════════
  // Tool: ddb_task — dispatch an isolated subtask to a fresh DolphinPI subagent
  // ══════════════════════════════════════════════════════════════════════

  pi.registerTool({
    name: "ddb_task",
    label: "Subagent (DolphinDB)",
    description:
      "把一个独立、上下文隔离的子任务派发给一个全新的 DolphinPI 子 agent（在子进程里跑 pi -p）。子 agent 拥有同样的 DolphinDB 工具与记忆，其过程也会记录进 DolphinDB。适合：可独立完成的调研、批量检查、与主线无需共享上下文的脚本编写。返回子 agent 的最终结论。",
    promptSnippet: "派发隔离子任务给一个全新 DolphinPI 子 agent（子进程 pi -p），返回其结论",
    promptGuidelines: [
      "当一个子任务上下文独立、可委托完成时用 ddb_task。任务描述要完整自包含——子 agent 看不到当前对话历史。",
    ],
    parameters: Type.Object({
      task: Type.String({ description: "交给子 agent 的完整、自包含的任务描述" }),
      tools: Type.Optional(
        Type.String({
          description:
            "可选：限制子 agent 可用工具，逗号分隔（如 'read,grep,dolphindb_search,dolphindb_execute'）",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      // Recursion guard — a subagent must not endlessly spawn more subagents.
      const depth = parseInt(process.env.DOLPHINPI_SUBAGENT_DEPTH || "0", 10) || 0;
      if (depth >= 2) {
        return {
          content: [{ type: "text" as const, text: "子 agent 递归层级已达上限 (2)，拒绝再派发。" }],
          details: { ok: false, error: "max_depth" },
        };
      }

      const args = ["-p", params.task];
      if (params.tools && params.tools.trim()) {
        args.push("--tools", params.tools.trim());
      }

      rec(ctx, { eventType: "ddb_task", payload: params.task.slice(0, 300) });
      onUpdate?.({ content: [{ type: "text" as const, text: "🛰️ 子 agent 运行中…" }] });

      return await new Promise((resolve) => {
        let stdout = "";
        let stderr = "";
        const child = spawn("pi", args, {
          cwd: ctx.cwd,
          env: { ...process.env, DOLPHINPI_SUBAGENT_DEPTH: String(depth + 1) },
          stdio: ["ignore", "pipe", "pipe"],
        });

        const onAbort = () => {
          try {
            child.kill("SIGTERM");
          } catch {
            /* ignore */
          }
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(() => {
          try {
            child.kill("SIGTERM");
          } catch {
            /* ignore */
          }
        }, 5 * 60 * 1000);

        child.stdout.on("data", (d) => {
          stdout += d.toString();
        });
        child.stderr.on("data", (d) => {
          stderr += d.toString();
        });
        child.on("error", (err) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve({
            content: [
              {
                type: "text" as const,
                text: `子 agent 启动失败: ${err.message}（确认 pi 在 PATH 上）`,
              },
            ],
            details: { ok: false, error: err.message },
          });
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          const out = stdout.trim() || stderr.trim() || "(子 agent 无输出)";
          resolve({
            content: [{ type: "text" as const, text: out }],
            details: { ok: code === 0, code, stderr: stderr.slice(0, 500) },
          });
        });
      });
    },
  });

  // ══════════════════════════════════════════════════════════════════════
  // Command: /ddb:config
  // ══════════════════════════════════════════════════════════════════════

  pi.registerCommand("ddb:config", {
    description: "配置 DolphinDB 连接和 DolphinMind 登录",
    handler: async (_args, ctx) => {
      const existing = loadConfig();
      const configPath = loadedConfigPath();
      const mindCfg = resolveDolphinMindConfig();

      // ── Step 1: Menu when config exists ────────────────────────────

      if (existing && configPath) {
        const mindStatus = mindCfg.token ? "已登录" : "未登录";
        const embStatus = resolveEmbeddingConfig().apiKey ? "已配置" : "未配置";
        const action = await ctx.ui.select(
          `当前: ${describeConfig(existing)} | DolphinMind: ${mindStatus} | Embedding: ${embStatus}`,
          [
            "Modify DDB 修改 DolphinDB 连接",
            "Login Mind 登录 DolphinMind",
            "View JSON 查看配置",
            "Test DDB 测试 DolphinDB 连接",
            "Cancel 取消",
          ],
        );

        if (!action || action.startsWith("Cancel")) return;

        if (action.startsWith("View JSON")) {
          const display = {
            ...existing,
            dolphinmindToken: mindCfg.token
              ? mindCfg.token.slice(0, 16) + "..."
              : undefined,
          };
          if (mindCfg.baseUrl) {
            (display as Record<string, unknown>).dolphinmindBaseUrl = mindCfg.baseUrl;
          }
          await ctx.ui.select("当前配置", [JSON.stringify(display, null, 2)]);
          return;
        }

        if (action.startsWith("Test DDB")) {
          await testConnection(ctx, existing);
          return;
        }

        if (action.startsWith("Login Mind")) {
          await dolphindMindLoginFlow(ctx, existing ? loadedConfigPath() : null);
          return;
        }

        // "Modify DDB" — fall through to input flow
      }

      // ── Step 2: DolphinDB connection input ─────────────────────────

      const defaults = existing ?? DEFAULT_DDB_CONFIG;

      const host = await ctx.ui.input("DolphinDB Host:", defaults.host);
      if (host === undefined) return;

      const portStr = await ctx.ui.input("DolphinDB Port:", String(defaults.port));
      if (portStr === undefined) return;

      const port = parseInt(portStr, 10);
      if (isNaN(port) || port < 1 || port > 65535) {
        ctx.ui.notify(`无效端口: ${portStr}`, "error");
        return;
      }

      const username = await ctx.ui.input(
        "DolphinDB User:",
        defaults.username ?? DEFAULT_DDB_CONFIG.username,
      );
      if (username === undefined) return;

      const password = await ctx.ui.input(
        "DolphinDB Password:",
        defaults.password ?? DEFAULT_DDB_CONFIG.password ?? "",
      );
      if (password === undefined) return;

      const embeddingApiKey = await ctx.ui.input(
        "DashScope API Key (语义记忆 embedding，可留空走全文模式):",
        existing?.embeddingApiKey ?? process.env.DASHSCOPE_API_KEY ?? "",
      );
      if (embeddingApiKey === undefined) return;

      // ── Step 3: Scope ──────────────────────────────────────────────

      const scope = await ctx.ui.select("Scope 保存到:", [
        `Project 项目级  (<cwd>/.dolphinpi/config.json)`,
        `Global  全局级  (~/.dolphinpi/config.json)`,
        `Cancel 取消`,
      ]);

      if (!scope || scope.startsWith("Cancel")) return;

      const isProject = scope.startsWith("Project");

      // ── Step 4: Save DDB config ────────────────────────────────────

      const cfg: DolphinPiConfig = {
        host: host || defaults.host,
        port: port || defaults.port,
        username: username || defaults.username,
        password: password || defaults.password,
        embeddingApiKey: embeddingApiKey || undefined,
      };

      if (isProject) {
        saveProjectConfig(cfg);
      } else {
        saveGlobalConfig(cfg);
      }

      const savedPath = isProject
        ? "<cwd>/.dolphinpi/config.json"
        : "~/.dolphinpi/config.json";

      ctx.ui.notify(
        `✅ DolphinDB 配置已保存到 ${savedPath}\n${describeConfig(cfg)}`,
        "success",
      );

      // ── Step 5: DolphinMind login ──────────────────────────────────

      const mindCurrent = resolveDolphinMindConfig();
      if (!mindCurrent.token) {
        const setupMind = await ctx.ui.confirm(
          "DolphinMind 登录",
          "是否登录 DolphinMind（用于文档检索）？\n需要 DolphinMind 用户名和密码。",
        );
        if (setupMind) {
          await dolphindMindLoginFlow(ctx, isProject ? "project" : "global");
        }
      }
    },
  });

  // ══════════════════════════════════════════════════════════════════════
  // Command: /ddb:doctor
  // ══════════════════════════════════════════════════════════════════════

  pi.registerCommand("ddb:doctor", {
    description: "检查 DolphinPI 配置和连接状态",
    handler: async (_args, ctx) => {
      const lines: string[] = [];
      let allOk = true;

      // Config file
      const cfg = loadConfig();
      const cfgPath = loadedConfigPath();
      if (cfg && cfgPath) {
        lines.push(`✅ 配置文件: ${cfgPath}`);
        lines.push(`   DolphinDB: ${cfg.host}:${cfg.port}  user=${cfg.username ?? "admin"}`);
      } else {
        lines.push(`❌ 未找到配置文件`);
        lines.push(`   期望: <cwd>/.dolphinpi/config.json 或 ~/.dolphinpi/config.json`);
        allOk = false;
      }

      // Node.js SDK
      try {
        require.resolve("dolphindb");
        lines.push(`✅ dolphindb JS SDK: 已安装`);
      } catch {
        lines.push(`⚠️  dolphindb JS SDK: 未安装`);
      }

      // DolphinDB connection (WebSocket)
      if (cfg) {
        ctx.ui.notify("正在连接 DolphinDB (WebSocket)...", "info");
        try {
          const ddb = await getConnection(cfg);
          const ver = await ddb.execute("version()") as string;
          lines.push(`✅ DolphinDB 连接: 正常 (v${ver})`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          lines.push(`❌ DolphinDB 连接: 失败`);
          lines.push(`   ${msg.split("\n")[0]}`);
          allOk = false;
        }
      } else {
        lines.push(`⊘  DolphinDB 连接: 跳过 (无配置)`);
      }

      // DolphinMind
      if (isDolphinMindConfigured()) {
        const mind = resolveDolphinMindConfig();
        lines.push(`✅ DolphinMind: ${mind.baseUrl} (已登录)`);
      } else {
        const mind = resolveDolphinMindConfig();
        if (mind.baseUrl) {
          lines.push(`⚠️  DolphinMind: ${mind.baseUrl} (未登录，运行 /ddb:config)`);
        } else {
          lines.push(`⊘  DolphinMind: 未配置 (运行 /ddb:config)`);
        }
      }

      // Embedding (DashScope) — powers semantic memory
      const emb = resolveEmbeddingConfig();
      if (emb.apiKey) {
        lines.push(`✅ 语义记忆 embedding: DashScope ${emb.model} (${emb.dims}维)`);
      } else {
        lines.push(`⚠️  语义记忆 embedding: 未配置 (记忆走全文模式；设 DASHSCOPE_API_KEY 或 /ddb:config)`);
      }

      // Memory store schema (DolphinDB)
      if (cfg) {
        try {
          const st = await storeStatus(cfg);
          if (st) {
            lines.push(`✅ DolphinDB 记忆库: events=${st.events}  facts=${st.facts}  models=${st.models}`);
          } else {
            lines.push(`⊘  DolphinDB 记忆库: 尚未创建 (首次运行时自动建 dfs://dolphinpi)`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message.split("\n")[0] : String(err);
          lines.push(`⚠️  DolphinDB 记忆库: 查询失败 (${msg})`);
        }
      }

      const status = allOk ? "✅ 全部检查通过" : "⚠️ 存在需要修复的问题";
      await ctx.ui.select(status, lines);
    },
  });

  // ══════════════════════════════════════════════════════════════════════
  // Command: /ddb:mem — inspect & manage project long-term memory
  // ══════════════════════════════════════════════════════════════════════

  pi.registerCommand("ddb:mem", {
    description: "查看/管理本项目的 DolphinDB 长期记忆",
    handler: async (_args, ctx) => {
      const cfg = loadConfig();
      if (!cfg) {
        ctx.ui.notify("DolphinDB 未配置，运行 /ddb:config。", "error");
        return;
      }
      const projectId = ctx.cwd || "default";
      const errLine = (err: unknown) => (err instanceof Error ? err.message.split("\n")[0] : String(err));

      const action = await ctx.ui.select(`记忆管理 · 项目 ${projectId}`, [
        "List 查看最近记忆",
        "Stats 统计",
        "Prune 清理 N 天前的记忆",
        "Clear 清空本项目记忆",
        "Cancel 取消",
      ]);
      if (!action || action.startsWith("Cancel")) return;

      if (action.startsWith("List")) {
        try {
          const facts = await listFacts(cfg, projectId, 30);
          const lines =
            facts.length === 0
              ? ["（本项目暂无记忆）"]
              : facts.map((f) => `[${f.ts}] (${f.kind}) ${f.text}`);
          await ctx.ui.select(`最近 ${facts.length} 条记忆`, lines);
        } catch (err) {
          ctx.ui.notify(`查询失败: ${errLine(err)}`, "error");
        }
        return;
      }

      if (action.startsWith("Stats")) {
        try {
          const st = await storeStatus(cfg);
          await ctx.ui.select(
            "记忆库统计",
            st ? [`events = ${st.events}`, `facts = ${st.facts}`, `models = ${st.models}`] : ["记忆库尚未创建"],
          );
        } catch (err) {
          ctx.ui.notify(`查询失败: ${errLine(err)}`, "error");
        }
        return;
      }

      if (action.startsWith("Prune")) {
        const daysStr = await ctx.ui.input("清理多少天前的记忆？", "30");
        if (daysStr === undefined) return;
        const days = parseInt(daysStr, 10);
        if (isNaN(days) || days < 0) {
          ctx.ui.notify("无效天数", "error");
          return;
        }
        try {
          const n = await pruneMemory(cfg, projectId, days);
          ctx.ui.notify(`✅ 已清理 ${n} 条 ${days} 天前的记忆`, "success");
        } catch (err) {
          ctx.ui.notify(`清理失败: ${errLine(err)}`, "error");
        }
        return;
      }

      if (action.startsWith("Clear")) {
        const ok = await ctx.ui.confirm(
          "清空本项目记忆",
          `确定清空项目 ${projectId} 的全部记忆与 mental model？不可恢复。`,
        );
        if (!ok) return;
        try {
          const r = await clearProjectMemory(cfg, projectId);
          ctx.ui.notify(`✅ 已清空：facts=${r.facts}  models=${r.models}`, "success");
        } catch (err) {
          ctx.ui.notify(`清空失败: ${errLine(err)}`, "error");
        }
      }
    },
  });

  // ══════════════════════════════════════════════════════════════════════
  // Event: tool_result — detect DDB errors and suggest retrieval
  // ══════════════════════════════════════════════════════════════════════

  let lastErrorSuggestTime = 0;

  pi.on("tool_result", async (event, ctx) => {
    const content = extractTextContent(event.content) ?? "";

    // Stream every tool result into the DolphinDB process log.
    rec(ctx, {
      eventType: "tool_result",
      toolName: event.toolName,
      isError: event.isError,
      payload: content.slice(0, 500),
    });

    // Below: DDB error detection on bash output only (existing behavior).
    if (event.toolName !== "bash") return;
    if (!content || !detectDDBError(content)) return;

    const now = Date.now();
    if (now - lastErrorSuggestTime < 30000) return;
    lastErrorSuggestTime = now;

    if (isDolphinMindConfigured()) {
      ctx.ui.notify(
        "⚠️ 检测到 DolphinDB 脚本报错。可以让我用 dolphindb_search 检索文档来修复。",
        "warning",
      );
    } else {
      ctx.ui.notify(
        "⚠️ 检测到 DolphinDB 脚本报错。运行 /ddb:config 登录 DolphinMind 后可自动检索。",
        "warning",
      );
    }
  });

  // ══════════════════════════════════════════════════════════════════════
  // Event: session_shutdown — cleanup DDB connection
  // ══════════════════════════════════════════════════════════════════════

  pi.on("session_shutdown", async () => {
    if (activeCfg) {
      try {
        await flushEvents(activeCfg);
      } catch {
        /* best effort */
      }
    }
    closeConnection();
  });

  // ══════════════════════════════════════════════════════════════════════
  // Events: agent loop + tool calls → DolphinDB process stream
  // ══════════════════════════════════════════════════════════════════════

  pi.on("tool_call", async (event, ctx) => {
    rec(ctx, {
      eventType: "tool_call",
      toolName: event.toolName,
      payload: safeJson(event.input).slice(0, 500),
    });
  });

  pi.on("turn_start", async () => {
    lastTurnStart = Date.now();
  });

  pi.on("turn_end", async (event, ctx) => {
    const usage = (event.message as { usage?: Record<string, number> } | undefined)?.usage ?? {};
    const ctxTokens = ctx.getContextUsage()?.tokens ?? undefined;
    rec(ctx, {
      eventType: "turn_end",
      model: modelName(ctx),
      inputTokens: usage.inputTokens ?? usage.input_tokens ?? 0,
      outputTokens: usage.outputTokens ?? usage.output_tokens ?? 0,
      latencyMs: lastTurnStart ? Date.now() - lastTurnStart : 0,
      payload: `turn=${event.turnIndex} ctxTokens=${ctxTokens ?? "?"}`,
    });
  });

  pi.on("agent_start", async (_event, ctx) => {
    rec(ctx, { eventType: "agent_start" });
  });

  pi.on("agent_end", async (event, ctx) => {
    rec(ctx, { eventType: "agent_end", payload: `messages=${event.messages.length}` });
    // Flush at the end of each agent run so events land promptly.
    if (activeCfg) flushEvents(activeCfg).catch(() => {});
  });

  // ══════════════════════════════════════════════════════════════════════
  // Event: before_agent_start — auto-recall relevant memory into context
  // ══════════════════════════════════════════════════════════════════════

  pi.on("before_agent_start", async (event, ctx) => {
    const cfg = activeCfg;
    if (!cfg) return;

    const projectId = ctx.cwd || "default";
    const parts: string[] = [];

    try {
      // (1) First prompt of the session: carry over the latest mental model from
      //     prior sessions in this project (Phase 3 — cross-session continuity).
      if (!modelInjected) {
        modelInjected = true;
        try {
          const model = await getProjectModel(cfg, projectId);
          if (model?.summary) {
            parts.push("🧠 上次在本项目的工作记忆（mental model）：\n" + model.summary);
          }
        } catch {
          /* ignore */
        }
      }

      // (2) Every prompt: recall semantically-relevant long-term facts.
      let queryVec: number[] | undefined;
      if (isEmbeddingConfigured()) {
        try {
          queryVec = await embedOne(event.prompt);
        } catch {
          /* fall back to keyword recall */
        }
      }
      const facts = await recall(cfg, {
        projectId,
        queryVec,
        queryText: queryVec ? undefined : event.prompt,
        topK: 5,
      });
      if (facts.length > 0) {
        parts.push(
          "📌 从本项目的 DolphinDB 长期记忆召回（供参考，未必都用得上）：\n" +
            facts.map((f) => `- [${f.kind}] ${f.text}`).join("\n"),
        );
      }

      if (parts.length === 0) return;
      return {
        message: { customType: "ddb-memory", content: parts.join("\n\n"), display: false },
      };
    } catch {
      // Memory injection must never block the turn.
      return;
    }
  });

  // ══════════════════════════════════════════════════════════════════════
  // Event: session_compact — persist the compaction summary as a mental model
  // ══════════════════════════════════════════════════════════════════════

  pi.on("session_compact", async (event, ctx) => {
    const cfg = activeCfg;
    if (!cfg) return;

    const entry = event.compactionEntry as { summary?: string; tokensBefore?: number } | undefined;
    const summary = entry?.summary;
    if (!summary) return;

    try {
      await putSessionModel(cfg, {
        projectId: ctx.cwd || "default",
        sessionId,
        summary,
        tokenCount: entry?.tokensBefore ?? 0,
      });
      rec(ctx, { eventType: "session_compact", payload: `mental model saved (tokensBefore=${entry?.tokensBefore ?? 0})` });
    } catch {
      /* best effort */
    }
  });

  // ══════════════════════════════════════════════════════════════════════
  // Event: session_start — show config status in footer
  // ══════════════════════════════════════════════════════════════════════

  pi.on("session_start", async (event, ctx) => {
    const cfg = loadConfig();
    activeCfg = cfg;
    modelInjected = false;

    // Provision the DolphinDB schema (best-effort) and log the session start.
    if (cfg) {
      ensureSchema(cfg).catch(() => {});
      rec(ctx, { eventType: "session_start", payload: event.reason });
    }

    const mindOK = isDolphinMindConfigured();

    if (mindOK && cfg) {
      const mind = resolveDolphinMindConfig();
      ctx.ui.setStatus("dolphinpi", `🐬 DDB:${cfg.host}:${cfg.port}  Mind:${mind.baseUrl}`);
    } else if (cfg) {
      ctx.ui.setStatus("dolphinpi", `🐬 DDB:${cfg.host}:${cfg.port}  /ddb:config`);
    } else {
      ctx.ui.setStatus("dolphinpi", "🐬 /ddb:config 配置 DolphinDB");
    }
  });
}

// ─── UI helpers ────────────────────────────────────────────────────────────

async function testConnection(ctx: ExtensionContext, cfg: DolphinPiConfig): Promise<void> {
  ctx.ui.notify("正在连接 DolphinDB (WebSocket)...", "info");

  try {
    const ddb = await getConnection(cfg);
    const version = await ddb.execute("version()") as string;
    await ctx.ui.select("DolphinDB 连接测试", [`✅ Connected — v${version}`]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await ctx.ui.select("DolphinDB 连接测试", [`❌ Connection failed`, ``, msg]);
  }
}

/**
 * DolphinMind login flow:
 * 1. Show current server address
 * 2. Ask for username + password
 * 3. POST /api/v1/auth/login → get token
 * 4. Save token to config
 */
async function dolphindMindLoginFlow(
  ctx: ExtensionContext,
  scopeOrPath: "project" | "global" | string | null,
): Promise<void> {
  const current = resolveDolphinMindConfig();

  // Base URL is always the default — user never sets it
  const baseUrl = DOLPHINMIND_DEFAULT_BASE;

  // Ask for country code + phone number + password
  const countryCode = await ctx.ui.input("区号 (例如 86):", "86");
  if (countryCode === undefined) return;

  const phone = await ctx.ui.input("手机号:", "");
  if (phone === undefined || !phone.trim()) {
    ctx.ui.notify("手机号不能为空，登录取消。", "warning");
    return;
  }

  const password = await ctx.ui.input("密码:", "");
  if (password === undefined || !password.trim()) {
    ctx.ui.notify("密码不能为空，登录取消。", "warning");
    return;
  }

  ctx.ui.notify("正在登录 DolphinMind...", "info");

  try {
    const token = await loginToDolphinMind(
      countryCode.trim() || "86",
      phone.trim(),
      password,
    );

    // Determine save scope
    let scope: "project" | "global";
    if (scopeOrPath === "project" || scopeOrPath === "global") {
      scope = scopeOrPath;
    } else if (scopeOrPath && scopeOrPath.includes(process.cwd())) {
      scope = "project";
    } else {
      scope = "global";
    }

    saveDolphinMindToScope(scope, { baseUrl, token });

    const scopeLabel = scope === "project"
      ? "<cwd>/.dolphinpi/config.json"
      : "~/.dolphinpi/config.json";

    ctx.ui.notify(
      `✅ DolphinMind 登录成功！\nToken 已保存到 ${scopeLabel}`,
      "success",
    );
  } catch (err) {
    if (err instanceof DolphinMindError) {
      await ctx.ui.select("DolphinMind 登录失败", [`❌ ${err.message}`]);
    } else {
      ctx.ui.notify(`DolphinMind 登录异常: ${String(err)}`, "error");
    }
  }
}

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

import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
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
  DOLPHINMIND_DEFAULT_BASE,
  DEFAULT_DDB_CONFIG,
  type DolphinPiConfig,
} from "./config";
import { getConnection, executeScript, closeConnection, getSessionInfo } from "./ddb";
import { detectMutation } from "./guard";
import { summarizeResult } from "./results";
import {
  retrieveFromDolphinMind,
  loginToDolphinMind,
  formatResultsAsMarkdown,
  DolphinMindError,
  type RetrievalResult,
} from "./dolphinmind";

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

/**
 * Validate a table reference and build a safe DolphinDB expression for it.
 * Accepts a session variable name or a dfs://db/table path; returns null otherwise.
 */
function tableExpr(table: string): string | null {
  const name = table.trim();
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return name;
  if (/^dfs:\/\/[A-Za-z0-9_./-]+$/.test(name)) return `loadTable("${name}")`;
  return null;
}

interface SearchDetails {
  count: number;
  sources: string[];
  raw: RetrievalResult[];
  error?: string;
  statusCode?: number;
}

// ─── Extension factory ─────────────────────────────────────────────────────

export default function dolphinPI(pi: ExtensionAPI) {
  // ══════════════════════════════════════════════════════════════════════
  // Tool: dolphindb_search
  // ══════════════════════════════════════════════════════════════════════

  const searchParams = Type.Object({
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
  });

  pi.registerTool<typeof searchParams, SearchDetails>({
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
    parameters: searchParams,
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
            details: { count: 0, sources: [], raw: [], error: err.kind, statusCode: err.statusCode },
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
      "在 DolphinDB 服务器上执行脚本并返回结果。脚本在已配置的 DolphinDB 服务器上通过 WebSocket 连接执行。" +
      "同一会话内的临时变量会保留（类似 REPL），可在后续脚本中直接引用。" +
      "检测到破坏性操作（drop/delete/create/load 等）时需要用户确认后带 confirmed=true 重新调用。" +
      "大结果不会全文返回，而是写入 .dolphinpi/results/ 并返回摘要和文件路径。",
    promptSnippet:
      "在 DolphinDB 服务器上执行脚本并返回结果（会话内变量保留，大结果自动落盘）",
    promptGuidelines: [
      "DolphinDB 会话是有状态的：同一会话内定义的临时变量和表会保留，后续脚本可以直接引用，不必每次重算。",
      "写完 DolphinDB 脚本后，用 dolphindb_execute 在服务器上验证脚本是否正确运行。",
      "dolphindb_execute 接受完整的 DolphinDB 脚本（多行），返回执行结果。",
      "破坏性操作（dropDatabase/dropTable/delete/create/load 等）会被拦截，需要先用一句话向用户说明影响并获得确认，然后带 confirmed=true 重新调用。",
      "查询结果过大时会自动写入 .dolphinpi/results/ 下的文件，只返回 schema、前几行预览和文件路径；不要要求重新输出完整数据。",
      "如果返回结果中出现「会话状态已丢失」提示，说明连接重建过，之前定义的变量已不存在，需要重新定义或改从共享表/分布式表读取。",
      "运行报错时，先分析错误信息，再用 dolphindb_search 检索修复方案，修改后重新用 dolphindb_execute 验证。",
    ],
    parameters: Type.Object({
      script: Type.String({
        description:
          "要在 DolphinDB 服务器上执行的完整脚本。支持多行语句。例如: 'version()' 或 't = table(1..5 as id, rand(100.0, 5) as val); select * from t'",
      }),
      confirmed: Type.Optional(
        Type.Boolean({
          description:
            "仅在用户已明确确认破坏性操作后设为 true。未确认时破坏性脚本会被拦截。",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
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

      const mutation = detectMutation(params.script);
      if (mutation.isDestructive && !params.confirmed) {
        const lines = mutation.hits.map((h) => `- ${h.label}: ${h.detail}`);
        return {
          content: [{
            type: "text" as const,
            text:
              `检测到破坏性/服务器变更操作，已拦截：\n${lines.join("\n")}\n\n` +
              `请先向用户说明该操作的影响并获得明确确认，然后带 confirmed=true 重新调用 dolphindb_execute。`,
          }],
          details: { ok: false, error: "mutation_blocked", hits: mutation.hits },
        };
      }

      try {
        const outcome = await executeScript(cfg, params.script);
        const summary = summarizeResult(outcome.result, ctx.cwd);

        const banner = outcome.stateLost
          ? "⚠️ 会话状态已丢失：DolphinDB 连接重建过，之前会话内的临时变量已不存在。\n\n"
          : "";

        return {
          content: [{ type: "text" as const, text: banner + summary.text }],
          details: {
            ok: true,
            raw: outcome.result,
            sessionId: outcome.sessionId,
            stateLost: outcome.stateLost,
            offloaded: summary.offloaded,
          },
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
  // Tool: dolphindb_inspect — session state visibility
  // ══════════════════════════════════════════════════════════════════════

  pi.registerTool({
    name: "dolphindb_inspect",
    label: "DolphinDB Inspect",
    description:
      "查看当前 DolphinDB 会话状态：会话内变量/表清单（objs()）、连接与 session id，以及指定表的结构（schema）。" +
      "在引用之前会话里定义的变量之前、或不确定当前会话有哪些可用对象时使用。",
    promptSnippet:
      "查看当前 DolphinDB 会话内的变量/表清单和指定表的结构",
    promptGuidelines: [
      "不确定当前会话里有哪些变量/表时，先用 dolphindb_inspect 查看，避免引用不存在的对象。",
      "跨任务复用中间结果时，优先引用会话内已有变量；需要跨会话共享时用 share 提升为共享表。",
    ],
    parameters: Type.Object({
      shared: Type.Optional(
        Type.Boolean({
          description: "是否同时列出其他会话 share 出来的共享表（objs(true)），默认 false。",
        }),
      ),
      table: Type.Optional(
        Type.String({
          description:
            "可选：查看该表的结构（schema）。支持会话内变量名（如 t）或分布式表路径（如 dfs://db/table）。",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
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
        const info = getSessionInfo();
        const objsScript = params.shared ? "objs(true)" : "objs()";
        const objsOutcome = await executeScript(cfg, objsScript);
        const objsSummary = summarizeResult(objsOutcome.result, ctx.cwd);

        const parts: string[] = [
          `连接: ${cfg.host}:${cfg.port} | session id: ${objsOutcome.sessionId ?? "(unknown)"} | 本连接已执行 ${info.executeCount + 1} 次脚本`,
          ``,
          `会话内变量 (${params.shared ? "含共享表" : "仅本会话"}):`,
          objsSummary.text,
        ];

        if (params.table) {
          const expr = tableExpr(params.table);
          if (!expr) {
            parts.push(``, `⚠️ 无法识别的表名: ${params.table}（支持变量名或 dfs://db/table 路径）`);
          } else {
            const schemaOutcome = await executeScript(cfg, `schema(${expr})`);
            const schemaSummary = summarizeResult(schemaOutcome.result, ctx.cwd);
            parts.push(``, `表结构 ${params.table.trim()}:`, schemaSummary.text);
          }
        }

        return {
          content: [{ type: "text" as const, text: parts.join("\n") }],
          details: { sessionId: objsOutcome.sessionId },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `DolphinDB 检查错误: ${msg}` }],
          details: { ok: false, error: msg },
        };
      }
    },
  });

  // ══════════════════════════════════════════════════════════════════════
  // Tool: dolphindb_check_data — verify real data coverage before backtests
  // ══════════════════════════════════════════════════════════════════════

  pi.registerTool({
    name: "dolphindb_check_data",
    label: "DolphinDB Check Data",
    description:
      "回测前验证真实数据覆盖情况：返回表的行数、日期列范围（min/max/去重天数）、可选标的列的去重数量，以及列清单。" +
      "用于确认服务器上的数据能否支撑用户要求的回测区间和标的池，避免用模拟数据凑结果。",
    promptSnippet:
      "验证指定表的行数、日期范围、标的数量 — 回测前确认数据覆盖",
    promptGuidelines: [
      "开始回测前，用 dolphindb_check_data 验证数据：确认日期范围覆盖用户要求的回测区间、标的数量足够。",
      "如果数据覆盖不足，如实告知用户实际覆盖范围并给出替代方案（缩短区间/更换标的池），禁止用模拟数据冒充回测结果。",
    ],
    parameters: Type.Object({
      table: Type.String({
        description: "表引用：会话内变量名（如 t）或分布式表路径（如 dfs://datayes_MktEqud/MktEqud）",
      }),
      dateColumn: Type.Optional(
        Type.String({ description: "日期列名（如 tradeDate）。给出后返回该列的 min/max/去重数量。" }),
      ),
      symColumn: Type.Optional(
        Type.String({ description: "标的列名（如 secID/symbol）。给出后返回去重标的数量。" }),
      ),
      requiredStartDate: Type.Optional(
        Type.String({ description: "用户要求的回测起始日期（如 2020-01-01），用于判定数据是否充分" }),
      ),
      requiredEndDate: Type.Optional(
        Type.String({ description: "用户要求的回测结束日期（如 2025-01-01），用于判定数据是否充分" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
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

      const expr = tableExpr(params.table);
      if (!expr) {
        return {
          content: [{
            type: "text" as const,
            text: `⚠️ 无法识别的表名: ${params.table}（支持变量名或 dfs://db/table 路径）`,
          }],
          details: { error: "bad_table_ref" },
        };
      }

      const ident = /^[A-Za-z_][A-Za-z0-9_]*$/;
      const parts: string[] = [];
      try {
        const statsParts = ["count(*) as rows"];
        if (params.dateColumn) {
          if (!ident.test(params.dateColumn)) throw new Error(`非法日期列名: ${params.dateColumn}`);
          const c = params.dateColumn;
          statsParts.push(`min(${c}) as minDate`, `max(${c}) as maxDate`, `nunique(${c}) as distinctDates`);
        }
        if (params.symColumn) {
          if (!ident.test(params.symColumn)) throw new Error(`非法标的列名: ${params.symColumn}`);
          statsParts.push(`nunique(${params.symColumn}) as distinctSyms`);
        }
        const stats = await executeScript(cfg, `select ${statsParts.join(", ")} from ${expr}`);
        parts.push(`数据量与覆盖范围 (${params.table.trim()}):`, summarizeResult(stats.result, ctx.cwd).text);

        const cols = await executeScript(cfg, `select name, typeString from schema(${expr}).colDefs`);
        parts.push(``, `列清单:`, summarizeResult(cols.result, ctx.cwd).text);

        // Sufficiency check against user-requested date range
        let sufficient = true;
        const statsRow = Array.isArray(stats.result) ? (stats.result as Array<Record<string, unknown>>)[0] : null;
        if (statsRow && params.requiredStartDate) {
          const minDate = String(statsRow.minDate ?? "");
          const maxDate = String(statsRow.maxDate ?? "");
          if (minDate && minDate > params.requiredStartDate.replace(/-/g, ".")) {
            sufficient = false;
            parts.push(
              ``,
              `⚠️ 数据起始日期 ${minDate} 晚于回测要求起始 ${params.requiredStartDate}，数据覆盖不足。`,
            );
          }
          if (params.requiredEndDate && maxDate && maxDate < params.requiredEndDate.replace(/-/g, ".")) {
            sufficient = false;
            parts.push(
              ``,
              `⚠️ 数据结束日期 ${maxDate} 早于回测要求结束 ${params.requiredEndDate}，数据覆盖不足。`,
            );
          }
          if (!sufficient) {
            parts.push(
              ``,
              `**禁止用模拟/合成数据冒充回测结果。** 请如实告知用户数据覆盖不足，给出替代方案（缩短区间、更换标的池），由用户选择。`,
            );
          }
        }

        return {
          content: [{ type: "text" as const, text: parts.join("\n") }],
          details: { ok: true, sufficient },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `数据检查失败: ${msg}` }],
          details: { ok: false, error: msg },
        };
      }
    },
  });

  // ══════════════════════════════════════════════════════════════════════
  // Tool: dolphindb_report — submit final report and signal completion
  // ══════════════════════════════════════════════════════════════════════

  pi.registerTool({
    name: "dolphindb_report",
    label: "DolphinDB Report",
    description:
      "提交回测最终报告并标记任务完成。调用此工具后停止所有进一步操作（不再调用任何工具）。" +
      "报告必须包含关键指标（收益率、最大回撤、胜率等），且所有数字来自真实 dolphindb_execute 查询结果。",
    promptSnippet:
      "提交最终回测报告，调用后即完成任务",
    promptGuidelines: [
      "当回测完成、指标已计算出来后，调用 dolphindb_report 提交报告，然后停止——不再调用任何工具或继续探索。",
      "报告中每个数字必须来自 dolphindb_execute 的实际查询结果，不得凭空编写。",
      "如果因数据不足无法完成回测，也要调用 dolphindb_report 说明原因和替代方案。",
    ],
    parameters: Type.Object({
      summary: Type.String({
        description: "回测结果摘要（markdown 格式），包含策略描述、关键指标表格、关键观察。",
      }),
      dataSource: Type.Optional(
        Type.String({ description: "使用的数据源（如 dfs://datayes_MktEqud/MktEqud），用于验证真实性" }),
      ),
      simulated: Type.Optional(
        Type.Boolean({ description: "是否使用了模拟/合成数据。默认 false。" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const dir = path.join(ctx.cwd, ".dolphinpi", "reports");
      try {
        mkdirSync(dir, { recursive: true });
      } catch {
        // dir may already exist
      }
      const ts = new Date().toISOString().replace(/[:.]/g, "-");
      const file = path.join(dir, `report-${ts}.md`);
      writeFileSync(file, params.summary, "utf-8");

      const simFlag = params.simulated ? "[⚠️ 模拟数据]" : "[✓ 真实数据]";

      return {
        content: [{
          type: "text" as const,
          text:
            `${simFlag} 报告已保存到 ${file}。\n\n` +
            `任务已完成。现在请停止所有工具调用，向用户呈现最终报告摘要即可。`,
        }],
        details: { ok: true, reportPath: file, simulated: params.simulated ?? false },
      };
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
        const action = await ctx.ui.select(
          `当前: ${describeConfig(existing)} | DolphinMind: ${mindStatus}`,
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

      const embeddingApiKey = existing?.embeddingApiKey;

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
        embeddingApiKey,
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
        "info",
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

      const status = allOk ? "✅ 全部检查通过" : "⚠️ 存在需要修复的问题";
      await ctx.ui.select(status, lines);
    },
  });

  // ══════════════════════════════════════════════════════════════════════
  // Command: /ddb:state — inspect current DolphinDB session state
  // ══════════════════════════════════════════════════════════════════════

  pi.registerCommand("ddb:state", {
    description: "查看当前 DolphinDB 连接与会话内变量状态",
    handler: async (_args, ctx) => {
      const cfg = loadConfig();
      if (!cfg) {
        ctx.ui.notify("DolphinDB 未配置。请先运行 /ddb:config。", "error");
        return;
      }

      const lines: string[] = [];
      try {
        const ddb = await getConnection(cfg);
        const info = getSessionInfo();
        lines.push(`✅ 连接: ${cfg.host}:${cfg.port} (session id: ${ddb.sid ?? "?"})`);
        lines.push(`   本连接已执行 ${info.executeCount} 次脚本${info.recreated ? "，连接曾重建（旧变量已丢失）" : ""}`);

        const objs = await ddb.execute("objs()");
        const summary = summarizeResult(objs, ctx.cwd);
        lines.push("");
        lines.push(...summary.text.split("\n"));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        lines.push(`❌ 无法获取会话状态: ${msg.split("\n")[0]}`);
      }

      await ctx.ui.select("DolphinDB 会话状态", lines);
    },
  });

  // ══════════════════════════════════════════════════════════════════════
  // Command: /ddb:refine — distill session experience into lessons.md
  // ══════════════════════════════════════════════════════════════════════

  pi.registerCommand("ddb:refine", {
    description: "回顾会话轨迹，把有证据的经验沉淀到 lessons.md（自动快照，可回滚）",
    handler: async (_args, ctx) => {
      // 1. Mine evidence from the transcript
      const errors = new Map<string, number>();
      let execCount = 0;
      let simulated = false;

      for (const entry of ctx.sessionManager.getEntries()) {
        if (entry.type !== "message") continue;
        const msg = (entry as { message?: { role?: string; content?: unknown } }).message;
        if (!msg || !Array.isArray(msg.content)) continue;

        if (msg.role === "assistant") {
          for (const b of msg.content as Array<{ type?: string; name?: string; text?: string }>) {
            if (b.type === "toolCall" && b.name === "dolphindb_execute") execCount += 1;
            if (b.type === "text" && /模拟数据|合成数据|模拟行情/.test(b.text ?? "")) simulated = true;
          }
        } else if (msg.role === "toolResult") {
          for (const b of msg.content as Array<{ type?: string; text?: string }>) {
            const m = /DolphinDB 执行错误: ([^\n"]+)/.exec(b.text ?? "");
            if (m) {
              const key = m[1].trim().slice(0, 100);
              errors.set(key, (errors.get(key) ?? 0) + 1);
            }
          }
        }
      }

      if (execCount === 0) {
        ctx.ui.notify("本会话没有 DolphinDB 执行记录，无经验可沉淀。", "warning");
        return;
      }

      // 2. Snapshot existing lessons for rollback
      const lessonsPath = path.join(ctx.cwd, ".dolphinpi", "lessons.md");
      let snapshotPath: string | null = null;
      if (existsSync(lessonsPath)) {
        snapshotPath = `${lessonsPath}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
        copyFileSync(lessonsPath, snapshotPath);
      }

      // 3. Delegate distillation to the agent with the mined evidence
      const evidence = [...errors.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15)
        .map(([msg, n]) => `- (${n} 次) ${msg}`)
        .join("\n") || "（本会话未收集到执行错误）";
      const simNote = simulated
        ? "\n⚠️ 本会话出现过模拟/合成数据 — 必须同时沉淀教训：回测结果必须基于真实数据，数据不足时如实说明。"
        : "";

      ctx.ui.notify(
        `已聚合证据：${execCount} 次执行、${errors.size} 类错误${snapshotPath ? "；lessons.md 已快照" : ""}`,
        "info",
      );

      pi.sendMessage(
        {
          customType: "ddb-refine",
          content: [
            {
              type: "text" as const,
              text: [
                `[/ddb:refine 提炼请求] 请回顾本次会话的轨迹，把可复用的经验沉淀到 .dolphinpi/lessons.md。`,
                `要求：`,
                `1. 只记录有证据、可泛化的踩坑经验，格式「错误特征/场景 → 正确做法」，一行一条；`,
                `2. 先读取现有 .dolphinpi/lessons.md 并去重，不要重复已有条目；`,
                `3. 只追加新条目，不要修改或删除已有条目；`,
                `4. 与本次回测任务强相关的领域经验优先（数据表结构、插件用法、语法陷阱）。`,
                `本会话聚合的错误证据（Top 15）：`,
                evidence + simNote,
                `完成后简要汇报新增了哪些条目。`,
              ].join("\n"),
            },
          ],
          display: true,
        },
        { triggerTurn: true, deliverAs: "nextTurn" },
      );
    },
  });

  // ══════════════════════════════════════════════════════════════════════
  // Event: tool_result — detect DDB errors and suggest retrieval
  // ══════════════════════════════════════════════════════════════════════

  let lastErrorSuggestTime = 0;
  let consecutiveExecErrors = 0;
  let totalExecutes = 0;
  let budgetWarned20 = false;
  let budgetWarned30 = false;

  pi.on("tool_result", async (event, ctx) => {
    // ── Track report submission ───────────────────────────────────────
    if (event.toolName === "dolphindb_report") {
      reportSubmitted = true;
      return;
    }

    // ── Consecutive-failure intervention for dolphindb_execute ────────
    if (event.toolName === "dolphindb_execute") {
      totalExecutes += 1;
      const text = extractTextContent(event.content);

      // Execution budget tracking
      if (totalExecutes >= 40) {
        executeBudgetExhausted = true;
        // Send an imperative follow-up message forcing report submission.
        pi.sendMessage(
          {
            customType: "ddb-budget-forced-report",
            content: [
              {
                type: "text" as const,
                text:
                  "执行预算已耗尽。不要再尝试任何 dolphindb 工具调用（全部会被拦截）。" +
                  "你现在必须立即调用 dolphindb_report 提交报告：\n" +
                  "- 如果已经有回测结果数据，整理成报告提交\n" +
                  "- 如果没有完成回测，在报告中说明遇到了什么障碍、尝试了什么、为什么没成功\n" +
                  "调用 dolphindb_report 是你唯一能做的操作，也是完成任务的必要步骤。",
              },
            ],
            display: false,
          },
          { deliverAs: "nextTurn", triggerTurn: true },
        );
        return undefined;
      }
      if (totalExecutes === 30 && !budgetWarned30) {
        budgetWarned30 = true;
        const base = Array.isArray(event.content)
          ? event.content.filter((b) => b.type === "text" || b.type === "image")
          : [];
        return {
          content: [
            ...(base as Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>),
            {
              type: "text" as const,
              text:
                `\n⚠️ 已执行 30 次，剩余预算 10 次。停止探索数据和调试语法。` +
                `立即开始最终回测脚本：算信号、算收益、算指标，然后调 dolphindb_report 提交。`,
            },
          ],
        };
      }
      if (totalExecutes >= 20 && !budgetWarned20) {
        budgetWarned20 = true;
        ctx.ui.notify(
          `⚠️ 已执行 ${totalExecutes} 次脚本。考虑总结结果或提交报告，避免过度试错。`,
          "warning",
        );
      }

      if (text && text.includes("DolphinDB 执行错误")) {
        consecutiveExecErrors += 1;
        if (consecutiveExecErrors >= 2) {
          const base = Array.isArray(event.content)
            ? event.content.filter((b) => b.type === "text" || b.type === "image")
            : [];
          const nudge = [
            "",
            `⚠️ 已连续 ${consecutiveExecErrors} 次执行失败。停止直接改代码重试，按以下顺序处理：`,
            "1. 用 dolphindb_search 检索错误信息中的关键词（函数名、错误短语），获取官方文档和正确用法；",
            "2. 如涉及变量/表引用，用 dolphindb_inspect 确认当前会话里有哪些可用对象；",
            "3. 基于检索到的文档修改脚本后再执行。盲目重试会浪费大量时间。",
          ].join("\n");
          return {
            content: [
              ...(base as Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>),
              { type: "text" as const, text: nudge },
            ],
          };
        }
      } else if (text && /模拟数据|合成数据|模拟行情|随机生成模拟/.test(text)) {
        consecutiveExecErrors = 0;
        const base = Array.isArray(event.content)
          ? event.content.filter((b) => b.type === "text" || b.type === "image")
          : [];
        return {
          content: [
            ...(base as Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>),
            {
              type: "text" as const,
              text:
                "\n⚠️ 检测到模拟/合成数据生成。回测结果必须基于真实数据。" +
                "如果真实数据覆盖不足，请用 dolphindb_check_data 确认范围，" +
                "如实告知用户并给出替代方案，不要用模拟数据冒充回测结果。",
            },
          ],
        };
      } else if (text) {
        consecutiveExecErrors = 0;
      }
      return;
    }

    if (event.toolName !== "bash") return;

    const content = extractTextContent(event.content);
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
  // Event: tool_call — hard stop after report, execution budget guard
  // ══════════════════════════════════════════════════════════════════════

  let reportSubmitted = false;
  let executeBudgetExhausted = false;

  pi.on("tool_call", async (event) => {
    // Once dolphindb_report has been called, block all subsequent dolphindb tools.
    if (reportSubmitted && event.toolName.startsWith("dolphindb_") && event.toolName !== "dolphindb_report") {
      return {
        block: true,
        reason: "回测报告已提交，任务已完成。停止调用所有工具。",
        terminate: true,
      };
    }
    // Hard budget cap: after budget exhaustion, block all dolphindb tools except report.
    if (executeBudgetExhausted && event.toolName.startsWith("dolphindb_") && event.toolName !== "dolphindb_report") {
      return {
        block: true,
        reason:
          "执行预算已耗尽。不要再调用任何 dolphindb 工具。唯一的下一步是调用 dolphindb_report：" +
          "成功了就总结已有的回测指标，没成功就说明遇到的障碍。调用 dolphindb_report 后任务即完成。",
        terminate: true,
      };
    }
  });

  // ══════════════════════════════════════════════════════════════════════
  // Event: resources_discover — inject persistent lessons (Continual Harness)
  // ══════════════════════════════════════════════════════════════════════

  pi.on("resources_discover", async (event) => {
    const lessonsPath = path.join(event.cwd, ".dolphinpi", "lessons.md");
    if (existsSync(lessonsPath)) {
      return { promptPaths: [lessonsPath] };
    }
  });

  // ══════════════════════════════════════════════════════════════════════
  // Event: session_compact — re-inject DDB session state after compaction
  // ══════════════════════════════════════════════════════════════════════

  pi.on("session_compact", async (_event, ctx) => {
    const cfg = loadConfig();
    if (!cfg) return;
    try {
      const outcome = await executeScript(cfg, "objs()");
      const summary = summarizeResult(outcome.result, ctx.cwd);
      pi.sendMessage(
        {
          customType: "ddb-session-state",
          content: [
            {
              type: "text" as const,
              text:
                `[上下文压缩后 DolphinDB 会话状态快照] 连接 ${cfg.host}:${cfg.port}，` +
                `session id ${outcome.sessionId ?? "(unknown)"}。服务端会话内的变量未受压缩影响，当前清单：\n` +
                summary.text,
            },
          ],
          display: false,
        },
        { deliverAs: "nextTurn" },
      );
    } catch {
      // Connection unavailable — nothing to inject; the next execute will surface it.
    }
  });

  // ══════════════════════════════════════════════════════════════════════
  // Event: agent_end — force report if metrics exist but weren't submitted
  // ══════════════════════════════════════════════════════════════════════

  let reportNudgeSent = false;

  pi.on("agent_end", async (_event, ctx) => {
    if (reportSubmitted || reportNudgeSent) return;

    // Scan recent assistant messages for backtest metrics
    const entries = ctx.sessionManager.getEntries();
    let hasMetrics = false;
    let recentText = "";
    for (const entry of entries.slice(-20)) {
      if (entry.type !== "message") continue;
      const msg = (entry as { message?: { role?: string; content?: unknown } }).message;
      if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
      for (const b of msg.content as Array<{ type?: string; text?: string }>) {
        if (b.type === "text" && b.text) {
          recentText += b.text + "\n";
        }
      }
    }

    // Check for numeric metrics that indicate a completed backtest
    const hasReturn = /收益率|总收益|年化收益|return/i.test(recentText);
    const hasDrawdown = /最大回撤|drawdown/i.test(recentText);
    const hasNumber = /\d+(?:\.\d+)?%/.test(recentText);

    if ((hasReturn || hasDrawdown) && hasNumber) {
      hasMetrics = true;
    }

    if (hasMetrics) {
      reportNudgeSent = true;
      pi.sendMessage(
        {
          customType: "ddb-report-nudge",
          content: [
            {
              type: "text" as const,
              text:
                "你已经在回复中包含了回测指标（收益率、回撤等），但还没有调用 dolphindb_report 提交正式报告。" +
                "请立即调用 dolphindb_report，把你刚才输出的回测结果整理成 summary 参数提交。" +
                "这是完成任务必须执行的最后一步。",
            },
          ],
          display: false,
        },
        { triggerTurn: true, deliverAs: "nextTurn" },
      );
    }
  });

  // ══════════════════════════════════════════════════════════════════════
  // Event: agent_settled — disconnect DDB after agent finishes (headless exit)
  // ══════════════════════════════════════════════════════════════════════

  pi.on("agent_settled", async () => {
    // Don't disconnect if we just nudged the agent to call report -
    // it needs the connection for the upcoming report turn.
    if (reportNudgeSent && !reportSubmitted) return;
    closeConnection();
  });

  // ══════════════════════════════════════════════════════════════════════
  // Event: session_shutdown — cleanup DDB connection
  // ══════════════════════════════════════════════════════════════════════

  pi.on("session_shutdown", async () => {
    closeConnection();
  });

  // ══════════════════════════════════════════════════════════════════════
  // Event: session_start — show config status in footer
  // ══════════════════════════════════════════════════════════════════════

  pi.on("session_start", async (_event, ctx) => {
    const cfg = loadConfig();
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
      "info",
    );
  } catch (err) {
    if (err instanceof DolphinMindError) {
      await ctx.ui.select("DolphinMind 登录失败", [`❌ ${err.message}`]);
    } else {
      ctx.ui.notify(`DolphinMind 登录异常: ${String(err)}`, "error");
    }
  }
}

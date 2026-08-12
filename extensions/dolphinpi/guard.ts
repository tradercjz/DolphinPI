/**
 * Mutation guard: heuristic detection of destructive / server-mutating
 * operations in DolphinDB scripts.
 *
 * Heuristic only — it operates on comment-stripped source text and can
 * false-positive on strings containing keywords. A `confirmed` flag on the
 * execute tool bypasses the gate after the user has approved.
 */

interface DestructivePattern {
  pattern: RegExp;
  label: string;
  detail: string;
}

const DESTRUCTIVE_PATTERNS: DestructivePattern[] = [
  { pattern: /\bdropDatabase\s*\(/i, label: "dropDatabase", detail: "删除分布式数据库" },
  { pattern: /\bdropTable\s*\(/i, label: "dropTable", detail: "删除分布式表" },
  { pattern: /\bdropStreamTable\s*\(/i, label: "dropStreamTable", detail: "删除流表" },
  {
    pattern: /\bdrop[A-Za-z]*(Engine|Aggregator)\s*\(/i,
    label: "drop*Engine/Aggregator",
    detail: "销毁流计算引擎",
  },
  { pattern: /\bdropPartition\s*\(/i, label: "dropPartition", detail: "删除分区" },
  { pattern: /\bremovePartition\s*\(/i, label: "removePartition", detail: "移除分区副本" },
  { pattern: /\bkill\s*\(/i, label: "kill", detail: "终止服务器上的作业" },
  { pattern: /\bclearAllCache\s*\(/i, label: "clearAllCache", detail: "清空服务器缓存" },
  { pattern: /\bundef\s*\(/i, label: "undef", detail: "释放变量/共享表" },
  {
    pattern: /\bcreateDatabase\s*\(/i,
    label: "createDatabase",
    detail: "在服务器上创建分布式数据库",
  },
  {
    pattern: /\bcreatePartitionedTable\s*\(/i,
    label: "createPartitionedTable",
    detail: "在服务器上创建分布式表",
  },
  {
    pattern: /\bcreateStreamTable\s*\(/i,
    label: "createStreamTable",
    detail: "创建持久化流表",
  },
  { pattern: /\bsaveTable\s*\(/i, label: "saveTable", detail: "写入服务器磁盘" },
  { pattern: /\bsaveText\s*\(/i, label: "saveText", detail: "写入服务器磁盘" },
  {
    pattern: /\bdelete\s+(?:\*\s+)?from\b/i,
    label: "delete from",
    detail: "删除表数据",
  },
  {
    pattern: /\bupdate\b[^;]*\bset\b/i,
    label: "update ... set",
    detail: "更新表数据",
  },
  {
    pattern: /\bloadDatabase\s*\(/i,
    label: "loadDatabase",
    detail: "加载整个分布式数据库到内存（内存占用可能很大）",
  },
  {
    pattern: /\bloadTextEx\s*\(/i,
    label: "loadTextEx",
    detail: "加载大文本文件到内存（内存占用可能很大）",
  },
];

/** Strip // line comments and /* block comments *\/ (best effort). */
function stripComments(script: string): string {
  return script
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
}

/**
 * Neutralize namespace-qualified calls such as `Backtest::dropBacktestEngine(`.
 * Plugin functions manage plugin-internal in-memory objects and are not
 * server-destructive, so they must not trigger the guard.
 */
function stripNamespacedCalls(script: string): string {
  return script.replace(/\b[A-Za-z_][A-Za-z0-9_]*(::[A-Za-z_][A-Za-z0-9_]*)+\s*\(/g, "plugin_call(");
}

export interface MutationCheck {
  hits: Array<{ label: string; detail: string }>;
  isDestructive: boolean;
}

export function detectMutation(script: string): MutationCheck {
  const stripped = stripNamespacedCalls(stripComments(script));
  const hits: Array<{ label: string; detail: string }> = [];
  for (const { pattern, label, detail } of DESTRUCTIVE_PATTERNS) {
    if (pattern.test(stripped)) {
      hits.push({ label, detail });
    }
  }
  return { hits, isDestructive: hits.length > 0 };
}

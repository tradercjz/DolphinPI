#!/usr/bin/env node
/**
 * DolphinPI CLI launcher — 一键启动 DolphinDB 智能编程助手。
 *
 * 自动处理：
 *   1. TLS 自签证书（DolphinMind）
 *   2. 环境变量 → 配置文件自动生成
 *   3. pi 扩展注册
 *   4. 启动 pi
 *
 * 用法：
 *   dolphinpi                  # 启动交互模式
 *   dolphinpi --help           # 传递参数给 pi
 *   dolphinpi -c               # 继续上次会话
 */

const {
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} = require("node:fs");
const { homedir } = require("node:os");
const { join, dirname } = require("node:path");
const { spawnSync } = require("node:child_process");

// ─── 1. TLS: DolphinMind 自签证书自动放行 ──────────────────────────────

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

// ─── 2. 首次启动：环境变量 → 配置文件 ──────────────────────────────────

const CONFIG_DIR = join(homedir(), ".dolphinpi");
const CONFIG_FILE = join(CONFIG_DIR, "config.json");

if (!existsSync(CONFIG_FILE)) {
  const host = process.env.DOLPHINPI_DDB_HOST || "";
  const portRaw = process.env.DOLPHINPI_DDB_PORT || "";
  const port = portRaw ? parseInt(portRaw, 10) : 0;
  const username = process.env.DOLPHINPI_DDB_USER || "";
  const password = process.env.DOLPHINPI_DDB_PASS || "";
  const token = process.env.DOLPHINPI_DOLPHINMIND_TOKEN || "";
  const dashscope = process.env.DASHSCOPE_API_KEY || process.env.DOLPHINPI_DASHSCOPE_KEY || "";

  const hasDDB = !!host;
  const hasMind = !!token;
  const hasEmbed = !!dashscope;

  if (hasDDB || hasMind || hasEmbed) {
    const cfg = {};
    if (hasDDB) {
      cfg.host = host;
      if (port && !isNaN(port)) cfg.port = port;
      if (username) cfg.username = username;
      if (password) cfg.password = password;
    }
    if (hasMind) {
      cfg.dolphinmindToken = token;
      cfg.dolphinmindBaseUrl =
        process.env.DOLPHINPI_DOLPHINMIND_BASE || "https://dolphindb.cn:8007";
    }
    if (hasEmbed) {
      cfg.embeddingApiKey = dashscope;
    }

    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o755 });
    writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  }
}

// ─── 3. 注册扩展到 pi ──────────────────────────────────────────────────
// pi >=0.78 的资源发现根目录是 agentDir（默认 ~/.pi/agent，可被
// PI_CODING_AGENT_DIR 覆盖），扩展/skill 必须放在其下的
// extensions/ 与 skills/ 子目录。

const PKG_DIR = join(__dirname, "..");
const PI_AGENT_DIR =
  process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");

function isSymlink(p) {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch (_e) {
    return false;
  }
}

function ensureSymlink(target, linkPath) {
  // 已是指向 target 的软链则跳过；指向别处（如旧版本安装路径）则重建
  if (isSymlink(linkPath)) {
    try {
      if (readlinkSync(linkPath) === target) return;
      unlinkSync(linkPath);
    } catch (_e) {
      return;
    }
  } else if (existsSync(linkPath)) {
    return; // 用户自己的真实目录，不动
  }
  mkdirSync(dirname(linkPath), { recursive: true, mode: 0o755 });
  try {
    symlinkSync(target, linkPath, "dir");
  } catch (_e) {
    // Already exists (race) or platform doesn't support symlinks — non-fatal
  }
}

function removeStaleSymlink(linkPath, target) {
  // 清理旧版本错误建在 ~/.pi/{extensions,skills} 下的软链
  if (isSymlink(linkPath)) {
    try {
      if (readlinkSync(linkPath) === target) unlinkSync(linkPath);
    } catch (_e) {
      // non-fatal
    }
  }
}

const EXT_SRC = join(PKG_DIR, "extensions", "dolphinpi");
const SKILL_SRC = join(PKG_DIR, "skills", "dolphinpi");

ensureSymlink(EXT_SRC, join(PI_AGENT_DIR, "extensions", "dolphinpi"));
ensureSymlink(SKILL_SRC, join(PI_AGENT_DIR, "skills", "dolphinpi"));

removeStaleSymlink(join(homedir(), ".pi", "extensions", "dolphinpi"), EXT_SRC);
removeStaleSymlink(join(homedir(), ".pi", "skills", "dolphinpi"), SKILL_SRC);

// ─── 4. 启动 pi ────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const result = spawnSync("pi", args, { stdio: "inherit" });

process.exit(result.status ?? result.signal ? 1 : 0);

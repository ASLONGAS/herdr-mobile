import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CommandHintItem } from './types.js';

interface BuiltinCommandDef {
  name: string;
  description: string;
  argsHint?: string;
  interactive?: boolean;
}

const BUILTIN_SLASH_COMMANDS: Record<string, BuiltinCommandDef[]> = {
  claude: [
    { name: 'model', description: 'Switch Claude model', argsHint: '[model]', interactive: true },
    { name: 'compact', description: 'Compact conversation context', argsHint: '[focus]' },
    { name: 'clear', description: 'Clear conversation history' },
    { name: 'status', description: 'Show session, account & version status', interactive: true },
    { name: 'cost', description: 'Show token usage and session cost' },
    { name: 'context', description: 'Visualize current context usage' },
    { name: 'resume', description: 'Resume a previous conversation', interactive: true },
    { name: 'plan', description: 'Enter or toggle plan mode' },
    { name: 'fast', description: 'Toggle fast output mode' },
    { name: 'review', description: 'Review current diff or PR', argsHint: '[target]' },
    { name: 'mcp', description: 'Inspect & manage MCP servers', interactive: true },
    { name: 'memory', description: 'View or edit CLAUDE.md memory', interactive: true },
    { name: 'permissions', description: 'Manage tool permissions', interactive: true },
    { name: 'config', description: 'Open Claude Code settings', interactive: true },
    { name: 'login', description: 'Sign in or switch account', interactive: true },
    { name: 'init', description: 'Initialize CLAUDE.md in this repo' },
    { name: 'doctor', description: 'Diagnose installation & environment' },
    { name: 'help', description: 'Show available commands & shortcuts', interactive: true },
  ],
  codex: [
    { name: 'model', description: 'Switch Codex model & reasoning effort', interactive: true },
    { name: 'approvals', description: 'Configure approval mode', interactive: true },
    { name: 'permissions', description: 'Configure sandbox & approval preset', interactive: true },
    { name: 'compact', description: 'Summarize history to free context' },
    { name: 'new', description: 'Start a fresh conversation' },
    { name: 'resume', description: 'Resume a saved session', interactive: true },
    { name: 'review', description: 'Review current changes', argsHint: '[instructions]' },
    { name: 'diff', description: 'Show git diff including untracked files' },
    { name: 'status', description: 'Show session config & token usage' },
    { name: 'mcp', description: 'List configured MCP tools' },
    { name: 'skills', description: 'Browse available skills ($skill)', interactive: true },
    { name: 'plan', description: 'Switch to planning mode' },
    { name: 'fast', description: 'Toggle fast mode' },
    { name: 'init', description: 'Create AGENTS.md scaffold' },
    { name: 'help', description: 'Show available commands' },
    { name: 'logout', description: 'Sign out of Codex' },
  ],
  copilot: [
    { name: 'model', description: 'Switch Copilot model', argsHint: '[model]', interactive: true },
    { name: 'help', description: 'Show Copilot CLI commands', interactive: true },
    { name: 'clear', description: 'Clear conversation history' },
    { name: 'compact', description: 'Compact conversation context' },
    { name: 'context', description: 'Show context window breakdown' },
    { name: 'usage', description: 'Show session token & premium usage' },
    { name: 'mcp', description: 'Manage MCP servers', interactive: true },
    { name: 'diff', description: 'Review local git changes' },
    { name: 'review', description: 'Run code review on changes' },
    { name: 'session', description: 'Show current session info' },
    { name: 'cwd', description: 'Change working directory', argsHint: '<path>' },
    { name: 'add-dir', description: 'Add directory to allowed paths', argsHint: '<path>' },
    { name: 'login', description: 'Sign in to GitHub Copilot', interactive: true },
    { name: 'logout', description: 'Sign out of GitHub Copilot' },
  ],
  gemini: [
    { name: 'model', description: 'Switch Gemini model', interactive: true },
    { name: 'help', description: 'Show Gemini CLI commands', interactive: true },
    { name: 'clear', description: 'Clear screen and conversation' },
    { name: 'compress', description: 'Compress chat history to save context' },
    { name: 'chat', description: 'Save or resume chat checkpoints', argsHint: '<save|resume|list>' },
    { name: 'memory', description: 'Inspect or refresh GEMINI.md memory', argsHint: '<show|refresh>' },
    { name: 'mcp', description: 'List configured MCP servers & tools' },
    { name: 'stats', description: 'Show session token & latency stats' },
    { name: 'tools', description: 'List available Gemini CLI tools' },
    { name: 'settings', description: 'Open Gemini CLI settings', interactive: true },
    { name: 'auth', description: 'Switch authentication method', interactive: true },
    { name: 'theme', description: 'Change TUI color theme', interactive: true },
    { name: 'about', description: 'Show Gemini CLI version info' },
  ],
  pi: [
    { name: 'model', description: 'Switch provider & model', argsHint: '[search]', interactive: true },
    { name: 'login', description: 'Log into an AI provider (OAuth/API key)', interactive: true },
    { name: 'logout', description: 'Remove saved provider credentials', interactive: true },
    { name: 'hotkeys', description: 'Show keyboard shortcuts & slash commands' },
    { name: 'help', description: 'Show Pi help & available commands' },
    { name: 'new', description: 'Start a new Pi session' },
    { name: 'resume', description: 'Resume a previous Pi session', interactive: true },
    { name: 'compact', description: 'Compact conversation history', argsHint: '[instructions]' },
    { name: 'tree', description: 'Browse & branch session tree', interactive: true },
    { name: 'fork', description: 'Fork session from an earlier turn', interactive: true },
    { name: 'settings', description: 'Open Pi settings', interactive: true },
    { name: 'scoped-models', description: 'Choose models for Ctrl+P cycling', interactive: true },
    { name: 'name', description: 'Set display name for this session', argsHint: '<name>' },
    { name: 'export', description: 'Export session to HTML', argsHint: '[path]' },
    { name: 'reload', description: 'Reload skills, extensions & prompts' },
    { name: 'quit', description: 'Exit Pi' },
  ],
  opencode: [
    { name: 'models', description: 'Switch AI model', interactive: true },
    { name: 'model', description: 'Switch AI model', interactive: true },
    { name: 'connect', description: 'Add or configure an AI provider', interactive: true },
    { name: 'help', description: 'Show OpenCode help dialog', interactive: true },
    { name: 'new', description: 'Start a new session' },
    { name: 'sessions', description: 'Switch between saved sessions', interactive: true },
    { name: 'compact', description: 'Compact session context' },
    { name: 'undo', description: 'Undo last assistant changes' },
    { name: 'redo', description: 'Redo undone changes' },
    { name: 'init', description: 'Generate AGENTS.md for this project' },
    { name: 'share', description: 'Share current session link' },
    { name: 'themes', description: 'Change TUI color theme', interactive: true },
    { name: 'status', description: 'Show provider & MCP status', interactive: true },
    { name: 'exit', description: 'Exit OpenCode' },
  ],
};

const DEFAULT_SLASH_COMMANDS: BuiltinCommandDef[] = [
  { name: 'model', description: 'Switch AI model', interactive: true },
  { name: 'help', description: 'Show available commands', interactive: true },
  { name: 'status', description: 'Show session status' },
  { name: 'compact', description: 'Compact conversation context' },
  { name: 'clear', description: 'Clear conversation history' },
  { name: 'new', description: 'Start a new session' },
  { name: 'login', description: 'Sign in to provider', interactive: true },
];

interface DiscoveredSkill {
  name: string;
  description: string;
  source: 'skill' | 'custom';
}

interface CacheEntry {
  ts: number;
  items: CommandHintItem[];
}

const CATALOG_CACHE_TTL_MS = 60_000;
const MAX_SCANNED_ITEMS = 160;
const catalogCache = new Map<string, CacheEntry>();

export function clearCommandCatalogCache(): void {
  catalogCache.clear();
}

export function parseSkillFrontmatter(raw: string): { name?: string; description?: string } {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return {};
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx === -1) return {};
  const block = normalized.slice(4, endIdx);
  const lines = block.split('\n');

  let name: string | undefined;
  let description: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = line.match(/^(name|description)\s*:\s*(.*)$/i);
    if (!match) continue;
    const key = match[1].toLowerCase();
    let val = match[2].trim();

    // Support YAML folded/literal block scalars (> or |)
    if (val === '>' || val === '|' || val === '>-' || val === '|-') {
      const folded: string[] = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
        i += 1;
        folded.push(lines[i].trim());
      }
      val = folded.join(' ').trim();
    } else if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1).trim();
    }

    if (key === 'name' && val) {
      name = val;
    } else if (key === 'description' && val) {
      description = val;
    }
  }

  return { name, description };
}

function shortenDescription(desc: string | undefined, fallback: string): string {
  const clean = (desc ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return fallback;
  return clean.length > 110 ? `${clean.slice(0, 109)}…` : clean;
}

async function readHeadSafe(filePath: string, maxBytes = 2048): Promise<string | null> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

const SCAN_CONCURRENCY = 16;

async function scanSkillsDirectory(
  dirPath: string,
  seen: Map<string, DiscoveredSkill>,
): Promise<void> {
  if (seen.size >= MAX_SCANNED_ITEMS) return;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  const dirs = entries.filter(
    (entry) => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink()),
  );

  for (let offset = 0; offset < dirs.length && seen.size < MAX_SCANNED_ITEMS; offset += SCAN_CONCURRENCY) {
    const batch = dirs.slice(offset, offset + SCAN_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (entry) => {
        const head = await readHeadSafe(path.join(dirPath, entry.name, 'SKILL.md'));
        return { entry, head };
      }),
    );

    for (const { entry, head } of results) {
      if (seen.size >= MAX_SCANNED_ITEMS) break;
      if (head === null) continue;
      const meta = parseSkillFrontmatter(head);
      const rawName = (meta.name || entry.name).trim();
      if (!rawName || /\s/.test(rawName)) continue;
      const key = rawName.toLowerCase();
      if (seen.has(key)) continue;

      seen.set(key, {
        name: rawName,
        description: shortenDescription(meta.description, 'Local skill'),
        source: 'skill',
      });
    }
  }
}

async function scanMarkdownCommandsDirectory(
  dirPath: string,
  seen: Map<string, DiscoveredSkill>,
): Promise<void> {
  if (seen.size >= MAX_SCANNED_ITEMS) return;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  const files = entries.filter(
    (entry) => entry.isFile() && entry.name.endsWith('.md') && !entry.name.startsWith('.'),
  );

  for (let offset = 0; offset < files.length && seen.size < MAX_SCANNED_ITEMS; offset += SCAN_CONCURRENCY) {
    const batch = files.slice(offset, offset + SCAN_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (entry) => {
        const cmdName = entry.name.slice(0, -3).trim();
        if (!cmdName || /\s/.test(cmdName) || seen.has(cmdName.toLowerCase())) {
          return null;
        }
        const head = await readHeadSafe(path.join(dirPath, entry.name));
        return { cmdName, head };
      }),
    );

    for (const item of results) {
      if (!item || seen.size >= MAX_SCANNED_ITEMS) continue;
      const key = item.cmdName.toLowerCase();
      if (seen.has(key)) continue;

      const meta = item.head ? parseSkillFrontmatter(item.head) : {};
      let desc = meta.description;
      if (!desc && item.head) {
        const firstLine = item.head
          .replace(/^---[\s\S]*?---\s*/, '')
          .split(/\r?\n/)
          .map((l) => l.replace(/^#+\s*/, '').trim())
          .find(Boolean);
        desc = firstLine;
      }

      seen.set(key, {
        name: item.cmdName,
        description: shortenDescription(desc, 'Custom command'),
        source: 'custom',
      });
    }
  }
}

export interface DiscoverCommandsOptions {
  agent?: string;
  cwd?: string;
  includeLocalSkills?: boolean;
  homeDir?: string;
}

function normalizeAgentKey(agent?: string): string {
  const raw = (agent ?? '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.includes('claude')) return 'claude';
  if (raw.includes('codex')) return 'codex';
  if (raw.includes('copilot')) return 'copilot';
  if (raw.includes('gemini')) return 'gemini';
  if (raw === 'pi' || raw === 'π') return 'pi';
  if (raw.includes('opencode') || raw.includes('open-code')) return 'opencode';
  return raw;
}

export async function discoverAgentCommands(
  options: DiscoverCommandsOptions = {},
): Promise<CommandHintItem[]> {
  const agentKey = normalizeAgentKey(options.agent);
  const cwd = (options.cwd ?? '').trim();
  const includeLocalSkills = options.includeLocalSkills ?? true;
  const homeDir = options.homeDir ?? os.homedir();
  const cacheKey = `${agentKey}::${cwd}::${includeLocalSkills ? homeDir : 'remote'}`;

  const cached = catalogCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CATALOG_CACHE_TTL_MS) {
    return cached.items;
  }

  const builtins = BUILTIN_SLASH_COMMANDS[agentKey] ?? DEFAULT_SLASH_COMMANDS;
  const slashSeen = new Set<string>();
  const items: CommandHintItem[] = [];

  for (const def of builtins) {
    const key = def.name.toLowerCase();
    if (slashSeen.has(key)) continue;
    slashSeen.add(key);
    items.push({
      trigger: '/',
      name: def.name,
      command: `/${def.name}`,
      description: def.description,
      ...(def.argsHint ? { argsHint: def.argsHint } : {}),
      source: 'builtin',
      ...(def.interactive ? { interactive: true } : {}),
    });
  }

  if (includeLocalSkills) {
    const discovered = new Map<string, DiscoveredSkill>();

    // Project-local commands & skills take precedence over user-global ones
    if (cwd) {
      await scanMarkdownCommandsDirectory(path.join(cwd, '.claude', 'commands'), discovered);
      await scanSkillsDirectory(path.join(cwd, '.claude', 'skills'), discovered);
      await scanSkillsDirectory(path.join(cwd, '.agents', 'skills'), discovered);
      await scanSkillsDirectory(path.join(cwd, '.codex', 'skills'), discovered);
    }

    await scanMarkdownCommandsDirectory(path.join(homeDir, '.claude', 'commands'), discovered);
    await scanSkillsDirectory(path.join(homeDir, '.claude', 'skills'), discovered);
    await scanSkillsDirectory(path.join(homeDir, '.codex', 'skills'), discovered);
    await scanSkillsDirectory(path.join(homeDir, '.agents', 'skills'), discovered);

    const sortedSkills = Array.from(discovered.values()).sort((a, b) =>
      a.name.localeCompare(b.name),
    );

    // Expose discovered skills & custom commands under '/' (skipping builtin name collisions)
    for (const skill of sortedSkills) {
      const key = skill.name.toLowerCase();
      if (!slashSeen.has(key)) {
        slashSeen.add(key);
        items.push({
          trigger: '/',
          name: skill.name,
          command: `/${skill.name}`,
          description: skill.description,
          source: skill.source,
        });
      }
    }

    // Expose discovered skills under '$' (native Codex CLI skill trigger, also usable in other agents)
    for (const skill of sortedSkills) {
      items.push({
        trigger: '$',
        name: skill.name,
        command: `$${skill.name}`,
        description: skill.description,
        source: skill.source,
      });
    }
  }

  catalogCache.set(cacheKey, { ts: Date.now(), items });
  return items;
}

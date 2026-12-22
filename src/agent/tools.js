/**
 * Tool Registry — central hub for all agent tools.
 *
 * Inspired by Hermes Agent's ToolRegistry pattern.
 * Each tool has a name, JSON schema (OpenAI function-calling format), and an async handler.
 *
 * Usage:
 *   import { registry } from './agent/tools';
 *   registry.register({ name: 'my_tool', schema, handler });
 *   const result = await registry.dispatch('my_tool', { arg: 'value' }, agentContext);
 */

import {
  clearMemory,
  deleteMemoryEntry,
  listMemoryEntries,
  upsertMemoryEntry,
} from './memory.js';
import {
  isSkillEnabled,
  readSkill,
  searchSkills,
  writeSkill,
  writeSkillReference,
} from './skills.js';
import { wakeupDelayToSeconds } from './wakeup.js';
import { truncateMiddle } from './toolObservation.js';
import { buildFileEditResult } from './fileEdit.js';
import { formatSkills } from './skillCore.js';
import {
  ABSOLUTE_READ_FILE_MAX_BYTES,
  DEFAULT_READ_FILE_MAX_BYTES,
  TOOL_PARAMETER_SCHEMAS,
  formatCommandResult,
} from './toolSchemas.js';
import { formatBytes, imageMimeFromPath, splitFilePath } from '../utils/misc.js';
import {
  E2B_AGENT_ID,
  executeCommand,
  getCommand,
  listFiles,
  readFileText,
  startCommand,
  stopCommand,
  waitCommand,
  writeFile,
  proxyWebFetch,
  proxyWebSearch,
} from '../models/agent.js';
import {
  fetchWebPage,
  formatWebPageForModel,
} from './webFetch.js';
import search, {
  formatSearchResults,
  runWebSearch,
} from '../models/search.js';
import {
  getAgentFileInfo,
  listAgentFiles,
  readAgentFile,
  writeAgentFile,
} from '../vfs/opfs.js';
import config from '../config/config.js';
import llm from '../models/llm.js';
import { listAgents } from '../agents/agents.js';
import { SPAWN_AGENT_TOOL, spawnAgents } from './spawnAgent.js';

const ABSOLUTE_IMAGE_MAX_SOURCE_BYTES = 25 * 1024 * 1024;
const TOOL_RESULT_MAX_CHARS = 80_000;

// ─── Registry singleton ─────────────────────────────────────────────────────

const _tools = new Map();

export const registry = {
  /** Register a tool. */
  register(tool) {
    _tools.set(tool.name, {
      category: 'general',
      readOnly: false,
      parallelSafe: false,
      ...tool,
    });
  },

  /** Get a tool by name. */
  get(name) {
    return _tools.get(name) || null;
  },

  /** Get all registered tools as an array. */
  getAll() {
    return Array.from(_tools.values());
  },

  /** Get tool schemas for LLM request (OpenAI function-calling format). */
  getSchemas() {
    return Array.from(_tools.values()).map((t) => ({
      name: t.name,
      description: t.schema.description,
      parameters: t.schema.parameters,
    }));
  },

  /** Dispatch a tool call by name with arguments. */
  async dispatch(name, args, context) {
    const tool = _tools.get(name);
    if (!tool) {
      throw new Error(`Unknown tool: ${name}`);
    }
    if (!isToolEnabled(name)) {
      throw new Error(`Tool disabled: ${name}`);
    }
    if (tool.checkAvailable && !tool.checkAvailable(context)) {
      throw new Error(`Tool not available: ${name}`);
    }
    const validation = validateToolArgs(tool, args);
    if (!validation.ok) {
      throw new Error(`Invalid arguments for ${name}: ${validation.message}`);
    }
    const result = await tool.handler(validation.args, context);
    return capToolResult(result);
  },

  /** Whether a tool can safely run concurrently with other parallel-safe calls. */
  canRunInParallel(name) {
    return _tools.get(name)?.parallelSafe === true;
  },

  /** Check if any tools are registered. */
  hasTools() {
    return _tools.size > 0;
  },
};

// ─── Tool enablement ───────────────────────────────────────────────────────

export function getDisabledTools() {
  const disabled = config.get('tools.disabled') || [];
  return new Set(disabled);
}

export async function setToolEnabled(name, enabled) {
  const disabledSet = getDisabledTools();
  if (enabled) {
    disabledSet.delete(name);
  } else {
    disabledSet.add(name);
  }
  await config.set('tools.disabled', Array.from(disabledSet));
}

export function isToolEnabled(name) {
  return !getDisabledTools().has(name);
}

export function listAllTools() {
  const disabledSet = getDisabledTools();
  return registry.getAll().map((tool) => ({
    name: tool.name,
    description: tool.schema.description,
    category: tool.category,
    readOnly: tool.readOnly,
    enabled: !disabledSet.has(tool.name),
  }));
}

export function getEnabledToolSchemas(context = {}) {
  const disabledSet = getDisabledTools();
  return registry
    .getAll()
    .filter((tool) => !disabledSet.has(tool.name))
    .filter((tool) => !tool.checkAvailable || tool.checkAvailable(context))
    .map((tool) => ({
      name: tool.name,
      description: tool.schema.description,
      parameters: tool.schema.parameters,
    }));
}

function validateToolArgs(tool, args) {
  const schema = tool.schema?.parameters || {};
  const value = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {};
  if (value._raw) {
    return { ok: false, message: 'arguments were not valid JSON' };
  }

  const properties = schema.properties || {};
  const required = schema.required || [];
  for (const name of required) {
    if (value[name] === undefined || value[name] === null) {
      return { ok: false, message: `missing required property "${name}"` };
    }
  }

  if (schema.additionalProperties === false) {
    const allowed = new Set(Object.keys(properties));
    for (const name of Object.keys(value)) {
      if (!allowed.has(name)) {
        delete value[name];
      }
    }
  }

  for (const [name, prop] of Object.entries(properties)) {
    if (value[name] === undefined || value[name] === null) continue;
    const actual = Array.isArray(value[name]) ? 'array' : typeof value[name];
    const expected = prop.type;
    if (expected === 'integer') {
      if (!Number.isInteger(Number(value[name]))) {
        return { ok: false, message: `"${name}" must be an integer` };
      }
      value[name] = Number(value[name]);
    } else if (expected === 'number') {
      if (!Number.isFinite(Number(value[name]))) {
        return { ok: false, message: `"${name}" must be a number` };
      }
      value[name] = Number(value[name]);
    } else if (expected && expected !== actual) {
      return { ok: false, message: `"${name}" must be ${expected}` };
    }
    if (prop.enum && !prop.enum.includes(value[name])) {
      return { ok: false, message: `"${name}" must be one of ${prop.enum.join(', ')}` };
    }
  }

  return { ok: true, args: value };
}

function capToolResult(result) {
  const text = typeof result === 'string'
    ? result
    : result == null
      ? ''
      : JSON.stringify(result, null, 2);
  if (text.length <= TOOL_RESULT_MAX_CHARS) return text;
  return truncateMiddle(text, TOOL_RESULT_MAX_CHARS, 'tool result truncated');
}

// ─── Built-in tools ─────────────────────────────────────────────────────────

function clampReadLimit(maxBytes) {
  const parsed = Number(maxBytes);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_READ_FILE_MAX_BYTES;
  return Math.min(Math.floor(parsed), ABSOLUTE_READ_FILE_MAX_BYTES);
}

function oversizedFileMessage(path, size, maxBytes, readToolName, listToolName) {
  const nextStep = listToolName === 'list_sandbox_files'
    ? 'For sandbox files, use execute_command with a targeted command such as sed/head/tail to read a smaller range.'
    : 'For active-agent browser files, use a smaller file, select/copy a smaller excerpt, or explicitly copy the needed content into the sandbox before using shell commands.';
  return [
    `Refusing to read ${path}: file is ${formatBytes(size)}, which exceeds the ${readToolName} safety limit of ${formatBytes(maxBytes)}.`,
    `Use ${listToolName} to inspect metadata. ${nextStep}`,
  ].join('\n');
}

async function findSandboxListedFile(path, ctx) {
  const { parent, name } = splitFilePath(path);
  const listing = await listFiles(parent, ctx?.agentUrl, { signal: ctx?.signal });
  const entries = Array.isArray(listing) ? listing : listing?.children;
  return entries?.find((entry) => entry.name === name) || null;
}

function rethrowIfToolAborted(error, signal) {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
}

/** Web tools can route through a real agent server; E2B exposes no proxy. */
function canProxyThroughAgentServer(ctx) {
  return Boolean(ctx?.agentUrl && ctx.agentUrl !== E2B_AGENT_ID);
}

async function assertReadableFileSize(path, maxBytes, lookupEntry, readToolName, listToolName) {
  const entry = await lookupEntry().catch(() => null);

  if (!entry) return null;
  if (entry.type === 'directory') return `Cannot read ${path}: it is a directory.`;
  if (Number.isFinite(entry.size) && entry.size > maxBytes) {
    return oversizedFileMessage(path, entry.size, maxBytes, readToolName, listToolName);
  }
  return null;
}

function isSupportedImageMime(type) {
  return ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml', 'image/bmp'].includes(String(type || '').toLowerCase());
}

function imageReferenceResult(source, path, metadata = {}) {
  return JSON.stringify({
    kind: 'image_reference',
    source,
    path,
    ...(metadata.name ? { name: metadata.name } : {}),
    ...(metadata.mimeType ? { mime_type: metadata.mimeType } : {}),
    ...(Number.isFinite(metadata.size) ? { size: metadata.size } : {}),
  });
}

/** Previous content before a write, or null when the file does not exist yet. */
async function readPreviousAgentFile(agentId, path) {
  try {
    return await readAgentFile(agentId, path);
  } catch {
    return null;
  }
}

async function readPreviousSandboxFile(path, ctx) {
  try {
    return await readFileText(path, ctx.agentUrl, { signal: ctx.signal });
  } catch (err) {
    rethrowIfToolAborted(err, ctx.signal);
    return null;
  }
}

registry.register({
  name: 'execute_command',
  category: 'shell',
  schema: {
    description:
      'Run a SHORT foreground shell command that is expected to finish within 30 seconds. Use it for quick inspection and bounded operations such as pwd, ls, git status, or a small targeted test. NEVER use it for training, servers, watchers, long builds, downloads, migrations, or any command whose duration is unknown or may exceed 30 seconds; use start_command instead. Commands can only see the sandbox filesystem/workdir, not browser OPFS.',
    parameters: TOOL_PARAMETER_SCHEMAS.execute_command,
  },
  checkAvailable: (ctx) => !!ctx?.agentUrl,
  async handler({ command }, ctx) {
    const result = await executeCommand(command, ctx.agentUrl, {
      stream: true,
      signal: ctx?.signal,
      onStdout: (chunk) => ctx?.onToolUpdate?.({ stdout: chunk }),
      onStderr: (chunk) => ctx?.onToolUpdate?.({ stderr: chunk }),
    });
    ctx?.onToolUpdate?.({
      exitCode: result.code,
      platform: result.platform,
      shell: result.shell,
      cwd: result.cwd,
      filesRoot: result.filesRoot,
    });
    return formatCommandResult(result);
  },
});

const managedCommandAvailable = (ctx) => !!ctx?.agentUrl && ctx.agentUrl !== E2B_AGENT_ID;

registry.register({
  name: 'start_command',
  category: 'shell',
  schema: {
    description:
      'Start a managed BACKGROUND shell command and return immediately with a job_id, WITHOUT waiting. Use this only when the turn must not block on the job now — a server, watcher, or other work whose result a later get_command/wait_command call or a schedule_wakeup continuation will consume. When you want to run a long command and report its result, call wait_command with the command instead: it starts the job and waits in one call. Do not add nohup, &, disown, screen, tmux, or shell timeout wrappers; the server owns the process, logs, and cancellation.',
    parameters: TOOL_PARAMETER_SCHEMAS.start_command,
  },
  checkAvailable: managedCommandAvailable,
  async handler({ command }, ctx) {
    return JSON.stringify(await startCommand(command, ctx.agentUrl, ctx?.signal), null, 2);
  },
});

registry.register({
  name: 'get_command',
  category: 'shell',
  readOnly: true,
  parallelSafe: true,
  schema: {
    description:
      'Read the current status and one incremental log segment for a managed background command. Pass nextCursor from the previous result as cursor so logs are not repeated. This returns immediately.',
    parameters: TOOL_PARAMETER_SCHEMAS.get_command,
  },
  checkAvailable: managedCommandAvailable,
  async handler({ job_id: jobId, cursor = 0 }, ctx) {
    return JSON.stringify(await getCommand(jobId, ctx.agentUrl, cursor, ctx?.signal), null, 2);
  },
});

registry.register({
  name: 'wait_command',
  category: 'shell',
  schema: {
    description:
      'Start a managed background command and wait for it in ONE call: pass the command (foreground form, no & or nohup) and this call starts the job, blocks until it finishes or wait_seconds elapse, and returns the full result including job_id, nextCursor, and the log accumulated since cursor. Or pass job_id (with cursor from the previous result) to keep waiting on an existing job. Returns only on completion or when wait_seconds (default 60, at most 7 days) elapse — new output alone never ends the wait — so size wait_seconds to the expected remaining time instead of a tight loop of short re-waits; the user sees the remaining wait time while it runs. Use start_command instead only when the turn must not wait now (fire-and-forget, or a schedule_wakeup continuation will check the job later).',
    parameters: TOOL_PARAMETER_SCHEMAS.wait_command,
  },
  checkAvailable: managedCommandAvailable,
  async handler({ command, job_id: jobId, cursor = 0, wait_seconds: waitSeconds = 60 }, ctx) {
    if (command && jobId) {
      throw new Error('wait_command: pass either command (start a new job and wait) or job_id (wait on an existing job), not both.');
    }
    // Each push carries only the log segment after the previous cursor, so
    // appending it to the live tool output streams the job while it runs.
    const streamJobLog = (snapshot) => {
      if (typeof snapshot?.log === 'string' && snapshot.log) {
        ctx?.onToolUpdate?.({ terminalOutputDelta: snapshot.log });
      }
    };
    if (command) {
      const job = await startCommand(command, ctx.agentUrl, ctx?.signal);
      return JSON.stringify(await waitCommand(job.job_id, ctx.agentUrl, {
        cursor: 0,
        waitMs: waitSeconds * 1000,
        signal: ctx?.signal,
        onUpdate: streamJobLog,
      }), null, 2);
    }
    if (!jobId) {
      throw new Error('wait_command: pass command (start a new job and wait) or job_id (wait on an existing job).');
    }
    return JSON.stringify(await waitCommand(jobId, ctx.agentUrl, {
      cursor,
      waitMs: waitSeconds * 1000,
      signal: ctx?.signal,
      onUpdate: streamJobLog,
    }), null, 2);
  },
});

registry.register({
  name: 'stop_command',
  category: 'shell',
  schema: {
    description:
      'Stop a managed background command by job_id. This terminates the entire process tree, first gracefully and then forcibly if needed. Use only when the user requested cancellation or continuing the job is no longer useful.',
    parameters: TOOL_PARAMETER_SCHEMAS.stop_command,
  },
  checkAvailable: managedCommandAvailable,
  async handler({ job_id: jobId }, ctx) {
    return JSON.stringify(await stopCommand(jobId, ctx.agentUrl, ctx?.signal), null, 2);
  },
});

registry.register({
  name: 'list_browser_files',
  category: 'files',
  readOnly: true,
  parallelSafe: true,
  schema: {
    description:
      'List files in the active agent browser workspace files area: workspace/<active-agent>/files/. This is NOT OPFS root, NOT other agents, NOT AGENTS.md/memory/skills, and NOT the sandbox filesystem.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Directory path relative to workspace/<active-agent>/files/. Empty means that files area root, not OPFS root.',
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  checkAvailable: (ctx) => !!ctx?.agentId,
  async handler({ path = '' }, ctx) {
    try {
      const result = await listAgentFiles(ctx.agentId, path);
      return formatFileTree(result, 0);
    } catch (err) {
      return `Error listing browser files: ${err.message}`;
    }
  },
});

registry.register({
  name: 'read_browser_file',
  category: 'files',
  readOnly: true,
  parallelSafe: true,
  schema: {
    description:
      'Read a text file from workspace/<active-agent>/files/ in browser OPFS. This cannot read OPFS root, other agents, AGENTS.md, memory, skills, or sandbox files.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'File path relative to workspace/<active-agent>/files/.',
        },
        max_bytes: {
          type: 'number',
          description: `Maximum file size to read. Defaults to ${DEFAULT_READ_FILE_MAX_BYTES} bytes and is capped at ${ABSOLUTE_READ_FILE_MAX_BYTES} bytes.`,
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  checkAvailable: (ctx) => !!ctx?.agentId,
  async handler({ path, max_bytes: maxBytesArg }, ctx) {
    try {
      const maxBytes = clampReadLimit(maxBytesArg);
      const sizeError = await assertReadableFileSize(
        path, maxBytes, () => getAgentFileInfo(ctx.agentId, path), 'read_browser_file', 'list_browser_files'
      );
      if (sizeError) return sizeError;
      const content = await readAgentFile(ctx.agentId, path);
      return content ?? `Browser file not found: ${path}`;
    } catch (err) {
      return `Error reading browser file ${path}: ${err.message}`;
    }
  },
});

registry.register({
  name: 'display_browser_image',
  category: 'files',
  readOnly: true,
  parallelSafe: true,
  schema: {
    description:
      'Display an image stored in workspace/<active-agent>/files/ in the conversation UI. The tool returns only a durable file reference and never puts image bytes or base64 in the conversation. This cannot display sandbox files.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Image path relative to workspace/<active-agent>/files/.',
        },
        alt: {
          type: 'string',
          description: 'Short accessible description of the image.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  checkAvailable: (ctx) => !!ctx?.agentId,
  async handler({ path }, ctx) {
    try {
      const info = await getAgentFileInfo(ctx.agentId, path);
      const mimeType = info.type || imageMimeFromPath(path);
      if (!isSupportedImageMime(mimeType)) return `Unsupported image type: ${mimeType || 'unknown'}`;
      if (info.size > ABSOLUTE_IMAGE_MAX_SOURCE_BYTES) {
        return `Refusing to display image ${path}: file is ${formatBytes(info.size)}, above ${formatBytes(ABSOLUTE_IMAGE_MAX_SOURCE_BYTES)}.`;
      }
      return imageReferenceResult('browser', path, { name: info.name, mimeType, size: info.size });
    } catch (err) {
      return `Error displaying browser image ${path}: ${err.message}`;
    }
  },
});

registry.register({
  name: 'write_browser_file',
  category: 'files',
  schema: {
    description:
      'Write a text file only to workspace/<active-agent>/files/ in browser OPFS. This cannot modify OPFS root, other agents, AGENTS.md, memory, skills, or the sandbox workdir.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'File path relative to workspace/<active-agent>/files/.',
        },
        content: {
          type: 'string',
          description: 'The content to write.',
        },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  checkAvailable: (ctx) => !!ctx?.agentId,
  async handler({ path, content }, ctx) {
    try {
      const previous = await readPreviousAgentFile(ctx.agentId, path);
      await writeAgentFile(ctx.agentId, path, content);
      return buildFileEditResult({
        source: 'browser',
        path,
        oldContent: previous,
        newContent: content,
      });
    } catch (err) {
      return `Error writing browser file ${path}: ${err.message}`;
    }
  },
});

registry.register({
  name: 'list_sandbox_files',
  category: 'sandbox-files',
  readOnly: true,
  parallelSafe: true,
  schema: {
    description:
      'List files in the sandbox runtime. Relative paths resolve against the workdir used by command tools; absolute paths anywhere in the sandbox container are allowed. This is NOT browser OPFS or workspace/<active-agent>/files/. Use the skill tool, not generic file tools, for skills/. Other browser-owned files are unavailable unless explicitly copied.',
    parameters: TOOL_PARAMETER_SCHEMAS.list_sandbox_files,
  },
  checkAvailable: (ctx) => !!ctx?.agentUrl,
  async handler({ path = '' }, ctx) {
    try {
      const result = await listFiles(path, ctx.agentUrl, { signal: ctx.signal });
      return formatFileTree(result, 0);
    } catch (err) {
      rethrowIfToolAborted(err, ctx.signal);
      return `Error listing sandbox files: ${err.message}`;
    }
  },
});

registry.register({
  name: 'read_sandbox_file',
  category: 'sandbox-files',
  readOnly: true,
  parallelSafe: true,
  schema: {
    description:
      'Read a text file from the sandbox runtime. Relative paths resolve against the workdir used by command tools; absolute paths anywhere in the sandbox container are allowed. Use read_browser_file for files under workspace/<active-agent>/files/.',
    parameters: TOOL_PARAMETER_SCHEMAS.read_sandbox_file,
  },
  checkAvailable: (ctx) => !!ctx?.agentUrl,
  async handler({ path, max_bytes: maxBytesArg }, ctx) {
    try {
      const maxBytes = clampReadLimit(maxBytesArg);
      const sizeError = await assertReadableFileSize(
        path, maxBytes, () => findSandboxListedFile(path, ctx), 'read_sandbox_file', 'list_sandbox_files'
      );
      if (sizeError) return sizeError;
      const content = await readFileText(path, ctx.agentUrl, { signal: ctx.signal });
      const contentSize = new Blob([content]).size;
      if (contentSize > maxBytes) {
        return oversizedFileMessage(path, contentSize, maxBytes, 'read_sandbox_file', 'list_sandbox_files');
      }
      return content;
    } catch (err) {
      rethrowIfToolAborted(err, ctx.signal);
      return `Error reading sandbox file ${path}: ${err.message}`;
    }
  },
});

registry.register({
  name: 'display_sandbox_image',
  category: 'sandbox-files',
  readOnly: true,
  parallelSafe: true,
  schema: {
    description:
      'Display an image stored in the sandbox runtime workdir in the conversation UI. The tool returns only a sandbox file reference and never puts image bytes or base64 in the conversation. Use display_browser_image for browser files.',
    parameters: TOOL_PARAMETER_SCHEMAS.display_sandbox_image,
  },
  checkAvailable: (ctx) => !!ctx?.agentUrl,
  async handler({ path }, ctx) {
    try {
      const entry = await findSandboxListedFile(path, ctx);
      if (!entry || entry.type === 'directory') return `Sandbox image not found: ${path}`;
      const mimeType = imageMimeFromPath(path);
      if (!isSupportedImageMime(mimeType)) return `Unsupported image type: ${mimeType || 'unknown'}`;
      if (Number.isFinite(entry.size) && entry.size > ABSOLUTE_IMAGE_MAX_SOURCE_BYTES) {
        return `Refusing to display image ${path}: file is ${formatBytes(entry.size)}, above ${formatBytes(ABSOLUTE_IMAGE_MAX_SOURCE_BYTES)}.`;
      }
      return imageReferenceResult('sandbox', path, { name: entry.name, mimeType, size: entry.size });
    } catch (err) {
      rethrowIfToolAborted(err, ctx.signal);
      return `Error displaying sandbox image ${path}: ${err.message}`;
    }
  },
});

registry.register({
  name: 'write_sandbox_file',
  category: 'sandbox-files',
  schema: {
    description:
      'Write a text file to the sandbox runtime. Relative paths resolve against the workdir used by command tools; absolute paths anywhere in the sandbox container are allowed. This does not update browser OPFS or workspace/<active-agent>/files/.',
    parameters: TOOL_PARAMETER_SCHEMAS.write_sandbox_file,
  },
  checkAvailable: (ctx) => !!ctx?.agentUrl,
  async handler({ path, content }, ctx) {
    try {
      const previous = await readPreviousSandboxFile(path, ctx);
      await writeFile(path, content, ctx.agentUrl);
      return buildFileEditResult({
        source: 'sandbox',
        path,
        oldContent: previous,
        newContent: content,
      });
    } catch (err) {
      return `Error writing sandbox file ${path}: ${err.message}`;
    }
  },
});

registry.register({
  name: 'web_search',
  category: 'web',
  readOnly: true,
  parallelSafe: true,
  schema: {
    description:
      'Search the web and return compact results: title, URL, and a short snippet per result — never full page content. Use it whenever a question needs current or otherwise external information instead of guessing. After answering from results, cite the used sources as markdown links. When a snippet is not enough, call web_fetch on the result URL to read the full page.',
    parameters: TOOL_PARAMETER_SCHEMAS.web_search,
  },
  checkAvailable: () => search.isConfigured(),
  async handler(args, ctx) {
    const runtimeConfig = search.getRuntimeConfig();
    if (!runtimeConfig) {
      return 'Web search is not configured. Set up a search provider in Settings → Web Search.';
    }
    try {
      const result = await runWebSearch(runtimeConfig, args, { signal: ctx?.signal });
      return formatSearchResults(result);
    } catch (err) {
      rethrowIfToolAborted(err, ctx?.signal);
      // Some providers (notably self-hosted SearXNG) are not CORS-reachable
      // from the browser. Retry through the authenticated agent server before
      // giving up; if that also fails, the direct error is the clearer one.
      if (canProxyThroughAgentServer(ctx)) {
        try {
          const proxied = await proxyWebSearch(ctx.agentUrl, runtimeConfig, args, ctx?.signal);
          return formatSearchResults(proxied);
        } catch (proxyErr) {
          rethrowIfToolAborted(proxyErr, ctx?.signal);
        }
      }
      return `Web search error: ${err.message}`;
    }
  },
});

registry.register({
  name: 'web_fetch',
  category: 'web',
  readOnly: true,
  parallelSafe: true,
  schema: {
    description:
      'Fetch one web page and return its readable text. HTML is converted to text with headings and links preserved; binary content (images, PDFs, archives) is rejected. http URLs are upgraded to https and only http(s) is supported. Successful fetches are cached for a short time, so re-reading a URL is cheap. Prefer this over shell curl for reading public pages.',
    parameters: TOOL_PARAMETER_SCHEMAS.web_fetch,
  },
  async handler({ url, max_chars: maxChars }, ctx) {
    try {
      if (canProxyThroughAgentServer(ctx)) {
        try {
          const page = await proxyWebFetch(ctx.agentUrl, url, {
            maxChars,
            signal: ctx?.signal,
          });
          return formatWebPageForModel(page);
        } catch (err) {
          rethrowIfToolAborted(err, ctx?.signal);
          // Proxy transport failures (old server without the endpoint,
          // server offline) fall through to a direct browser fetch, which
          // still works for CORS-enabled sites.
        }
      }
      const page = await fetchWebPage(url, {
        maxChars,
        signal: ctx?.signal,
      });
      return formatWebPageForModel(page);
    } catch (err) {
      rethrowIfToolAborted(err, ctx?.signal);
      return `Error fetching ${url}: ${err.message}`;
    }
  },
});

registry.register({
  name: 'memory',
  category: 'memory',
  readOnly: false,
  parallelSafe: false,
  schema: {
    description:
      'Manage durable memory records stored in browser OPFS with the active agent. This is not sandbox state and not a file under workspace/<active-agent>/files/. Use only for facts, preferences, project conventions, or lessons that should survive future sessions.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'search', 'write', 'delete', 'clear'],
          description: 'Operation to perform.',
        },
        type: {
          type: 'string',
          enum: ['memory', 'user', 'both'],
          description: '"memory" for project/workspace facts, "user" for user preferences/profile, or "both" for read/clear operations.',
        },
        id: {
          type: 'string',
          description: 'Existing memory id to update or delete.',
        },
        query: {
          type: 'string',
          description: 'Search query for list/search.',
        },
        content: {
          type: 'string',
          description: 'Concise memory content for write/update.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional tags for write/update.',
        },
        importance: {
          type: 'string',
          enum: ['low', 'normal', 'high'],
          description: 'Importance for compaction priority.',
        },
        max_entries: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Maximum entries to return for list/search. Defaults to 20.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  async handler(args, ctx) {
    try {
      const agentId = ctx?.agentId;
      const action = args.action;
      const type = args.type || (action === 'write' ? 'memory' : 'both');

      if (action === 'list' || action === 'search') {
        const entries = await listMemoryEntries({
          type,
          query: action === 'search' ? args.query : '',
          maxEntries: args.max_entries,
        }, agentId);
        return formatMemoryEntries(entries);
      }

      if (action === 'write') {
        if (type === 'both') return 'Memory error: type must be "memory" or "user" when writing.';
        const record = await upsertMemoryEntry({
          type,
          id: args.id,
          content: args.content,
          tags: args.tags,
          importance: args.importance,
        }, agentId);
        return `Saved ${record.type} memory ${record.id}.`;
      }

      if (action === 'delete') {
        if (!args.id) return 'Memory error: id is required for delete.';
        if (type === 'both') {
          const deletedProject = await deleteMemoryEntry('memory', args.id, agentId);
          const deletedUser = await deleteMemoryEntry('user', args.id, agentId);
          return deletedProject || deletedUser
            ? `Deleted memory ${args.id}.`
            : `Memory ${args.id} not found.`;
        }
        const deleted = await deleteMemoryEntry(type, args.id, agentId);
        return deleted ? `Deleted ${type} memory ${args.id}.` : `Memory ${args.id} not found.`;
      }

      if (action === 'clear') {
        await clearMemory(type, agentId);
        return `Cleared ${type === 'both' ? 'all memory' : `${type} memory`}.`;
      }

      return `Unknown memory action: ${action}`;
    } catch (err) {
      return `Memory error: ${err.message}`;
    }
  },
});

registry.register({
  name: 'skill',
  category: 'skills',
  schema: {
    description:
      'List and read progressive skills merged from OPFS global skills, the active OPFS workspace, and the selected agent skills, in that precedence order. Later same-named skills override earlier ones. In browser runtime, write always creates or updates a skill in the active OPFS workspace. Read references individually only when needed.',
    parameters: TOOL_PARAMETER_SCHEMAS.skill,
  },
  async handler(args, ctx) {
    try {
      const agentId = ctx?.agentId;
      if (args.action === 'list') {
        const skills = await searchSkills(args.query || '', agentId, {
          agentUrl: ctx?.agentUrl,
          signal: ctx?.signal,
        });
        return formatSkills(skills);
      }
      if (args.action === 'read') {
        if (!args.name) return 'Skill error: name is required for read.';
        if (!(await isSkillEnabled(args.name))) {
          return `Skill is disabled: ${args.name}`;
        }
        const content = await readSkill(args.name, agentId, {
          referenceName: args.reference_name,
          agentUrl: ctx?.agentUrl,
          signal: ctx?.signal,
        });
        return content ?? `Skill or reference not found: ${args.name}${args.reference_name ? `/${args.reference_name}` : ''}`;
      }
      if (args.action === 'write') {
        if (!args.name) return 'Skill error: name is required for write.';
        if (!args.content?.trim()) return 'Skill error: content is required for write.';
        if (!agentId) return 'Skill error: write requires an active agent workspace.';
        if (args.reference_name) {
          const referenceName = await writeSkillReference(
            args.name,
            args.reference_name,
            args.content,
            agentId
          );
          return `Successfully wrote skill reference ${args.name}/${referenceName}.`;
        }
        const skillName = await writeSkill(args.name, args.content, agentId);
        return `Successfully wrote skill ${skillName}.`;
      }
      return `Unknown skill action: ${args.action}`;
    } catch (err) {
      rethrowIfToolAborted(err, ctx?.signal);
      return `Skill error: ${err.message}`;
    }
  },
});

registry.register({
  name: 'schedule_wakeup',
  category: 'automation',
  schema: {
    description:
      'Schedule one future continuation of the current conversation. Express the delay in its natural unit; do not convert minutes or hours to seconds (for example, 10 minutes is delay=10 and unit="minutes"). Use this instead of blocking or repeatedly polling during a long-running task. When the delay expires, the saved prompt is added to this conversation and the agent runs again. If the task is still pending after waking, schedule another wake-up. The browser page must be open to fire on time; an overdue wake-up fires once when the app is opened again.',
    parameters: TOOL_PARAMETER_SCHEMAS.schedule_wakeup,
  },
  checkAvailable: (ctx) => typeof ctx?.scheduleWakeup === 'function',
  async handler({ delay, unit, prompt }, ctx) {
    const delaySeconds = wakeupDelayToSeconds(delay, unit);
    const wakeup = await ctx.scheduleWakeup({ delaySeconds, prompt });
    return JSON.stringify({
      scheduled: true,
      wakeup_id: wakeup.id,
      delay: { value: delay, unit },
      delay_seconds: delaySeconds,
      run_at: new Date(wakeup.runAtMs).toISOString(),
      prompt: wakeup.prompt,
    });
  },
});

registry.register({
  name: SPAWN_AGENT_TOOL.name,
  category: 'agents',
  schema: SPAWN_AGENT_TOOL,
  checkAvailable: (ctx) => !!ctx?.agentId && !!ctx?.llmProfileId && (ctx?.subAgentDepth || 0) < 1,
  async handler(input, ctx) {
    const { runAgentLoop } = await import('./loop.js');
    return spawnAgents(input, ctx, {
      agents: await listAgents(),
      runAgent: async (agent, options) => {
        const profile = resolveSpawnProfile(agent, ctx);
        return runAgentLoop({
          ...options,
          ...profile,
          languageModel: await llm.getLanguageModel(profile.llmProfileId, agent),
          agentUrl: ctx.agentUrl || null,
        });
      },
    });
  },
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Format a file tree result as a readable string. */
function formatFileTree(node, depth = 0) {
  if (Array.isArray(node)) {
    return node.map((f) => `${'  '.repeat(depth)}${f.type === 'directory' ? '[dir]' : '[file]'} ${f.name}`).join('\n');
  }
  if (!node || !node.children) return '(empty)';
  const indent = '  '.repeat(depth);
  return node.children
    .map((child) => {
      const icon = child.type === 'directory' ? '[dir]' : '[file]';
      let line = `${indent}${icon} ${child.name}`;
      if (child.children?.length) {
        line += '\n' + formatFileTree(child, depth + 1);
      }
      return line;
    })
    .join('\n');
}

function formatMemoryEntries(entries) {
  if (!entries?.length) return 'No memory records found.';
  return entries
    .map((entry) => {
      const tags = entry.tags?.length ? ` tags=${entry.tags.join(',')}` : '';
      return `- ${entry.id} [${entry.type}; ${entry.importance}${tags}; updated ${entry.updatedAt}]\n  ${entry.content}`;
    })
    .join('\n');
}

/**
 * A delegated agent keeps its own configured model profile when it has a
 * usable one; otherwise it inherits the caller's frozen profile.
 */
function resolveSpawnProfile(subAgent, ctx) {
  const fallback = {
    llmProfileId: ctx.llmProfileId,
    provider: ctx.provider,
    model: ctx.model,
    contextWindow: ctx.contextWindow,
  };
  const ownProfileId = subAgent?.llmProfileId;
  if (!ownProfileId || ownProfileId === ctx.llmProfileId) return fallback;
  const profile = llm.getActiveConfig(ownProfileId);
  if (!profile?.id || !profile.configured) return fallback;
  return {
    llmProfileId: ownProfileId,
    provider: profile.provider || ctx.provider,
    model: profile.model || ctx.model,
    contextWindow: profile.contextWindow || ctx.contextWindow,
  };
}

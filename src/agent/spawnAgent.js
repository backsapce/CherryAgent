import { truncateMiddle } from './toolObservation.js';

export const MAX_SANDBOX_DELEGATES = 100;
export const MAX_SANDBOX_TOOL_CONFIG_BYTES = 2 * 1024 * 1024;
export const MAX_DELEGATE_IDENTITY_BYTES = 256 * 1024;

export const SPAWN_AGENT_TOOL = {
  name: 'spawn_agent',
  description: 'Run one or more focused tasks as existing agents and return one result per task. A failed task never cancels or hides its siblings. Tasks assigned to the same agent run sequentially. Tasks assigned to different agents run in parallel. With no agent_id or agent_name, use the current agent. All tasks use the current session model and reasoning effort, even when another agent is selected. This tool cannot create new agents. For related tasks use one call with shared_context so they share a prompt prefix.',
  parameters: {
    type: 'object',
    properties: {
      task: {
        type: 'string',
        description: 'The complete task for one delegated agent run. Use either task or tasks.',
      },
      tasks: {
        type: 'array',
        description: 'Multiple independent tasks to run through agent workspaces. Use this instead of repeated spawn_agent calls when tasks share context.',
        items: {
          type: 'object',
          properties: {
            task: {
              type: 'string',
              description: 'The complete task for this delegated agent run.',
            },
            agent_id: {
              type: 'string',
              description: 'Optional existing agent ID to run this task as.',
            },
            agent_name: {
              type: 'string',
              description: 'Optional existing agent display name to run this task as when agent_id is not provided.',
            },
          },
          required: ['task'],
          additionalProperties: false,
        },
        minItems: 1,
        maxItems: 4,
      },
      shared_context: {
        type: 'string',
        description: 'Optional context prepended identically to every task. Put common repo notes, constraints, and file paths here to improve prompt-cache hits.',
      },
      agent_id: {
        type: 'string',
        description: 'Optional existing agent ID to run as. If omitted with agent_name, the current/default agent is used.',
      },
      agent_name: {
        type: 'string',
        description: 'Optional existing agent display name to run as when agent_id is not provided.',
      },
      max_rounds: {
        type: 'integer',
        minimum: 1,
        maximum: 600,
        description: 'Maximum tool-use rounds for the delegated agent run. Defaults to 400.',
      },
    },
    required: [],
    additionalProperties: false,
  },
};

const SUB_AGENT_SYSTEM_PROMPT = `You are a delegated CherryAgent agent run.

Work on the assigned task independently and return a concise final report: what you did or found, files changed, and any blockers, risks, or follow-up. Use the tools and workspace available in this runtime. Do not schedule a follow-up or delegate further. Do not ask the user questions; if something is ambiguous, make a conservative assumption and state it.`;

export async function spawnAgents(input, context, adapters) {
  if (!context?.agentId || (context.subAgentDepth || 0) >= 1) {
    throw new Error('Tool not available: spawn_agent');
  }
  const { task, tasks, shared_context, agent_id, agent_name, max_rounds } = input;
  const requested = normalizeSpawnTasks({ task, tasks, agentId: agent_id, agentName: agent_name });
  if (!requested.length) return 'Error running delegated agent task: provide task or tasks.';
  const maxRounds = Math.min(Math.max(Math.trunc(Number(max_rounds)) || 400, 1), 600);
  const results = await runSpawnedAgents(requested, shared_context, maxRounds, context, adapters);
  return truncateMiddle(results.join('\n\n---\n\n'), 80_000, 'tool result truncated');
}

function normalizeSpawnTasks({ task, tasks, agentId, agentName }) {
  if (Array.isArray(tasks) && tasks.length > 0) {
    return tasks
      .slice(0, 4)
      .filter((item) => typeof item?.task === 'string' && item.task.trim())
      .map((item) => ({
        task: item.task.trim(),
        agentId: item.agent_id || null,
        agentName: typeof item.agent_name === 'string' ? item.agent_name.trim() : null,
      }));
  }
  if (typeof task !== 'string' || !task.trim()) return [];
  return [{
    task: task.trim(),
    agentId: agentId || null,
    agentName: typeof agentName === 'string' ? agentName.trim() : null,
  }];
}

async function runSpawnedAgents(requestedTasks, sharedContext, maxRounds, ctx, { agents, runAgent }) {
  const entries = requestedTasks.map((item, index) => {
    try {
      return { index, item, agent: resolveSpawnAgent(item, ctx, agents) };
    } catch (err) {
      return { index, item, error: err };
    }
  });

  const results = new Array(entries.length);
  const groups = new Map();
  for (const entry of entries) {
    if (entry.error) {
      results[entry.index] = spawnFailureResult(entry.item, ctx, entry.error);
      continue;
    }
    const group = groups.get(entry.agent.id) || [];
    group.push(entry);
    groups.set(entry.agent.id, group);
  }

  // Tasks sharing one agent workspace run sequentially so their file and
  // memory writes cannot race; distinct workspaces stay parallel.
  await Promise.allSettled(Array.from(groups.values()).map(async (group) => {
    for (const entry of group) {
      if (ctx.signal?.aborted) {
        results[entry.index] = spawnFailureResult(entry.item, ctx, new DOMException('Aborted', 'AbortError'));
        continue;
      }
      try {
        results[entry.index] = await runSpawnedAgent(entry, entries.length, sharedContext, maxRounds, ctx, runAgent);
      } catch (err) {
        results[entry.index] = spawnFailureResult(entry.item, ctx, err);
      }
    }
  }));

  return results.map((result, index) => (
    result || spawnFailureResult(entries[index].item, ctx, new Error('Delegated agent run did not complete.'))
  ));
}

function resolveSpawnAgent(item, ctx, agents) {
  if (item.agentId) {
    const agent = agents.find((candidate) => candidate.id === item.agentId);
    if (!agent) throw new Error(`Agent not found: ${item.agentId}`);
    return agent;
  }
  if (item.agentName) {
    const matches = agents.filter((agent) => agent.name === item.agentName);
    if (matches.length === 0) throw new Error(`Agent not found: ${item.agentName}`);
    if (matches.length > 1) {
      throw new Error(
        `Multiple agents are named "${item.agentName}" (${matches.map((agent) => agent.id).join(', ')}). Pass agent_id to select one.`
      );
    }
    return matches[0];
  }
  const agent = agents.find((candidate) => candidate.id === ctx.agentId);
  if (!agent) throw new Error(`Current agent not found: ${ctx.agentId}`);
  return agent;
}

function spawnTaskLabel(item, ctx) {
  if (item.agentId) return item.agentId;
  if (item.agentName) return item.agentName;
  return ctx?.agentName || 'the current agent';
}

function spawnFailureResult(item, ctx, err) {
  return `Delegated agent task for ${spawnTaskLabel(item, ctx)} failed: ${err?.message || String(err)}`;
}

async function runSpawnedAgent(entry, total, sharedContext, maxRounds, ctx, runAgent) {
  const agent = entry.agent;
  const result = await runAgent(agent, {
    messages: buildSubAgentMessages(sharedContext, entry.item.task, entry.index, total),
    systemPrompt: SUB_AGENT_SYSTEM_PROMPT,
    agentId: agent.id,
    signal: ctx.signal,
    maxRounds,
    subAgentDepth: (ctx.subAgentDepth || 0) + 1,
    onEvent: createSpawnProgressReporter(agent, ctx),
    onPermissionRequest: ctx.onPermissionRequest,
  });
  ctx.recordSubAgentUsage?.(result.usage);

  const toolSummary = result.toolCalls?.length
    ? `\n\nAgent tool calls:\n${result.toolCalls.map((tc) => `- ${tc.name}: ${tc.status}`).join('\n')}`
    : '';
  return `Agent ${agent.name} (${agent.id}) completed.\n\n${result.content || '(no final content)'}${toolSummary}`;
}

function createSpawnProgressReporter(subAgent, ctx) {
  if (typeof ctx.onToolUpdate !== 'function') return undefined;
  let lastActivity = -Infinity;
  return (event) => {
    if (ctx.signal?.aborted) return;
    let line = null;
    if (event.type === 'tool-call') {
      line = `[${subAgent.name}] tool ${event.toolName}${event.summary ? ` (${event.summary})` : ''}`;
    } else if (event.type === 'run-finish') {
      line = `[${subAgent.name}] finished (${event.modelCallCount || 1} model calls)`;
    } else if (event.type === 'run-error') {
      line = `[${subAgent.name}] error: ${event.error?.message || 'unknown error'}`;
    }
    const now = Date.now();
    if (!line && now - lastActivity >= 5_000
        && ['step-start', 'text-delta', 'reasoning-delta', 'tool-status'].includes(event.type)) {
      line = `[${subAgent.name}] working`;
    }
    if (line) {
      lastActivity = now;
      ctx.onToolUpdate({ stdout: `${line}\n` });
    }
  };
}

function buildSubAgentMessages(sharedContext, task, index, total) {
  const messages = [];
  const trimmedContext = typeof sharedContext === 'string' ? sharedContext.trim() : '';
  if (trimmedContext) {
    messages.push({
      role: 'user',
      content: `Shared context for all delegated agent tasks:\n${trimmedContext}`,
    });
  }
  messages.push({
    role: 'user',
    content: total > 1
      ? `Delegated agent task ${index + 1} of ${total}:\n${task}`
      : task,
  });
  return messages;
}

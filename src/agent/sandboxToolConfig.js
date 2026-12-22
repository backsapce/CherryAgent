import { listAgents } from '../agents/agents.js';
import { readAgentAgentsFile } from '../vfs/opfs.js';
import { getDisabledTools } from './tools.js';
import llm from '../models/llm.js';
import { E2B_AGENT_ID } from '../models/agent.js';
import { resolveAgentWsUrl } from '../models/agentConnection.js';
import { MAX_SANDBOX_DELEGATES, MAX_SANDBOX_TOOL_CONFIG_BYTES, MAX_DELEGATE_IDENTITY_BYTES } from './spawnAgent.js';

/** Snapshot only agents explicitly assigned to the same execution endpoint. */
export async function prepareSandboxToolConfig({ agentId, sandboxUrl, llmProfileId, reasoningEffort = null, signal }) {
  const disabledTools = [...getDisabledTools()];
  const delegates = [];
  if (disabledTools.includes('spawn_agent')) return { disabledTools, delegates };
  const endpoint = resolveAgentWsUrl(sandboxUrl);
  const encoder = new TextEncoder();
  // Only agents explicitly assigned to this sandbox may send another profile.
  const agents = (await listAgents()).filter((agent) => {
    if (agent.id === agentId) return true;
    if (agent.runtimeMode !== 'sandbox' || !agent.sandboxUrl || agent.sandboxUrl === E2B_AGENT_ID) return false;
    try {
      return resolveAgentWsUrl(agent.sandboxUrl) === endpoint;
    } catch {
      return false;
    }
  });
  if (agents.length > MAX_SANDBOX_DELEGATES) throw new Error('Too many agents configured for sandbox delegation.');
  for (const agent of agents) {
    signal?.throwIfAborted();
    const profileId = agent.llmProfileId && llm.getActiveConfig(agent.llmProfileId).configured
      ? agent.llmProfileId : llmProfileId;
    // The server reuses the caller's model when no delegate config is sent.
    const modelConfig = profileId !== llmProfileId || llm.getReasoningEffort(profileId, agent) !== reasoningEffort
      ? llm.getRuntimeConfig(profileId, agent)
      : null;
    const agentIdentity = agent.id !== agentId ? await readAgentAgentsFile(agent.id) : null;
    if (agentIdentity && encoder.encode(agentIdentity).length > MAX_DELEGATE_IDENTITY_BYTES) {
      throw new Error(`Agent identity is too large for sandbox delegation: ${agent.name}`);
    }
    delegates.push({ id: agent.id, name: agent.name, modelConfig, agentIdentity });
  }
  const snapshot = { disabledTools, delegates };
  if (encoder.encode(JSON.stringify(snapshot)).length > MAX_SANDBOX_TOOL_CONFIG_BYTES) {
    throw new Error('Sandbox delegation settings exceed the snapshot size limit.');
  }
  return snapshot;
}

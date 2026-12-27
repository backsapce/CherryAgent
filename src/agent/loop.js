/**
 * Agent loop powered by Vercel AI SDK.
 *
 * `streamText` owns the model -> tool -> model loop. This module is the thin
 * CherryAgent adapter that provides its tools, context packing, bounded loop
 * policy, and a UI-safe event stream derived from AI SDK's `fullStream`.
 */

import { generateText, jsonSchema, stepCountIs, streamText, tool } from 'ai';
import llm from '../models/llm.js';
import { normalizeAiUsage } from '../models/ai.js';
import { getEnabledToolSchemas, registry } from './tools.js';
import { assembleApiMessages, estimateSystemTokens, estimateTokens, inputTokenBudget, summaryStateMatchesHistory } from './context.js';
import { loadMemory } from './memory.js';
import { buildSandboxSkillFiles, buildSkillsSection } from './skills.js';
import { compactToolResultForModel } from './toolObservation.js';
import { AGENT_EVENT_VERSION, createAgentEventState, applyAgentEvent } from './events.js';
import { appendStreamingOutput } from './streamingOutput.js';
import { createToolLoopGuard } from './loopSafety.js';
import { assessToolCommandDanger } from './dangerousCommand.js';
import { getStaticContextWindow } from '../models/contextWindow.js';
import { readAgentAgentsFile } from '../vfs/opfs.js';
import { getAgent, getWorkspaceDirName } from '../agents/agents.js';

const DEFAULT_MAX_ROUNDS = 4000;
const ABSOLUTE_MAX_ROUNDS = 8000;
const DEFAULT_MODEL_MAX_RETRIES = 2;
const ABSOLUTE_MODEL_MAX_RETRIES = 5;
const DEFAULT_SANDBOX_MODEL_TIMEOUT = Object.freeze({
  stepMs: 5 * 60_000,
  chunkMs: 90_000,
});
const WAKEUP_SCHEDULED_CONTROL_CODE = 'CHERRY_WAKEUP_SCHEDULED';
const WAKEUP_SCHEDULED_CONTROL_BRAND = Symbol('cherry-wakeup-scheduled');

const FINALIZE_PROMPT =
  'The tool-use round limit has been reached. Stop using tools and provide the best final status now: what is complete, what changed, what was verified, and any remaining blockers.';

const EMPTY_RESPONSE_RETRY_PROMPT =
  'Your previous response was empty. Answer the user now with a concrete response. Use tools if needed, and do not return an empty message.';

/**
 * Run an autonomous agent turn.
 *
 * @param {Object} opts
 * @param {Array} opts.messages
 * @param {string} opts.systemPrompt
 * @param {string} [opts.agentUrl]
 * @param {string} [opts.agentId]
 * @param {Function} [opts.onEvent] Receives normalized AI SDK stream events.
 * @param {Function} [opts.onUpdate] Legacy snapshot callback.
 * @param {Function} [opts.onPermissionRequest] Optional approval callback for
 * repeated identical tool calls. It receives a doom-loop request and must
 * resolve to `true` to allow the call; without it, repeated calls are blocked.
 * @param {Function} [opts.scheduleWakeup] Persists a future continuation for
 * the current conversation. When omitted, the scheduling tool is hidden.
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.maxRounds]
 * @param {number} [opts.modelMaxRetries]
 * @param {number|{totalMs?: number, stepMs?: number, chunkMs?: number}|null} [opts.modelTimeout]
 * @param {{ content?: string, coveredUntil?: number, anchorId?: string|null }} [opts.summaryState]
 *   Persisted summary from the previous turn. Reused only while the history it
 *   indexes is unchanged; returned (updated) on the result for persistence.
 * @returns {Promise<{ content: string, thinking: string, toolCalls: Array, usage: Object|null, summaryState: Object|null }>}
 */
export async function runAgentLoop(opts) {
  const {
    messages = [],
    systemPrompt = '',
    agentUrl = null,
    agentId = null,
    onEvent = () => {},
    onUpdate = null,
    onPermissionRequest = null,
    signal = null,
    subAgentDepth = 0,
  } = opts;

  const maxRounds = normalizeMaxRounds(opts.maxRounds);
  const modelMaxRetries = normalizeModelMaxRetries(opts.modelMaxRetries);
  const runtimeContext = opts.runtimeContext || await prepareAgentRuntimeContext(agentId, {
    runtimeMode: opts.runtimeMode,
    agentUrl,
    signal,
  });
  const workspaceDirName = runtimeContext.workspaceDirName;
  const activeAgent = runtimeContext.activeAgent;
  const memorySnapshot = runtimeContext.memorySnapshot;
  const skillsList = runtimeContext.skillsList;
  const agentIdentity = runtimeContext.agentIdentity;
  const contextWindow = opts.contextWindow || getStaticContextWindow(opts.provider, opts.model);
  const modelTimeout = opts.modelTimeout === undefined && opts.runtimeMode === 'sandbox'
    ? DEFAULT_SANDBOX_MODEL_TIMEOUT
    : opts.modelTimeout;
  const schemas = opts.toolSchemas || getEnabledToolSchemas({
    agentUrl,
    agentId,
    llmProfileId: opts.llmProfileId,
    subAgentDepth,
    scheduleWakeup: opts.scheduleWakeup,
  });
  // A persisted summary is only reusable while the history it indexes is
  // unchanged (append-only). Any edit or truncation regenerates it.
  const reusableSummaryState = summaryStateMatchesHistory(opts.summaryState, messages)
    ? opts.summaryState
    : undefined;
  const packed = await assembleApiMessages({
    messages,
    systemPrompt,
    memorySnapshot,
    skillsList,
    agentIdentity,
    contextWindow,
    summaryState: reusableSummaryState,
    llmProfileId: opts.llmProfileId,
    signal,
    autoSummarize: opts.autoSummarize !== false,
    // Use the same frozen model (including agent effort) for compaction.
    ...(opts.languageModel && opts.runtimeMode !== 'sandbox' ? {
      completeSummary: (messages, options) => llm.completeSession(messages, { ...options, languageModel: opts.languageModel }),
    } : {}),
    ...(opts.runtimeMode === 'sandbox' && opts.languageModel ? {
      completeSummary: async (messages, { maxTokens, signal }) => (await generateText({
        model: opts.languageModel,
        messages,
        maxOutputTokens: maxTokens,
        maxRetries: 0,
        abortSignal: signal,
        timeout: { totalMs: 60_000 },
      })).text,
    } : {}),
    runtimeMode: opts.runtimeMode || 'browser',
  });

  // Sleeping ends only this model/tool turn. The caller's signal continues to
  // own the durable run so the sandbox can start a fresh turn at the deadline.
  const turn = createTurnController(
    signal,
    typeof opts.scheduleWakeup === 'function' || modelTimeout != null
  );
  const loopControl = {
    wakeupScheduled: false,
    wakeup: null,
    parentAborted: () => Boolean(signal?.aborted),
    abortTurn: () => turn.abort(createWakeupScheduledControl()),
  };
  // Delegated agent runs (spawn_agent) own their model calls; fold their
  // tokens into this turn's totals so usage reporting covers the whole turn.
  let subAgentUsage = emptyUsage();
  const toolContext = {
    agentUrl,
    agentId,
    agentName: activeAgent?.name || workspaceDirName,
    agentWorkspace: workspaceDirName,
    llmProfileId: opts.llmProfileId,
    provider: opts.provider,
    model: opts.model,
    contextWindow,
    subAgentDepth,
    signal: turn.signal,
    onPermissionRequest,
    scheduleWakeup: typeof opts.scheduleWakeup === 'function'
      ? async (request) => {
        const wakeup = await opts.scheduleWakeup(request);
        if (wakeup) {
          loopControl.wakeupScheduled = true;
          loopControl.wakeup = wakeup;
        }
        return wakeup;
      }
      : undefined,
    loopControl,
    recordSubAgentUsage: (usage) => {
      if (!usage) return;
      subAgentUsage = addUsage(subAgentUsage, {
        prompt_tokens: usage.turn_prompt_tokens ?? usage.prompt_tokens,
        completion_tokens: usage.turn_completion_tokens ?? usage.completion_tokens,
        total_tokens: usage.turn_total_tokens ?? usage.total_tokens,
      });
    },
    toolLoopGuard: createToolLoopGuard(),
    dispatchTool: opts.dispatchTool || ((name, input, context) => registry.dispatch(name, input, context)),
  };

  const runId = createAgentRunId();
  const lifecycle = { stepIndex: 0, currentStepId: null };
  let eventSequence = 0;
  let state = createAgentEventState();
  const emit = (event) => {
    const normalized = {
      version: AGENT_EVENT_VERSION,
      runId,
      sequence: ++eventSequence,
      at: new Date().toISOString(),
      ...event,
    };
    state = applyAgentEvent(state, normalized);
    onEvent?.(normalized);
    onUpdate?.({
      content: state.content,
      thinking: state.thinking,
      toolCalls: state.toolCalls,
    });
  };

  try {
    emit({
      type: 'run-start',
      maxRounds,
      contextWindow,
      estimatedInputTokens: packed.estimatedTokens,
    });
    const model = await (opts.languageModel || llm.getLanguageModel(opts.llmProfileId));
    const tools = createAgentTools(schemas, toolContext, emit, model);
    const modelHistory = packed.modelMessages;
    const streamOptions = {
      model,
      system: packed.systemPrompt,
      latestUserMessage: packed.latestUserMessage,
      summaryMessage: packed.summaryMessage,
      modelMaxRetries,
      modelTimeout,
      contextWindow,
      signal: turn.signal,
      emit,
      lifecycle,
      loopControl,
    };
    const initial = await consumeAgentStream({ ...streamOptions, messages: modelHistory, tools, maxRounds });

    let latestRun = initial;
    let responseMessages = [...initial.responseMessages];
    let latestUsage = initial.usage;
    let totalUsage = initial.totalUsage;
    let modelCallCount = initial.modelCallCount ?? initial.steps.length;
    let totalTiming = initial.timing || null;

    // Recovery/finalizer streams are separate model calls; their waiting and
    // decode windows sum into the turn timing, while the turn's prefill keeps
    // the first stream's time-to-first-token.
    const addTiming = (extra) => {
      if (!extra) return;
      if (!totalTiming) {
        totalTiming = { ...extra };
        return;
      }
      totalTiming = {
        first_token_ms: totalTiming.first_token_ms ?? extra.first_token_ms ?? null,
        prefill_ms: (totalTiming.prefill_ms || 0) + (extra.prefill_ms || 0),
        decode_ms: (totalTiming.decode_ms || 0) + (extra.decode_ms || 0),
        duration_ms: (totalTiming.duration_ms || 0) + (extra.duration_ms || 0),
      };
    };

    // A syntactically successful but empty completion is common with broken
    // OpenAI-compatible gateways. Retry it once; otherwise the UI used to
    // accept a completed run and render a permanently blank assistant card.
    if (!hasMeaningfulAgentOutput(state) && modelCallCount < maxRounds) {
      const recovery = await consumeAgentStream({
        ...streamOptions,
        messages: modelHistory,
        controlPrompt: EMPTY_RESPONSE_RETRY_PROMPT,
        tools,
        maxRounds: Math.max(1, maxRounds - modelCallCount),
      });
      latestRun = recovery;
      responseMessages.push(...recovery.responseMessages);
      latestUsage = recovery.usage || latestUsage;
      totalUsage = addUsage(totalUsage, recovery.totalUsage);
      modelCallCount += recovery.modelCallCount ?? recovery.steps.length;
      addTiming(recovery.timing);
    }

    // `stepCountIs` ends on a tool-call step. Give the model one tool-free turn
    // to report a useful status, matching the old loop's bounded finalizer.
    if (latestRun.finishReason === 'tool-calls' && !loopControl.wakeupScheduled && !signal?.aborted) {
      const finalizer = await consumeAgentStream({
        ...streamOptions,
        messages: [...modelHistory, ...responseMessages],
        controlPrompt: FINALIZE_PROMPT,
        tools: {},
        maxRounds: 1,
      });
      latestRun = finalizer;
      latestUsage = finalizer.usage || latestUsage;
      totalUsage = addUsage(totalUsage, finalizer.totalUsage);
      modelCallCount += finalizer.modelCallCount ?? finalizer.steps.length;
      addTiming(finalizer.timing);
    }

    throwIfAborted(signal);
    if (!hasMeaningfulAgentOutput(state)) {
      const error = new Error(
        `Model returned an empty response after retrying. Verify that ${opts.model || 'the selected model'} supports streaming on the configured endpoint, or select another model.`
      );
      error.name = 'EmptyModelResponseError';
      error.code = 'EMPTY_MODEL_RESPONSE';
      throw error;
    }
    const usage = buildUsageReport(
      latestUsage,
      addUsage(totalUsage, subAgentUsage),
      contextWindow,
      modelCallCount,
      totalTiming
    );
    emit({
      type: 'run-finish',
      usage,
      finishReason: latestRun.finishReason,
      modelCallCount,
    });

    return buildAgentLoopResult({ state, runId, usage, summaryState: packed.summaryState });
  } catch (caughtError) {
    const err = rewriteImageContentRejection(
      enrichEmptyCauseMessage(asError(caughtError)),
      packed.apiMessages,
      opts.model
    );
    if (err?.code === 'MODEL_TIMEOUT') {
      // Reader cancellation is best effort. Abort the turn as well so the AI
      // SDK, provider request, and any in-flight tool all receive the timeout.
      turn.abort(err);
    }
    if (loopControl.wakeupScheduled && !signal?.aborted) {
      loopControl.abortTurn();
      if (lifecycle.currentStepId) {
        emit({
          type: 'step-finish',
          stepId: lifecycle.currentStepId,
          finishReason: 'tool-calls',
        });
        lifecycle.currentStepId = null;
      }
      const usage = state.usage || null;
      emit({
        type: 'run-finish',
        usage,
        finishReason: 'tool-calls',
        modelCallCount: Math.max(1, lifecycle.stepIndex),
      });
      return buildAgentLoopResult({ state, runId, usage, summaryState: packed.summaryState });
    }
    if (signal?.aborted) {
      emit({ type: 'run-abort', reason: err?.message || 'aborted' });
    } else {
      emit({ type: 'run-error', error: err });
    }
    throw err;
  } finally {
    turn.dispose();
  }
}

/**
 * Snapshot browser-owned prompt state before a run is handed to a different
 * runtime. Sandbox mode also includes bounded identity and skill files.
 */
export async function prepareAgentRuntimeContext(agentId, options = {}) {
  const workspaceDirName = agentId ? await getWorkspaceDirName(agentId) : null;
  const activeAgent = agentId ? await getAgent(agentId) : null;
  const runtimeMode = options.runtimeMode === 'sandbox' ? 'sandbox' : 'browser';
  const [memorySnapshot, agentIdentity] = await Promise.all([
    loadMemory(agentId),
    agentId ? readAgentAgentsFile(agentId) : null,
  ]);
  const skillsList = await buildSkillsSection(agentId, {
    runtimeMode,
    agentUrl: options.agentUrl,
    signal: options.signal,
  });
  const skillFiles = runtimeMode === 'sandbox'
    ? await buildSandboxSkillFiles(agentId, { signal: options.signal })
    : [];
  const sandboxFiles = runtimeMode === 'sandbox'
    ? [
      ...(agentIdentity ? [{ path: 'AGENTS.md', content: agentIdentity }] : []),
      ...skillFiles,
    ]
    : [];
  return {
    workspaceDirName,
    activeAgent: activeAgent ? { id: activeAgent.id, name: activeAgent.name } : null,
    memorySnapshot,
    skillsList,
    agentIdentity,
    sandboxFiles,
  };
}

function hasMeaningfulAgentOutput(state) {
  return Boolean(
    String(state?.content || '').trim()
    || String(state?.thinking || '').trim()
    || state?.toolCalls?.length
  );
}

function createAgentTools(schemas, toolContext, emit, languageModel) {
  // AI SDK may start multiple execute functions at once. Serializing here
  // protects mutating workspace tools while still letting the SDK preserve its
  // native multi-step tool protocol.
  let executionTail = Promise.resolve();

  return Object.fromEntries((schemas || []).map((schema) => [
    schema.name,
    tool({
      description: schema.description,
      inputSchema: jsonSchema(schema.parameters || { type: 'object', properties: {} }),
      execute: (input, execution) => {
        const execute = () => executeAgentTool({
          toolCallId: execution.toolCallId,
          toolName: schema.name,
          input,
          signal: execution.abortSignal || toolContext.signal,
          // Give delegation the exact model resolved for this turn, including reasoning effort.
          toolContext: schema.name === 'spawn_agent' ? { ...toolContext, languageModel } : toolContext,
          emit,
        });
        // A wake-up is a terminal control action, not a workspace mutation. It
        // must not wait behind a command that may itself be blocked for hours.
        if (schema.name === 'schedule_wakeup') return execute();

        const scheduled = executionTail.then(execute);
        executionTail = scheduled.catch(() => {});
        return scheduled;
      },
    }),
  ]));
}

async function executeAgentTool({ toolCallId, toolName, input, signal, toolContext, emit }) {
  let streamingStdout = '';
  let streamingStderr = '';
  let terminalOutput = '';
  const baseEvent = { toolCallId, toolName, input };

  const updateRunningOutput = (chunk) => {
    if (chunk?.stdout) streamingStdout = appendStreamingOutput(streamingStdout, chunk.stdout, 'stdout');
    if (chunk?.stderr) streamingStderr = appendStreamingOutput(streamingStderr, chunk.stderr, 'stderr');
    if (chunk?.stdout) terminalOutput = appendStreamingOutput(terminalOutput, chunk.stdout, 'terminal');
    if (chunk?.stderr) terminalOutput = appendStreamingOutput(terminalOutput, chunk.stderr, 'terminal');
    // Job tools stream incremental log segments. Publishing the delta instead
    // of the cumulative text keeps one event per line instead of one event per
    // line × output size, which matters for chatty long-running jobs.
    const terminalOutputDelta = typeof chunk?.terminalOutputDelta === 'string'
      ? chunk.terminalOutputDelta
      : undefined;
    if (terminalOutputDelta) terminalOutput = appendStreamingOutput(terminalOutput, terminalOutputDelta, 'terminal');
    // Progress-only updates (wait budgets, exit metadata) re-publish nothing:
    // the reducer already holds the terminal text, and repeating the whole
    // window on every heartbeat would bloat long-running run event logs.
    const hasStreamText = Boolean(chunk?.stdout || chunk?.stderr);
    emit({
      type: 'tool-status',
      ...baseEvent,
      status: runningToolStatus(toolName, input),
      ...(terminalOutputDelta !== undefined
        ? { terminalOutputDelta }
        : (hasStreamText && terminalOutput ? { terminalOutput } : {})),
      ...(chunk?.exitCode !== undefined ? { exitCode: chunk.exitCode } : {}),
      ...(chunk?.platform ? { platform: chunk.platform } : {}),
      ...(chunk?.shell ? { shell: chunk.shell } : {}),
      ...(chunk?.cwd ? { cwd: chunk.cwd } : {}),
      ...(chunk?.filesRoot ? { filesRoot: chunk.filesRoot } : {}),
      ...(chunk?.waitBudgetSeconds !== undefined ? { waitBudgetSeconds: chunk.waitBudgetSeconds } : {}),
    });
  };

  try {
    throwIfAborted(signal);
    const guardResult = toolContext.toolLoopGuard?.check({ toolName, input });
    if (guardResult?.repeated) {
      const permission = {
        id: toolCallId,
        kind: 'doom-loop',
        toolCallId,
        toolName,
        input,
        threshold: guardResult.threshold,
        occurrences: guardResult.occurrences,
      };
      emit({ type: 'permission-request', requestId: toolCallId, toolCallId, kind: permission.kind, permission });
      const approved = await requestToolApproval(toolContext.onPermissionRequest, permission);
      emit({ type: 'permission-resolved', requestId: toolCallId, toolCallId, kind: permission.kind, approved });
      throwIfAborted(signal);
      if (!approved) {
        const output = formatDoomLoopBlock(toolName, guardResult.threshold);
        const summary = formatToolCallSummary(toolName, input);
        emit({ type: 'tool-blocked', ...baseEvent, output, summary });
        return compactToolResultForModel({ name: toolName, parsedArgs: input }, output, {
          contextWindow: toolContext.contextWindow,
        });
      }
    }

    // Destructive or privilege-escalating shell work asks the user first in
    // interactive runtimes. Unattended runtimes (durable sandbox runs, tools
    // with no approval channel) proceed — catastrophic patterns are already
    // blocked by the agent server — but the decision is still recorded.
    const danger = assessToolCommandDanger(toolName, input);
    if (danger?.dangerous) {
      const permission = {
        id: toolCallId,
        kind: 'dangerous-command',
        toolCallId,
        toolName,
        input,
        reason: danger.reason,
      };
      emit({ type: 'permission-request', requestId: toolCallId, toolCallId, kind: permission.kind, permission });
      const hasApprovalChannel = typeof toolContext.onPermissionRequest === 'function';
      const approved = hasApprovalChannel
        ? await requestToolApproval(toolContext.onPermissionRequest, permission)
        : true;
      emit({
        type: 'permission-resolved',
        requestId: toolCallId,
        toolCallId,
        kind: permission.kind,
        approved,
        ...(hasApprovalChannel ? {} : { auto: true }),
      });
      throwIfAborted(signal);
      if (!approved) {
        const output = formatDangerousCommandBlock(toolName, input, danger.reason);
        const summary = formatToolCallSummary(toolName, input);
        emit({ type: 'tool-blocked', ...baseEvent, output, summary });
        return compactToolResultForModel({ name: toolName, parsedArgs: input }, output, {
          contextWindow: toolContext.contextWindow,
        });
      }
    }

    emit({ type: 'tool-status', ...baseEvent, status: runningToolStatus(toolName, input) });
    const result = await toolContext.dispatchTool(toolName, input, {
      ...toolContext,
      signal,
      onToolUpdate: updateRunningOutput,
    });
    // A tool implementation may resolve after ignoring cancellation. Never
    // publish that stale result into a later wake-up turn.
    throwIfAborted(signal);
    const output = String(result);
    const summary = formatToolCallSummary(toolName, input, output);
    emit({ type: 'tool-result', ...baseEvent, status: 'completed', output, summary });
    if (toolName === 'schedule_wakeup' && toolContext.loopControl?.wakeupScheduled) {
      // AI SDK publishes rejected tool executions immediately. This private
      // control signal therefore ends the turn even if the provider never
      // sends a finish chunk or closes its stream. The completed UI event has
      // already been emitted above and is deliberately kept successful.
      throw createWakeupScheduledControl(toolContext.loopControl.wakeup);
    }
    return compactToolResultForModel({ name: toolName, parsedArgs: input }, output, {
      contextWindow: toolContext.contextWindow,
    });
  } catch (err) {
    if (isWakeupScheduledControl(err)) throw err;
    if (signal?.aborted) {
      emit({
        type: 'tool-status',
        ...baseEvent,
        status: 'aborted',
        output: formatAbortResult(streamingStdout, streamingStderr),
      });
      throw err;
    }
    const output = `Error: ${err?.message || String(err)}`;
    emit({
      type: 'tool-result',
      ...baseEvent,
      status: 'error',
      output,
      summary: formatToolCallSummary(toolName, input),
    });
    return compactToolResultForModel({ name: toolName, parsedArgs: input }, output, {
      contextWindow: toolContext.contextWindow,
    });
  }
}

async function consumeAgentStream({
  model,
  messages,
  system,
  latestUserMessage,
  summaryMessage,
  controlPrompt,
  tools,
  maxRounds,
  modelMaxRetries,
  modelTimeout,
  contextWindow,
  signal,
  emit,
  lifecycle,
  loopControl,
}) {
  const controlMessage = controlPrompt ? { role: 'user', content: controlPrompt } : null;
  const required = [latestUserMessage, controlMessage].filter(Boolean);
  const systemTokens = estimateSystemTokens(system);
  const budget = inputTokenBudget(contextWindow, systemTokens + (required.length ? estimateTokens(required) : 0));
  const result = streamText({
    model,
    messages: controlMessage ? [...messages, controlMessage] : messages,
    ...(system ? { system } : {}),
    ...(Object.keys(tools).length ? {
      tools,
      stopWhen: [
        stepCountIs(maxRounds),
        () => loopControl?.wakeupScheduled === true,
      ],
    } : {}),
    ...(signal ? { abortSignal: signal } : {}),
    prepareStep: ({ messages: stepMessages }) => {
      // SDK start-step is delivered only after doStream returns (response
      // headers). Publish before the request so prefill/network waits are
      // visible too, especially between tool execution and the next response.
      if (lifecycle) {
        lifecycle.stepIndex += 1;
        lifecycle.currentStepId = `step-${lifecycle.stepIndex}`;
      }
      emit({
        type: 'step-start',
        stepId: lifecycle?.currentStepId,
        stepIndex: lifecycle?.stepIndex,
      });
      const beforeTokens = systemTokens + estimateTokens(stepMessages);
      if (beforeTokens <= budget) return;
      const compacted = compactAiMessages(stepMessages, budget - systemTokens, required, summaryMessage);
      emit({
        type: 'context-compact',
        stepId: lifecycle?.currentStepId || null,
        beforeTokens,
        afterTokens: systemTokens + estimateTokens(compacted),
        beforeMessages: stepMessages.length,
        afterMessages: compacted.length,
      });
      return { messages: compacted };
    },
    maxRetries: modelMaxRetries,
  });

  let finishReason = null;
  let currentStepHasText = false;
  let currentStepHasReasoning = false;

  const fullStream = modelTimeout == null && !signal
    ? result.fullStream
    : modelStreamWithTimeout(result.fullStream, modelTimeout, signal);

  const streamStartedAt = Date.now();
  let stepStartedAt = streamStartedAt;
  let stepFirstTokenAt = null;
  const timing = { first_token_ms: null, prefill_ms: 0, decode_ms: 0 };
  const markStepFirstToken = () => {
    if (stepFirstTokenAt != null) return;
    stepFirstTokenAt = Date.now();
    if (timing.first_token_ms == null) {
      timing.first_token_ms = stepFirstTokenAt - streamStartedAt;
    }
  };

  for await (const part of fullStream) {
    throwIfAborted(signal);
    switch (part.type) {
      case 'start-step':
        currentStepHasText = false;
        currentStepHasReasoning = false;
        stepStartedAt = Date.now();
        stepFirstTokenAt = null;
        break;
      case 'text-start':
        emit({ type: 'text-start', segmentId: part.id, stepId: lifecycle?.currentStepId });
        break;
      case 'text-delta':
        markStepFirstToken();
        emit({
          type: 'text-delta',
          text: part.text,
          newSegment: !currentStepHasText,
          segmentId: part.id,
          stepId: lifecycle?.currentStepId,
        });
        currentStepHasText = true;
        break;
      case 'text-end':
        emit({ type: 'text-end', segmentId: part.id, stepId: lifecycle?.currentStepId });
        break;
      case 'reasoning-start':
        emit({ type: 'reasoning-start', segmentId: part.id, stepId: lifecycle?.currentStepId });
        break;
      case 'reasoning-delta':
        markStepFirstToken();
        emit({
          type: 'reasoning-delta',
          text: part.text,
          newSegment: !currentStepHasReasoning,
          segmentId: part.id,
          stepId: lifecycle?.currentStepId,
        });
        currentStepHasReasoning = true;
        break;
      case 'reasoning-end':
        emit({ type: 'reasoning-end', segmentId: part.id, stepId: lifecycle?.currentStepId });
        break;
      case 'tool-input-start':
        emit({ type: 'tool-input-start', toolCallId: part.id, toolName: part.toolName, stepId: lifecycle?.currentStepId });
        break;
      case 'tool-input-delta':
        markStepFirstToken();
        emit({ type: 'tool-input-delta', toolCallId: part.id, delta: part.delta, stepId: lifecycle?.currentStepId });
        break;
      case 'tool-input-end':
        emit({ type: 'tool-input-end', toolCallId: part.id, stepId: lifecycle?.currentStepId });
        break;
      case 'tool-call':
        emit({
          type: 'tool-call',
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          input: part.input,
          googleThoughtSignature: part.providerMetadata?.google?.thoughtSignature,
          summary: formatToolCallSummary(part.toolName, part.input),
          stepId: lifecycle?.currentStepId,
        });
        break;
      case 'tool-error':
        if (
          part.toolName === 'schedule_wakeup'
          && loopControl?.wakeupScheduled
        ) {
          return finishStreamForWakeup({ loopControl, lifecycle, emit });
        }
        emit({
          type: 'tool-error',
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          error: part.error,
          stepId: lifecycle?.currentStepId,
        });
        break;
      case 'finish-step':
        if (stepFirstTokenAt != null) {
          timing.prefill_ms += stepFirstTokenAt - stepStartedAt;
          timing.decode_ms += Date.now() - stepFirstTokenAt;
        }
        emit({
          type: 'step-finish',
          stepId: lifecycle?.currentStepId,
          usage: normalizeAiUsage(part.usage),
          finishReason: part.finishReason,
        });
        if (lifecycle) lifecycle.currentStepId = null;
        break;
      case 'finish':
        finishReason = part.finishReason;
        break;
      case 'abort':
        if (loopControl?.wakeupScheduled && !loopControl.parentAborted?.()) {
          return finishStreamForWakeup({ loopControl, lifecycle, emit });
        }
        throw createAbortError(part.reason);
      case 'error':
        if (loopControl?.wakeupScheduled && !loopControl.parentAborted?.()) {
          return finishStreamForWakeup({ loopControl, lifecycle, emit });
        }
        throw asError(part.error);
      default:
        break;
    }
  }

  const [steps, usage, totalUsage] = await Promise.all([
    result.steps,
    result.usage,
    result.totalUsage,
  ]);
  return {
    finishReason: finishReason || await result.finishReason,
    steps,
    usage: normalizeAiUsage(usage),
    totalUsage: normalizeAiUsage(totalUsage),
    timing: { ...timing, duration_ms: Date.now() - streamStartedAt },
    // Each SDK step contains the cumulative response, not just its delta.
    responseMessages: steps.at(-1)?.response.messages || [],
    modelCallCount: steps.length,
  };
}

async function* modelStreamWithTimeout(stream, timeout, signal) {
  const limits = normalizeModelTimeout(timeout);
  if (!limits.totalMs && !limits.stepMs && !limits.chunkMs && !signal) {
    yield* stream;
    return;
  }

  const reader = stream.getReader();
  const totalStartedAt = Date.now();
  let stepStartedAt = totalStartedAt;
  let lastChunkAt = null;
  let completed = false;
  let cancellationReason = null;
  const pendingDelegations = new Set();

  try {
    while (true) {
      if (stepStartedAt == null) stepStartedAt = Date.now();
      const deadlines = [
        modelDeadline('total', totalStartedAt, limits.totalMs),
        // Each child has its own model deadlines. Waiting for a batch of
        // children is tool execution, not a stalled parent model response.
        !pendingDelegations.size && modelDeadline('step', stepStartedAt, limits.stepMs),
        !pendingDelegations.size && modelDeadline('chunk', lastChunkAt, limits.chunkMs),
      ].filter(Boolean);
      const nearest = deadlines.sort((left, right) => left.at - right.at)[0] || null;

      let next;
      try {
        next = await readModelStreamPart(reader, nearest, signal);
      } catch (error) {
        cancellationReason = error;
        throw error;
      }

      if (next.done) {
        completed = true;
        return;
      }

      yield next.value;
      const part = next.value;
      if (part?.toolName === 'spawn_agent') {
        if (part.type === 'tool-call') pendingDelegations.add(part.toolCallId);
        if ((part.type === 'tool-result' || part.type === 'tool-error')
            && pendingDelegations.delete(part.toolCallId) && !pendingDelegations.size) {
          stepStartedAt = Date.now();
        }
      }
      if (part?.type === 'finish-step') {
        // AI SDK starts a fresh per-step timeout for the next model request and
        // clears its inter-chunk timer while tools/stop conditions are handled.
        stepStartedAt = null;
        lastChunkAt = null;
      } else {
        lastChunkAt = Date.now();
      }
    }
  } finally {
    if (!completed) {
      Promise.resolve(reader.cancel(cancellationReason || createAbortError()))
        .catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // A provider that ignores cancellation may keep its read request pending.
      // Cancelling above is best effort; the timed caller has already detached.
    }
  }
}

function normalizeModelTimeout(timeout) {
  if (typeof timeout === 'number') {
    return { totalMs: positiveTimeout(timeout), stepMs: null, chunkMs: null };
  }
  return {
    totalMs: positiveTimeout(timeout?.totalMs),
    stepMs: positiveTimeout(timeout?.stepMs),
    chunkMs: positiveTimeout(timeout?.chunkMs),
  };
}

function positiveTimeout(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function modelDeadline(kind, startedAt, timeoutMs) {
  return startedAt != null && timeoutMs
    ? { kind, timeoutMs, at: startedAt + timeoutMs }
    : null;
}

async function readModelStreamPart(reader, deadline, signal) {
  if (signal?.aborted) throw modelAbortError(signal);
  let timerId;
  let onAbort;
  try {
    const racers = [reader.read()];
    if (deadline) {
      racers.push(new Promise((_resolve, reject) => {
        timerId = setTimeout(() => {
          const error = new Error(
            `Model stream ${deadline.kind} timed out after ${deadline.timeoutMs} ms. Verify that the configured LLM endpoint is reachable from this runtime.`
          );
          error.name = 'ModelTimeoutError';
          error.code = 'MODEL_TIMEOUT';
          reject(error);
        }, Math.max(0, deadline.at - Date.now()));
      }));
    }
    if (signal) {
      racers.push(new Promise((_resolve, reject) => {
        onAbort = () => reject(modelAbortError(signal));
        signal.addEventListener('abort', onAbort, { once: true });
      }));
    }
    return await Promise.race(racers);
  } finally {
    clearTimeout(timerId);
    signal?.removeEventListener('abort', onAbort);
  }
}

function modelAbortError(signal) {
  return signal?.reason instanceof Error
    ? signal.reason
    : createAbortError(signal?.reason);
}

function finishStreamForWakeup({ loopControl, lifecycle, emit }) {
  loopControl?.abortTurn?.();
  if (lifecycle?.currentStepId) {
    emit({
      type: 'step-finish',
      stepId: lifecycle.currentStepId,
      finishReason: 'tool-calls',
    });
    lifecycle.currentStepId = null;
  }
  return {
    finishReason: 'tool-calls',
    steps: [],
    usage: null,
    totalUsage: null,
    responseMessages: [],
    modelCallCount: 1,
  };
}

function createWakeupScheduledControl(wakeup = null) {
  const error = new Error('Wake-up scheduled');
  error.name = 'WakeupScheduledControl';
  error.code = WAKEUP_SCHEDULED_CONTROL_CODE;
  error[WAKEUP_SCHEDULED_CONTROL_BRAND] = true;
  error.wakeup = wakeup;
  return error;
}

function isWakeupScheduledControl(error) {
  return error?.[WAKEUP_SCHEDULED_CONTROL_BRAND] === true;
}

function buildAgentLoopResult({ state, runId, usage, summaryState }) {
  return {
    content: state.content,
    thinking: state.thinking,
    toolCalls: state.toolCalls,
    transcript: state.transcript,
    usage,
    // Conversation summary to persist on the assistant reply so the next turn
    // resumes from it instead of re-summarizing the same middle turns.
    summaryState: summaryState || null,
    run: {
      id: runId,
      status: state.status,
      finishReason: state.finishReason,
      steps: state.steps,
      compactions: state.compactions,
    },
  };
}

function createTurnController(parentSignal, enabled) {
  if (!enabled) {
    return {
      signal: parentSignal,
      abort() {},
      dispose() {},
    };
  }
  const controller = new AbortController();
  const relayAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) relayAbort();
  else parentSignal?.addEventListener('abort', relayAbort, { once: true });

  return {
    signal: controller.signal,
    abort(reason) {
      if (!controller.signal.aborted) controller.abort(reason);
    },
    dispose() {
      parentSignal?.removeEventListener('abort', relayAbort);
    },
  };
}

/**
 * Bound multi-step history without separating native assistant tool calls from
 * their tool-result messages. Initial user history is already summarized by
 * assembleApiMessages(); this protects the additional AI SDK loop history.
 */
function compactAiMessages(messages, budget, required, summaryMessage) {
  const blocks = groupAiMessageBlocks(messages);
  const kept = new Array(blocks.length);
  let remaining = budget;
  const keep = (index, block = blocks[index]) => {
    const tokens = estimateTokens(block);
    if (tokens > remaining) return false;
    kept[index] = block;
    remaining -= tokens;
    return true;
  };
  for (const message of [...required, summaryMessage].filter(Boolean)) {
    const index = blocks.findIndex((block) => block[0] === message);
    if (index >= 0) keep(index);
  }

  const userIndex = blocks.findIndex((block) => block[0] === required[0]);
  const latestTool = blocks.findLastIndex((block, index) => index > userIndex && block[1]?.role === 'tool');
  let tail = blocks.length - 1;
  const keepTail = (limit) => {
    for (let count = 0; tail >= 0 && count < limit;) {
      const index = tail--;
      if (kept[index]) continue;
      if (keep(index)) count += 1;
      else if (index === latestTool) {
        const shortened = fitLatestToolBlock(blocks[index], remaining);
        if (keep(index, shortened ?? [{ role: 'user', content: '[A recent tool exchange already ran but was omitted to fit the context budget. Verify its effects before retrying.]' }])) count += 1;
      }
    }
  };
  keepTail(8);
  for (let index = 0; index < Math.min(4, blocks.length); index += 1) {
    if (!kept[index]) keep(index);
  }
  keepTail(Infinity);
  const firstUser = kept.findIndex((block) => block?.[0].role === 'user');
  return kept.flatMap((block, index) => index < firstUser && block[0].role === 'assistant' ? [] : block);
}

function fitLatestToolBlock(block, budget) {
  const resultCount = block.slice(1).reduce((count, message) => count + message.content.length, 0);
  if (!resultCount) return null;
  const shorten = (maxChars) => [block[0], ...block.slice(1).map((message) => ({
    ...message,
    content: message.content.map((part) => {
      const value = part.output?.value;
      if (part.type !== 'tool-result' || typeof value !== 'string' || value.length <= maxChars) return part;
      const compacted = compactToolResultForModel({ name: part.toolName }, value, { maxChars });
      return { ...part, output: { ...part.output, value: compacted } };
    }),
  }))];
  // Never alter the call arguments or IDs: if even the minimal block is too
  // large, the caller omits the entire exchange, not an unmatched half.
  const minChars = 64;
  const minimal = shorten(minChars);
  const room = budget - estimateTokens(minimal);
  if (room < 0) return null;
  for (let extra = Math.floor(room / resultCount) * 4; extra > 0; extra = Math.floor(extra / 2)) {
    const shortened = shorten(minChars + extra);
    if (estimateTokens(shortened) <= budget) return shortened;
  }
  return minimal;
}

function groupAiMessageBlocks(messages) {
  const blocks = [];
  for (let index = 0; index < messages.length; index += 1) {
    const block = [messages[index]];
    if (hasNativeToolCall(messages[index])) {
      while (messages[index + 1]?.role === 'tool') block.push(messages[++index]);
    }
    blocks.push(block);
  }
  return blocks;
}

function hasNativeToolCall(message) {
  return message?.role === 'assistant'
    && Array.isArray(message.content)
    && message.content.some((part) => part?.type === 'tool-call');
}

function formatToolCallSummary(name, args = {}, result = '') {
  if (name === 'write_browser_file' || name === 'write_sandbox_file') {
    const path = typeof args.path === 'string' && args.path.trim() ? args.path : 'file';
    const contentSize = typeof args.content === 'string' ? ` (${formatBytes(args.content.length)})` : '';
    const target = name === 'write_browser_file' ? 'browser' : 'sandbox';
    return `${target}: ${path}${contentSize}`;
  }
  if (name === 'memory') return [args.action, args.type, args.id].filter(Boolean).join(' ');
  if (name === 'skill') {
    const target = [args.name, args.reference_name].filter(Boolean).join('/');
    const contentSize = args.action === 'write' && typeof args.content === 'string'
      ? ` (${formatBytes(args.content.length)})`
      : '';
    return [args.action, target || args.query].filter(Boolean).join(' ') + contentSize;
  }
  if (name !== 'spawn_agent') return undefined;

  const completedAgents = [];
  for (const match of String(result).matchAll(/(?:Sub-agent|Agent)\s+(.+?)\s+\(agent-[^)]+\)\s+completed/g)) {
    completedAgents.push(match[1]);
  }
  if (completedAgents.length) return completedAgents.join(', ');

  const tasks = Array.isArray(args.tasks) && args.tasks.length ? args.tasks : [args];
  return tasks.map((task, index) => {
    if (task.agent_id && task.agent_name) return `${task.agent_name} (${task.agent_id})`;
    if (task.agent_id) return task.agent_id;
    if (task.agent_name) return task.agent_name;
    return tasks.length > 1 ? `current agent task ${index + 1}` : 'current agent';
  }).join(', ');
}

function formatAbortResult(stdout, stderr) {
  let output = '';
  if (stdout) output += `Stdout:\n${stdout}`;
  if (stderr) output += `${output ? '\n' : ''}Stderr:\n${stderr}`;
  return `${output ? `${output}\n` : ''}Aborted`;
}

function runningToolStatus(name, args = {}) {
  return name === 'write_browser_file' || name === 'write_sandbox_file' || (name === 'skill' && args.action === 'write')
    ? 'writing'
    : 'running';
}

function formatDoomLoopBlock(toolName, threshold) {
  return [
    `Tool execution blocked: ${toolName} was requested ${threshold} consecutive times with identical input.`,
    'This call was not run to prevent a doom loop. Change the approach, inspect the prior result, or request explicit user approval before retrying.',
  ].join('\n');
}

function formatDangerousCommandBlock(toolName, input, reason) {
  return [
    `Tool execution blocked by the user: ${toolName} would run a command that ${reason}.`,
    `Command: ${typeof input?.command === 'string' ? input.command : '(unknown)'}`,
    'The user declined to run it. Do not retry the same command. Choose a safer alternative, narrow the scope, or explain what you intended so the user can run it manually.',
  ].join('\n');
}

async function requestToolApproval(handler, permission) {
  if (typeof handler !== 'function') return false;
  try {
    return (await handler(permission)) === true;
  } catch (err) {
    console.warn('Tool permission callback failed:', err?.message || err);
    return false;
  }
}

function createAgentRunId() {
  const suffix = globalThis.crypto?.randomUUID?.().slice(0, 8)
    || Math.random().toString(36).slice(2, 10);
  return `run-${Date.now()}-${suffix}`;
}

function createAbortError(reason = 'aborted') {
  const error = new Error(String(reason || 'aborted'));
  error.name = 'AbortError';
  return error;
}

function asError(value) {
  return value instanceof Error ? value : new Error(String(value || 'Agent stream failed'));
}

function normalizeMaxRounds(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_ROUNDS;
  return Math.min(Math.max(Math.floor(parsed), 1), ABSOLUTE_MAX_ROUNDS);
}

function normalizeModelMaxRetries(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_MODEL_MAX_RETRIES;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_MODEL_MAX_RETRIES;
  return Math.min(Math.floor(parsed), ABSOLUTE_MODEL_MAX_RETRIES);
}

function enrichEmptyCauseMessage(error) {
  if (!error?.message || !/:\s*$/.test(error.message)) return error;
  const cause = error.cause;
  const detail = cause?.code
    || String(cause?.message || '').trim()
    || cause?.errors?.map((item) => item?.code || item?.message).find(Boolean);
  if (!detail) return error;
  try {
    error.message = `${error.message.trimEnd()} ${detail}`;
    return error;
  } catch {
    const enriched = new Error(`${error.message.trimEnd()} ${detail}`, { cause: error });
    enriched.name = error.name;
    return enriched;
  }
}

/**
 * Text-only chat models reject multimodal user content with parameter errors
 * such as Zhipu GLM's `messages.content.type 参数非法，取值范围 ["text"]`.
 * Image parts are the only non-text content this loop ever sends, so when the
 * outgoing request carried user images, translate the cryptic provider message
 * into the actual remedy instead of surfacing it verbatim.
 */
function rewriteImageContentRejection(error, apiMessages, model) {
  if (!error?.message) return error;
  const requestHasImages = (apiMessages || []).some(
    (message) => message?.role === 'user' && Array.isArray(message.images) && message.images.length > 0
  );
  if (!requestHasImages || !isContentPartTypeRejection(error.message)) return error;
  error.code = 'MODEL_REJECTED_IMAGE_INPUT';
  error.message = [
    `The selected model${model ? ` (${model})` : ''} does not support image input: the provider rejected the attached images.`,
    `Provider error: ${error.message}`,
    'Remove the images from this conversation or switch to a multimodal (vision-capable) model, then retry.',
  ].join(' ');
  return error;
}

function isContentPartTypeRejection(message) {
  const text = String(message || '');
  if (/\binput_image\b/i.test(text) && /unsupported|not support|not allowed|invalid|only (?:accepts?|supports?)|不支持|非法/i.test(text)) {
    return true;
  }
  if (!/messages\.content(?:\[\d+\])?\.type/i.test(text)) return false;
  // Gateways either name the rejected image part or list text as the only
  // accepted content type (Chinese and English variants).
  return /image(?:_url)?/i.test(text)
    || /(?:取值范围|allowed|valid|expected|支持)[^\n]*["']?\s*text\s*["']?/i.test(text);
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
}

function addUsage(left, right) {
  const first = left || emptyUsage();
  const second = right || emptyUsage();
  return {
    prompt_tokens: first.prompt_tokens + second.prompt_tokens,
    completion_tokens: first.completion_tokens + second.completion_tokens,
    total_tokens: first.total_tokens + second.total_tokens,
  };
}

function buildUsageReport(latestUsage, totalUsage, contextWindow, modelCallCount, timing = null) {
  const latest = latestUsage || totalUsage;
  if (!hasUsageTokens(latest)) return null;
  const total = totalUsage || latest;
  const hasTiming = timing && (timing.first_token_ms != null || timing.prefill_ms > 0 || timing.decode_ms > 0);
  return {
    ...latest,
    content_len: contextWindow,
    turn_prompt_tokens: total.prompt_tokens,
    turn_completion_tokens: total.completion_tokens,
    turn_total_tokens: total.total_tokens,
    model_call_count: modelCallCount || 1,
    ...(hasTiming ? { timing } : {}),
  };
}

function emptyUsage() {
  return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
}

function hasUsageTokens(usage) {
  return !!usage && (usage.prompt_tokens > 0 || usage.completion_tokens > 0 || usage.total_tokens > 0);
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`;
}

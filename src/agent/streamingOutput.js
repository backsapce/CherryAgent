/**
 * Live tool output shown in the UI terminal. Only the newest window is kept:
 * the model never sees this text (tool results are capped separately), and an
 * unbounded buffer would grow with the process it is streaming.
 */
export const STREAMING_TOOL_OUTPUT_MAX_CHARS = 80_000;

/**
 * Append a streaming chunk, trimming to the newest maxChars when the combined
 * text outgrows the window. The notice explains the cut so the tail is never
 * mistaken for the beginning of the output.
 */
export function appendStreamingOutput(existing, chunk, streamName = 'stream') {
  const combined = `${existing || ''}${chunk || ''}`;
  if (combined.length <= STREAMING_TOOL_OUTPUT_MAX_CHARS) return combined;
  const notice = `[${streamName} streaming output trimmed to latest ${STREAMING_TOOL_OUTPUT_MAX_CHARS} chars]\n`;
  const tailBudget = Math.max(1, STREAMING_TOOL_OUTPUT_MAX_CHARS - notice.length);
  return `${notice}${combined.slice(-tailBudget)}`;
}

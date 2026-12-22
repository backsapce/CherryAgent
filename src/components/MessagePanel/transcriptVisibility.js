export function hasRenderableTranscript(transcript, toolCalls, streaming = false) {
  if (!Array.isArray(transcript) || transcript.length === 0) return false;
  const toolIds = new Set((toolCalls || []).map((toolCall) => toolCall?.id).filter(Boolean));

  return transcript.some((segment) => {
    if (!segment) return false;
    if (segment.type === 'tool') return toolIds.has(segment.toolCallId);
    if (String(segment.content || '').trim()) return true;
    return segment.type === 'reasoning'
      && streaming
      && segment.status !== 'finished';
  });
}

// A provider may send the summary and end its part in the same render frame.
// Keep the latest summary visible between parts until text or a tool takes over.
export function liveThinkingSegment(transcript, streaming) {
  if (!streaming) return null;
  const last = transcript.at(-1);
  if (last?.type !== 'reasoning') return null;

  for (let i = transcript.length - 1; i >= 0; i--) {
    const segment = transcript[i];
    if (segment.type !== 'reasoning' || segment.stepId !== last.stepId) break;
    if (segment.content?.trim()) return segment;
  }
  return last.status === 'finished' ? null : last;
}

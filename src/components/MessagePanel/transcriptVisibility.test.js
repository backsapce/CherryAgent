import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAgentEvent, createAgentEventState } from '../../agent/events.js';
import { hasRenderableTranscript, liveThinkingSegment } from './transcriptVisibility.js';

test('an empty text-start segment does not hide fallback content or errors', () => {
  const transcript = [{ id: 'text:one', type: 'text', content: '', status: 'streaming' }];
  assert.equal(hasRenderableTranscript(transcript, [], true), false);
  assert.equal(hasRenderableTranscript(transcript, [], false), false);
});

test('visible text, tools, and active reasoning remain transcript-rendered', () => {
  assert.equal(hasRenderableTranscript([
    { id: 'text:one', type: 'text', content: 'answer', status: 'finished' },
  ], [], false), true);
  assert.equal(hasRenderableTranscript([
    { id: 'tool:one', type: 'tool', toolCallId: 'call-one', content: '' },
  ], [{ id: 'call-one' }], false), true);
  assert.equal(hasRenderableTranscript([
    { id: 'reasoning:one', type: 'reasoning', content: '', status: 'streaming' },
  ], [], true), true);
});

test('a summary received at part completion stays visible until the next summary or output', () => {
  let state = createAgentEventState();
  const emit = (type, segmentId, text) => {
    state = applyAgentEvent(state, { type, stepId: 's1', segmentId, text });
  };
  const live = () => liveThinkingSegment(state.transcript, true);
  emit('reasoning-start', 'r1');
  assert.equal(live().content, '');
  emit('reasoning-delta', 'r1', 'Check the input.');
  emit('reasoning-end', 'r1');
  assert.equal(live().content, 'Check the input.');
  assert.equal(liveThinkingSegment(state.transcript, false), null);

  emit('reasoning-start', 'r2');
  emit('reasoning-delta', 'r2', '  ');
  assert.equal(live().content, 'Check the input.');
  emit('reasoning-delta', 'r2', 'Verify the result.');
  assert.equal(live(), state.transcript.at(-1));
  emit('text-start', 'answer');
  assert.equal(live(), null);
});

test('a thinking preview never carries across tools or steps', () => {
  const summary = { type: 'reasoning', status: 'finished', stepId: 's1', content: 'Earlier summary' };
  const tool = { type: 'tool', toolCallId: 'call' };
  const empty = { type: 'reasoning', status: 'streaming', stepId: 's1', content: '' };
  assert.equal(liveThinkingSegment([summary, tool], true), null);
  assert.equal(liveThinkingSegment([summary, tool, empty], true), empty);
  assert.equal(liveThinkingSegment([summary, { ...empty, stepId: 's2' }], true).content, '');
  assert.equal(liveThinkingSegment([{ ...empty, status: 'finished' }], true), null);
});

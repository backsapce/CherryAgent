import test from 'node:test';
import assert from 'node:assert/strict';
import { isJobToolName, jobCommandHint, jobTerminalOutput, jobTerminalText, parseJobSnapshot } from './jobToolOutput.js';

const snapshot = {
  job_id: 'job-e49410da',
  status: 'completed',
  command: 'cd /app && npm test',
  exit_code: 0,
  log: 'ok 1 passes\n',
  error: null,
};

test('parseJobSnapshot accepts job tool results, rejects everything else', () => {
  assert.equal(parseJobSnapshot({ name: 'wait_command', result: JSON.stringify(snapshot) }).job_id, snapshot.job_id);
  assert.equal(parseJobSnapshot({ name: 'get_command', result: snapshot }).command, snapshot.command);
  assert.equal(parseJobSnapshot({ name: 'execute_command', result: JSON.stringify(snapshot) }), null);
  assert.equal(parseJobSnapshot({ name: 'wait_command', result: 'wait_command: pass command or job_id.' }), null);
  assert.equal(parseJobSnapshot({ name: 'wait_command', result: 'null' }), null);
  assert.equal(parseJobSnapshot({ name: 'stop_command' }), null);
});

test('jobTerminalOutput shows the command line plus log, not the JSON', () => {
  const emptyLog = parseJobSnapshot({ name: 'wait_command', result: JSON.stringify({ ...snapshot, log: '' }) });
  assert.equal(jobTerminalOutput(emptyLog), '$ cd /app && npm test');
  const withLog = parseJobSnapshot({ name: 'wait_command', result: JSON.stringify(snapshot) });
  assert.equal(jobTerminalOutput(withLog), '$ cd /app && npm test\nok 1 passes');
});

test('jobTerminalOutput appends job-level errors and tolerates missing snapshots', () => {
  const failed = parseJobSnapshot({
    name: 'get_command',
    result: JSON.stringify({ ...snapshot, log: '', error: 'Agent server restarted.' }),
  });
  assert.equal(jobTerminalOutput(failed), '$ cd /app && npm test\nerror: Agent server restarted.');
  assert.equal(jobTerminalOutput(null), '');
});

test('jobCommandHint falls back to the job_id while a job tool is still running', () => {
  assert.equal(jobCommandHint({ command: 'npm run build' }), 'npm run build');
  assert.equal(jobCommandHint({ job_id: 'job-e49410da' }), 'job-e49410da');
  assert.equal(jobCommandHint({ command: '   ' }), undefined);
  assert.equal(jobCommandHint(undefined), undefined);
});

test('isJobToolName recognizes the managed job tools only', () => {
  assert.equal(isJobToolName('start_command'), true);
  assert.equal(isJobToolName('wait_command'), true);
  assert.equal(isJobToolName('get_command'), true);
  assert.equal(isJobToolName('stop_command'), true);
  assert.equal(isJobToolName('execute_command'), false);
  assert.equal(isJobToolName(undefined), false);
});

test('jobTerminalText shows a running job command with its streamed log', () => {
  const running = {
    name: 'wait_command',
    status: 'running',
    parsedArgs: { command: 'for i in $(seq 1 30); do echo "$i"; sleep 1; done' },
    terminalOutput: '1\n2\n3\n',
  };
  assert.equal(
    jobTerminalText(running),
    '$ for i in $(seq 1 30); do echo "$i"; sleep 1; done\n1\n2\n3',
  );
  // Before the first push arrives the command line alone still tells the
  // user what the open terminal is waiting on.
  assert.equal(
    jobTerminalText({ ...running, terminalOutput: '' }),
    '$ for i in $(seq 1 30); do echo "$i"; sleep 1; done',
  );
  // Waiting on an existing job_id has no inline command to show.
  assert.equal(
    jobTerminalText({ ...running, parsedArgs: { job_id: 'job-e49410da' }, terminalOutput: 'tick\n' }),
    '$ job-e49410da\ntick',
  );
});

test('jobTerminalText prefers a resolved snapshot and falls back to result text', () => {
  const completed = {
    name: 'wait_command',
    status: 'completed',
    result: JSON.stringify(snapshot),
    terminalOutput: 'partial stale log\n',
  };
  assert.equal(jobTerminalText(completed), '$ cd /app && npm test\nok 1 passes');

  const rejected = {
    name: 'wait_command',
    status: 'error',
    result: 'wait_command: pass command (start a new job and wait) or job_id.',
  };
  assert.equal(jobTerminalText(rejected), 'wait_command: pass command (start a new job and wait) or job_id.');
});

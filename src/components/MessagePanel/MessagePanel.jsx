import ReasoningSelect from '../Settings/ReasoningSelect';
import { agentReasoningEffort } from '../../agents/agentModel';
import { listAgents, updateAgentConfig } from '../../agents/agents';
import ModelProviderIcon from '../Icons/ModelProviderIcon';
import { memo, forwardRef, lazy, Suspense, useImperativeHandle, useState, useRef, useEffect, useLayoutEffect, useMemo } from 'react';
import { useI18n } from '../../i18n/context';
import { getAgentDir, getFileBlob, normalizeWorkspaceRelativePath, readAgentFileBlob } from '../../vfs/opfs';
import { downloadE2bFile, downloadFile, downloadRemoteFile, E2B_AGENT_ID, listFiles, readFileText } from '../../models/agent';
import config from '../../config/config';
import {
  normalizeShowHiddenFiles,
  SHOW_HIDDEN_FILES_CONFIG_PATH,
} from '../../config/fileVisibility';
import { getSyncStatus, subscribeSyncStatus } from '../../sync/syncManager';
import { syncProgressDetail, syncProgressLabel } from '../../sync/progress';
import { FILE_MANAGER_DRAG_TYPE, readFileManagerDragItem } from '../FileManage/fileDrag';
import { imageMimeFromFileName } from '../FileManage/imagePreviewUtils';
import { loadDroppedImage } from './droppedImage';
import { imageDownloadName } from './imageDownload';
import { splitTaggedReasoningContent } from '../../agent/reasoningTags';
import { searchSkills } from '../../agent/skills';
import { parseUnifiedDiff } from '../../agent/lineDiff';
import { ChevronRight, Settings as SettingsIcon, Folder, File, FileEdit, FilePlus, Copy, GitFork, MessageSquare, Plus, X, Send, Stop, Plug, Cloud, User, ImageGenerate, Refresh, Activity } from '../Icons/Icons';
import { getSkillCommandRange } from './skillCommand';
import {
  clampRestoredScrollTop,
  isContentVisibilityRendered,
  resolveSessionScrollSwitch,
} from './sessionScrollRestore';
import { getScheduleWakeupRunAtMs } from './toolWakeupCountdown';
import { formatWaitDuration, getWaitCommandStartedAtMs, getWaitCommandWaitSeconds } from './toolWaitCountdown';
import { isJobToolName, jobCommandHint, jobTerminalText, parseJobSnapshot } from './jobToolOutput';
import { stripLegacyContextFileSummary } from '../../contextFiles';
import { formatBytes, imageMimeFromPath } from '../../utils/misc.js';
import { checkForUpdates, getUpdateStatus, subscribeUpdateStatus } from '../../utils/updateCheck';
import { hasRenderableTranscript, liveThinkingSegment } from './transcriptVisibility';
import { rehypeStreamWords } from './streamBlur';
import { resolveThinkingElapsed, timestampOf } from './thinkingElapsed';
import { deriveUsageStats, formatStatNumber, formatStatMs } from './usageStats';
import { formatWakeupCountdown } from '../SessionList/wakeupCountdown';
import ImagePreview from '../ImagePreview/ImagePreview';
import { usePreviewHistory } from '../ImagePreview/previewHistory';
import {
  collectAgentWorkspaceFiles,
  collectSandboxFiles,
  CONTEXT_SOURCE_BROWSER,
  CONTEXT_SOURCE_SANDBOX,
} from './mentionFiles';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import rehypeSanitize from 'rehype-sanitize';
import './MessagePanel.css';
import Select from '../Select/Select';

const Settings = lazy(() => import('../Settings/Settings'));
const LazyToolTerminal = lazy(() => import('./ToolTerminal'));

function ToolTerminal({ output }) {
  return (
    <Suspense fallback={<pre>{output}</pre>}>
      <LazyToolTerminal output={output} />
    </Suspense>
  );
}


const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB target (well under 10 MB API limit)
const MAX_DIMENSION = 2048;
const MESSAGE_HISTORY_PAGE_SIZE = 100;
const MOBILE_MESSAGE_HISTORY_PAGE_SIZE = 40;
// Attached-file content is embedded in the message, persisted to OPFS, and
// re-encoded by every sync push — bound it at attach time, not only at
// prompt time (boundContextFilesForPrompt).
const CONTEXT_FILE_ATTACH_MAX_BYTES = 512 * 1024;
const AUTO_SCROLL_BOTTOM_THRESHOLD = 48;
const LOAD_HISTORY_TOP_THRESHOLD = 24;
const SCROLL_CAPTURE_SETTLE_DELAY_MS = 120;
const SCROLL_DIRECTION_EPSILON = 2;
const EMPTY_COMPOSER_DRAFT = Object.freeze({
  input: '',
  pendingImages: Object.freeze([]),
  pendingContextFiles: Object.freeze([]),
  editingMessageId: null,
  editingText: '',
  mentionOpen: false,
  mentionQuery: '',
  mentionRange: null,
  mentionActiveIndex: 0,
  mentionFiles: Object.freeze([]),
  mentionLoading: false,
  mentionError: '',
  skillOpen: false,
  skillQuery: '',
  skillRange: null,
  skillActiveIndex: 0,
  skillOptions: Object.freeze([]),
  skillLoading: false,
  skillError: '',
});
const MARKDOWN_REMARK_PLUGINS = [remarkGfm];
const MARKDOWN_REHYPE_PLUGINS = [
  rehypeSanitize,
  [rehypeHighlight, { plainText: ['text', 'txt', 'plain'] }],
];
// Live streaming renders additionally wrap words for the blur-in reveal; the
// word-splitting plugin must run after sanitize so its spans survive as-is.
const MARKDOWN_REHYPE_STREAMING_PLUGINS = [rehypeSanitize, rehypeStreamWords];
const MARKDOWN_COMPONENTS = {
  pre: CodeBlock,
  a: MarkdownLink,
  img: BlockedMarkdownImage,
};

// Streaming re-renders replace the message list on every animation frame,
// which re-parses markdown for every visible message even though only the
// streaming one changed. Cache rendered elements (and legacy-summary strips)
// by content; React elements are immutable descriptors, so reuse is safe.
// The live streaming message bypasses both caches — its content mutates per
// flush and would evict everything else.
const RENDER_CACHE_LIMIT = 500;
const markdownRenderCache = new Map();
const strippedContentCache = new Map();

function cacheGet(cache, key) {
  const value = cache.get(key);
  if (value !== undefined && cache.size > 1) {
    cache.delete(key);
    cache.set(key, value);
  }
  return value;
}

function cacheSet(cache, key, value) {
  cache.set(key, value);
  if (cache.size > RENDER_CACHE_LIMIT) {
    cache.delete(cache.keys().next().value);
  }
}

function renderMarkdownElement(content, { streamBlur = false } = {}) {
  if (streamBlur) return <StreamingMarkdown content={content} />;
  return renderMarkdown(content);
}

// Cap Markdown parsing at 25 Hz. Count from the previous render so a
// sparse sandbox push doesn't have to wait another full throttle window.
const STREAM_MARKDOWN_INTERVAL_MS = 40;
const StreamingMarkdown = memo(function StreamingMarkdown({ content }) {
  const [displayed, setDisplayed] = useState(content);
  const lastRender = useRef(0);
  useLayoutEffect(() => { lastRender.current = performance.now(); }, [displayed]);
  const latest = useRef(content);
  const timer = useRef(null);
  useLayoutEffect(() => { latest.current = content; }, [content]);
  useEffect(() => {
    if (timer.current !== null || content === displayed) return;
    const remaining = STREAM_MARKDOWN_INTERVAL_MS - (performance.now() - lastRender.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      setDisplayed(latest.current);
    }, Math.max(0, remaining));
  }, [content, displayed]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return useMemo(() => renderMarkdown(displayed, true), [displayed]);
});

function renderMarkdown(content, streamBlur = false) {
  return (
    <ReactMarkdown
      remarkPlugins={MARKDOWN_REMARK_PLUGINS}
      rehypePlugins={streamBlur ? MARKDOWN_REHYPE_STREAMING_PLUGINS : MARKDOWN_REHYPE_PLUGINS}
      components={MARKDOWN_COMPONENTS}
    >
      {content}
    </ReactMarkdown>
  );
}

function cachedMarkdown(content) {
  const cached = cacheGet(markdownRenderCache, content);
  if (cached !== undefined) return cached;
  const element = renderMarkdownElement(content);
  cacheSet(markdownRenderCache, content, element);
  return element;
}

function cachedStripLegacyContent(content) {
  const cached = cacheGet(strippedContentCache, content);
  if (cached !== undefined) return cached;
  const stripped = stripLegacyContextFileSummary(content);
  cacheSet(strippedContentCache, content, stripped);
  return stripped;
}

function messageHistoryPageSize() {
  try {
    return window.matchMedia('(max-width: 768px)').matches
      ? MOBILE_MESSAGE_HISTORY_PAGE_SIZE
      : MESSAGE_HISTORY_PAGE_SIZE;
  } catch {
    return MESSAGE_HISTORY_PAGE_SIZE;
  }
}

// Links rendered from LLM markdown must never navigate this SPA away (that
// would unload the agent app), so force every anchor into a new tab. Target
// and rel are hardcoded here rather than taken from props: rehype-sanitize
// strips the target attribute, but custom components render their own JSX.
function MarkdownLink({ children, node: _node, ...props }) {
  return (
    <a {...props} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

function BlockedMarkdownImage({ alt }) {
  return <span className="blocked-markdown-image">[{alt || 'image'}: use an image display tool]</span>;
}

function contextSourceLabel(source) {
  return source === CONTEXT_SOURCE_SANDBOX ? 'sandbox' : 'workspace';
}

function contextFileKey(file) {
  return `${file?.source || CONTEXT_SOURCE_BROWSER}:${file?.relativePath || file?.displayPath || ''}`;
}

function resetEmptyTextareaCaret(textarea) {
  if (!textarea || textarea.value) return;
  textarea.scrollLeft = 0;
  textarea.scrollTop = 0;
  textarea.setSelectionRange(0, 0);
}

function isImeComposing(event) {
  return event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229;
}

function getMentionRange(value, caret) {
  const head = value.slice(0, caret);
  const start = head.lastIndexOf('@');
  if (start === -1) return null;
  if (start > 0 && !/\s/.test(value[start - 1])) return null;
  const query = value.slice(start + 1, caret);
  if (/\s/.test(query)) return null;
  return { start, end: caret, query };
}

function isImageGenerationToolName(name) {
  return /(^|[_-])(image|img|picture|photo|draw|vision)([_-]|$)|generate.*image|image.*generate/i.test(name || '');
}

function isImageGenerationPrompt(text) {
  return /\b(generate|create|make|draw|render|paint|design)\b[\s\S]{0,80}\b(image|picture|photo|illustration|poster|avatar|logo|icon)\b|\b(image|picture|photo|illustration|poster|avatar|logo|icon)\b[\s\S]{0,80}\b(generate|create|make|draw|render|paint|design)\b/i.test(text || '');
}

async function copyTextToClipboard(text) {
  const value = String(text || '');
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }

  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();

  try {
    const copied = document.execCommand('copy');
    if (!copied) throw new Error('Copy command failed');
  } finally {
    document.body.removeChild(textarea);
  }
}

function extractTextContent(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractTextContent).join('');
  if (typeof node === 'object' && node.props) return extractTextContent(node.props.children);
  return '';
}

function CodeBlock({ children, node: _node, ...props }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef(null);
  const codeText = useMemo(() => extractTextContent(children), [children]);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const handleCopyCode = async () => {
    if (!codeText) return;

    try {
      await copyTextToClipboard(codeText);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1200);
    } catch (err) {
      console.warn('Failed to copy code block', err);
    }
  };

  return (
    <div className="message-code-block">
      <pre {...props}>{children}</pre>
      <button
        type="button"
        className={`message-code-copy${copied ? ' copied' : ''}`}
        onClick={handleCopyCode}
        disabled={!codeText}
        title={copied ? t('message.copied') : t('message.copy')}
        aria-label={copied ? t('message.copied') : t('message.copy')}
      >
        <Copy width={14} height={14} />
      </button>
    </div>
  );
}

async function readAgentWorkspaceFile(agentId, relativePath) {
  const safePath = normalizeWorkspaceRelativePath(relativePath);
  const parts = safePath.split('/').filter(Boolean);
  const fileName = parts.pop();
  const dir = parts.length > 0 ? await getAgentDir(agentId, ...parts) : await getAgentDir(agentId);
  const fileHandle = await dir.getFileHandle(fileName);
  const file = await fileHandle.getFile();
  return file.text();
}

function contextFileName(file) {
  const path = String(file?.relativePath || file?.displayPath || 'File');
  return path.split('/').filter(Boolean).pop() || path;
}

function contextFileType(file) {
  const name = contextFileName(file);
  const extension = name.includes('.') ? name.split('.').pop().toUpperCase() : '';
  return extension.slice(0, 5) || 'FILE';
}

function contextFileKind(file) {
  const type = contextFileType(file).toLowerCase();
  if (type === 'pdf') return 'pdf';
  if (['csv', 'xls', 'xlsx'].includes(type)) return 'spreadsheet';
  if (['doc', 'docx', 'md', 'rtf', 'txt'].includes(type)) return 'document';
  if (['zip', 'gz', 'rar', 'tar', '7z'].includes(type)) return 'archive';
  return 'generic';
}

function FileAttachmentCard({ file, onRemove, removeLabel = 'Remove file' }) {
  const name = contextFileName(file);
  const type = contextFileType(file);
  const size = formatBytes(file?.size);
  const path = file?.relativePath || file?.displayPath || name;

  return (
    <div
      className={`file-attachment-card file-kind-${contextFileKind(file)}${onRemove ? ' removable' : ''}`}
      title={`${contextSourceLabel(file?.source)}: ${path}`}
    >
      <span className="file-attachment-icon" aria-hidden="true">
        <File width={22} height={22} />
        <span>{type}</span>
      </span>
      <span className="file-attachment-details">
        <span className="file-attachment-name">{name}</span>
        <span className="file-attachment-meta">{[type, size].filter(Boolean).join(' · ')}</span>
      </span>
      {onRemove && (
        <button
          type="button"
          className="file-attachment-remove"
          onClick={onRemove}
          title={removeLabel}
          aria-label={`${removeLabel}: ${name}`}
        >
          <X width={12} height={12} />
        </button>
      )}
    </div>
  );
}

/**
 * Compress / resize an image file so the resulting data-URL stays under the API limit.
 * Returns a base64 data-URL string.
 */
function compressImage(file) {
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      let { width, height } = img;

      // Scale down if either dimension exceeds MAX_DIMENSION
      if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
        const scale = Math.min(MAX_DIMENSION / width, MAX_DIMENSION / height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, width, height);

      // Try JPEG at decreasing quality until under the byte limit
      let quality = 0.85;
      let dataUrl = canvas.toDataURL('image/jpeg', quality);
      while (dataUrl.length > MAX_IMAGE_BYTES && quality > 0.1) {
        quality -= 0.15;
        dataUrl = canvas.toDataURL('image/jpeg', quality);
      }
      resolve(dataUrl);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      // Fallback: read raw (will likely fail at the API, but at least doesn't block UI)
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsDataURL(file);
    };
    img.src = url;
  });
}

const ContextBudget = ({ messages, llmConfig }) => {
  const { t } = useI18n();
  const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant' && m.usage);
  const usage = lastAssistant?.usage;
  const cached = usage?.cached_tokens ?? usage?.prompt_tokens_details?.cached_tokens;
  const inputTokens = usage?.prompt_tokens ?? usage?.input_tokens;
  const outputTokens = usage?.completion_tokens ?? usage?.output_tokens;
  const cacheRate = Number.isFinite(cached) && cached >= 0 && inputTokens > 0
    ? `${(Math.min(cached / inputTokens, 1) * 100).toFixed(1)}%`
    : '—';
  // Prefer the context window recorded by the run over the current profile.
  const total = [Number(usage?.content_len), Number(llmConfig?.contextWindow)]
    .find((value) => Number.isFinite(value) && value > 0);
  const used = usage?.total_tokens || (inputTokens || 0) + (outputTokens || 0);
  const contextRate = total ? `${(Math.min(used / total, 1) * 100).toFixed(1)}%` : '—';

  function formatTokens(value) {
    if (!Number.isFinite(value)) return '—';
    if (value >= 1000) return (value / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    return value.toString();
  }

  return (
    <div className="context-budget">
      <span>↑{formatTokens(inputTokens)}</span>
      <span>↓{formatTokens(outputTokens)}</span>
      <span>R{formatTokens(cached)}</span>
      <span aria-label={`${t('message.cacheHitRate')}: ${cacheRate}`}>CH{cacheRate}</span>
      <span>{contextRate}/{formatTokens(total)}</span>
    </div>
  );
};

function formatDuration(seconds) {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

const THINKING_PREVIEW_TAIL = 1000;

const MessageUsageStats = ({ usage }) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const handlePointerDown = (event) => {
      if (rootRef.current && !rootRef.current.contains(event.target)) setOpen(false);
    };
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const stats = deriveUsageStats(usage);
  const rows = [
    [t('message.usageInput'), formatStatNumber(stats.inputTokens)],
    [t('message.usageOutput'), formatStatNumber(stats.outputTokens)],
    [t('message.usageTotal'), formatStatNumber(stats.totalTokens)],
    [t('message.usageSpeed'), stats.speed ? `${stats.speed.toFixed(1)} tok/s` : '—'],
    [t('message.usagePrefill'), formatStatMs(stats.timing?.first_token_ms)],
    [t('message.usageDuration'), formatStatMs(stats.timing?.duration_ms)],
  ];

  return (
    <div className="message-stats" ref={rootRef}>
      <button
        type="button"
        className={`message-action-btn message-stats-btn${open ? ' active' : ''}`}
        onClick={() => setOpen((value) => !value)}
        title={t('message.usageStats')}
        aria-label={t('message.usageStats')}
        aria-expanded={open}
      >
        <Activity width={14} height={14} />
      </button>
      {open && (
        <div className="message-stats-popover" role="dialog" aria-label={t('message.usageStats')}>
          <div className="message-stats-title">{t('message.usageStats')}</div>
          {rows.map(([label, value]) => (
            <div className="message-stats-row" key={label}>
              <span className="message-stats-label">{label}</span>
              <span className="message-stats-value">{value}</span>
            </div>
          ))}
          {stats.modelCallCount > 1 && (
            <div className="message-stats-note">
              {t('message.usageModelCalls', { count: stats.modelCallCount })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

function toSingleLinePreview(text) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  return flat.length > THINKING_PREVIEW_TAIL ? '… ' + flat.slice(-THINKING_PREVIEW_TAIL) : flat;
}

const ThinkingBlock = ({ thinking, isThinking, startedAt, finishedAt }) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [fallbackStartedAt] = useState(() => Date.now());
  const [nowMs, setNowMs] = useState(() => Date.now());
  const previewRef = useRef(null);
  const effectiveStartedAt = timestampOf(startedAt) ?? fallbackStartedAt;

  useEffect(() => {
    if (!isThinking) return undefined;
    const timer = setInterval(() => setNowMs(Date.now()), 200);
    return () => clearInterval(timer);
  }, [isThinking, startedAt]);

  const previewText = useMemo(() => (isThinking ? toSingleLinePreview(thinking) : ''), [isThinking, thinking]);

  useLayoutEffect(() => {
    const el = previewRef.current;
    if (!el) return;
    el.scrollLeft = el.scrollWidth;
    el.classList.toggle('overflowing', el.scrollWidth > el.clientWidth + 1);
  }, [previewText]);

  if (!isThinking && !thinking?.trim()) return null;

  const shownElapsed = resolveThinkingElapsed({
    startedAt: effectiveStartedAt,
    finishedAt,
    isThinking,
    nowMs,
  }) ?? 0;
  const labelText = isThinking
    ? t('message.thinking')
    : thinking
      ? t('message.thoughtFor', { seconds: formatDuration(shownElapsed) })
      : null;

  return (
    <div className="thinking-block">
      <div className="thinking-row">
        <button className="thinking-toggle" onClick={() => setExpanded((v) => !v)}>
          <ChevronRight className={`thinking-chevron ${expanded ? 'expanded' : ''}`} width={11} height={11} />
          <span className="thinking-label">
            {labelText}
            {isThinking && (
              <>
                {' '}
                <span className="thinking-elapsed">{formatDuration(shownElapsed)}</span>
                <span className="thinking-dots"><span>.</span><span>.</span><span>.</span></span>
              </>
            )}
          </span>
        </button>
        {previewText && (
          <div
            className="thinking-preview"
            ref={previewRef}
            aria-hidden="true"
            onClick={() => setExpanded((v) => !v)}
          >{previewText}</div>
        )}
      </div>
      {expanded && (
        <div className="thinking-content">{thinking}</div>
      )}
    </div>
  );
};

const OldExecuteTerminalOutput = ({ result }) => {
  let output = '';
  if (result?.stdout) output += result.stdout;
  if (result?.stderr) output += `${output ? '\n' : ''}${result.stderr}`;
  return <ToolTerminal output={output} />;
};

function executeTerminalOutput(toolCall) {
  if (toolCall?.terminalOutput !== undefined) return String(toolCall.terminalOutput || '');
  const result = toolCall?.result;
  if (result && typeof result === 'object') {
    return [result.stdout, result.stderr].filter(Boolean).join(result.stdout && result.stderr ? '\n' : '');
  }
  if (typeof result !== 'string') return '';
  try {
    const parsed = JSON.parse(result);
    if (parsed && typeof parsed === 'object' && ('stdout' in parsed || 'stderr' in parsed)) {
      return [parsed.stdout, parsed.stderr].filter(Boolean).join(parsed.stdout && parsed.stderr ? '\n' : '');
    }
  } catch {
    // Current command results are already terminal-friendly text.
  }
  return result;
}

function parseImageReference(toolCall) {
  if (!['display_browser_image', 'display_sandbox_image'].includes(toolCall?.name)) return null;
  try {
    const reference = JSON.parse(toolCall.result || '');
    if (reference?.kind !== 'image_reference' || !reference.path) return null;
    return {
      ...reference,
      alt: toolCall.parsedArgs?.alt || reference.name || reference.path,
    };
  } catch {
    return null;
  }
}

const FILE_EDIT_TOOL_NAMES = new Set(['write_browser_file', 'write_sandbox_file']);

function parseFileEdit(toolCall) {
  if (!FILE_EDIT_TOOL_NAMES.has(toolCall?.name)) return null;
  try {
    const edit = JSON.parse(toolCall.result || '');
    if (edit?.kind !== 'file_edit' || typeof edit.path !== 'string') return null;
    return edit;
  } catch {
    return null;
  }
}

const DiffStat = ({ added, removed }) => {
  if (!added && !removed) return null;
  return (
    <span className="tool-diff-stat">
      {added > 0 && <span className="tool-diff-stat-add">+{added}</span>}
      {removed > 0 && <span className="tool-diff-stat-del">−{removed}</span>}
    </span>
  );
};

const ToolDiffBody = ({ edit }) => {
  const rows = useMemo(() => parseUnifiedDiff(edit.diff || ''), [edit.diff]);
  if (!rows.length) return null;
  return (
    <div className="tool-diff-body">
      {rows.map((row, index) => {
        if (row.type === 'hunk') {
          return <div className="tool-diff-row tool-diff-hunk" key={index}>{row.text}</div>;
        }
        if (row.type === 'meta') {
          return <div className="tool-diff-row tool-diff-meta" key={index}>{row.text}</div>;
        }
        return (
          <div className={`tool-diff-row tool-diff-${row.type}`} key={index}>
            <span className="tool-diff-line-num old">{row.type === 'add' ? '' : row.oldLine ?? ''}</span>
            <span className="tool-diff-line-num new">{row.type === 'del' ? '' : row.newLine ?? ''}</span>
            <span className="tool-diff-sign">{row.type === 'add' ? '+' : row.type === 'del' ? '−' : ''}</span>
            <span className="tool-diff-text">{row.text}</span>
          </div>
        );
      })}
    </div>
  );
};

const ToolFileDiff = ({ toolCall, edit }) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  return (
    <div className={`tool-block tool-diff-block${expanded ? ' expanded' : ''}`}>
      <div className="tool-header" onClick={() => setExpanded((v) => !v)}>
        <ChevronRight className={expanded ? 'expanded' : ''} width={11} height={11} />
        {edit.created ? (
          <FilePlus width={13} height={13} className="tool-kind-icon" />
        ) : (
          <FileEdit width={13} height={13} className="tool-kind-icon" />
        )}
        <span className="tool-label">{edit.created ? t('message.createFile') : t('message.editFile')}</span>
        <span className="tool-diff-path" title={edit.path}>{edit.path}</span>
        <DiffStat added={edit.added} removed={edit.removed} />
        {['pending', 'running', 'writing'].includes(toolCall?.status) && (
          <span className="tool-exit-code writing">{t('message.writing')}</span>
        )}
        {toolCall?.status === 'completed' && <span className="tool-exit-code success">{t('message.completed')}</span>}
        {(toolCall?.status === 'error' || toolCall?.status === 'aborted') && (
          <span className="tool-exit-code error">{t(toolCall.status === 'error' ? 'message.error' : 'message.aborted')}</span>
        )}
      </div>
      {expanded && edit.diff && <ToolDiffBody edit={edit} />}
    </div>
  );
};

const ToolImageReference = ({ reference, agentId, sandboxUrl }) => {
  const [imageUrl, setImageUrl] = useState('');
  const [downloadName, setDownloadName] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let disposed = false;
    let objectUrl = '';
    // Downloads queue behind every other image on the page; aborting on
    // unmount frees the queue slot instead of finishing invisibly.
    const abortController = new AbortController();
    setImageUrl('');
    setDownloadName('');
    setError('');

    const load = async () => {
      try {
        let blob;
        if (reference.source === 'browser') {
          if (!agentId) throw new Error('Browser agent workspace is unavailable.');
          blob = await readAgentFileBlob(agentId, reference.path);
        } else if (reference.source === 'sandbox') {
          if (!sandboxUrl) throw new Error('Sandbox runtime is disconnected.');
          blob = sandboxUrl === E2B_AGENT_ID
            ? await downloadE2bFile(reference.path)
            : await downloadRemoteFile(reference.path, sandboxUrl, { signal: abortController.signal });
        } else {
          throw new Error(`Unsupported image source: ${reference.source}`);
        }

        if (disposed) return;
        const mimeType = reference.mime_type || blob.type || imageMimeFromPath(reference.path);
        const displayBlob = blob.type || !mimeType ? blob : new Blob([blob], { type: mimeType });
        objectUrl = URL.createObjectURL(displayBlob);
        setDownloadName(imageDownloadName({
          name: reference.name,
          path: reference.path,
          mime_type: reference.mime_type,
        }, mimeType));
        setImageUrl(objectUrl);
      } catch (loadError) {
        if (!disposed) setError(loadError?.message || String(loadError));
      }
    };

    void load();
    return () => {
      disposed = true;
      abortController.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [agentId, reference.mime_type, reference.name, reference.path, reference.source, sandboxUrl]);

  if (error) return <div className="tool-image-error">{error}</div>;
  if (!imageUrl) return <div className="tool-image-loading">Loading image…</div>;
  return (
    <button className="tool-image-link" type="button" data-history-image-trigger title={reference.alt}>
      <img className="tool-image" src={imageUrl} alt={reference.alt} data-history-image data-download-name={downloadName} />
    </button>
  );
};

const ToolImageWall = ({ entries, agentId, sandboxUrl }) => {
  if (entries.length === 1) {
    return (
      <div className="tool-image-artifact">
        <ToolImageReference reference={entries[0].reference} agentId={agentId} sandboxUrl={sandboxUrl} />
      </div>
    );
  }
  return (
    <div className="tool-image-grid">
      {entries.map(({ toolCall, reference }) => (
        <ToolImageReference key={toolCall.id} reference={reference} agentId={agentId} sandboxUrl={sandboxUrl} />
      ))}
    </div>
  );
};

const ScheduleWakeupToolLabel = ({ label, runAtMs }) => {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const remainingMs = runAtMs - Date.now();
    if (!Number.isFinite(runAtMs) || remainingMs <= 0) return undefined;

    let timerId;
    const tick = () => {
      const nextNowMs = Date.now();
      setNowMs(nextNowMs);
      const nextRemainingMs = runAtMs - nextNowMs;
      if (nextRemainingMs > 0) {
        timerId = setTimeout(tick, Math.min(1000, nextRemainingMs));
      }
    };

    timerId = setTimeout(tick, Math.min(1000, remainingMs));
    return () => clearTimeout(timerId);
  }, [runAtMs]);

  return (
    <span className="tool-label">
      {label}
      <span className="tool-wakeup-countdown" role="timer" aria-live="off">
        {' · '}{formatWakeupCountdown(runAtMs, nowMs)}
      </span>
    </span>
  );
};

const WaitCommandToolLabel = ({ label, waitSeconds, startedAtMs, active }) => {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const deadlineMs = Number.isFinite(startedAtMs) ? startedAtMs + waitSeconds * 1000 : null;
  const countdown = active && Number.isFinite(deadlineMs);

  useEffect(() => {
    if (!countdown) return undefined;
    const remainingMs = deadlineMs - Date.now();
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) return undefined;

    let timerId;
    const tick = () => {
      const nextNowMs = Date.now();
      setNowMs(nextNowMs);
      const nextRemainingMs = deadlineMs - nextNowMs;
      if (nextRemainingMs > 0) {
        timerId = setTimeout(tick, Math.min(1000, nextRemainingMs));
      }
    };

    timerId = setTimeout(tick, Math.min(1000, remainingMs));
    return () => clearTimeout(timerId);
  }, [countdown, deadlineMs]);

  return (
    <span className="tool-label">
      {label}
      <span className="tool-wakeup-countdown" role="timer" aria-live="off">
        {countdown
          ? ` · ${formatWakeupCountdown(deadlineMs, nowMs)}`
          : ` · ≤${formatWaitDuration(waitSeconds)}`}
      </span>
    </span>
  );
};

const ToolBlock = ({ toolCall, onStopStreaming, agentId, sandboxUrl }) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const toggleExpanded = () => setExpanded((value) => !value);

  if (!toolCall) return null;

  // Old execute format: { cmd, result }
  if (toolCall.cmd) {
    const { cmd, result } = toolCall;
    const hasOutput = result && (result.stdout || result.stderr);
    return (
      <div className={`tool-block${expanded ? ' expanded' : ''}`}>
        <div className="tool-header" onClick={toggleExpanded}>
          <ChevronRight className={expanded ? 'expanded' : ''} width={11} height={11} />
          <span className="tool-label">{t('message.execute')}</span>
          <span className="tool-cmd">{cmd}</span>
          {result && (
            <span className={`tool-exit-code ${result.code === 0 ? 'success' : 'error'}`}>
              {t('message.exitCode', { code: result.code })}
            </span>
          )}
          {!result && <span className="tool-exit-code running">{t('message.running')}</span>}
        </div>
        {expanded && hasOutput && (
          <div className="tool-output terminal-output">
            <OldExecuteTerminalOutput result={result} />
          </div>
        )}
      </div>
    );
  }

  // New tool call format: { name, status?, result?, summary? }
  const { name, status, result, summary, parsedArgs, rawArgs } = toolCall;
  const job = parseJobSnapshot(toolCall);
  // Calls that waited on an existing job_id carry the command only inside the
  // job snapshot; show it in the header either way.
  const command = toolCall.command
    || (typeof job?.command === 'string' ? job.command : undefined)
    || jobCommandHint(parsedArgs);
  const exitCode = toolCall.exitCode !== undefined
    ? toolCall.exitCode
    : (typeof job?.exit_code === 'number' ? job.exit_code : undefined);
  const showShutdown = name === 'execute_command' && ['pending', 'running'].includes(status) && onStopStreaming;
  // Managed job tools always render as a terminal: a resolved call shows the
  // snapshot's command + log, and a running call shows the command it is
  // waiting on plus the log streamed so far.
  const isJobCall = isJobToolName(name);
  const renderTerminal = name === 'execute_command' || isJobCall;
  const isImageGeneration = isImageGenerationToolName(name);
  const imageReference = parseImageReference(toolCall);
  // A finished display-image call renders as just the picture — the
  // "creating image" header is only meaningful while the call is running.
  if (imageReference) {
    return (
      <div className="tool-image-artifact">
        <ToolImageReference reference={imageReference} agentId={agentId} sandboxUrl={sandboxUrl} />
      </div>
    );
  }
  // A completed write renders as a diff card with +/- line counts.
  const fileEdit = parseFileEdit(toolCall);
  if (fileEdit) {
    return <ToolFileDiff toolCall={toolCall} edit={fileEdit} />;
  }
  const label = renderTerminal ? t('message.execute') : (isImageGeneration ? t('message.imageGeneration') : name);
  const wakeupRunAtMs = getScheduleWakeupRunAtMs(toolCall);
  const waitSeconds = getWaitCommandWaitSeconds(toolCall);
  const waitStartedAtMs = getWaitCommandStartedAtMs(toolCall);
  const waitActive = waitSeconds != null && ['pending', 'running'].includes(status);
  const controlInput = name === 'schedule_wakeup'
    ? (parsedArgs ? JSON.stringify(parsedArgs, null, 2) : rawArgs || '')
    : '';
  const detailOutput = result || controlInput;

  return (
    <div className={`tool-block${expanded ? ' expanded' : ''}${isImageGeneration ? ' image-generation-tool' : ''}`}>
      <div className="tool-header" onClick={toggleExpanded}>
        <ChevronRight className={expanded ? 'expanded' : ''} width={11} height={11} />
        {isImageGeneration && <ImageGenerate width={13} height={13} className="tool-kind-icon" />}
        {Number.isFinite(wakeupRunAtMs) ? (
          <ScheduleWakeupToolLabel key={wakeupRunAtMs} label={label} runAtMs={wakeupRunAtMs} />
        ) : waitSeconds != null ? (
          <WaitCommandToolLabel label={label} waitSeconds={waitSeconds} startedAtMs={waitStartedAtMs} active={waitActive} />
        ) : (
          <span className="tool-label">{label}</span>
        )}
        {command && <span className="tool-cmd" title={command}>{command}</span>}
        {summary && <span className="tool-summary">{summary}</span>}
        {status === 'pending' && <span className="tool-exit-code running">{t('message.running')}</span>}
        {status === 'writing' && <span className="tool-exit-code writing">{t('message.writing')}</span>}
        {status === 'running' && <span className="tool-exit-code running">{t('message.running')}</span>}
        {status === 'completed' && exitCode !== undefined && (
          <span className={`tool-exit-code ${exitCode === 0 ? 'success' : 'error'}`}>
            {t('message.exitCode', { code: exitCode })}
          </span>
        )}
        {status === 'completed' && exitCode === undefined && <span className="tool-exit-code success">{t('message.completed')}</span>}
        {status === 'error' && <span className="tool-exit-code error">{t('message.error')}</span>}
        {status === 'blocked' && <span className="tool-exit-code blocked">{t('message.blocked')}</span>}
        {status === 'aborted' && <span className="tool-exit-code aborted">{t('message.aborted')}</span>}
        {showShutdown && (
          <button
            type="button"
            className="tool-shutdown-button"
            onClick={(event) => {
              event.stopPropagation();
              onStopStreaming();
            }}
            title={t('message.stop')}
            aria-label={t('message.stop')}
          >
            <Stop width={12} height={12} />
          </button>
        )}
      </div>
      {expanded && (detailOutput || (renderTerminal && ['pending', 'running'].includes(status))) && (
        <div className={`tool-output ${renderTerminal ? 'terminal-output' : ''}`}>
          {renderTerminal ? (
            <ToolTerminal output={isJobCall ? jobTerminalText(toolCall, job) : executeTerminalOutput(toolCall)} />
          ) : (
            <pre>{detailOutput}</pre>
          )}
        </div>
      )}
    </div>
  );
};

const ToolCallList = ({ toolCalls, onStopStreaming, agentId, sandboxUrl }) => {
  const items = [];
  let imageEntries = [];
  const flushImageEntries = () => {
    if (!imageEntries.length) return;
    items.push({ key: `image-wall-${imageEntries[0].toolCall.id}`, imageEntries });
    imageEntries = [];
  };
  for (const toolCall of toolCalls) {
    const reference = parseImageReference(toolCall);
    if (reference) {
      imageEntries.push({ toolCall, reference });
    } else {
      flushImageEntries();
      items.push({ key: toolCall.id || `tool-${items.length}`, toolCall });
    }
  }
  flushImageEntries();
  return items.map((item) => (item.toolCall ? (
    <ToolBlock
      key={item.key}
      toolCall={item.toolCall}
      onStopStreaming={onStopStreaming}
      agentId={agentId}
      sandboxUrl={sandboxUrl}
    />
  ) : (
    <ToolImageWall key={item.key} entries={item.imageEntries} agentId={agentId} sandboxUrl={sandboxUrl} />
  )));
};

const ImageGenerationStatus = () => {
  const { t } = useI18n();
  return (
    <div className="image-generation-status" role="status" aria-live="polite">
      <span className="image-generation-icon" aria-hidden="true">
        <ImageGenerate width={15} height={15} />
      </span>
      <span className="image-generation-label">{t('message.imageGeneration')}</span>
      <span className="image-generation-dots" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span>
    </div>
  );
};

const AssistantTranscript = ({ transcript, toolCalls, streaming, onStopStreaming, agentId, sandboxUrl }) => {
  const toolsById = useMemo(() => new Map((toolCalls || []).map((tool) => [tool.id, tool])), [toolCalls]);

  const thinkingSegment = liveThinkingSegment(transcript, streaming);

  const renderSegment = (segment) => {
    // Only the still-growing segment animates its fresh words in; finished
    // segments render the plain plugin set.
    const renderContent = (content) => streaming && segment.status !== 'finished'
      ? renderMarkdownElement(content, { streamBlur: true })
      : cachedMarkdown(content);
    if (segment.type === 'reasoning') {
      const parsedReasoning = splitTaggedReasoningContent(segment.content);
      return (
        <div className="transcript-reasoning-segment" key={segment.id}>
          <ThinkingBlock
            thinking={parsedReasoning.thinking}
            isThinking={segment === thinkingSegment && !parsedReasoning.closed}
            startedAt={segment.startedAt}
            finishedAt={segment.finishedAt}
          />
          {parsedReasoning.text && (
            <div className="message-text transcript-text">
              {renderContent(parsedReasoning.text)}
            </div>
          )}
        </div>
      );
    }
    if (segment.type === 'tool') {
      const toolCall = toolsById.get(segment.toolCallId);
      return toolCall ? (
        <div className="transcript-tool-segment" key={segment.id}>
          <ToolBlock
            toolCall={toolCall}
            onStopStreaming={onStopStreaming}
            agentId={agentId}
            sandboxUrl={sandboxUrl}
          />
          {segment.content && (
            <div className="message-text transcript-text">
              {renderContent(segment.content)}
            </div>
          )}
        </div>
      ) : null;
    }
    if (segment.type === 'text' && segment.content) {
      return (
        <div className="message-text transcript-text" key={segment.id}>
          {renderContent(segment.content)}
        </div>
      );
    }
    return null;
  };

  // Collapse runs of finished display-image tool segments into one grid so a
  // batch of generated images reads as a single gallery. Text or other tools
  // between two image calls start a new grid.
  const renderItems = [];
  let imageEntries = [];
  const flushImageEntries = () => {
    if (!imageEntries.length) return;
    renderItems.push({ key: `image-wall-${imageEntries[0].toolCall.id}`, imageEntries });
    imageEntries = [];
  };
  for (const segment of transcript) {
    if (segment.type === 'tool' && !segment.content) {
      const toolCall = toolsById.get(segment.toolCallId);
      const reference = toolCall ? parseImageReference(toolCall) : null;
      if (reference) {
        imageEntries.push({ toolCall, reference });
        continue;
      }
    }
    flushImageEntries();
    renderItems.push({ key: segment.id, segment });
  }
  flushImageEntries();

  return (
    <div className="assistant-transcript">
      {renderItems.map((item) => (item.segment
        ? renderSegment(item.segment)
        : (
          <ToolImageWall key={item.key} entries={item.imageEntries} agentId={agentId} sandboxUrl={sandboxUrl} />
        )))}
    </div>
  );
};

const MessageRow = memo(function MessageRow({
  msg,
  previousMessage,
  isLastMessage,
  streaming,
  stopping,
  avatar,
  userInitial,
  assistantInitial,
  userName,
  assistantName,
  agentId,
  selectedAgentUrl,
  editingMessageId,
  editingText,
  copiedMessageId,
  handleEditTextChange,
  handleEditKeyDown,
  cancelEditMessage,
  submitEditMessage,
  startEditMessage,
  handleCopyMessage,
  onForkMessage,
  onRetry,
  onStopStreaming,
}) {
  const { t } = useI18n();
  const isLiveStreamingMessage = streaming && isLastMessage;
  const isLatestAssistant = msg.role === 'assistant' && isLastMessage;
  const showImageGenerationStatus = isLatestAssistant
    && streaming
    && !msg.content
    && !msg.thinking
    && (
      msg.toolCalls?.some((tc) => isImageGenerationToolName(tc.name))
      || isImageGenerationPrompt(previousMessage?.role === 'user' ? previousMessage.content : '')
    );
  const hasTranscript = msg.role === 'assistant' && hasRenderableTranscript(
    msg.transcript,
    msg.toolCalls,
    isLiveStreamingMessage
  );
  const displayContent = isLiveStreamingMessage || msg.contextFiles?.length
    ? stripLegacyContextFileSummary(msg.content, msg.contextFiles)
    : cachedStripLegacyContent(msg.content);

  return (
  <div key={msg.id} data-message-id={msg.id} className={`message ${msg.role}`}>
    <div className="message-avatar">
      {msg.role === 'assistant' && avatar ? (
        <img src={avatar} alt="" />
      ) : (
        msg.role === 'user' ? userInitial : assistantInitial
      )}
    </div>
    <div className="message-content">
      <div className="message-role">
        <span>{msg.role === 'user' ? userName : assistantName}</span>
      </div>
      {msg.role === 'assistant' && !hasTranscript && !showImageGenerationStatus && (msg.thinking || (streaming && msg.content === '')) && (
        <ThinkingBlock
          thinking={msg.thinking}
          isThinking={isLiveStreamingMessage}
          startedAt={msg.runStartedAt}
          finishedAt={msg.runFinishedAt}
        />
      )}
      {showImageGenerationStatus && <ImageGenerationStatus />}
      {msg.contextFiles?.length > 0 && (
        <div className="message-file-attachments">
          {msg.contextFiles.map((file) => (
            <FileAttachmentCard key={contextFileKey(file)} file={file} />
          ))}
        </div>
      )}
      {msg.images && msg.images.length > 0 && (
        <div className="message-images">
          {msg.images.map((img, i) => (
            <button key={i} className="message-image-trigger" type="button" data-history-image-trigger title={t('filemanage.preview')}>
              <img src={img.dataUrl} alt={img.name || t('message.uploaded')} className="message-image" data-history-image data-download-name={img.name || ''} />
            </button>
          ))}
        </div>
      )}
      {hasTranscript && (
        <AssistantTranscript
          transcript={msg.transcript}
          toolCalls={msg.toolCalls}
          streaming={isLiveStreamingMessage}
          onStopStreaming={onStopStreaming}
          agentId={agentId}
          sandboxUrl={selectedAgentUrl}
        />
      )}
      {msg.role === 'assistant' && !hasTranscript && msg.toolCalls?.length > 0 && (
        <ToolCallList
          toolCalls={msg.toolCalls}
          onStopStreaming={onStopStreaming}
          agentId={agentId}
          sandboxUrl={selectedAgentUrl}
        />
      )}
      <div className="message-text">
        {editingMessageId === msg.id ? (
          <div className="message-edit-form">
            <textarea
              className="message-edit-input"
              value={editingText}
              onChange={handleEditTextChange}
              onKeyDown={handleEditKeyDown}
              autoFocus
              rows={Math.min(editingText.split('\n').length || 1, 6)}
            />
            <div className="message-edit-actions">
              <button type="button" className="message-edit-cancel" onClick={cancelEditMessage}>
                {t('message.cancel')}
              </button>
              <button
                type="button"
                className="message-edit-submit"
                onClick={submitEditMessage}
                disabled={!editingText.trim() || streaming || stopping}
              >
                {t('message.submitEdit')}
              </button>
            </div>
          </div>
        ) : (
          !hasTranscript && <>
            {isLiveStreamingMessage
              ? renderMarkdownElement(displayContent, { streamBlur: true })
              : cachedMarkdown(displayContent)}
            {msg.role === 'assistant' && displayContent.startsWith('Error:') && !streaming && !stopping && onRetry && (
              <button className="retry-btn" onClick={() => onRetry()} title={t('message.retry')}>Retry</button>
            )}
          </>
        )}
      </div>
      {displayContent && editingMessageId !== msg.id && (
        <div className="message-actions">
          {msg.role === 'user' && (
            <button
              type="button"
              className="message-action-btn message-edit-btn"
              onClick={() => startEditMessage(msg)}
              disabled={streaming || stopping}
              title={t('message.edit')}
              aria-label={t('message.edit')}
            >
              <FileEdit width={14} height={14} />
            </button>
          )}
          {msg.role === 'assistant' && msg.usage && (
            <MessageUsageStats usage={msg.usage} />
          )}
          {onForkMessage && (
            <button
              type="button"
              className="message-action-btn message-fork-btn"
              onClick={() => onForkMessage(msg.id)}
              disabled={streaming || stopping}
              title={t('message.fork')}
              aria-label={t('message.fork')}
            >
              <GitFork width={14} height={14} />
            </button>
          )}
          <button
            type="button"
            className={`message-action-btn message-copy-btn${copiedMessageId === msg.id ? ' copied' : ''}`}
            onClick={() => handleCopyMessage(msg)}
            disabled={!displayContent}
            title={copiedMessageId === msg.id ? t('message.copied') : t('message.copy')}
            aria-label={copiedMessageId === msg.id ? t('message.copied') : t('message.copy')}
          >
            <Copy width={14} height={14} />
          </button>
        </div>
      )}
    </div>
  </div>
  );

});

const ROW_ACTION_NAMES = ['handleEditTextChange', 'handleEditKeyDown', 'cancelEditMessage', 'submitEditMessage', 'startEditMessage', 'handleCopyMessage', 'onForkMessage', 'onRetry', 'onStopStreaming'];

function useRowActions(actions) {
  const current = useRef(actions);
  useLayoutEffect(() => { current.current = actions; });
  return useMemo(() => Object.fromEntries(ROW_ACTION_NAMES.map((name) => [
    name, (...args) => current.current[name]?.(...args),
  ])), []);
}

const MessagePanel = forwardRef(({
  messages,
  onSendMessage,
  queuedMessages = [],
  onRemoveQueuedMessage,
  onEditMessage,
  onForkMessage,
  onRetry,
  streaming,
  stopping = false,
  inputDisabled = false,
  sessionLoading,
  retrySessionLoad,
  onStopStreaming,
  llmConfig,
  llmProfiles,
  activeLlmProfileId,
  onSelectLLM,
  providers,
  providerConfigs,
  onConfigureProvider,
  onDeleteProvider,
  onConfigureLLM,
  onDeleteLLM,
  onFetchModels,
  theme,
  onThemeChange,
  agents,
  selectedAgentUrl,
  onSelectAgent,
  onAgentsChange,
  onE2bChange,
  onFactoryReset,
  showFileManage,
  onToggleFileManage,
  userNickname,
  onUserNicknameChange,
  avatar,
  onAvatarChange,
  agentList,
  agentId,
  onAgentChange,
  onAgentListChange,
  activeSessionId,
  onStorageRestored,
  onBeforeStorageSync,
  storageVersion,
  compressionStatus,
}, ref) => {
  const { t } = useI18n();
  const [composerDrafts, setComposerDrafts] = useState({});
  const [copiedMessageId, setCopiedMessageId] = useState(null);
  const [historyImagePreview, setHistoryImagePreview] = useState(null);
  const [historyAiInfoVisible, setHistoryAiInfoVisible] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [composerDragActive, setComposerDragActive] = useState(false);
  const [showHiddenFiles, setShowHiddenFiles] = useState(
    () => normalizeShowHiddenFiles(config.get(SHOW_HIDDEN_FILES_CONFIG_PATH))
  );
  const [syncStatus, setSyncStatus] = useState(() => getSyncStatus());
  const [updateStatus, setUpdateStatus] = useState(() => getUpdateStatus());
  const [visibleMessageCount, setVisibleMessageCount] = useState(messageHistoryPageSize);
  const messageListRef = useRef(null);
  const shouldAutoScrollRef = useRef(true);
  const scrollRafRef = useRef(null);
  const lastScrollTopRef = useRef(0);
  const pendingHistoryScrollRestoreRef = useRef(null);
  const sessionScrollStatesRef = useRef(new Map());
  const pendingSessionScrollRestoreRef = useRef(null);
  const suppressSessionScrollSaveRef = useRef(false);
  const scrollCaptureTimerRef = useRef(null);
  const scrollCaptureRafRef = useRef(null);
  const activeSessionIdRef = useRef(activeSessionId);
  const captureSessionScrollStateRef = useRef(null);
  const copiedTimerRef = useRef(null);
  const mentionSourceKeysRef = useRef(new Map());
  const textareaRef = useRef(null);
  const fileInputRef = useRef(null);
  const skillListRef = useRef(null);
  const draftKey = activeSessionId || '__new_session__';
  const activeDraftKeyRef = useRef(draftKey);
  const composerDraft = composerDrafts[draftKey] || EMPTY_COMPOSER_DRAFT;
  const {
    input,
    pendingImages,
    pendingContextFiles,
    editingMessageId,
    editingText,
    mentionOpen,
    mentionQuery,
    mentionRange,
    mentionActiveIndex,
    mentionFiles,
    mentionLoading,
    mentionError,
    skillOpen,
    skillQuery,
    skillRange,
    skillActiveIndex,
    skillOptions,
    skillLoading,
    skillError,
  } = composerDraft;
  const setDraftField = (field, value) => {
    setComposerDrafts((prev) => {
      const current = prev[draftKey] || EMPTY_COMPOSER_DRAFT;
      const nextValue = typeof value === 'function' ? value(current[field]) : value;
      if (Object.is(nextValue, current[field])) return prev;
      return {
        ...prev,
        [draftKey]: { ...current, [field]: nextValue },
      };
    });
  };
  const setInput = (value) => setDraftField('input', value);
  const setPendingImages = (value) => setDraftField('pendingImages', value);
  const setPendingContextFiles = (value) => setDraftField('pendingContextFiles', value);
  const setEditingMessageId = (value) => setDraftField('editingMessageId', value);
  const setEditingText = (value) => setDraftField('editingText', value);
  const setMentionOpen = (value) => setDraftField('mentionOpen', value);
  const setMentionQuery = (value) => setDraftField('mentionQuery', value);
  const setMentionRange = (value) => setDraftField('mentionRange', value);
  const setMentionActiveIndex = (value) => setDraftField('mentionActiveIndex', value);
  const setMentionError = (value) => setDraftField('mentionError', value);
  const setSkillOpen = (value) => setDraftField('skillOpen', value);
  const setSkillQuery = (value) => setDraftField('skillQuery', value);
  const setSkillRange = (value) => setDraftField('skillRange', value);
  const setSkillActiveIndex = (value) => setDraftField('skillActiveIndex', value);
  const selectedAgent = agentList.find((agent) => agent.id === agentId) || agentList[0];
  const userName = userNickname?.trim() || t('message.you');
  const userInitial = Array.from(userName)[0]?.toUpperCase() || 'U';
  const assistantName = selectedAgent?.name || t('message.assistant');
  const assistantInitial = Array.from(assistantName)[0]?.toUpperCase() || 'V';
  const selectedLlmProfile = llmProfiles?.find((profile) => profile.id === activeLlmProfileId) || llmProfiles?.[0];
  const agentEffort = agentReasoningEffort(selectedAgent, selectedLlmProfile?.id, llmProfiles);
  const selectedProvider = providers?.find((provider) => provider.id === selectedLlmProfile?.provider);
  const selectedLlmProviderLabel = selectedLlmProfile?.providerName
    || selectedProvider?.name
    || selectedLlmProfile?.provider
    || t('message.noProviderConfigured');
  const selectedLlmModelLabel = selectedLlmProfile?.model || selectedLlmProfile?.name || '';
  const showCenteredInput = !activeSessionId || messages.length === 0;
  const showSyncIndicator = syncStatus.syncing || syncStatus.queued;
  const syncIndicatorLabel = syncStatus.queued && !syncStatus.syncing
    ? t('syncSettings.progressQueued')
    : (syncProgressLabel(syncStatus.progress, t) || t('syncSettings.working'));
  const syncIndicatorDetail = syncProgressDetail(syncStatus.progress, t) || t('syncSettings.working');
  const activeSandbox = useMemo(
    () => (agents || []).find((agent) => agent.url === selectedAgentUrl && agent.status === 'connected') || null,
    [agents, selectedAgentUrl]
  );
  const activeSandboxUrl = activeSandbox?.url || null;
  const mentionScopeLabel = activeSandboxUrl ? 'workspace + sandbox' : 'workspace';
  const visibleMessages = useMemo(() => {
    const start = Math.max(messages.length - visibleMessageCount, 0);
    return messages.slice(start);
  }, [messages, visibleMessageCount]);
  const hasHiddenMessages = visibleMessages.length < messages.length;

  useEffect(() => config.subscribe((nextConfig) => {
    setShowHiddenFiles(normalizeShowHiddenFiles(nextConfig.general?.showHiddenFiles));
  }), []);

  useImperativeHandle(ref, () => ({
    focusInput() {
      textareaRef.current?.focus({ preventScroll: true });
      resetEmptyTextareaCaret(textareaRef.current);
    },
    adoptNewSessionDraft(sessionId) {
      if (!sessionId) return;
      setComposerDrafts((prev) => {
        const source = prev.__new_session__;
        if (!source) return prev;
        const next = { ...prev };
        if (!next[sessionId]) next[sessionId] = source;
        delete next.__new_session__;
        return next;
      });
    },
    discardSessionDraft(sessionId) {
      if (!sessionId) return;
      sessionScrollStatesRef.current.delete(sessionId);
      setComposerDrafts((prev) => {
        if (!Object.prototype.hasOwnProperty.call(prev, sessionId)) return prev;
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
    },
  }), []);

  useLayoutEffect(() => {
    activeDraftKeyRef.current = draftKey;
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = Math.min(textarea.scrollHeight, 160) + 'px';
    resetEmptyTextareaCaret(textarea);
  }, [draftKey, input]);

  useEffect(() => subscribeSyncStatus(setSyncStatus), []);

  // Update check runs on mount (MessagePanel is always mounted) so the badge
  // below shows before the settings panel is ever opened. Results are cached
  // and throttled inside updateCheck, so re-mounts stay cheap.
  useEffect(() => {
    const unsubscribe = subscribeUpdateStatus(setUpdateStatus);
    checkForUpdates().catch(() => {});
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (!shouldAutoScrollRef.current) return;
    if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
    scrollRafRef.current = requestAnimationFrame(() => {
      const list = messageListRef.current;
      if (list) {
        list.scrollTop = list.scrollHeight;
        lastScrollTopRef.current = list.scrollTop;
      }
      shouldAutoScrollRef.current = true;
      suppressSessionScrollSaveRef.current = false;
      // content-visibility: auto only expands messages to their real heights
      // once they sit near the viewport, so the first pin lands short of the
      // true bottom; re-pin across the next frames until heights settle.
      let settleSteps = 6;
      const settleToBottom = () => {
        scrollRafRef.current = requestAnimationFrame(() => {
          if (!shouldAutoScrollRef.current || settleSteps <= 0) {
            scrollRafRef.current = null;
            return;
          }
          settleSteps -= 1;
          const settledList = messageListRef.current;
          if (settledList) {
            settledList.scrollTop = settledList.scrollHeight;
            lastScrollTopRef.current = settledList.scrollTop;
          }
          settleToBottom();
        });
      };
      settleToBottom();
    });
  }, [messages]);

  const captureSessionScrollState = (list) => {
    const listRect = list.getBoundingClientRect();
    let anchorMessageId = null;
    let anchorOffset = 0;
    for (const element of list.querySelectorAll('.message')) {
      const rect = element.getBoundingClientRect();
      if (rect.bottom <= listRect.top) continue;
      // `.message` uses content-visibility: auto, so right after a jump
      // scroll the messages near the new viewport can still carry estimated
      // 160px heights. Only a message the browser has really rendered gives
      // an anchor geometry that can be restored; skip placeholders and keep
      // scanning forward.
      if (!isContentVisibilityRendered(element)) continue;
      anchorMessageId = element.getAttribute('data-message-id');
      anchorOffset = rect.top - listRect.top;
      break;
    }
    return {
      scrollTop: list.scrollTop,
      visibleMessageCount,
      atBottom: shouldAutoScrollRef.current,
      anchorMessageId,
      anchorOffset,
    };
  };

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
    captureSessionScrollStateRef.current = captureSessionScrollState;
  });

  const applySessionScrollRestore = (list, state) => {
    const anchor = state.anchorMessageId
      ? list.querySelector(`.message[data-message-id="${CSS.escape(state.anchorMessageId)}"]`)
      : null;
    if (!anchor) {
      list.scrollTop = clampRestoredScrollTop(state.scrollTop, list.scrollHeight, list.clientHeight);
      lastScrollTopRef.current = list.scrollTop;
      suppressSessionScrollSaveRef.current = false;
      return;
    }
    const alignToAnchor = () => {
      const delta = (anchor.getBoundingClientRect().top - list.getBoundingClientRect().top) - state.anchorOffset;
      if (Math.abs(delta) >= 1) {
        list.scrollTop += delta;
        lastScrollTopRef.current = list.scrollTop;
      }
    };
    alignToAnchor();
    // `.message` uses content-visibility: auto, so heights near the restored
    // position only settle to their real values on the next frames; re-align
    // once they do.
    if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null;
        alignToAnchor();
        suppressSessionScrollSaveRef.current = false;
      });
    });
  };

  useLayoutEffect(() => {
    if (scrollRafRef.current) {
      cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = null;
    }
    if (scrollCaptureTimerRef.current) {
      clearTimeout(scrollCaptureTimerRef.current);
      scrollCaptureTimerRef.current = null;
    }
    pendingHistoryScrollRestoreRef.current = null;
    pendingSessionScrollRestoreRef.current = null;
    // Content swaps fire clamped scroll events that are not user scrolling;
    // ignore them until the newly selected session has been positioned.
    suppressSessionScrollSaveRef.current = true;
    // Chat-history scroll positions only need to survive in-app session
    // switches; nothing is persisted across browser reloads.
    const savedState = activeSessionId
      ? sessionScrollStatesRef.current.get(activeSessionId)
      : null;
    const switchPlan = resolveSessionScrollSwitch(savedState, messageHistoryPageSize());
    shouldAutoScrollRef.current = switchPlan.shouldAutoScroll;
    setVisibleMessageCount(switchPlan.visibleMessageCount);
    if (switchPlan.restoreScrollTop != null) {
      pendingSessionScrollRestoreRef.current = { sessionId: activeSessionId, state: savedState };
    }
    // The bottom case is handled by the [messages] auto-scroll effect for
    // this commit; its rAF callback re-enables scroll-state recording.
  }, [activeSessionId]);

  useLayoutEffect(() => {
    const pending = pendingSessionScrollRestoreRef.current;
    if (!pending || pending.sessionId !== activeSessionId) return;
    // Wait until the restored history window has committed and, for sessions
    // whose messages load asynchronously from OPFS, real messages render.
    if (visibleMessageCount !== pending.state.visibleMessageCount) return;
    if (messages.length === 0) return;
    const list = messageListRef.current;
    if (!list) return;
    pendingSessionScrollRestoreRef.current = null;
    applySessionScrollRestore(list, pending.state);
  }, [activeSessionId, messages, visibleMessageCount]);

  useLayoutEffect(() => {
    const restore = pendingHistoryScrollRestoreRef.current;
    if (!restore) return;
    const list = messageListRef.current;
    if (list) {
      list.scrollTop = list.scrollHeight - restore.scrollHeight + restore.scrollTop;
      lastScrollTopRef.current = list.scrollTop;
    }
    pendingHistoryScrollRestoreRef.current = null;
  }, [visibleMessages.length]);

  useEffect(() => () => {
    if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
  }, []);

  useEffect(() => () => {
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    if (scrollCaptureTimerRef.current) clearTimeout(scrollCaptureTimerRef.current);
    if (scrollCaptureRafRef.current != null) cancelAnimationFrame(scrollCaptureRafRef.current);
  }, []);

  const handleMessageListScroll = (e) => {
    const list = e.currentTarget;
    const isScrollingUp = list.scrollTop < lastScrollTopRef.current - SCROLL_DIRECTION_EPSILON;
    const distanceFromBottom = list.scrollHeight - list.scrollTop - list.clientHeight;
    if (hasHiddenMessages && list.scrollTop <= LOAD_HISTORY_TOP_THRESHOLD) {
      pendingHistoryScrollRestoreRef.current = {
        scrollHeight: list.scrollHeight,
        scrollTop: list.scrollTop,
      };
      shouldAutoScrollRef.current = false;
      setVisibleMessageCount((count) => Math.min(messages.length, count + messageHistoryPageSize()));
    }
    if (isScrollingUp) {
      shouldAutoScrollRef.current = false;
    } else if (distanceFromBottom <= AUTO_SCROLL_BOTTOM_THRESHOLD) {
      shouldAutoScrollRef.current = true;
    }
    if (activeSessionId && !suppressSessionScrollSaveRef.current) {
      // The geometry scan walks every rendered message; scroll events can fire
      // several times per frame. Coalesce the capture to one per frame and
      // re-capture once after settle, exactly as before.
      const capturedSessionId = activeSessionId;
      if (scrollCaptureRafRef.current == null) {
        scrollCaptureRafRef.current = requestAnimationFrame(() => {
          scrollCaptureRafRef.current = null;
          if (suppressSessionScrollSaveRef.current) return;
          if (activeSessionIdRef.current !== capturedSessionId) return;
          const capture = captureSessionScrollStateRef.current;
          const capturedList = messageListRef.current;
          if (!capture || !capturedList) return;
          sessionScrollStatesRef.current.set(capturedSessionId, capture(capturedList));
        });
      }
      if (scrollCaptureTimerRef.current) clearTimeout(scrollCaptureTimerRef.current);
      scrollCaptureTimerRef.current = setTimeout(() => {
        scrollCaptureTimerRef.current = null;
        if (suppressSessionScrollSaveRef.current) return;
        if (activeSessionIdRef.current !== capturedSessionId) return;
        const capture = captureSessionScrollStateRef.current;
        const settledList = messageListRef.current;
        if (!capture || !settledList) return;
        sessionScrollStatesRef.current.set(capturedSessionId, capture(settledList));
      }, SCROLL_CAPTURE_SETTLE_DELAY_MS);
    }
    lastScrollTopRef.current = list.scrollTop;
  };

  useEffect(() => {
    let cancelled = false;
    const effectDraftKey = draftKey;
    const updateMention = (field, value) => {
      setComposerDrafts((prev) => {
        const current = prev[effectDraftKey] || EMPTY_COMPOSER_DRAFT;
        if (Object.is(current[field], value)) return prev;
        return {
          ...prev,
          [effectDraftKey]: { ...current, [field]: value },
        };
      });
    };

    async function loadMentionFiles() {
      if (!mentionOpen) {
        if (!cancelled) {
          updateMention('mentionLoading', false);
          updateMention('mentionError', '');
        }
        return;
      }

      const sourceKey = `${agentId || ''}\0${activeSandboxUrl || ''}\0${showHiddenFiles}`;
      if (mentionSourceKeysRef.current.get(effectDraftKey) !== sourceKey) {
        mentionSourceKeysRef.current.set(effectDraftKey, sourceKey);
        updateMention('mentionFiles', []);
      }
      updateMention('mentionLoading', true);
      updateMention('mentionError', '');
      try {
        const sources = [];
        const visibilityOptions = { showHiddenFiles };
        if (agentId) sources.push(collectAgentWorkspaceFiles(agentId, getAgentDir, visibilityOptions));
        if (activeSandboxUrl) sources.push(collectSandboxFiles(activeSandboxUrl, listFiles, visibilityOptions));

        if (sources.length === 0) {
          if (!cancelled) {
            updateMention('mentionFiles', []);
            updateMention('mentionError', '');
          }
          return;
        }

        const results = await Promise.allSettled(sources);
        const files = results
          .filter((result) => result.status === 'fulfilled')
          .flatMap((result) => result.value);
        const errors = results
          .filter((result) => result.status === 'rejected')
          .map((result) => result.reason?.message || 'Unable to search files');

        if (!cancelled) {
          updateMention('mentionFiles', files.sort((a, b) => {
            if ((a.source || '') !== (b.source || '')) return (a.source || '').localeCompare(b.source || '');
            return a.relativePath.localeCompare(b.relativePath);
          }));
          updateMention('mentionError', errors.join(' · '));
        }
      } catch (err) {
        if (!cancelled) {
          updateMention('mentionFiles', []);
          updateMention('mentionError', err.message || 'Unable to search files');
        }
      } finally {
        if (!cancelled) updateMention('mentionLoading', false);
      }
    }

    loadMentionFiles();

    return () => {
      cancelled = true;
    };
  }, [mentionOpen, agentId, activeSandboxUrl, draftKey, showHiddenFiles]);

  useEffect(() => {
    let cancelled = false;
    const effectDraftKey = draftKey;
    const updateSkill = (field, value) => {
      setComposerDrafts((prev) => {
        const current = prev[effectDraftKey] || EMPTY_COMPOSER_DRAFT;
        if (Object.is(current[field], value)) return prev;
        return {
          ...prev,
          [effectDraftKey]: { ...current, [field]: value },
        };
      });
    };

    async function loadSkills() {
      if (!skillOpen) {
        if (!cancelled) {
          updateSkill('skillOptions', []);
          updateSkill('skillLoading', false);
          updateSkill('skillError', '');
        }
        return;
      }

      updateSkill('skillLoading', true);
      updateSkill('skillError', '');
      try {
        const skills = await searchSkills(skillQuery, agentId, {
          agentUrl: activeSandboxUrl,
        });
        if (!cancelled) updateSkill('skillOptions', skills.slice(0, 12));
      } catch (err) {
        if (!cancelled) {
          updateSkill('skillOptions', []);
          updateSkill('skillError', err.message || t('message.skillLoadFailed'));
        }
      } finally {
        if (!cancelled) updateSkill('skillLoading', false);
      }
    }

    loadSkills();

    return () => {
      cancelled = true;
    };
  }, [skillOpen, skillQuery, agentId, activeSandboxUrl, draftKey, t]);

  const filteredMentionFiles = useMemo(() => {
    const query = mentionQuery.trim().toLowerCase();
    const selected = new Set(pendingContextFiles.map((file) => contextFileKey(file)));
    return mentionFiles
      .filter((file) => !selected.has(contextFileKey(file)))
      .filter((file) => !query || `${contextSourceLabel(file.source)} ${file.relativePath}`.toLowerCase().includes(query))
      .slice(0, 12);
  }, [mentionFiles, mentionQuery, pendingContextFiles]);
  const safeMentionActiveIndex = Math.min(mentionActiveIndex, Math.max(filteredMentionFiles.length - 1, 0));
  const safeSkillActiveIndex = Math.min(skillActiveIndex, Math.max(skillOptions.length - 1, 0));

  useEffect(() => {
    if (!skillOpen) return;
    skillListRef.current
      ?.querySelector(`[data-skill-index="${safeSkillActiveIndex}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [skillOpen, safeSkillActiveIndex]);

  const handleSend = () => {
    if (inputDisabled) return;
    const text = input.trim();
    if (!text && pendingImages.length === 0 && pendingContextFiles.length === 0) return;
    const accepted = onSendMessage(
      text,
      pendingImages.length > 0 ? pendingImages : undefined,
      pendingContextFiles.length > 0 ? pendingContextFiles : undefined
    );
    if (accepted === false) return;
    setInput('');
    setPendingImages([]);
    setPendingContextFiles([]);
    setMentionOpen(false);
    setSkillOpen(false);
    setSkillQuery('');
    setSkillRange(null);
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      requestAnimationFrame(() => resetEmptyTextareaCaret(textareaRef.current));
    }
  };

  const startEditMessage = (msg) => {
    if (streaming || stopping || msg.role !== 'user') return;
    setEditingMessageId(msg.id);
    setEditingText(stripLegacyContextFileSummary(msg.content, msg.contextFiles));
  };

  const cancelEditMessage = () => {
    setEditingMessageId(null);
    setEditingText('');
  };

  const submitEditMessage = () => {
    const text = editingText.trim();
    if (!text || streaming || stopping || !editingMessageId) return;
    onEditMessage?.(editingMessageId, text);
    cancelEditMessage();
  };

  const handleCopyMessage = async (msg) => {
    const text = stripLegacyContextFileSummary(msg.content, msg.contextFiles);
    if (!text) return;

    try {
      await copyTextToClipboard(text);
      setCopiedMessageId(msg.id);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        setCopiedMessageId((currentId) => (currentId === msg.id ? null : currentId));
        copiedTimerRef.current = null;
      }, 1200);
    } catch (err) {
      console.warn('Failed to copy message', err);
    }
  };

  const handleEditKeyDown = (e) => {
    if (isImeComposing(e)) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      cancelEditMessage();
      return;
    }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      const ta = e.target;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      const val = ta.value;
      const newVal = val.substring(0, start) + '\n' + val.substring(end);
      setEditingText(newVal);
      requestAnimationFrame(() => {
        ta.selectionStart = ta.selectionEnd = start + 1;
        ta.style.height = 'auto';
        ta.style.height = Math.min(ta.scrollHeight, 180) + 'px';
      });
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      submitEditMessage();
    }
  };

  const handleEditTextChange = (e) => {
    const ta = e.target;
    setEditingText(ta.value);
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 180) + 'px';
  };

  const addImageFiles = async (files) => {
    const images = Array.from(files || []).filter(
      (file) => file?.type?.startsWith('image/') || imageMimeFromFileName(file?.name)
    );
    if (images.length === 0) return;

    const compressed = await Promise.all(images.map(async (file) => ({
      dataUrl: await compressImage(file),
      name: file.name,
    })));
    setPendingImages((prev) => [...prev, ...compressed]);
  };

  const handleImageUpload = (e) => {
    void addImageFiles(e.target.files);
    // Reset so the same file can be re-selected
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleComposerPaste = (e) => {
    if (streaming || inputDisabled) return;

    const clipboard = e.clipboardData;
    let images = Array.from(clipboard?.files || []).filter(
      (file) => file.type.startsWith('image/') || imageMimeFromFileName(file.name)
    );
    // Some browsers expose clipboard images only through DataTransfer items.
    if (images.length === 0) {
      images = Array.from(clipboard?.items || [])
        .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
        .map((item) => item.getAsFile())
        .filter(Boolean);
    }
    if (images.length === 0) return;

    // An image copied from a webpage may also carry its URL or HTML.
    e.preventDefault();
    void addImageFiles(images).catch((err) => {
      console.warn('Failed to attach pasted image:', err);
    });
  };

  const canDropComposerImage = (dataTransfer) => {
    const types = Array.from(dataTransfer?.types || []);
    return types.includes('Files') || types.includes(FILE_MANAGER_DRAG_TYPE);
  };

  const handleComposerDragOver = (e) => {
    if (streaming || inputDisabled || !canDropComposerImage(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    setComposerDragActive(true);
  };

  const handleComposerDragLeave = (e) => {
    if (e.currentTarget.contains(e.relatedTarget)) return;
    setComposerDragActive(false);
  };

  const handleComposerDrop = async (e) => {
    if (streaming || inputDisabled || !canDropComposerImage(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    setComposerDragActive(false);

    const externalImages = Array.from(e.dataTransfer.files || []).filter(
      (file) => file.type.startsWith('image/') || imageMimeFromFileName(file.name)
    );
    if (externalImages.length > 0) {
      await addImageFiles(externalImages);
      return;
    }

    const item = readFileManagerDragItem(e.dataTransfer);
    try {
      const file = await loadDroppedImage(item, { getFileBlob, downloadFile });
      if (!file) return;
      await addImageFiles([file]);
    } catch (err) {
      console.warn(`Failed to attach dropped image ${item?.path}:`, err);
    }
  };

  const removeImage = (index) => {
    setPendingImages((prev) => prev.filter((_, i) => i !== index));
  };

  const removeContextFile = (key) => {
    setPendingContextFiles((prev) => prev.filter((file) => contextFileKey(file) !== key));
  };

  const closeMentionSelector = () => {
    setMentionOpen(false);
    setMentionQuery('');
    setMentionRange(null);
    setMentionActiveIndex(0);
  };

  const closeSkillSelector = () => {
    setSkillOpen(false);
    setSkillQuery('');
    setSkillRange(null);
    setSkillActiveIndex(0);
  };

  const selectSkill = (skill) => {
    if (!skill || !skillRange) return;
    const selectionDraftKey = draftKey;
    const command = `/${skill.name} `;
    const nextInput = input.slice(0, skillRange.start) + command + input.slice(skillRange.end);
    const nextCaret = skillRange.start + command.length;
    setInput(nextInput);
    closeSkillSelector();
    requestAnimationFrame(() => {
      if (activeDraftKeyRef.current !== selectionDraftKey || !textareaRef.current) return;
      textareaRef.current.focus({ preventScroll: true });
      textareaRef.current.selectionStart = textareaRef.current.selectionEnd = nextCaret;
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = Math.min(textareaRef.current.scrollHeight, 160) + 'px';
    });
  };

  const selectMentionFile = async (file) => {
    if (!file) return;
    const selectionDraftKey = draftKey;
    try {
      const source = file.source || CONTEXT_SOURCE_BROWSER;
      if (source === CONTEXT_SOURCE_BROWSER && !agentId) throw new Error('Select an agent first');
      if (source === CONTEXT_SOURCE_SANDBOX && !(file.sandboxUrl || activeSandboxUrl)) throw new Error('Select a sandbox first');
      const rawContent = source === CONTEXT_SOURCE_SANDBOX
        ? await readFileText(file.relativePath, file.sandboxUrl || activeSandboxUrl)
        : await readAgentWorkspaceFile(agentId, file.relativePath);
      // Large attachments permanently inflate the session record, OPFS file,
      // and every sync's encode/merge cost; store a bounded copy instead.
      const contentBytes = new TextEncoder().encode(rawContent).byteLength;
      const content = contentBytes > CONTEXT_FILE_ATTACH_MAX_BYTES
        ? `${rawContent.slice(0, CONTEXT_FILE_ATTACH_MAX_BYTES)}\n\n[attachment truncated at ${CONTEXT_FILE_ATTACH_MAX_BYTES} bytes; original size ${contentBytes} bytes]`
        : rawContent;
      setPendingContextFiles((prev) => {
        const key = contextFileKey(file);
        if (prev.some((item) => contextFileKey(item) === key)) return prev;
        return [...prev, { ...file, source, content }];
      });
      if (mentionRange) {
        const nextInput = input.slice(0, mentionRange.start) + input.slice(mentionRange.end);
        setInput(nextInput);
        requestAnimationFrame(() => {
          if (activeDraftKeyRef.current !== selectionDraftKey) return;
          if (!textareaRef.current) return;
          textareaRef.current.focus({ preventScroll: true });
          textareaRef.current.selectionStart = textareaRef.current.selectionEnd = mentionRange.start;
          textareaRef.current.style.height = 'auto';
          textareaRef.current.style.height = Math.min(textareaRef.current.scrollHeight, 160) + 'px';
        });
      }
      closeMentionSelector();
    } catch (err) {
      setMentionError(err.message || `Unable to read ${file.relativePath}`);
    }
  };

  const handleKeyDown = (e) => {
    if (isImeComposing(e)) return;

    if (skillOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSkillActiveIndex((prev) => Math.min(prev + 1, Math.max(skillOptions.length - 1, 0)));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSkillActiveIndex((prev) => Math.max(prev - 1, 0));
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeSkillSelector();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        if (skillOptions.length > 0) selectSkill(skillOptions[safeSkillActiveIndex]);
        return;
      }
    }

    if (mentionOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionActiveIndex((prev) => Math.min(prev + 1, Math.max(filteredMentionFiles.length - 1, 0)));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionActiveIndex((prev) => Math.max(prev - 1, 0));
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMentionSelector();
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && filteredMentionFiles.length > 0) {
        e.preventDefault();
        selectMentionFile(filteredMentionFiles[safeMentionActiveIndex]);
        return;
      }
    }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      const ta = e.target;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      const val = ta.value;
      const newVal = val.substring(0, start) + '\n' + val.substring(end);
      setInput(newVal);
      requestAnimationFrame(() => {
        ta.selectionStart = ta.selectionEnd = start + 1;
        ta.style.height = 'auto';
        ta.style.height = Math.min(ta.scrollHeight, 160) + 'px';
      });
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      handleSend();
    }
  };

  const handleInputChange = (e) => {
    const ta = e.target;
    const value = ta.value;
    const caret = ta.selectionStart;
    const nextSkillRange = getSkillCommandRange(value, caret);
    const nextMentionRange = nextSkillRange ? null : getMentionRange(value, caret);
    setInput(value);
    if (nextSkillRange) {
      setSkillOpen(true);
      setSkillRange(nextSkillRange);
      setSkillQuery(nextSkillRange.query);
      setSkillActiveIndex(0);
      if (mentionOpen) closeMentionSelector();
    } else if (nextMentionRange) {
      setMentionOpen(true);
      setMentionRange(nextMentionRange);
      setMentionQuery(nextMentionRange.query);
      setMentionActiveIndex(0);
      if (skillOpen) closeSkillSelector();
    } else if (mentionOpen) {
      closeMentionSelector();
    } else if (skillOpen) {
      closeSkillSelector();
    }
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 160) + 'px';
  };

  const handleInputFocus = (e) => {
    resetEmptyTextareaCaret(e.target);
  };

  const handleInputPointerUp = (e) => {
    requestAnimationFrame(() => resetEmptyTextareaCaret(e.currentTarget));
  };

  const historyPreviewSessionKey = activeSessionId || draftKey;
  const handleHistoryImageClick = (event) => {
    const trigger = event.target.closest?.('[data-history-image-trigger]');
    if (!trigger || !messageListRef.current?.contains(trigger)) return;

    const clickedImage = trigger.matches('img[data-history-image]')
      ? trigger
      : trigger.querySelector('img[data-history-image]');
    if (!clickedImage) return;

    const imageElements = Array.from(messageListRef.current.querySelectorAll('img[data-history-image]'));
    const index = imageElements.indexOf(clickedImage);
    if (index < 0) return;

    event.preventDefault();
    event.stopPropagation();
    const images = imageElements.map((image) => ({
      src: image.currentSrc || image.src,
      name: image.dataset.downloadName || image.alt || t('filemanage.preview'),
      downloadName: image.dataset.downloadName || '',
    }));
    setHistoryImagePreview({ sessionId: historyPreviewSessionKey, images, index });
  };

  const handleHistoryPreviewNavigate = (offset) => {
    setHistoryImagePreview((current) => {
      if (!current || current.sessionId !== historyPreviewSessionKey) return current;
      const nextIndex = current.index + offset;
      if (nextIndex < 0 || nextIndex >= current.images.length) return current;
      return { ...current, index: nextIndex };
    });
  };

  const activeHistoryImagePreview = historyImagePreview?.sessionId === historyPreviewSessionKey
    ? historyImagePreview
    : null;
  const currentHistoryImage = activeHistoryImagePreview?.images[activeHistoryImagePreview.index];
  const closeHistoryPreview = () => {
    setHistoryImagePreview(null);
    setHistoryAiInfoVisible(false);
  };
  usePreviewHistory(Boolean(currentHistoryImage), closeHistoryPreview);

  const rowActions = useRowActions({ handleEditTextChange, handleEditKeyDown, cancelEditMessage, submitEditMessage, startEditMessage, handleCopyMessage, onForkMessage, onRetry, onStopStreaming });

  return (
    <div className={`message-panel${showCenteredInput ? ' empty-input-state' : ''}`}>
      {showSettings && (
        <Suspense fallback={null}>
          <Settings
            show={showSettings}
            onClose={() => setShowSettings(false)}
            llmConfig={llmConfig}
            llmProfiles={llmProfiles}
            activeLlmProfileId={activeLlmProfileId}
            providers={providers}
            providerConfigs={providerConfigs}
            onConfigureProvider={onConfigureProvider}
            onDeleteProvider={onDeleteProvider}
            onConfigureLLM={onConfigureLLM}
            onDeleteLLM={onDeleteLLM}
            onFetchModels={onFetchModels}
            theme={theme}
            onThemeChange={onThemeChange}
            agents={agents}
            onAgentsChange={onAgentsChange}
            onE2bChange={onE2bChange}
            onFactoryReset={onFactoryReset}
            userNickname={userNickname}
            onUserNicknameChange={onUserNicknameChange}
            avatar={avatar}
            onAvatarChange={onAvatarChange}
            agentList={agentList}
            activeAgentId={agentId}
            selectedAgentUrl={activeSandboxUrl}
            onAgentListChange={onAgentListChange}
            onStorageRestored={onStorageRestored}
            onBeforeStorageSync={onBeforeStorageSync}
            storageVersion={storageVersion}
            compressionStatus={compressionStatus}
          />
        </Suspense>
      )}


      {/* Header bar with settings and file manager */}
      <div className="message-panel-header">
        {showSyncIndicator && (
          <div className="sync-status-indicator" role="status" aria-label={syncIndicatorDetail} title={syncIndicatorDetail}>
            <Refresh width={14} height={14} aria-hidden="true" />
            <span className="sync-status-label">{syncIndicatorLabel}</span>
          </div>
        )}

        {agentList.length > 0 && (
          <div className="agent-selector">
            <User width={14} height={14} />
            <Select
              className="agent-selector-control"
              value={agentId || ''}
              onChange={(value) => onAgentChange?.(activeSessionId, value || null)}
              title="Select agent"
              ariaLabel="Select agent"
              renderValue={() => (
                <span className="agent-selector-label">
                  <span className="agent-selector-name">{selectedAgent?.name}</span>
                  <span className="agent-selector-id">{selectedAgent?.id}</span>
                </span>
              )}
            >
              {agentList.map((a) => (
                <option key={a.id} value={a.id}>{a.name}</option>
              ))}
            </Select>
          </div>
        )}

        <div className="llm-selector-group">
          <div className="llm-selector">
            <ModelProviderIcon
              providerId={selectedLlmProfile?.provider}
              modelId={selectedLlmProfile?.model}
              size={14}
            />
            <Select
              className="llm-selector-control"
              value={activeLlmProfileId || ''}
              onChange={(value) => onSelectLLM?.(value || null)}
              title={t('llmSettings.profile')}
              ariaLabel={t('llmSettings.profile')}
              renderValue={() => (
                <span className="llm-selector-label">
                  <span className="llm-selector-provider">{selectedLlmProviderLabel}</span>
                  <span className="llm-selector-model">{selectedLlmModelLabel}</span>
                </span>
              )}
            >
              {llmProfiles?.length ? (
                llmProfiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    <ModelProviderIcon providerId={profile.provider} modelId={profile.model} size={13} />
                    {profile.name || `${profile.providerName || profile.provider} / ${profile.model}`}
                  </option>
                ))
              ) : (
                <option value="">{t('message.noProviderConfigured')}</option>
              )}
            </Select>
          </div>
          <ReasoningSelect
            profile={selectedLlmProfile}
            effort={agentEffort || selectedLlmProfile?.reasoningEffort}
            onChange={agentEffort ? async ({ reasoningEffort }) => {
              await updateAgentConfig(selectedAgent.id, { reasoningEffort });
              await onAgentListChange?.(await listAgents());
            } : onConfigureLLM}
          />
        </div>

        <div className="header-buttons">
          <button className="settings-btn" onClick={() => setShowSettings(true)} title={t('settings.title')}>
            <SettingsIcon width={18} height={18} />
            {updateStatus.updateAvailable && (
              <span className="update-badge" title={t('aboutSettings.updateAvailable')}>!</span>
            )}
          </button>
          <button className={`filemanage-btn ${showFileManage ? 'active' : ''}`} onClick={() => onToggleFileManage?.()} title={t('filemanage.title')}>
            <Folder width={18} height={18} />
          </button>
        </div>
      </div>

      <div className="message-list" ref={messageListRef} onScroll={handleMessageListScroll} onClickCapture={handleHistoryImageClick}>
        {sessionLoading || retrySessionLoad ? (
          <div className="message-empty" role={sessionLoading ? 'status' : 'alert'}>
            <p>{t(sessionLoading ? 'message.sessionLoading' : 'message.sessionLoadFailed')}</p>
            {!sessionLoading && <button type="button" className="session-load-retry" onClick={retrySessionLoad}>
              {t('message.retryLoad')}
            </button>}
          </div>
        ) : messages.length === 0 ? (
          <div className="message-empty">
            <div className="message-empty-icon">
              <MessageSquare width={48} height={48} />
            </div>
            <h3>{t('app.name')}</h3>
            <p>{t('app.tagline')}</p>
            <p className="message-empty-hint">{t('app.sendHint')}</p>
          </div>
        ) : (
          <>
          {hasHiddenMessages && (
            <div className="message-history-marker" aria-hidden="true" />
          )}
          {visibleMessages.map((msg, index) => (
            <MessageRow
              key={msg.id}
              msg={msg}
              previousMessage={visibleMessages[index - 1]}
              isLastMessage={msg === messages[messages.length - 1]}
              streaming={streaming}
              stopping={stopping}
              avatar={avatar}
              userInitial={userInitial}
              assistantInitial={assistantInitial}
              userName={userName}
              assistantName={assistantName}
              agentId={agentId}
              selectedAgentUrl={selectedAgentUrl}
              editingMessageId={editingMessageId === msg.id ? editingMessageId : null}
              editingText={editingMessageId === msg.id ? editingText : ''}
              copiedMessageId={copiedMessageId === msg.id ? copiedMessageId : null}
              handleEditTextChange={rowActions.handleEditTextChange}
              handleEditKeyDown={rowActions.handleEditKeyDown}
              cancelEditMessage={rowActions.cancelEditMessage}
              submitEditMessage={rowActions.submitEditMessage}
              startEditMessage={rowActions.startEditMessage}
              handleCopyMessage={rowActions.handleCopyMessage}
              onForkMessage={onForkMessage ? rowActions.onForkMessage : null}
              onRetry={onRetry ? rowActions.onRetry : null}
              onStopStreaming={onStopStreaming && !stopping ? rowActions.onStopStreaming : null}
            />
          ))}
          </>
        )}
      </div>

      <div className="message-input-area">
        {queuedMessages.length > 0 && (
          <div className="message-queue-list" aria-label="Queued messages">
            {queuedMessages.map((item, index) => (
              <div key={item.id} className="message-queue-item">
                <span className="message-queue-index">{index + 1}</span>
                <span className="message-queue-text">
                  {item.text || (item.contextFiles?.length ? contextFileName(item.contextFiles[0]) : item.images?.length ? t('app.image') : '')}
                </span>
                <button
                  type="button"
                  className="message-queue-remove"
                  onClick={() => onRemoveQueuedMessage?.(item.id)}
                  title={t('message.remove')}
                  aria-label={t('message.remove')}
                >
                  <X width={12} height={12} />
                </button>
              </div>
            ))}
          </div>
        )}
        <div
          className={`message-input-wrapper${pendingImages.length > 0 || pendingContextFiles.length > 0 ? ' has-attachments' : ''}${composerDragActive ? ' drag-active' : ''}`}
          onDragEnter={handleComposerDragOver}
          onDragOver={handleComposerDragOver}
          onDragLeave={handleComposerDragLeave}
          onDrop={handleComposerDrop}
        >
          {composerDragActive && (
            <div className="composer-drop-overlay">{t('message.dropImage')}</div>
          )}
          {(pendingImages.length > 0 || pendingContextFiles.length > 0) && (
            <div className="composer-attachment-strip">
              {pendingImages.map((img, i) => (
                <div key={`image:${i}`} className="image-preview-item">
                  <img src={img.dataUrl} alt={img.name} />
                  <button
                    type="button"
                    className="image-preview-remove"
                    onClick={() => removeImage(i)}
                    title={t('message.remove')}
                    aria-label={`${t('message.remove')}: ${img.name || t('message.uploaded')}`}
                  >
                    <X width={12} height={12} />
                  </button>
                </div>
              ))}
              {pendingContextFiles.map((file) => {
                const key = contextFileKey(file);
                return (
                  <FileAttachmentCard
                    key={key}
                    file={file}
                    onRemove={() => removeContextFile(key)}
                    removeLabel={t('message.remove')}
                  />
                );
              })}
            </div>
          )}
          {skillOpen && (
            <div className="skill-command-popover" role="listbox" id="skill-command-listbox" aria-label={t('message.skillMenuTitle')}>
              <div className="skill-command-header">
                <span>{t('message.skillMenuTitle')}</span>
                <span>{t('message.skillMenuHint')}</span>
              </div>
              <div className="skill-command-list" ref={skillListRef}>
                {skillLoading ? (
                  <div className="skill-command-empty">{t('message.skillSearching')}</div>
                ) : skillError ? (
                  <div className="skill-command-empty">{skillError}</div>
                ) : skillOptions.length === 0 ? (
                  <div className="skill-command-empty">{t('message.skillNoMatch')}</div>
                ) : (
                  skillOptions.map((skill, index) => (
                    <button
                      key={`${skill.source}:${skill.name}`}
                      type="button"
                      role="option"
                      id={`skill-command-option-${index}`}
                      data-skill-index={index}
                      aria-selected={index === safeSkillActiveIndex}
                      className={`skill-command-item${index === safeSkillActiveIndex ? ' active' : ''}`}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        selectSkill(skill);
                      }}
                      onMouseEnter={() => setSkillActiveIndex(index)}
                      title={skill.description}
                    >
                      <span className="skill-command-icon">/</span>
                      <span className="skill-command-content">
                        <span className="skill-command-name">{skill.name}</span>
                        <span className="skill-command-description">{skill.description}</span>
                      </span>
                      <span className="skill-command-meta">
                        {skill.source === 'agent' ? t('message.agentSkill') : t('message.globalSkill')} · v{skill.version}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </div>
          )}
          {mentionOpen && (
            <div className="file-mention-popover">
              <div className="file-mention-header">
                <span>@ files</span>
                <span>{mentionScopeLabel}</span>
              </div>
              <div className="file-mention-list">
                {mentionLoading && filteredMentionFiles.length === 0 ? (
                  <div className="file-mention-empty">Searching files...</div>
                ) : mentionError && filteredMentionFiles.length === 0 ? (
                  <div className="file-mention-empty">{mentionError}</div>
                ) : filteredMentionFiles.length === 0 ? (
                  <div className="file-mention-empty">{agentId || activeSandboxUrl ? 'No matching files' : 'Select an agent or sandbox first'}</div>
                ) : (
                  filteredMentionFiles.map((file, index) => (
                    <button
                      key={contextFileKey(file)}
                      type="button"
                      className={`file-mention-item${index === safeMentionActiveIndex ? ' active' : ''}`}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        selectMentionFile(file);
                      }}
                      title={`${contextSourceLabel(file.source)}: ${file.relativePath}`}
                    >
                      {file.source === CONTEXT_SOURCE_SANDBOX ? <Cloud width={15} height={15} /> : <File width={15} height={15} />}
                      <span className="file-mention-path">{contextSourceLabel(file.source)}:{file.relativePath}</span>
                      <span className="file-mention-size">{formatBytes(file.size)}</span>
                    </button>
                  ))
                )}
              </div>
            </div>
          )}
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            style={{ display: 'none' }}
            onChange={handleImageUpload}
          />
          <button
            className="attach-btn"
            onClick={() => fileInputRef.current?.click()}
            title={t('message.uploadImage')}
            disabled={streaming || inputDisabled}
          >
            <Plus width={20} height={20} />
          </button>
          <textarea
            ref={textareaRef}
            className="message-input"
            placeholder={t('message.placeholder')}
            value={input}
            onChange={handleInputChange}
            onFocus={handleInputFocus}
            onPointerUp={handleInputPointerUp}
            onKeyDown={handleKeyDown}
            onPaste={handleComposerPaste}
            aria-expanded={skillOpen || mentionOpen}
            aria-controls={skillOpen ? 'skill-command-listbox' : undefined}
            aria-activedescendant={skillOpen && skillOptions.length > 0 ? `skill-command-option-${safeSkillActiveIndex}` : undefined}
            aria-autocomplete={skillOpen ? 'list' : undefined}
            disabled={inputDisabled}
            rows={1}
          />
          <button
            className="send-btn"
            onClick={streaming ? onStopStreaming : handleSend}
            disabled={stopping || (!streaming && (inputDisabled || (!input.trim() && pendingImages.length === 0 && pendingContextFiles.length === 0)))}
            title={t(stopping ? 'message.stopping' : streaming ? 'message.stop' : 'message.send')}
          >
            {streaming || stopping ? (
              <Stop width={20} height={20} />
            ) : (
              <Send width={20} height={20} />
            )}
          </button>
        </div>
        <div className="message-input-hint">
          {stopping ? (
            <span role="status">{t('message.stopping')}</span>
          ) : (
            <span>{t('message.inputHint', { modifier: /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl' })}</span>
          )}
          <div className="hint-right">
            {agents.filter((a) => a.status === 'connected').length > 0 && (() => {
              const connectedAgents = agents.filter((a) => a.status === 'connected');
              const isE2b = connectedAgents.some((a) => a.isE2b && a.url === selectedAgentUrl);
              const e2bAgent = connectedAgents.find((a) => a.isE2b && a.url === selectedAgentUrl);
              return (
                <span className={`sandbox-badge${isE2b ? ' e2b' : ''}`}>
                  <div className="sandbox-badge-tooltip">
                    {isE2b && e2bAgent?.sandboxId
                      ? `E2B Cloud — ${e2bAgent.sandboxId}`
                      : selectedAgentUrl || t('message.noSandboxSelected')}
                  </div>
                  {isE2b ? (
                    <Cloud width={14} height={14} />
                  ) : (
                    <Plug width={14} height={14} />
                  )}
                  <Select
                    className="sandbox-select-inline"
                    value={selectedAgentUrl || ''}
                    onChange={(value) => onSelectAgent(value || null)}
                    showChevron={false}
                  >
                    <option value="">{t('message.noSandboxSelected')}</option>
                    {connectedAgents.map((a) => (
                      <option key={a.url} value={a.url}>{a.name}</option>
                    ))}
                  </Select>
                </span>
              );
            })()}
            <ContextBudget messages={messages} llmConfig={llmConfig} />
          </div>
        </div>
      </div>
      {currentHistoryImage && (
        <ImagePreview
          key={`${historyPreviewSessionKey}:${activeHistoryImagePreview.index}`}
          fileName={currentHistoryImage.name}
          sourceUrl={currentHistoryImage.src}
          downloadName={currentHistoryImage.downloadName}
          position={activeHistoryImagePreview.index + 1}
          total={activeHistoryImagePreview.images.length}
          hasPrevious={activeHistoryImagePreview.index > 0}
          hasNext={activeHistoryImagePreview.index < activeHistoryImagePreview.images.length - 1}
          onPrevious={() => handleHistoryPreviewNavigate(-1)}
          onNext={() => handleHistoryPreviewNavigate(1)}
          onClose={closeHistoryPreview}
          showAiInfo={historyAiInfoVisible}
          onAiInfoVisibilityChange={setHistoryAiInfoVisible}
        />
      )}
    </div>
  );
});

MessagePanel.displayName = 'MessagePanel';

export default MessagePanel;

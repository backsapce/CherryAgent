// Extracts AI-generation metadata (workflow info) embedded by image tools such as
// ComfyUI, Stable Diffusion WebUI (A1111/Forge), and NovelAI from raw image bytes.
// All functions are best-effort: malformed input yields null instead of throwing.

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const CONDITIONING_FOLLOW_DEPTH = 12;
const STRING_FOLLOW_DEPTH = 24;

async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function bytesStartWith(bytes, prefix) {
  return prefix.every((byte, index) => bytes[index] === byte);
}

function decodeUtf8(bytes) {
  return new TextDecoder('utf-8').decode(bytes);
}

function chunkType(view, offset) {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3)
  );
}

// Collects PNG tEXt / zTXt / iTXt chunks into a keyword -> text map.
async function readPngTextChunks(buffer) {
  const view = new DataView(buffer);
  if (view.byteLength < 8 || !bytesStartWith(new Uint8Array(buffer, 0, 8), PNG_SIGNATURE)) return null;

  const chunks = {};
  let offset = 8;
  while (offset + 12 <= view.byteLength) {
    const length = view.getUint32(offset);
    if (offset + 8 + length > view.byteLength) break;
    const type = chunkType(view, offset + 4);
    const data = new Uint8Array(buffer, offset + 8, length);

    if (type === 'tEXt') {
      const zero = data.indexOf(0);
      if (zero > 0) chunks[decodeUtf8(data.subarray(0, zero))] = decodeUtf8(data.subarray(zero + 1));
    } else if (type === 'zTXt') {
      const zero = data.indexOf(0);
      if (zero > 0 && data[zero + 1] === 0) {
        try {
          chunks[decodeUtf8(data.subarray(0, zero))] = decodeUtf8(await inflate(data.subarray(zero + 2)));
        } catch { /* skip unreadable chunk */ }
      }
    } else if (type === 'iTXt') {
      const keywordEnd = data.indexOf(0);
      if (keywordEnd > 0 && keywordEnd + 3 < data.length) {
        const compressed = data[keywordEnd + 1] === 1;
        let cursor = keywordEnd + 3; // skip compression flag + method
        cursor = data.indexOf(0, cursor) + 1; // language tag
        cursor = data.indexOf(0, cursor) + 1; // translated keyword
        if (cursor > 0 && cursor <= data.length) {
          try {
            const textBytes = data.subarray(cursor);
            chunks[decodeUtf8(data.subarray(0, keywordEnd))] = decodeUtf8(compressed ? await inflate(textBytes) : textBytes);
          } catch { /* skip unreadable chunk */ }
        }
      }
    }

    offset += 12 + length;
    if (type === 'IEND') break;
  }
  return chunks;
}

// Returns the EXIF UserComment string of a JPEG (APP1 "Exif\0\0") or WebP (EXIF chunk).
function findExifUserComment(buffer) {
  const view = new DataView(buffer);
  if (view.byteLength < 12) return null;

  let exifStart = -1;
  if (view.getUint16(0) === 0xffd8) {
    let offset = 2;
    while (offset + 4 <= view.byteLength) {
      if (view.getUint8(offset) !== 0xff) return null;
      const marker = view.getUint8(offset + 1);
      if (marker === 0xda || marker === 0xd9) break;
      const size = view.getUint16(offset + 2);
      if (marker === 0xe1 && size > 10 && bytesStartWith(new Uint8Array(buffer, offset + 4, 6), [0x45, 0x78, 0x69, 0x66, 0, 0])) {
        exifStart = offset + 10;
        break;
      }
      offset += 2 + size;
    }
  } else if (
    bytesStartWith(new Uint8Array(buffer, 0, 4), [0x52, 0x49, 0x46, 0x46]) &&
    bytesStartWith(new Uint8Array(buffer, 8, 4), [0x57, 0x45, 0x42, 0x50])
  ) {
    let offset = 12;
    while (offset + 8 <= view.byteLength) {
      const size = view.getUint32(offset + 4, true);
      if (chunkType(view, offset) === 'EXIF') {
        const data = new Uint8Array(buffer, offset + 8, Math.min(size, view.byteLength - offset - 8));
        const withHeader = bytesStartWith(data, [0x45, 0x78, 0x69, 0x66, 0, 0]) ? 6 : 0;
        exifStart = offset + 8 + withHeader;
        break;
      }
      offset += 8 + size + (size % 2);
    }
  }

  if (exifStart < 0) return null;
  return parseExifUserComment(view, exifStart);
}

function parseExifUserComment(view, tiffStart) {
  if (tiffStart + 8 > view.byteLength) return null;
  const byteOrder = view.getUint16(tiffStart);
  if (byteOrder !== 0x4949 && byteOrder !== 0x4d4d) return null;
  const little = byteOrder === 0x4949;
  const ifdOffset = view.getUint32(tiffStart + 4, little);
  const ifd = tiffStart + ifdOffset;
  if (ifd + 2 > view.byteLength) return null;

  const entryCount = view.getUint16(ifd, little);
  for (let i = 0; i < entryCount && ifd + 2 + i * 12 + 12 <= view.byteLength; i += 1) {
    const entry = ifd + 2 + i * 12;
    if (view.getUint16(entry, little) !== 0x9286) continue;
    const size = view.getUint32(entry + 4, little);
    const valueOffset = size <= 4 ? entry + 8 : tiffStart + view.getUint32(entry + 8, little);
    if (valueOffset + size > view.byteLength || size < 9) return null;

    const data = new Uint8Array(view.buffer, valueOffset, size);
    const charset = decodeUtf8(data.subarray(0, 8)).replace(/\0/g, '').trim().toUpperCase();
    const text = charset === 'UNICODE'
      ? new TextDecoder(little ? 'utf-16le' : 'utf-16be').decode(data.subarray(8))
      : decodeUtf8(data.subarray(8));
    return text.replace(/\0+$/g, '');
  }
  return null;
}

// --- ComfyUI -----------------------------------------------------------------

const COMFY_SAMPLER = /^(KSampler|KSamplerAdvanced|SamplerCustom)$/i;
const COMFY_SAVE_IMAGE = /^SaveImage$/i;

function parseComfyGraph(graph, fileName) {
  const nodes = Object.values(graph);
  const node = (ref) => (Array.isArray(ref) && ref.length === 2 && Object.hasOwn(graph, ref[0]) ? graph[ref[0]] : null);
  const literal = (value) => (Array.isArray(value) ? undefined : value);

  // Resolve inline values and constants wired through Primitive* nodes.
  const constLiteral = (ref, field = 'value') => {
    if (!Array.isArray(ref)) return literal(ref);
    const inputs = node(ref)?.inputs;
    return literal(inputs?.[field] ?? inputs?.value ?? inputs?.int ?? inputs?.boolean);
  };

  // Stop at the final sampler on each path from SaveImage. An earlier sampler
  // may feed a refinement pass without being the sampler for the final image.
  const upstream = (refs, stopAtSampler = false) => {
    const pending = [...refs].reverse();
    const found = new Set();
    while (pending.length) {
      const entry = node(pending.pop());
      if (!entry || found.has(entry)) continue;
      found.add(entry);
      if (stopAtSampler && COMFY_SAMPLER.test(entry.class_type)) continue;
      const inputs = entry.inputs || {};
      const selector = /Switch/i.test(entry.class_type) ? constLiteral(inputs.switch) : undefined;
      if (typeof selector === 'boolean' && 'on_true' in inputs && 'on_false' in inputs) {
        pending.push(inputs[selector ? 'on_true' : 'on_false']);
      } else {
        for (const ref of Object.values(inputs).reverse()) pending.push(ref);
      }
    }
    return [...found];
  };

  // Standard SaveImage appends a counter. The counter itself does not identify
  // an output node, and multiple outputs can have the same prefix.
  const basename = (path) => (typeof path === 'string' ? path.split(/[\\/]/).pop() : undefined);
  const prefix = basename(fileName)?.match(/^(.+)_\d+_\.png$/i)?.[1];
  const outputs = nodes.filter((entry) => COMFY_SAVE_IMAGE.test(entry?.class_type));
  const matches = prefix === undefined ? [] : outputs.filter((entry) => basename(entry.inputs?.filename_prefix) === prefix);
  const candidates = matches.length ? matches : outputs;
  const allSamplers = nodes.filter((entry) => COMFY_SAMPLER.test(entry?.class_type));
  const outputSamplers = candidates.map((entry) =>
    upstream([entry.inputs?.images], true).filter((linked) => COMFY_SAMPLER.test(linked.class_type)));
  const samplers = candidates.length ? [...new Set(outputSamplers.flat())] : allSamplers;
  const sampler = samplers.length === 1 && outputSamplers.every((found) => found.length === 1) ? samplers[0] : undefined;
  const ambiguousOutput = !sampler && allSamplers.length > 1;
  const inputs = sampler?.inputs || {};
  const branchNodes = sampler ? upstream(Object.values(inputs)) : (ambiguousOutput ? [] : nodes);
  const modelNodes = sampler ? upstream([inputs.model]) : branchNodes;
  const latentNodes = sampler ? upstream([inputs.latent_image ?? inputs.latent]) : branchNodes;

  // Follows a string-producing chain to the literal text behind a widget link:
  // multiline string primitives, concatenations, switches, and pass-through
  // nodes (PreviewAny, TextGenerate, custom routers). Returns null when the
  // chain holds no literal text.
  const resolveStringRef = (ref, depth = 0, visited = new Set()) => {
    if (!Array.isArray(ref)) {
      const value = literal(ref);
      return value === undefined || value === null ? null : String(value);
    }
    const linked = node(ref);
    if (!linked || depth > STRING_FOLLOW_DEPTH) return null;
    const id = String(ref[0]);
    if (visited.has(id)) return null;
    visited.add(id);

    const classType = linked.class_type || '';
    const inputs = linked.inputs || {};
    const follow = (value) => (value === undefined ? null : resolveStringRef(value, depth + 1, visited));

    if (/Primitive\w*String/i.test(classType)) {
      return follow(inputs.string ?? inputs.value);
    }
    if (/Concat|JoinString/i.test(classType)) {
      const parts = [inputs.string_a, inputs.string_b, inputs.string_c, inputs.text_a, inputs.text_b]
        .map(follow)
        .filter((part) => part !== null);
      if (!parts.length) return null;
      const delimiter = typeof inputs.delimiter === 'string' ? inputs.delimiter : '';
      return parts.join(delimiter);
    }
    if (/Switch/i.test(classType)) {
      const branchKeys = Object.keys(inputs).filter((key) => /^(on_true|on_false|(?:case_)?\d+)$/.test(key));
      const selector = constLiteral(inputs.switch ?? inputs.select ?? inputs.selection);
      let ordered = branchKeys;
      if (typeof selector === 'boolean') {
        const preferred = selector ? 'on_true' : 'on_false';
        ordered = [...branchKeys.filter((key) => key === preferred), ...branchKeys.filter((key) => key !== preferred)];
      } else if (Number.isInteger(selector)) {
        const numeric = branchKeys.filter((key) => /^\d+$/.test(key)).sort((a, b) => Number(a) - Number(b));
        const picked = numeric[selector - 1] ?? numeric[selector];
        if (picked !== undefined) ordered = [picked, ...branchKeys.filter((key) => key !== picked)];
      }
      for (const key of ordered) {
        const resolved = follow(inputs[key]);
        if (resolved !== null) return resolved;
      }
      return null;
    }
    // Generic pass-through: take text from linked inputs in declared order.
    const parts = Object.values(inputs)
      .map((value) => (Array.isArray(value) ? follow(value) : null))
      .filter((part) => part !== null);
    return parts.length ? parts.join('\n') : null;
  };

  const promptTexts = (ref, depth = 0, acc = [], seen = new Set()) => {
    const linked = node(ref);
    if (!linked || depth > CONDITIONING_FOLLOW_DEPTH) return acc;
    const classType = linked.class_type || '';
    if (/CLIPTextEncode/i.test(classType)) {
      const raw = linked.inputs?.text;
      const text = Array.isArray(raw) ? resolveStringRef(raw) : (raw === undefined || raw === null ? null : String(raw));
      if (text && !seen.has(text)) {
        seen.add(text);
        acc.push(text);
      }
      return acc;
    }
    if (/Conditioning/i.test(classType)) {
      Object.values(linked.inputs || {}).forEach((value) => promptTexts(value, depth + 1, acc, seen));
    }
    return acc;
  };

  const loras = branchNodes
    .filter((entry) => /LoraLoader/i.test(entry?.class_type || ''))
    .map((entry) => ({
      name: entry.inputs?.lora_name ? String(entry.inputs.lora_name) : null,
      strength: constLiteral(entry.inputs?.strength_model ?? entry.inputs?.strength),
    }))
    .filter((entry) => entry.name);

  const latent = latentNodes.find((entry) => /Empty\w*Latent/i.test(entry?.class_type || ''));
  const width = constLiteral(latent?.inputs?.width);
  const height = constLiteral(latent?.inputs?.height);

  const model = modelNodes.find((entry) => /CheckpointLoader/i.test(entry?.class_type || ''))?.inputs?.ckpt_name
    ?? modelNodes.find((entry) => /UNETLoader/i.test(entry?.class_type || ''))?.inputs?.unet_name;

  // SamplerCustom can wire the sampler through a KSamplerSelect node.
  const samplerName = constLiteral(inputs.sampler_name ?? inputs.sampler, 'sampler_name');
  const scheduler = constLiteral(inputs.scheduler, 'scheduler');

  return {
    source: 'comfyui',
    sourceLabel: 'ComfyUI',
    ambiguousOutput,
    prompt: promptTexts(inputs.positive).join('\n') || null,
    negativePrompt: promptTexts(inputs.negative).join('\n') || null,
    resolution: Number.isFinite(width) && Number.isFinite(height) ? `${width}x${height}` : null,
    model: model === undefined ? null : String(model),
    loras,
    sampler: samplerName === undefined ? null : String(samplerName) + (scheduler ? ` (${scheduler})` : ''),
    steps: constLiteral(inputs.steps),
    seed: constLiteral(inputs.seed, 'seed') ?? constLiteral(inputs.noise_seed ?? inputs.noise, 'noise_seed'),
    cfg: constLiteral(inputs.cfg),
    duration: null,
  };
}

// --- Stable Diffusion WebUI (A1111 / Forge) -----------------------------------

function parseA1111Parameters(text) {
  const lines = text.split(/\r?\n/);
  const negativeIndex = lines.findIndex((line) => /^Negative prompt:/i.test(line));
  const paramsIndex = lines.findIndex((line) => /^Steps:\s*\d/.test(line));
  const paramsEnd = paramsIndex >= 0 ? paramsIndex : lines.length;
  const positiveEnd = negativeIndex >= 0 ? negativeIndex : paramsEnd;

  const params = {};
  if (paramsIndex >= 0) {
    const paramsLine = lines.slice(paramsIndex).join(' ');
    const entryPattern = /([A-Za-z][A-Za-z0-9 _/'-]*):\s*("[^"]*"|[^,]*)(?:,|$)/g;
    let match = entryPattern.exec(paramsLine);
    while (match) {
      params[match[1].trim().toLowerCase()] = match[2].trim().replace(/^"|"$/g, '');
      match = entryPattern.exec(paramsLine);
    }
  }

  const prompt = lines.slice(0, positiveEnd).join('\n').trim();
  const negativePrompt = negativeIndex >= 0
    ? lines.slice(negativeIndex, paramsEnd).join('\n').replace(/^Negative prompt:\s*/i, '').trim()
    : null;

  const loras = [];
  const loraPattern = /<lora:([^:>]+)(?::([\d.eE+-]+))?>/g;
  let loraMatch = loraPattern.exec(prompt);
  while (loraMatch) {
    const name = loraMatch[1].trim();
    if (!loras.some((entry) => entry.name === name)) loras.push({ name, strength: loraMatch[2] === undefined ? null : Number(loraMatch[2]) });
    loraMatch = loraPattern.exec(prompt);
  }
  if (negativePrompt) {
    let negativeMatch = loraPattern.exec(negativePrompt);
    while (negativeMatch) {
      const name = negativeMatch[1].trim();
      if (!loras.some((entry) => entry.name === name)) loras.push({ name, strength: negativeMatch[2] === undefined ? null : Number(negativeMatch[2]) });
      negativeMatch = loraPattern.exec(negativePrompt);
    }
  }

  const schedule = params['schedule type'];
  const durationKey = Object.keys(params).find((key) => /time taken|^duration$|elapsed/i.test(key));

  return {
    source: 'a1111',
    sourceLabel: 'Stable Diffusion WebUI',
    prompt: prompt || null,
    negativePrompt: negativePrompt || null,
    resolution: params.size || null,
    model: params.model || null,
    loras,
    sampler: params.sampler ? params.sampler + (schedule && !/^automatic$/i.test(schedule) ? ` (${schedule})` : '') : null,
    steps: params.steps !== undefined ? Number(params.steps) : null,
    seed: params.seed !== undefined ? Number(params.seed) : null,
    cfg: params['cfg scale'] !== undefined ? Number(params['cfg scale']) : null,
    duration: durationKey ? `${params[durationKey]}`.replace(/^Time taken:\s*/i, '') : null,
  };
}

// --- NovelAI ------------------------------------------------------------------

function parseNovelai(chunks) {
  let comment = null;
  try {
    comment = chunks.Comment ? JSON.parse(chunks.Comment) : null;
  } catch { comment = null; }
  if (!comment || typeof comment !== 'object') return null;

  const resolution = comment.width && comment.height ? `${comment.width}x${comment.height}` : null;
  return {
    source: 'novelai',
    sourceLabel: 'NovelAI',
    prompt: chunks.Description || comment.prompt || null,
    negativePrompt: comment.uc || null,
    resolution,
    model: chunks.Source || null,
    loras: [],
    sampler: comment.sampler || null,
    steps: comment.steps !== undefined ? Number(comment.steps) : null,
    seed: comment.seed !== undefined ? Number(comment.seed) : null,
    cfg: comment.scale !== undefined ? Number(comment.scale) : null,
    duration: null,
  };
}

function isComfyGraph(value) {
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    return Object.values(parsed).some((entry) => entry && typeof entry === 'object' && typeof entry.class_type === 'string');
  } catch {
    return false;
  }
}

/**
 * Parses AI-generation metadata from raw image bytes.
 * @param {ArrayBuffer} buffer
 * @param {string} [fileName] Original filename used to select a ComfyUI SaveImage output.
 * @returns {Promise<{source: string, sourceLabel: string, prompt: ?string, negativePrompt: ?string,
 *   resolution: ?string, model: ?string, loras: Array<{name: string, strength: ?number}>,
 *   sampler: ?string, steps: ?number, seed: ?number, cfg: ?number, duration: ?string, ambiguousOutput?: boolean} | null>}
 */
export async function parseAiImageMeta(buffer, fileName) {
  if (!(buffer instanceof ArrayBuffer)) return null;
  try {
    let chunks = null;
    if (buffer.byteLength >= 8) chunks = await readPngTextChunks(buffer);
    if (!chunks) {
      const userComment = findExifUserComment(buffer);
      if (userComment) chunks = { parameters: userComment };
    }
    if (!chunks) return null;

    if (chunks.prompt && isComfyGraph(chunks.prompt)) return parseComfyGraph(JSON.parse(chunks.prompt), fileName);
    if (chunks.parameters) return parseA1111Parameters(chunks.parameters);
    if (/novelai/i.test(chunks.Software || '')) return parseNovelai(chunks);
    return null;
  } catch {
    return null;
  }
}

// [i18n key, meta property, multiline] in display order; falsy values are skipped.
const AI_INFO_FIELDS = [
  ['aiPrompt', 'prompt', true],
  ['aiResolution', 'resolution', false],
  ['aiModel', 'model', false],
  ['aiLoras', 'lorasText', true],
  ['aiSampler', 'sampler', false],
  ['aiSteps', 'steps', false],
  ['aiSeed', 'seed', false],
  ['aiCfg', 'cfg', false],
  ['aiDuration', 'duration', false],
];

/**
 * Flattens parsed metadata into ordered display fields. `translate` maps an
 * i18n key (e.g. "filemanage.aiPrompt") to a label. The resolution prefers the
 * decoded image dimensions (`naturalSize`) — the workflow's latent size can
 * differ from the shipped file after upscaling — and falls back to metadata
 * while the image is still loading. Decoded dimensions are available even
 * when the image has no readable generation metadata.
 */
export function buildAiInfoFields(meta, naturalSize, translate) {
  const values = {
    ...meta,
    lorasText: meta?.loras?.length
      ? meta.loras.map((lora) => (lora.strength === null || lora.strength === undefined ? lora.name : `${lora.name} (${lora.strength})`)).join('\n')
      : null,
    resolution: naturalSize ? `${naturalSize.width}x${naturalSize.height}` : meta?.resolution,
  };
  return AI_INFO_FIELDS
    .filter(([, property]) => values[property] !== null && values[property] !== undefined && values[property] !== '')
    .map(([key, property, multiline]) => ({
      key,
      label: translate(`filemanage.${key}`),
      value: String(values[property]),
      multiline,
    }));
}

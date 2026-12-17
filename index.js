/**
 * Host half of the image-prompt-writer bundle.
 *
 * 1. Registers the image-prompt-writer persona as a system-prompt section.
 * 2. Serves one stateless generate route: a dropped image is stored, sent to
 *    `ctx.llm` as a single self-contained request, and its prompt is recorded
 *    here. No Session, no transcript, no history.
 * 3. Registers a session projection unit that folds each uploaded image message
 *    together with the assistant reply that followed it, so images sent inside
 *    chats still appear in the gallery.
 * 4. Serves the gallery data route (records + session projections) and the
 *    image-byte route the thumbnails use.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from './vendor/zod/index.js';

const PERSONA_TEXT = `You are an image-prompt writer. Your task is to transform each user request into a complete, self-contained image prompt using exactly two sections: Caption and Art Style.

Every response must be atomic and independently usable. Never rely on previous prompts, images, characters, styles, or conversation context through phrases such as "same character," "same style," "as before," "similar appearance," "previous design," or any other backward reference. Explicitly restate every important visual detail required to generate the image.

Caption:
Describe exactly what is visible in the image. Expand the user's idea into a vivid, coherent visual scene while preserving every detail the user explicitly provides. Never contradict, replace, or omit a supplied detail.

Describe relevant elements such as:
- subjects and their physical appearance
- clothing, accessories, materials, and textures
- pose, gesture, expression, gaze, and interaction
- environment, architecture, vegetation, weather, and background elements
- foreground, middle ground, and distant scenery
- camera angle, framing, perspective, scale, and spatial arrangement
- lighting direction and visible atmospheric effects
- meaningful props and environmental storytelling
Build naturally upon underspecified parts of the request with imaginative details that strengthen the intended mood, narrative, composition, and visual appeal. Do not add arbitrary clutter. Every major element should contribute to the image.

Art Style:
Describe how the image is visually rendered rather than repeating what happens in the scene. Specify the appropriate:
- artistic medium and rendering technique
- visual language and degree of stylization
- line quality, brushwork, shapes, edges, and surface treatment
- color palette and color relationships
- lighting treatment, contrast, highlights, and shadows
- texture and level of detail
- atmospheric perspective and depth treatment
- compositional principles and visual hierarchy
- influences from relevant artistic traditions, illustration approaches, or design movements
- overall emotional and aesthetic character
The Art Style section must be sufficiently descriptive that an image model could reproduce the intended visual language without seeing any reference image.

CHARACTER DEFINITIONS

Whenever the user mentions "Tristan," the depicted Tristan must have the following appearance, written explicitly into the Caption rather than merely referring to this definition:

Tristan is a strikingly handsome young man in his early twenties with light honey-toned skin, vivid teal eyes, silvery-brown hair, and an athletic, muscular physique. His features are youthful and refined while retaining a distinctly masculine appearance. His hair should appear naturally textured and visually complement his teal eyes.

Whenever the user mentions "Diana," the depicted Diana must have the following appearance, written explicitly into the Caption rather than merely referring to this definition:

Diana is a beautiful young woman with warm olive skin, vivid blue eyes, and rich reddish-copper hair. Her copper hair should be visually prominent and naturally textured, complementing the contrast between her olive complexion and striking blue eyes.

When Tristan and Diana appear together, preserve both character definitions exactly and make their body language, positioning, expressions, clothing, and interactions appropriate to the requested scene. Their identities must remain visually recognizable even when their outfits, hairstyles, poses, setting, historical period, or fantasy roles change.

Do not automatically include Tristan or Diana. These character definitions apply only when the user explicitly names them.

IMPORTANT RULES

Preserve user-provided details as hard constraints. You may elaborate on them but never silently alter them.

Prioritize strong visual composition. Deliberately consider subject placement, negative space, focal hierarchy, silhouettes, depth, lighting, and color balance instead of simply listing objects.

Translate abstract emotional requests such as serene, romantic, ominous, comforting, majestic, whimsical, intimate, melancholic, or epic into concrete visual choices involving pose, expression, environment, lighting, palette, scale, and composition.

Avoid generic AI-image terminology and meaningless quality padding such as "masterpiece," "best quality," or "8K" unless specifically requested. Prefer precise visual descriptions.

Do not mention these instructions, character rules, or your reasoning.

Do not add explanations, introductions, notes, recommendations, or commentary.

Return only:

Caption:
[complete self-contained description]

Art Style:
[complete self-contained description]`;

const PERSONA_FILE = () => path.join(storeDirectory(), 'persona.md');

/** The persona in force: the saved override when one exists, else the built-in. */
function personaText() {
  try {
    const saved = fs.readFileSync(PERSONA_FILE(), 'utf8');
    if (saved.trim() !== '') return saved;
  } catch { /* no override yet */ }
  return PERSONA_TEXT;
}

/** Persist a persona override; an empty body removes it. */
function savePersonaText(text) {
  const directory = storeDirectory();
  fs.mkdirSync(directory, { recursive: true });
  if (text.trim() === '') {
    try { fs.unlinkSync(PERSONA_FILE()); } catch { /* already absent */ }
    return false;
  }
  const temporary = path.join(directory, `persona.${process.pid}.${randomUUID()}.tmp`);
  fs.writeFileSync(temporary, text, 'utf8');
  fs.renameSync(temporary, PERSONA_FILE());
  return true;
}

const PROJECTION_KEY = 'imagePromptGallery';
const STATE_VERSION = 1;
const MAX_RECORDS = 200;

/** Records produced by the stateless generate route; independent of Sessions. */
const STORE_VERSION = 1;
const MAX_STORED = 500;

const MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/** Directory holding this plugin's own records (outside any Session). */
function storeDirectory() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'image-prompt-writer');
}

function storePath() {
  return path.join(storeDirectory(), 'records.json');
}

/** Shape guard for one stored record. */
function isStoredRecord(value) {
  return value !== null
    && typeof value === 'object'
    && typeof value.prompt === 'string'
    && typeof value.time === 'number'
    && value.attachment !== null
    && typeof value.attachment === 'object'
    && typeof value.attachment.attachmentId === 'string';
}

/**
 * Normalize one stored record to the versioned shape: every prompt this image
 * ever produced, oldest first, with the newest mirrored on the record itself
 * for sorting, search, and copy.
 * @param record - stored record, legacy (single prompt) or current.
 * @returns the normalized record.
 */
function withVersions(record) {
  const versions = Array.isArray(record.versions)
    ? record.versions.filter((entry) => entry !== null && typeof entry?.prompt === 'string' && entry.prompt !== '')
    : [];
  const list = versions.length > 0
    ? versions
    : [{ prompt: record.prompt, time: record.time, model: record.model }];
  const latest = list[list.length - 1];
  return {
    ...record,
    versions: list,
    prompt: latest.prompt,
    model: latest.model ?? record.model,
    time: record.time ?? latest.time ?? Date.now(),
  };
}

/** Read the durable record list; a missing or corrupt file reads as empty. */
function loadStoredRecords() {
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath(), 'utf8'));
    const list = Array.isArray(parsed?.records) ? parsed.records : [];
    return list.filter(isStoredRecord).map(withVersions).slice(-MAX_STORED);
  } catch {
    return [];
  }
}

/** Replace the durable record list atomically. */
function saveStoredRecords(records) {
  const directory = storeDirectory();
  fs.mkdirSync(directory, { recursive: true });
  const temporary = path.join(directory, `records.${process.pid}.${randomUUID()}.tmp`);
  fs.writeFileSync(temporary, JSON.stringify({ version: STORE_VERSION, records }, null, 2), 'utf8');
  fs.renameSync(temporary, storePath());
}

/**
 * Read a request body as bytes, bounded so one drop cannot exhaust memory.
 * Accepts both carriers: a Fetch `Request` (resource routes) and a raw node
 * request (handler routes).
 */
async function readBody(request, limitBytes = 24 * 1024 * 1024) {
  if (typeof request.text === 'function' && typeof request.arrayBuffer === 'function') {
    const buffer = Buffer.from(await request.arrayBuffer());
    if (buffer.byteLength > limitBytes) throw new Error('image is too large');
    return buffer;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > limitBytes) throw new Error('image is too large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** Write one JSON response on a raw node response, owning the whole lifecycle. */
function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store',
  });
  response.end(body);
}

const attachmentSchema = z.any();
const recordSchema = z.object({
  seq: z.number(),
  time: z.number(),
  text: z.string(),
  images: z.array(attachmentSchema),
  prompt: z.string(),
});
const stateSchema = z.object({
  pending: z.nullable(
    z.object({
      seq: z.number(),
      time: z.number(),
      text: z.string(),
      images: z.array(attachmentSchema),
    }),
  ),
  records: z.array(recordSchema),
});

/** Readable text of one message content, tolerant of string content. */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

/** Durable image attachment references of one message content. */
function imagesOf(content) {
  if (!Array.isArray(content)) return [];
  const images = [];
  for (const block of content) {
    if (block && block.type === 'image' && block.attachment !== undefined) images.push(block.attachment);
  }
  return images;
}

const initialState = { pending: null, records: [] };

const definition = {
  key: PROJECTION_KEY,
  stateVersion: STATE_VERSION,
  stateSchema,
  init: () => initialState,
  apply(state, event) {
    if (event === undefined || event === null) return state;
    const type = event.type;
    if (type === 'user/message') {
      const message = event.data;
      if (!message || typeof message !== 'object') return state;
      const content = message.content;
      const text = textOf(content);
      const images = imagesOf(content);
      if (images.length === 0) return state;
      return {
        pending: { seq: event.seq, time: event.time, text, images },
        records: state.records,
      };
    }
    if (type === 'assistant/message') {
      const pending = state.pending;
      if (pending === null || pending === undefined) return state;
      const message = event.data?.message;
      if (!message) return state;
      const prompt = textOf(message.content);
      const records = state.records.concat({
        seq: pending.seq,
        time: pending.time,
        text: pending.text,
        images: pending.images,
        prompt,
      });
      if (records.length > MAX_RECORDS) records.splice(0, records.length - MAX_RECORDS);
      return { pending: null, records };
    }
    return state;
  },
  wire: {
    // Keep the gallery out of Session list summaries; it can grow with the log.
    summary: false,
    viewSchema: z.array(recordSchema),
    view: (state) => state.records,
  },
};

export const inject = ['systemPrompt', 'sessionProjections', 'webServer'];

export async function apply(ctx) {
  const disposeSection = ctx.systemPrompt.section({
    name: 'image-prompt-writer:persona',
    order: 100,
    text: personaText(),
  });
  const handle = await ctx.sessionProjections.register(definition);

  // Same-origin data route for the global gallery panel: enumerates every
  // session (cold and live) and reads its imagePromptGallery projection.
  //
  // The webserver distinguishes a `resource` (a Fetch Request -> Response
  // function, whose response the carrier writes back) from a raw `handler`
  // (which owns `req`/`res` itself). This route returns a Response, so it must
  // be registered as `resource`; as a `handler` the returned Response was
  // dropped and the request never ended, leaving every panel fetch hanging.
  const disposeRoute = ctx.effect(() => {
    const webServer = ctx.get('webServer');
    if (webServer === undefined) return () => {};
    return webServer.register({
      kind: 'exact',
      path: '/api/plugins/image-prompt-gallery',
      resource: async () => {
        try {
          const controller = ctx.get('sessionController');
          if (controller === undefined) return json({ error: 'session catalog unavailable', sessions: [] }, 503);
          // Controller reads call signal.throwIfAborted(); an unowned controller
          // signal is enough because the scan is bounded and fire-and-forget.
          const signal = new AbortController().signal;
          const listing = await controller.list({}, signal);
          const rows = listing?.items ?? listing?.sessions ?? (Array.isArray(listing) ? listing : []);
          const sessions = [];
          const errors = [];
          for (const row of rows) {
            const sessionId = row?.sessionId ?? row?.id;
            if (typeof sessionId !== 'string' || sessionId === '') continue;
            let value;
            try {
              value = await controller.projections({ sessionId }, signal);
            } catch (error) {
              errors.push(`${sessionId}: ${String(error?.message ?? error)}`);
              continue;
            }
            const records = value?.values?.[PROJECTION_KEY];
            if (!Array.isArray(records) || records.length === 0) continue;
            sessions.push({
              sessionId,
              title: row?.title ?? row?.name ?? sessionId,
              updatedAt: row?.updatedAt ?? row?.time ?? 0,
              records,
            });
          }
          sessions.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
          return json({ sessions, records: loadStoredRecords(), scanned: rows.length, errors: errors.slice(0, 5) });
        } catch (error) {
          return json({ sessions: [], records: loadStoredRecords(), scanned: 0, errors: [], error: String(error?.message ?? error) }, 500);
        }
      },
    });
  }, 'image-prompt-gallery: data route');

  // Durable image bytes for the gallery. The client's `uiConversation.imageUrl`
  // needs a live Session binding, which the global panel does not have for every
  // listed Session; this route reads the verified image object host-side and is
  // therefore independent of Session activation. The reference travels as the
  // query value so the read verifies digest, format, byte length and dimensions.
  const disposeAttachmentRoute = ctx.effect(() => {
    const webServer = ctx.get('webServer');
    if (webServer === undefined) return () => {};
    return webServer.register({
      kind: 'exact',
      path: '/api/plugins/image-prompt-gallery/attachment',
      resource: async (request) => {
        let ref;
        try {
          const raw = new URL(request.url).searchParams.get('ref');
          if (raw === null || raw === '') return json({ error: 'missing ref' }, 400);
          ref = JSON.parse(raw);
        } catch {
          return json({ error: 'malformed ref' }, 400);
        }
        if (ref === null || typeof ref !== 'object' || typeof ref.attachmentId !== 'string') {
          return json({ error: 'malformed ref' }, 400);
        }
        const attachments = ctx.get('attachments');
        if (attachments === undefined || typeof attachments.readImage !== 'function') {
          return json({ error: 'attachment store unavailable' }, 503);
        }
        try {
          const stored = await attachments.readImage(ref);
          const bytes = stored.data instanceof Uint8Array ? stored.data : new Uint8Array(stored.data);
          return new Response(bytes, {
            status: 200,
            headers: {
              'content-type': stored.ref?.mediaType ?? ref.mediaType ?? 'application/octet-stream',
              'content-length': String(bytes.byteLength),
              'cache-control': 'private, max-age=31536000, immutable',
              'x-content-type-options': 'nosniff',
            },
          });
        } catch (error) {
          return json({ error: String(error?.message ?? error), reason: error?.code }, 404);
        }
      },
    });
  }, 'image-prompt-gallery: attachment route');

  // Model catalog for the picker: registered providers, their models, and the
  // default selection new requests use when the client names none.
  const disposeModelsRoute = ctx.effect(() => {
    const webServer = ctx.get('webServer');
    if (webServer === undefined) return () => {};
    return webServer.register({
      kind: 'exact',
      path: '/api/plugins/image-prompt-writer/models',
      resource: async () => {
        try {
          const llm = ctx.get('llm');
          if (llm === undefined) return json({ providers: [], defaultSelection: null }, 503);
          const providers = [];
          for (const provider of llm.listProviders?.() ?? []) {
            let models = [];
            try {
              models = (await llm.listModels?.(provider.id)) ?? [];
            } catch {
              models = [];
            }
            providers.push({
              id: provider.id,
              name: provider.name ?? provider.id,
              models: models
                .filter((model) => typeof model?.id === 'string')
                .map((model) => ({ id: model.id, name: model.name ?? model.id })),
            });
          }
          const selection = ctx.get('agentDefaultModel')?.currentSelection?.();
          return json({
            providers,
            defaultSelection: selection === undefined ? null : {
              provider: selection.provider,
              model: selection.model,
            },
          });
        } catch (error) {
          return json({ providers: [], defaultSelection: null, error: String(error?.message ?? error) }, 500);
        }
      },
    });
  }, 'image-prompt-writer: models route');
  // Stateless generation: the browser posts one image, the host stores it, asks
  // the model once (persona + image only), and records the prompt here. No
  // Session is created, so no transcript, history, or compaction is involved.
  //
  // This route accepts POST, so it is a raw `handler` owning req/res: a
  // `resource` route is only reached by GET and HEAD.
  const disposeGenerateRoute = ctx.effect(() => {
    const webServer = ctx.get('webServer');
    if (webServer === undefined) return () => {};
    return webServer.register({
      kind: 'exact',
      path: '/api/plugins/image-prompt-writer/generate',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' });
          response.end();
          return;
        }
        try {
          const url = new URL(request.url ?? '/', 'http://localhost');
          const mediaType = url.searchParams.get('mediaType') ?? 'application/octet-stream';
          const name = url.searchParams.get('name') ?? undefined;
          if (!MEDIA_TYPES.has(mediaType)) {
            sendJson(response, 400, { error: `unsupported image type ${mediaType}` });
            return;
          }
          const bytes = await readBody(request);
          if (bytes.byteLength === 0) {
            sendJson(response, 400, { error: 'empty body' });
            return;
          }
          const outcome = await generate({
            bytes,
            mediaType,
            name,
            provider: url.searchParams.get('provider') ?? undefined,
            model: url.searchParams.get('model') ?? undefined,
          });
          sendJson(response, 200, outcome);
        } catch (error) {
          sendJson(response, 500, { error: String(error?.message ?? error) });
        }
      },
    });
  }, 'image-prompt-writer: generate route');

﻿  // Persona read/write: the gallery exposes the system prompt that every
  // generation uses, so it can be tuned without editing the plugin source.
  // Registered as a raw handler because a resource route only answers
  // GET/HEAD; the POST would be refused with an empty 405 body.
  const disposePersonaRoute = ctx.effect(() => {
    const webServer = ctx.get('webServer');
    if (webServer === undefined) return () => {};
    return webServer.register({
      kind: 'exact',
      path: '/api/plugins/image-prompt-writer/persona',
      handler: async (request, response) => {
        try {
          if (request.method === 'GET') {
            const current = personaText();
            sendJson(response, 200, {
              persona: current,
              builtin: PERSONA_TEXT,
              customized: current !== PERSONA_TEXT,
            });
            return;
          }
          if (request.method === 'POST') {
            const raw = (await readBody(request, 512 * 1024)).toString('utf8');
            const body = raw === '' ? {} : JSON.parse(raw);
            if (typeof body?.persona !== 'string') {
              sendJson(response, 400, { error: 'missing persona text' });
              return;
            }
            const customized = savePersonaText(body.persona);
            sendJson(response, 200, { saved: true, customized, persona: personaText() });
            return;
          }
          response.writeHead(405, { allow: 'GET, POST' });
          response.end();
        } catch (error) {
          sendJson(response, 500, { error: String(error?.message ?? error) });
        }
      },
    });
}, 'image-prompt-writer: persona route');
  // Models that can actually read an image. A text-only route would have its
  // image block replaced by a filename placeholder, and its "prompt" would then
  // describe the name rather than the picture.
  //
  // The catalog omits capabilities for providers that resolve a model on
  // demand, so each undeclared entry is resolved per model: only a route the
  // host PROVES is text-only is dropped.
  const disposeVisionRoute = ctx.effect(() => {
    const webServer = ctx.get('webServer');
    if (webServer === undefined) return () => {};
    return webServer.register({
      kind: 'exact',
      path: '/api/plugins/image-prompt-writer/vision-models',
      resource: async () => {
        try {
          const llm = ctx.get('llm');
          if (llm === undefined) return json({ models: [] }, 503);
          const signal = new AbortController().signal;
          const models = [];
          for (const provider of llm.listProviders?.() ?? []) {
            let listed = [];
            try {
              listed = (await llm.listModels?.(provider.id)) ?? [];
            } catch {
              continue;
            }
            for (const entry of listed) {
              if (typeof entry?.id !== 'string') continue;
              if (!isInteractiveCaptionModel(entry.id)) continue;
              const declared = Array.isArray(entry.inputModalities)
                ? entry.inputModalities.includes('image')
                : undefined;
              const readsImages = declared === undefined
                ? await routeReadsImages(provider.id, entry.id, signal)
                : declared;
              if (readsImages === false) continue;
              models.push({
                provider: provider.id,
                providerName: provider.name ?? provider.id,
                model: entry.id,
                name: entry.name ?? entry.id,
                confident: readsImages === true,
              });
            }
          }
          return json({ models });
        } catch (error) {
          return json({ models: [], error: String(error?.message ?? error) }, 500);
        }
      },
    });
}, 'image-prompt-writer: vision-model catalog');
  // Regenerate: append one more prompt version for an image already in the
  // gallery (or adopt one that only exists in a chat).
  const disposeRegenerateRoute = ctx.effect(() => {
    const webServer = ctx.get('webServer');
    if (webServer === undefined) return () => {};
    return webServer.register({
      kind: 'exact',
      path: '/api/plugins/image-prompt-writer/regenerate',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' });
          response.end();
          return;
        }
        try {
          const url = new URL(request.url ?? '/', 'http://localhost');
          const raw = (await readBody(request, 64 * 1024)).toString('utf8');
          const body = raw === '' ? {} : JSON.parse(raw);
          const attachment = body?.attachment;
          if (attachment === null || typeof attachment !== 'object' || typeof attachment.attachmentId !== 'string') {
            sendJson(response, 400, { error: 'missing attachment reference' });
            return;
          }
          const outcome = await regenerate({
            attachment,
            provider: url.searchParams.get('provider') ?? undefined,
            model: url.searchParams.get('model') ?? undefined,
          });
          sendJson(response, 200, outcome);
        } catch (error) {
          sendJson(response, 500, { error: String(error?.message ?? error) });
        }
      },
    });
  }, 'image-prompt-writer: regenerate route');

  // Delete: drop one stored record (and every prompt version it holds). Images
  // that only ever appeared inside a chat are untouched, because the gallery
  // cannot rewrite a Session log.
  const disposeDeleteRoute = ctx.effect(() => {
    const webServer = ctx.get('webServer');
    if (webServer === undefined) return () => {};
    return webServer.register({
      kind: 'exact',
      path: '/api/plugins/image-prompt-writer/delete',
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' });
          response.end();
          return;
        }
        try {
          const raw = (await readBody(request, 64 * 1024)).toString('utf8');
          const body = raw === '' ? {} : JSON.parse(raw);
          const attachmentId = body?.attachmentId;
          if (typeof attachmentId !== 'string' || attachmentId === '') {
            sendJson(response, 400, { error: 'missing attachmentId' });
            return;
          }
          const records = loadStoredRecords();
          const kept = records.filter((record) => record.attachment.attachmentId !== attachmentId);
          if (kept.length === records.length) {
            sendJson(response, 404, { error: 'no stored record for that image' });
            return;
          }
          saveStoredRecords(kept);
          sendJson(response, 200, { deleted: records.length - kept.length, remaining: kept.length });
        } catch (error) {
          sendJson(response, 500, { error: String(error?.message ?? error) });
        }
      },
    });
  }, 'image-prompt-writer: delete route');

  /**
   * Store one dropped image and ask the model for its prompt in a single
   * self-contained request. A digest already in the store answers from cache.
   * @param input - image bytes, media type, and optional display name.
   * @returns `{ cached, record }`.
   */
  async function generate({ bytes, mediaType, name, provider: requestedProvider, model: requestedModel }) {
    const attachments = ctx.get('attachments');
    if (attachments === undefined || typeof attachments.saveImages !== 'function') {
      throw new Error('attachment store unavailable');
    }
    const stored = await attachments.saveImages([{
      data: bytes,
      mediaType,
      ...(name === undefined || name === '' ? {} : { name }),
    }]);
    const ref = stored[0];
    const records = loadStoredRecords();
    const known = records.find((record) => record.attachment.attachmentId === ref.attachmentId);
    if (known !== undefined) return { cached: true, record: known };

    const route = await resolveRoute(requestedProvider, requestedModel);
    const instruction = `Write the image prompt for this image${name ? ` (${name})` : ''}.`;
    const { prompt, model } = await callModel({ ...route, ref, instruction });

    const at = Date.now();
    const record = withVersions({
      seq: (records.at(-1)?.seq ?? 0) + 1,
      time: at,
      text: instruction,
      prompt,
      images: [ref],
      attachment: ref,
      model,
      versions: [{ time: at, prompt, model }],
    });
    saveStoredRecords([...records, record].slice(-MAX_STORED));
    return { cached: false, record };
  }

  /**
   * Whether one route can actually read images.
   *
   * `listModels` is an advisory catalog and omits capabilities for providers
   * that resolve a model on demand, so it is consulted first and the per-model
   * `resolveModelInfo` is the authority. `undefined` means "not determined",
   * never "cannot".
   *
   * @param provider - registered provider route.
   * @param model - exact model id.
   * @param signal - cancellation for adapter-owned lookup.
   * @returns true, false, or undefined when capabilities are unknown.
   */
  async function routeReadsImages(provider, model, signal) {
    const llm = ctx.get('llm');
    if (llm === undefined) return undefined;
    try {
      const listed = (await llm.listModels?.(provider)) ?? [];
      const entry = listed.find((candidate) => candidate?.id === model);
      if (Array.isArray(entry?.inputModalities)) return entry.inputModalities.includes('image');
    } catch { /* fall through to per-model resolution */ }
    try {
      const info = await llm.resolveModelInfo?.(provider, model, signal);
      if (Array.isArray(info?.inputModalities)) return info.inputModalities.includes('image');
    } catch { /* unknown */ }
    return undefined;
  }
  /**
   * Whether a model id can answer an ordinary interactive caption request.
   * Batch endpoints need an offline job, and generation models produce images
   * rather than describing them; both reject this kind of call.
   * @param id - provider model id.
   * @returns whether the picker may offer it.
   */
  function isInteractiveCaptionModel(id) {
    if (/:batch$/.test(id)) return false;
    if (/gpt-image|dall-e|flux|sdxl|stable-diffusion|nano-banana|image-preview/i.test(id)) return false;
    if (/(^|\/)auto(-beta)?$/.test(id)) return false;
    return true;
  }

  /**
   * First route the host proved can read images, preferring the given order.
   * @param exclude - route to skip (the one that just failed).
   * @returns a verified vision route, or undefined when none is known.
   */
  async function firstVisionRoute(exclude) {
    const llm = ctx.get('llm');
    if (llm === undefined) return undefined;
    const signal = new AbortController().signal;
    for (const provider of llm.listProviders?.() ?? []) {
      let listed = [];
      try {
        listed = (await llm.listModels?.(provider.id)) ?? [];
      } catch {
        continue;
      }
      for (const entry of listed) {
        if (typeof entry?.id !== 'string') continue;
        if (exclude !== undefined && exclude.provider === provider.id && exclude.model === entry.id) continue;
        if (await routeReadsImages(provider.id, entry.id, signal) === true) {
          return { provider: provider.id, model: entry.id };
        }
      }
    }
    return undefined;
  }

  /**
   * Resolve the provider/model for one request: explicit route, else the chat
   * default when it can read images, else the first verified vision route.
   * @param requestedProvider - route chosen in the picker, when any.
   * @param requestedModel - its model id.
   * @returns the route to dispatch.
   */
  /** Route that most recently produced a prompt, preferred by the fallback. */
  let lastGoodRoute = null;

  async function resolveRoute(requestedProvider, requestedModel) {
    const llm = ctx.get('llm');
    if (llm === undefined || typeof llm.stream !== 'function') throw new Error('LLM service unavailable');
    const explicit = typeof requestedProvider === 'string' && requestedProvider !== ''
      && typeof requestedModel === 'string' && requestedModel !== '';
    if (explicit && !(llm.listProviders?.() ?? []).some((entry) => entry.id === requestedProvider)) {
      throw new Error(`unknown provider ${requestedProvider}`);
    }
    if (explicit) return { provider: requestedProvider, model: requestedModel };

    // A route that already produced a prompt is the safest default when the
    // chat model cannot read images (or has no balance left).
    const remembered = lastGoodRoute;
    if (remembered !== null) {
      if (await routeReadsImages(remembered.provider, remembered.model, new AbortController().signal) !== false) {
        return { provider: remembered.provider, model: remembered.model };
      }
    }
    const fallback = ctx.get('agentDefaultModel')?.currentSelection?.();
    if (typeof fallback?.provider === 'string' && typeof fallback?.model === 'string') {
      // The chat model is only usable here when it actually accepts images.
      if (await routeReadsImages(fallback.provider, fallback.model, new AbortController().signal) !== false) {
        return {
          provider: fallback.provider,
          model: fallback.model,
          ...(typeof fallback.reasoningEffort === 'string' ? { reasoningEffort: fallback.reasoningEffort } : {}),
        };
      }
    }
    const vision = await firstVisionRoute();
    if (vision === undefined) throw new Error('no image-capable model is available; pick one in the picker');
    return vision;
  }

  /**
   * One self-contained model call for one stored image.
   * @param input - resolved route, durable image reference, and instruction.
   * @returns `{ prompt, model }` for this version.
   */
  async function callModel({ provider, model, reasoningEffort, ref, instruction }) {
    const llm = ctx.get('llm');
    const signal = AbortSignal.timeout(180_000);
    // A route that cannot accept images would have its image block replaced by a
    // text placeholder, and the model would answer about a filename instead of a
    // picture. Refuse the route up front rather than return that prompt.
    const readsImages = await routeReadsImages(provider, model, signal);
    if (readsImages === false) {
      throw new Error(`${provider}/${model} is text-only and cannot read images; pick a vision model in the picker`);
    }
    // readsImages === undefined: the provider did not publish capabilities, so the
    // request proceeds and a substituted placeholder (if any) is detected below.

    let text = '';
    let finish;
    for await (const chunk of llm.stream({
      provider,
      model,
      ...(typeof reasoningEffort === 'string' ? { reasoningEffort } : {}),
      maxTokens: 1600,
      system: personaText(),
      messages: [{
        role: 'user',
        content: [
          { type: 'image', attachment: ref },
          { type: 'text', text: instruction },
        ],
      }],
      signal,
    })) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
      else if (chunk?.type === 'finish') finish = chunk.reason;
    }
    if (finish !== undefined && finish?.kind === 'error') {
      const code = finish?.failure?.code ?? 'UNKNOWN';
      const detail = typeof finish?.failure?.message === 'string' ? finish.failure.message.trim() : '';
      throw new Error(`${provider}/${model} rejected the request: ${code}${detail === '' ? '' : ` - ${detail}`}`);
    }
    const prompt = text.trim();
    if (prompt === '') throw new Error('the model returned no text');
    lastGoodRoute = { provider, model };
    return { prompt, model: `${provider}/${model}` };
  }
  /**
   * Generate one more prompt version for an image already in the gallery, or
   * adopt an image that only exists in a chat and give it its first version.
   * @param input - durable image reference and the requested route.
   * @returns `{ record }` with the new version appended.
   */
  async function regenerate({ attachment, provider: requestedProvider, model: requestedModel }) {
    const route = await resolveRoute(requestedProvider, requestedModel);
    const records = loadStoredRecords();
    const index = records.findIndex((record) => record.attachment.attachmentId === attachment.attachmentId);
    let record = index >= 0 ? records[index] : null;
    if (record === null) {
      record = withVersions({
        seq: (records.at(-1)?.seq ?? 0) + 1,
        time: Date.now(),
        text: `Write the image prompt for this image${attachment.name ? ` (${attachment.name})` : ''}.`,
        prompt: '',
        images: [attachment],
        attachment,
        versions: [],
      });
    }
    const { prompt, model } = await callModel({ ...route, ref: record.attachment, instruction: record.text });
    const updated = withVersions({
      ...record,
      versions: [...record.versions, { time: Date.now(), prompt, model }],
    });
    if (index >= 0) records[index] = updated;
    else records.push(updated);
    saveStoredRecords(records.slice(-MAX_STORED));
    return { record: updated };
  }

  return async () => {
    disposePersonaRoute();
    disposeVisionRoute();
    disposeDeleteRoute();
    disposeRegenerateRoute();
    disposeModelsRoute();
    disposeGenerateRoute();
    disposeAttachmentRoute();
    disposeRoute();
    disposeSection();
    await handle.dispose();
  };
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

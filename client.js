/**
 * Client half of the image-prompt-writer bundle.
 *
 * Two galleries over one projection:
 *  - `conversation.view` — this Session's uploads, as a tab beside Chat.
 *  - `main` panel — every Session's uploads, reached from the sidebar entry.
 *
 * Both are image-first: a thumbnail grid with a toolbar (search + sort), two
 * copy actions per image ("Caption" only, or the full prompt), and a full-size
 * preview on click. No session grouping: the page is one chronological stream
 * of images, and the owning session is only a tooltip plus a small badge.
 *
 * The generated reply carries two sections, so both copy actions are derived
 * from it: the Caption body alone, and the untouched full text.
 *
 * Thumbnails resolve from the shared authorized image cache when the Session
 * is bound in this client, and from this bundle's attachment route otherwise
 * (the global panel lists Sessions that are not open, and those have no
 * binding to authorize a read).
 */
window.__ModuleLoader__.load({
  id: '@local/image-prompt-writer',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useMemo, useSyncExternalStore, useCallback } = React;

    const NS = 'imagePromptWriter';
    const EN = {
      viewTitle: 'Image prompts',
      panelTitle: 'Image prompts',
      empty: 'Drop an image here to generate its prompt. Every image is one self-contained request.',
      images: 'Images',
      image: 'Image',
      imageUnavailable: 'Image unavailable',
      captionLabel: 'Caption',
      fullLabel: 'Full prompt',
      copyCaption: 'Copy caption',
      copyFull: 'Copy full prompt',
      copied: 'Copied',
      searchPlaceholder: 'Search prompts, sessions, files...',
      sortNewest: 'Newest first',
      sortOldest: 'Oldest first',
      sortLabel: 'Sort images',
      clear: 'Clear search',
      close: 'Close preview',
      noMatch: 'No image matches',
      preview: 'Preview',
      promptTitle: 'Generated prompt',
      regenerate: 'Regenerate',
      deleteImage: 'Delete image',
      deleteHint: 'Chat images can only be removed from their conversation.',
      deleteConfirm: 'Delete this image and its prompt versions?',
      personaTitle: 'System prompt',
      personaEdit: 'Edit',
      personaSave: 'Save',
      personaRevert: 'Reset to default',
      personaSaved: 'Saved. The next generation uses it.',
      personaHint: 'Every generation uses this as its system prompt.',
      personaLoading: 'Loading the current prompt...',
      regenerating: 'Regenerating...',
      latestVersion: 'latest',
      previousVersion: 'Older version',
      nextVersion: 'Newer version',
      providerLabel: 'Provider',
      modelLabel: 'Model',
      routeLabel: 'Model used for new prompts',
      dropTitle: 'Drop images to generate prompts',
      dropSubtitle: 'One self-contained request per image - no chat, no history.',
      dropNotImage: 'Only image files can be dropped here.',
      dropWorking: 'Generating prompt',
      dropSent: 'Prompt ready.',
      dropCached: 'Already described. Opening the existing prompt.',
      dropFailed: 'Failed',
      dropBusy: 'One drop at a time...',
      refresh: 'Refresh',
    };

    const PROJECTION_KEY = 'imagePromptGallery';
    const EMPTY = Object.freeze([]);
    const noopSubscribe = () => () => {};

    function apply(ctx) {
      const locale = ctx.get('locale');
      let t = (key) => EN[key] ?? key;
      try {
        locale?.register?.(NS, 'en', EN);
        const bound = locale?.bind?.(NS);
        if (typeof bound === 'function') t = (key) => { const v = bound(key); return typeof v === 'string' && v !== '' ? v : (EN[key] ?? key); };
      } catch { /* keep English fallback */ }

      /** Stable identity for one durable attachment reference. */
      const attachmentKey = (attachment) => {
        if (attachment && typeof attachment.attachmentId === 'string') return attachment.attachmentId;
        try { return JSON.stringify(attachment); } catch { return String(Math.random()); }
      };

      /** The bare projection face for one Session, or null when unbound. */
      function faceFor(sessionId) {
        if (typeof sessionId !== 'string' || sessionId === '') return null;
        try {
          return ctx.get('sessions')?.binding?.(sessionId)?.session?.projections?.faceOf?.(PROJECTION_KEY) ?? null;
        } catch { return null; }
      }

      /** Resolve one durable image reference to a browser URL through the shared Session cache. */
      function imageUrlFor(sessionId, attachment) {
        if (typeof sessionId !== 'string' || sessionId === '') return Promise.resolve(undefined);
        const uiConversation = ctx.get('uiConversation');
        if (typeof uiConversation?.imageUrl !== 'function') return Promise.resolve(undefined);
        return Promise.resolve(uiConversation.imageUrl(sessionId, attachment));
      }

      /** Whether this client currently holds a live binding for the Session. */
      function isBound(sessionId) {
        if (typeof sessionId !== 'string' || sessionId === '') return false;
        try { return ctx.get('sessions')?.binding?.(sessionId) !== undefined; } catch { return false; }
      }

      /**
       * Browser URL served by this bundle's attachment route. Used when the
       * Session has no live binding and as the fallback when the authorized
       * read is refused.
       * @param attachment - durable image reference.
       * @returns same-origin URL answering the verified bytes.
       */
      function routeSrc(attachment) {
        return `/api/plugins/image-prompt-gallery/attachment?ref=${encodeURIComponent(JSON.stringify(attachment))}`;
      }

      /** Trim a rejection into one short diagnostic line. */
      function shortReason(error) {
        const message = String(error?.message ?? error ?? '');
        return message === '' ? null : message.slice(0, 160);
      }

      // Headings tolerate surrounding emphasis and spacing, because models emit
      // "Caption:", "**Caption:**", "**Art Style:**" and "Art Style:" variants.
      const HEAD = '[\\s*_]*';
      const BARE_HEADING = new RegExp(`^${HEAD}(caption|art[\\s-]*style)${HEAD}:?${HEAD}$`, 'i');
      const INLINE_HEADING = new RegExp(`^${HEAD}(caption|art[\\s-]*style)${HEAD}:${HEAD}(.+)$`, 'i');

      const sectionKey = (word) => (/^art/i.test(word) ? 'artStyle' : 'caption');

      /**
       * Split one generated reply into its Caption body and Art Style body.
       * Headings may be bare or inline (`Caption:` / `**Caption:** text`); a
       * reply without a Caption heading yields `caption: null`, so the UI can
       * offer only the full text instead of guessing.
       * @param prompt - the assistant's generated text.
       * @returns `{ caption, artStyle, full }`.
       */
      function splitPrompt(prompt) {
        const full = String(prompt ?? '').trim();
        const buffer = { caption: [], artStyle: [] };
        let current = null;
        for (const line of String(prompt ?? '').split(/\r?\n/)) {
          const bare = BARE_HEADING.exec(line);
          if (bare !== null) { current = sectionKey(bare[1]); continue; }
          const inline = INLINE_HEADING.exec(line);
          if (inline !== null) {
            current = sectionKey(inline[1]);
            const rest = inline[2].trim();
            if (rest !== '') buffer[current].push(rest);
            continue;
          }
          if (current !== null) buffer[current].push(line);
        }
        const caption = buffer.caption.join('\n').trim();
        const artStyle = buffer.artStyle.join('\n').trim();
        return {
          caption: caption === '' ? null : caption,
          artStyle: artStyle === '' ? null : artStyle,
          full,
        };
      }

      const SELECTION_KEY = 'dsh.image-prompt-writer.model';

      /** The provider/model this gallery last used, if one was chosen. */
      function readSelection() {
        try {
          const parsed = JSON.parse(globalThis.localStorage?.getItem(SELECTION_KEY) ?? 'null');
          return typeof parsed?.provider === 'string' && parsed.provider !== ''
            && typeof parsed?.model === 'string' && parsed.model !== ''
            ? { provider: parsed.provider, model: parsed.model }
            : null;
        } catch { return null; }
      }

      /** Remember the provider/model for later drops. */
      function writeSelection(selection) {
        try {
          if (selection === null) globalThis.localStorage?.removeItem(SELECTION_KEY);
          else globalThis.localStorage?.setItem(SELECTION_KEY, JSON.stringify(selection));
        } catch { /* storage may be unavailable */ }
      }

      /** Whether a dropped item is an image this gallery can generate from. */
      const isImageFile = (file) => typeof file?.type === 'string' && file.type.startsWith('image/');

      /** Job-state to locale key, for the drop status strip. */
      const JOB_LABEL = {
        working: 'dropWorking',
        sent: 'dropSent',
        cached: 'dropCached',
        error: 'dropFailed',
      };

      /**
       * Ask the host for one self-contained prompt. The host stores the image,
       * makes a single model call (persona + image only), and returns the record;
       * no Session, transcript, or history is created.
       * @param file - dropped image file.
       * @returns `{ cached, record }`.
       */
      /** Vision routes the picker offered, cached for the session. */
      let visionRoutes = null;

      /** Whether a provider/model pair is one the host confirmed accepts images. */
      async function isVisionRoute(selection) {
        if (selection === null) return false;
        if (visionRoutes === null) {
          try {
            const response = await fetch('/api/plugins/image-prompt-writer/vision-models', { credentials: 'same-origin', cache: 'no-store' });
            const body = await response.json();
            visionRoutes = Array.isArray(body?.models) ? body.models : EMPTY;
          } catch {
            visionRoutes = EMPTY;
          }
        }
        return visionRoutes.some((entry) => entry.provider === selection.provider && entry.model === selection.model);
      }

      async function generateRemote(file) {
        const query = new URLSearchParams({ mediaType: file.type });
        if (typeof file.name === 'string' && file.name !== '') query.set('name', file.name);
        const selection = (await isVisionRoute(readSelection())) ? readSelection() : null;
        if (selection !== null) {
          query.set('provider', selection.provider);
          query.set('model', selection.model);
        }
        const response = await fetch(`/api/plugins/image-prompt-writer/generate?${query.toString()}`, {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'content-type': 'application/octet-stream' },
          body: file,
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`);
        return body;
      }

      /**
       * Remove one image and its prompt versions from the host's record store.
       * @param attachmentId - durable image reference id.
       * @returns the host's deletion summary.
       */
      async function deleteRemote(attachmentId) {
        const response = await fetch('/api/plugins/image-prompt-writer/delete', {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ attachmentId }),
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`);
        return body;
      }

      /**
       * Ask the host for one more prompt version of an image already stored.
       * @param attachment - durable image reference.
       * @returns `{ record }` with the appended version.
       */
      async function regenerateRemote(attachment) {
        const query = new URLSearchParams();
        const saved = readSelection();
        // A route that is no longer offered (or never read images) would be
        // answered with a filename placeholder, so let the host choose one it
        // has verified instead of shipping a text-only default.
        const selection = (await isVisionRoute(saved)) ? saved : null;
        if (selection !== null) {
          query.set('provider', selection.provider);
          query.set('model', selection.model);
        }
        const suffix = query.toString() === '' ? '' : `?${query.toString()}`;
        const response = await fetch(`/api/plugins/image-prompt-writer/regenerate${suffix}`, {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ attachment }),
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`);
        return body;
      }
      const CSS = `
        .ipw-root { display: flex; flex-direction: column; gap: 14px; height: 100%; overflow-y: auto;
          padding: 18px 22px 32px; color: var(--dsw-alias-label-primary); }
        .ipw-title { font-size: 15px; font-weight: 600; margin: 0; }
        .ipw-meta { color: var(--dsw-alias-label-secondary); font-size: 11px; }
        .ipw-empty { color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 1.5;
          margin: 32px auto; max-width: 420px; text-align: center; }
        .ipw-empty-block { display: flex; flex-direction: column; align-items: center; gap: 10px; margin: 48px auto; max-width: 460px; }
        .ipw-empty-block .ipw-empty { margin: 0; }

        .ipw-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .ipw-search { position: relative; display: flex; align-items: center; flex: 1 1 200px; min-width: 160px; max-width: 380px; }
        .ipw-search-icon { position: absolute; left: 9px; display: block; color: var(--dsw-alias-label-secondary); pointer-events: none; }
        .ipw-search-input { width: 100%; height: 30px; padding: 0 26px 0 28px; font-size: 12px; font-family: inherit;
          color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2);
          border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; outline: none;
          transition: border-color 140ms ease, background 140ms ease; }
        .ipw-search-input::placeholder { color: var(--dsw-alias-label-secondary); }
        .ipw-search-input:focus { border-color: var(--dsw-alias-brand-primary); }
        .ipw-search-clear { position: absolute; right: 4px; display: grid; place-items: center; width: 20px; height: 20px;
          padding: 0; border: 0; border-radius: 6px; background: none; color: var(--dsw-alias-label-secondary);
          font-size: 14px; line-height: 1; cursor: pointer; }
        .ipw-search-clear:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); }
        .ipw-sort { display: inline-flex; align-items: center; gap: 6px; }
        .ipw-sort-label { font-size: 11px; color: var(--dsw-alias-label-secondary); }
        .ipw-sort select { height: 30px; padding: 0 6px; font-size: 12px; font-family: inherit; border-radius: 8px;
          color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2);
          border: 1px solid var(--dsw-alias-border-l1); cursor: pointer; outline: none; }
        .ipw-sort select:focus { border-color: var(--dsw-alias-brand-primary); }
        .ipw-count { margin-left: auto; font-size: 11px; color: var(--dsw-alias-label-secondary);
          font-variant-numeric: tabular-nums; white-space: nowrap; }

        .ipw-grid { display: grid; gap: 12px;
          grid-template-columns: repeat(auto-fill, minmax(168px, 1fr)); align-content: start; }
        .ipw-tile { position: relative; margin: 0; aspect-ratio: 3 / 4; border-radius: 12px; overflow: hidden;
          border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); }
        .ipw-open { position: absolute; inset: 0; display: block; width: 100%; height: 100%; padding: 0;
          border: 0; background: none; cursor: zoom-in; }
        .ipw-open img { width: 100%; height: 100%; object-fit: cover; display: block; transition: transform 180ms ease; }
        .ipw-tile:hover .ipw-open img { transform: scale(1.035); }
        .ipw-open:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
        .ipw-tile-fallback { display: flex; flex-direction: column; gap: 4px; align-items: center;
          justify-content: center; height: 100%; padding: 12px; text-align: center;
          font-size: 11px; line-height: 1.4; color: var(--dsw-alias-label-secondary); }
        .ipw-reason { font-size: 10px; opacity: 0.7; word-break: break-word; }
        .ipw-badge { position: absolute; left: 8px; top: 8px; max-width: calc(100% - 16px); padding: 3px 7px;
          border-radius: 999px; background: rgba(14, 14, 16, 0.62); color: #fff; font-size: 10px; line-height: 1.2;
          overflow: hidden; text-overflow: ellipsis; white-space: nowrap; pointer-events: none;
          backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px); }

        .ipw-actions { position: absolute; left: 0; right: 0; bottom: 0; z-index: 2; display: flex; gap: 5px;
          padding: 14px 6px 6px; background: linear-gradient(to top, rgba(8, 8, 10, 0.72), rgba(8, 8, 10, 0)); }
        .ipw-action { flex: 1 1 0; min-width: 0; display: inline-flex; align-items: center; justify-content: center; gap: 4px;
          padding: 5px 6px; border-radius: 999px; border: 1px solid rgba(255, 255, 255, 0.16);
          background: rgba(14, 14, 16, 0.62); color: #fff; font-family: inherit; font-size: 10.5px; font-weight: 500;
          line-height: 1; cursor: pointer; backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px);
          transition: background 140ms ease, transform 140ms ease; }
        .ipw-action:hover { background: rgba(14, 14, 16, 0.86); transform: translateY(-1px); }
        .ipw-action:active { transform: translateY(0); }
        .ipw-action[data-copied="true"] { background: rgba(22, 120, 72, 0.92); border-color: rgba(255, 255, 255, 0.3); }
        .ipw-action span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .ipw-action.is-static { flex: 0 0 auto; padding: 7px 12px; font-size: 11px; position: static; }
        .ipw-action svg { display: block; flex: none; }

        .ipw-lightbox { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center;
          gap: 20px; padding: 32px 26px; background: rgba(8, 8, 10, 0.88); backdrop-filter: blur(2px); }
        .ipw-lightbox-figure { flex: 1 1 auto; min-width: 0; min-height: 0; display: flex;
          align-items: center; justify-content: center; }
        .ipw-lightbox-img { max-width: 100%; max-height: 84vh; object-fit: contain;
          border-radius: 10px; background: rgba(0, 0, 0, 0.35); box-shadow: 0 24px 64px rgba(0, 0, 0, 0.5); cursor: default; }
        .ipw-lightbox-panel { flex: 0 0 360px; min-width: 0; display: flex; flex-direction: column; gap: 10px;
          max-height: 84vh; padding: 14px 14px 4px; border-radius: 12px; cursor: default;
          background: rgba(22, 22, 26, 0.72); border: 1px solid rgba(255, 255, 255, 0.12); }
        .ipw-lightbox-head { display: flex; align-items: baseline; gap: 10px; }
        .ipw-lightbox-title { font-size: 11px; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase;
          color: rgba(255, 255, 255, 0.66); }
        .ipw-lightbox-head .ipw-meta { color: rgba(255, 255, 255, 0.45); font-size: 10px; margin-left: auto; }
        .ipw-lightbox-actions { display: flex; flex-wrap: wrap; gap: 8px; }
        .ipw-lightbox-prompt { flex: 1 1 auto; min-height: 0; overflow-y: auto; white-space: pre-wrap; word-break: break-word;
          font-size: 12.5px; line-height: 1.55; color: rgba(255, 255, 255, 0.88); padding: 0 2px 12px;
          user-select: text; scrollbar-width: thin; }
        .ipw-delete { position: absolute; top: 8px; left: 8px; z-index: 2; width: 26px; height: 26px;
          display: grid; place-items: center; padding: 0; border-radius: 999px;
          border: 1px solid rgba(255, 255, 255, 0.18); background: rgba(14, 14, 16, 0.62); color: #fff;
          font-size: 12px; line-height: 1; cursor: pointer;
          backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px); }
        .ipw-delete:hover { background: rgba(190, 45, 45, 0.9); }
        .ipw-regen { position: absolute; top: 8px; right: 8px; z-index: 2; width: 26px; height: 26px;
          display: grid; place-items: center; padding: 0; border-radius: 999px;
          border: 1px solid rgba(255, 255, 255, 0.18); background: rgba(14, 14, 16, 0.62); color: #fff;
          font-size: 14px; line-height: 1; cursor: pointer;
          backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px); }
        .ipw-regen:hover { background: rgba(14, 14, 16, 0.88); }
        .ipw-regen[data-busy="true"] { opacity: 0.75; cursor: progress; }
        .ipw-versions { display: inline-flex; align-items: center; gap: 6px; }
        .ipw-version-btn { width: 22px; height: 22px; display: grid; place-items: center; padding: 0; border-radius: 6px;
          border: 1px solid rgba(255, 255, 255, 0.16); background: rgba(255, 255, 255, 0.06);
          color: #fff; font-size: 13px; line-height: 1; cursor: pointer; }
        .ipw-version-btn:disabled { opacity: 0.35; cursor: default; }
        .ipw-version-label { font-size: 11px; color: rgba(255, 255, 255, 0.66); font-variant-numeric: tabular-nums; }
        .ipw-lightbox-close { position: absolute; top: 14px; right: 18px; width: 32px; height: 32px; display: grid; place-items: center;
          padding: 0; border: 0; border-radius: 999px; background: rgba(14, 14, 16, 0.62); color: #fff;
          font-size: 18px; line-height: 1; cursor: pointer; z-index: 1; }
        .ipw-lightbox-close:hover { background: rgba(14, 14, 16, 0.86); }
        .ipw-lightbox-note { color: rgba(255, 255, 255, 0.72); font-size: 11px; max-width: 240px; text-align: center; }
        @media (max-width: 820px) {
          .ipw-lightbox { flex-direction: column; gap: 14px; padding: 44px 16px 20px; }
          .ipw-lightbox-img { max-height: 46vh; }
          .ipw-lightbox-panel { flex: 1 1 auto; width: 100%; max-width: 620px; max-height: 40vh; }
        }

        .ipw-surface { position: relative; display: flex; flex-direction: column; gap: 14px; min-height: 180px; }
        .ipw-drop { position: absolute; inset: -10px; z-index: 5; display: flex; flex-direction: column;
          align-items: center; justify-content: center; gap: 6px; padding: 20px; text-align: center;
          border: 2px dashed var(--dsw-alias-brand-primary); border-radius: 16px;
          background: var(--dsw-alias-bg-base); pointer-events: none; }
        .ipw-drop-title { font-size: 14px; font-weight: 600; }
        .ipw-drop-sub { font-size: 11px; color: var(--dsw-alias-label-secondary); max-width: 320px; }
        .ipw-jobs { display: flex; flex-direction: column; gap: 4px; }
        .ipw-job { display: flex; align-items: baseline; gap: 6px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
        .ipw-job[data-state="error"] { color: var(--dsw-alias-state-error-primary); }
        .ipw-job[data-state="sent"], .ipw-job[data-state="cached"] { color: var(--dsw-alias-label-primary); }
        .ipw-job-name { max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .ipw-refresh { height: 30px; padding: 0 10px; border-radius: 8px; font-size: 12px; font-family: inherit;
          border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2);
          color: var(--dsw-alias-label-primary); cursor: pointer; }
        .ipw-refresh:hover { border-color: var(--dsw-alias-brand-primary); }
        .ipw-persona { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }
        .ipw-persona summary { padding: 8px 12px; font-size: 12px; font-weight: 600; cursor: pointer;
          color: var(--dsw-alias-label-primary); list-style: none; display: flex; align-items: center; gap: 8px; }
        .ipw-persona summary::-webkit-details-marker { display: none; }
        .ipw-persona summary::before { content: '\\25B8'; font-size: 10px; color: var(--dsw-alias-label-secondary); }
        .ipw-persona[open] summary::before { content: '\\25BE'; }
        .ipw-persona-flag { font-size: 10px; font-weight: 500; padding: 2px 7px; border-radius: 999px;
          border: 1px solid var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }
        .ipw-persona-body { padding: 0 12px 12px; display: flex; flex-direction: column; gap: 8px; }
        .ipw-persona-text { width: 100%; min-height: 220px; resize: vertical; padding: 8px; font-size: 12px;
          line-height: 1.5; font-family: monospace; color: var(--dsw-alias-label-primary);
          background: var(--dsw-alias-bg-base); border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px;
          outline: none; }
        .ipw-persona-text:focus { border-color: var(--dsw-alias-brand-primary); }
        .ipw-persona-actions { display: flex; gap: 8px; }

        .ipw-panel { display: flex; flex-direction: column; gap: 14px; height: 100%; overflow-y: auto;
          padding: 22px 26px 36px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); }
        .ipw-panel .ipw-title { font-size: 16px; }
        .ipw-panel-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
        .ipw-routes { margin-left: auto; display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .ipw-route { height: 30px; max-width: 220px; padding: 0 6px; font-size: 12px; font-family: inherit; border-radius: 8px;
          color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2);
          border: 1px solid var(--dsw-alias-border-l1); cursor: pointer; outline: none; }
        .ipw-route:focus { border-color: var(--dsw-alias-brand-primary); }
        .ipw-error { color: var(--dsw-alias-state-error-primary); font-size: 12px; }
      `;

      /** Copy one text value and report transient success. */
      function useCopy() {
        const [copied, setCopied] = useState(false);
        const copy = useCallback((text) => {
          const fallback = () => {
            try {
              const area = document.createElement('textarea');
              area.value = text;
              document.body.append(area);
              area.select();
              document.execCommand('copy');
              area.remove();
            } catch { /* ignore */ }
          };
          try { navigator.clipboard?.writeText(text).catch(fallback); } catch { fallback(); }
          setCopied(true);
          setTimeout(() => setCopied(false), 1600);
        }, []);
        return { copied, copy };
      }

      /**
       * Resolve one durable image reference to a displayable URL.
       * @param sessionId - Session that owns the image, if any.
       * @param attachment - durable image reference.
       * @returns `{ status, src, reason, fail }`.
       */
      function useImageSrc(sessionId, attachment) {
        const key = attachmentKey(attachment);
        const [state, setState] = useState({ status: 'pending', src: null, reason: null });
        useEffect(() => {
          let active = true;
          const fallback = (reason) => {
            if (!active) return;
            setState({ status: 'ready', src: routeSrc(attachment), reason: reason ?? null });
          };
          if (!isBound(sessionId)) {
            fallback(null);
            return () => { active = false; };
          }
          imageUrlFor(sessionId, attachment)
            .then((url) => {
              if (!active) return;
              if (typeof url === 'string' && url !== '') setState({ status: 'ready', src: url, reason: null });
              else fallback(null);
            })
            .catch((error) => fallback(shortReason(error)));
          return () => { active = false; };
        }, [sessionId, key]);
        const fail = useCallback((error) => {
          setState({ status: 'failed', src: null, reason: shortReason(error) ?? state.reason });
        }, [state.reason]);
        return { ...state, fail };
      }

      /** Clipboard glyph, inlined so the tiles need no icon dependency. */
      function CopyIcon() {
        return h('svg', { viewBox: '0 0 16 16', width: 11, height: 11, 'aria-hidden': true },
          h('path', {
            d: 'M5.5 1.5h6A1.5 1.5 0 0 1 13 3v6.5M5.5 4.5h-3A1.5 1.5 0 0 0 1 6v7.5A1.5 1.5 0 0 0 2.5 15H10a1.5 1.5 0 0 0 1.5-1.5V6a1.5 1.5 0 0 0-1.5-1.5z',
            fill: 'none', stroke: 'currentColor', 'stroke-width': 1.2, 'stroke-linejoin': 'round',
          }));
      }

      /** Check glyph shown while the "copied" state is live. */
      function CheckIcon() {
        return h('svg', { viewBox: '0 0 16 16', width: 11, height: 11, 'aria-hidden': true },
          h('path', { d: 'M2.5 8.5 6 12l7.5-8', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
      }

      /** Magnifier glyph for the search field. */
      function SearchIcon() {
        return h('svg', { className: 'ipw-search-icon', viewBox: '0 0 16 16', width: 12, height: 12, 'aria-hidden': true }, [
          h('circle', { cx: 6.8, cy: 6.8, r: 4.3, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4, key: 'lens' }),
          h('path', { d: 'M10.2 10.2 14 14', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linecap': 'round', key: 'stem' }),
        ]);
      }

      /**
       * One copy action: writes `text`, shows a check and "Copied" while fresh.
       * @param props - text, label, aria labels, and styling.
       */
      function CopyButton({ text, label, ariaLabel, title, className, withIcon }) {
        const { copied, copy } = useCopy();
        return h('button', {
          className: className ?? 'ipw-action',
          type: 'button',
          'data-copied': copied ? 'true' : 'false',
          'aria-label': ariaLabel ?? label,
          title: title ?? label,
          onClick: (event) => {
            event?.stopPropagation?.();
            copy(text);
          },
        }, [
          withIcon ? (copied ? h(CheckIcon, { key: 'icon' }) : h(CopyIcon, { key: 'icon' })) : null,
          h('span', { key: 'label' }, copied ? t('copied') : label),
        ]);
      }

      /** The two copy actions for one image: Caption body only, or the full reply. */
      function ImageActions({ parts, className, withIcon }) {
        return h('div', { className: className ?? 'ipw-actions', onClick: (event) => event?.stopPropagation?.() }, [
          parts.caption === null ? null : h(CopyButton, {
            key: 'caption',
            text: parts.caption,
            label: className === undefined ? t('captionLabel') : t('copyCaption'),
            ariaLabel: t('copyCaption'),
            title: t('copyCaption'),
            className: className === undefined ? 'ipw-action' : 'ipw-action is-static',
            withIcon: className === undefined ? undefined : withIcon,
          }),
          h(CopyButton, {
            key: 'full',
            text: parts.full,
            label: className === undefined ? t('fullLabel') : t('copyFull'),
            ariaLabel: t('copyFull'),
            title: t('copyFull'),
            className: className === undefined ? 'ipw-action' : 'ipw-action is-static',
            withIcon: className === undefined ? undefined : withIcon,
          }),
        ]);
      }

      /**
       * One thumbnail, its copy actions, its regenerate control, and the preview opener.
       * @param props - tile, open/regenerate handlers, and whether a regeneration is running.
       */
      function GalleryTile({ tile, onOpen, onRegenerate, regenerating, onDelete }) {
        const { status, src, reason, fail } = useImageSrc(tile.sessionId, tile.attachment);
        const parts = useMemo(() => splitPrompt(tile.prompt), [tile.prompt]);
        const label = tile.attachment?.name ?? t('image');
        return h('figure', { className: 'ipw-tile', title: tile.sessionTitle ?? label }, [
          status === 'ready' && src !== null
            ? h('button', {
                className: 'ipw-open', type: 'button', key: 'open',
                'aria-label': `${t('preview')}: ${label}`,
                onClick: () => onOpen(tile),
              }, h('img', {
                src,
                alt: label,
                loading: 'lazy',
                onError: () => fail(new Error('image load failed')),
                onLoad: (event) => {
                  if (event?.target?.naturalWidth === 0) fail(new Error('image decode failed'));
                },
              }))
            : h('div', { className: 'ipw-tile-fallback', key: 'fallback' }, status === 'failed'
              ? [
                  h('span', { key: 'label' }, t('imageUnavailable')),
                  reason ? h('span', { className: 'ipw-reason', key: 'reason' }, reason) : null,
                ]
              : '...'),
          tile.sessionLabel && tile.sessionLabel !== ''
            ? h('span', { className: 'ipw-badge', key: 'badge' }, tile.sessionLabel)
            : null,
          tile.storeId === undefined ? null : h('button', {
            className: 'ipw-delete',
            type: 'button',
            key: 'delete',
            'aria-label': t('deleteImage'),
            title: t('deleteImage'),
            onClick: (event) => {
              event?.stopPropagation?.();
              onDelete?.(tile);
            },
          }, '✕'),
          h('button', {
            className: 'ipw-regen',
            type: 'button',
            key: 'regen',
            'data-busy': regenerating ? 'true' : 'false',
            'aria-label': t('regenerate'),
            title: t('regenerate'),
            disabled: regenerating === true,
            onClick: (event) => {
              event?.stopPropagation?.();
              onRegenerate?.(tile);
            },
          }, regenerating === true ? '\u2026' : '\u21bb'),
          h(ImageActions, { key: 'actions', parts }),
        ]);
      }
      /** Full-size preview of one image beside its prompt, with version history. */
      function GalleryPreview({ tile, onClose, onRegenerate, regenerating }) {
        const { status, src, reason } = useImageSrc(tile.sessionId, tile.attachment);
        const versions = tile.versions !== undefined && tile.versions.length > 0
          ? tile.versions
          : [{ prompt: tile.prompt, time: tile.time, model: tile.model }];
        const [index, setIndex] = useState(versions.length - 1);
        // A regeneration appends a version: follow it to the newest one.
        useEffect(() => { setIndex(versions.length - 1); }, [versions.length]);
        const position = Math.min(Math.max(index, 0), versions.length - 1);
        const shown = versions[position] ?? { prompt: tile.prompt, time: tile.time, model: tile.model };
        const parts = useMemo(() => splitPrompt(shown?.prompt ?? ''), [shown?.prompt]);
        useEffect(() => {
          const onKey = (event) => { if (event?.key === 'Escape') onClose(); };
          try {
            document.addEventListener('keydown', onKey);
            return () => document.removeEventListener('keydown', onKey);
          } catch { return undefined; }
        }, [onClose]);

        const nav = versions.length > 1
          ? h('div', { className: 'ipw-versions', key: 'nav' }, [
              h('button', {
                className: 'ipw-version-btn', type: 'button', key: 'prev',
                'aria-label': t('previousVersion'), title: t('previousVersion'),
                disabled: position === 0,
                onClick: () => setIndex(position - 1),
              }, '\u2039'),
              h('span', { className: 'ipw-version-label', key: 'label' },
                `${position + 1} / ${versions.length}${position === versions.length - 1 ? ` \u00b7 ${t('latestVersion')}` : ''}`),
              h('button', {
                className: 'ipw-version-btn', type: 'button', key: 'next',
                'aria-label': t('nextVersion'), title: t('nextVersion'),
                disabled: position >= versions.length - 1,
                onClick: () => setIndex(position + 1),
              }, '\u203a'),
            ])
          : null;

        return h('div', {
          className: 'ipw-lightbox',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': t('preview'),
          onClick: onClose,
        }, [
          h('button', {
            className: 'ipw-lightbox-close', type: 'button', key: 'close',
            'aria-label': t('close'), onClick: (event) => { event?.stopPropagation?.(); onClose(); },
          }, '\u00d7'),
          h('div', { className: 'ipw-lightbox-figure', key: 'figure' },
            status === 'ready' && src !== null
              ? h('img', {
                  className: 'ipw-lightbox-img',
                  src,
                  alt: tile.attachment?.name ?? t('image'),
                  onClick: (event) => event?.stopPropagation?.(),
                })
              : h('div', { className: 'ipw-lightbox-note' },
                  status === 'failed' ? `${t('imageUnavailable')}${reason ? ` - ${reason}` : ''}` : '...')),
          h('aside', {
            className: 'ipw-lightbox-panel',
            key: 'panel',
            'aria-label': t('promptTitle'),
            onClick: (event) => event?.stopPropagation?.(),
          }, [
            h('div', { className: 'ipw-lightbox-head', key: 'head' }, [
              h('span', { className: 'ipw-lightbox-title', key: 'title' }, t('promptTitle')),
              shown?.model ? h('span', { className: 'ipw-meta', key: 'model' }, shown.model) : null,
              h('span', { className: 'ipw-meta', key: 'time' }, new Date(shown?.time ?? tile.time ?? 0).toLocaleString()),
            ]),
            nav,
            h('div', { className: 'ipw-lightbox-actions', key: 'actions' }, [
              h(ImageActions, { key: 'copy', parts, className: 'ipw-lightbox-actions', withIcon: true }),
              h('button', {
                className: 'ipw-action is-static', type: 'button', key: 'regen',
                'aria-label': t('regenerate'), title: t('regenerate'),
                disabled: regenerating === true,
                onClick: (event) => { event?.stopPropagation?.(); onRegenerate?.(tile); },
              }, regenerating === true ? t('regenerating') : `\u21bb ${t('regenerate')}`),
            ]),
            h('div', { className: 'ipw-lightbox-prompt', key: 'prompt' }, parts.full === '' ? '-' : parts.full),
          ]),
        ]);
      }
      /** Parse a response body, tolerating an empty or non-JSON one. */
      async function jsonOf(response) {
        const raw = await response.text();
        if (raw.trim() === '') throw new Error(`HTTP ${response.status}`);
        try { return JSON.parse(raw); } catch { throw new Error(`HTTP ${response.status}: ${raw.slice(0, 120)}`); }
      }

      /**
       * Read and edit the system prompt every generation uses.
       * @returns the persona state for the editor.
       */
      function usePersona() {
        const [state, setState] = useState({ persona: null, builtin: null, customized: false, saving: false, note: null });
        const load = useCallback(async () => {
          try {
            const response = await fetch('/api/plugins/image-prompt-writer/persona', { credentials: 'same-origin', cache: 'no-store' });
            const body = await jsonOf(response);
            if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`);
            setState((current) => ({ ...current, persona: body.persona ?? '', builtin: body.builtin ?? null, customized: body.customized === true, note: null }));
          } catch (error) {
            setState((current) => ({ ...current, note: String(error?.message ?? error) }));
          }
        }, []);
        useEffect(() => { void load(); }, [load]);
        const save = useCallback(async (text) => {
          setState((current) => ({ ...current, saving: true, note: null }));
          try {
            const response = await fetch('/api/plugins/image-prompt-writer/persona', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ persona: text }),
            });
            const body = await jsonOf(response);
            if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`);
            setState((current) => ({ ...current, persona: body.persona ?? text, customized: body.customized === true, saving: false, note: t('personaSaved') }));
          } catch (error) {
            setState((current) => ({ ...current, saving: false, note: String(error?.message ?? error) }));
          }
        }, []);
        return { ...state, save, reload: load };
      }

      /** Collapsible system-prompt editor with save, reset, and load states. */
      function PersonaEditor() {
        const { persona, builtin, customized, saving, note, save, reload } = usePersona();
        const [draft, setDraft] = useState(null);
        const [open, setOpen] = useState(false);
        const loading = persona === null;
        const text = draft ?? persona ?? '';
        const dirty = !loading && text !== persona;
        return h('details', { className: 'ipw-persona', open, onToggle: (event) => setOpen(event?.target?.open === true) }, [
          h('summary', { key: 'summary' }, [
            t('personaTitle'),
            customized ? h('span', { className: 'ipw-persona-flag', key: 'flag' }, t('personaEdit')) : null,
          ]),
          open ? h('div', { className: 'ipw-persona-body', key: 'body' }, [
            h('p', { className: 'ipw-meta', key: 'hint' }, t('personaHint')),
            h('textarea', {
              className: 'ipw-persona-text',
              key: 'editor',
              spellCheck: false,
              value: text,
              placeholder: loading ? t('personaLoading') : '',
              readOnly: loading,
              onChange: (event) => setDraft(event?.target?.value ?? ''),
            }),
            h('div', { className: 'ipw-persona-actions', key: 'actions' }, [
              h('button', {
                className: 'ipw-refresh', key: 'save', type: 'button',
                disabled: saving || loading || !dirty,
                onClick: () => { void save(text); setDraft(null); },
              }, saving ? '...' : t('personaSave')),
              builtin !== null
                ? h('button', {
                    className: 'ipw-refresh', key: 'revert', type: 'button',
                    disabled: saving || loading,
                    onClick: () => { void save(''); setDraft(null); },
                  }, t('personaRevert'))
                : null,
              h('button', {
                className: 'ipw-refresh', key: 'reload', type: 'button',
                disabled: saving,
                onClick: () => { setDraft(null); void reload(); },
              }, '\u21bb'),
            ]),
            note !== null ? h('p', { className: 'ipw-error', key: 'note' }, note) : null,
          ]) : null,
        ]);
      }

      /** Toolbar (search + sort), filterable grid, drop intake, and the preview overlay. */
      function GalleryBody({ tiles, emptyNode, onRefresh }) {
        const [query, setQuery] = useState('');
        const [sort, setSort] = useState('newest');
        const [preview, setPreview] = useState(null);
        const [dragging, setDragging] = useState(false);
        const [jobs, setJobs] = useState([]);
        const [busy, setBusy] = useState(false);
        const [regenerating, setRegenerating] = useState(null);

        const addJob = (name) => {
          const id = `job-${Date.now()}-${Math.random().toString(16).slice(2)}`;
          setJobs((current) => [...current.slice(-3), { id, name, state: 'working', detail: null }]);
          return id;
        };
        const setJob = (id, state, detail) => {
          setJobs((current) => current.map((job) => (job.id === id ? { ...job, state, detail } : job)));
        };

        /**
         * Ask the host for one more prompt version of an image, then refresh the
         * grid and keep an open preview on the updated record.
         * @param tile - the tile whose image is regenerated.
         */
        const regenerate = async (tile) => {
          const key = attachmentKey(tile.attachment);
          if (regenerating !== null || key === undefined) return;
          setRegenerating(key);
          try {
            const outcome = await regenerateRemote(tile.attachment);
            const record = outcome?.record;
            if (record !== undefined) {
              const next = tileOf(record, undefined, undefined, undefined);
              setPreview((current) => (current !== null && attachmentKey(current.attachment) === key ? next : current));
            }
            if (typeof onRefresh === 'function') onRefresh();
          } catch (error) {
            setJob(addJob(tile.attachment?.name || t('image')), 'error', String(error?.message ?? error));
          } finally {
            setRegenerating(null);
          }
        };

        /**
         * Delete one stored image after confirmation. Chat-only images cannot be
         * removed here, so the host refusal is surfaced instead.
         * @param tile - tile whose record is deleted.
         */
        const removeImage = async (tile) => {
          const attachmentId = tile.storeId;
          if (attachmentId === undefined) return;
          let confirmed = true;
          try {
            confirmed = globalThis.confirm?.(t('deleteConfirm')) ?? true;
          } catch { confirmed = true; }
          if (!confirmed) return;
          try {
            await deleteRemote(attachmentId);
            setPreview((current) => (current !== null && attachmentKey(current.attachment) === attachmentId ? null : current));
            if (typeof onRefresh === 'function') onRefresh();
          } catch (error) {
            setJob(addJob(tile.attachment?.name || t('image')), 'error', String(error?.message ?? error));
          }
        };

        /** An existing tile that already carries a prompt for this durable image. */
        const cachedTileFor = (attachmentId) => tiles.find((tile) => (
          tile.attachment?.attachmentId === attachmentId && (tile.prompt ?? '') !== ''
        ));

        /**
         * Generate one prompt per dropped image through the host route: store the
         * image, one model call, one record. No Session is created and nothing is
         * sent to a chat, so no history is ever re-transmitted. A digest already
         * in the gallery answers from cache and opens the existing image.
         * @param fileList - dropped files.
         */
        const handleFiles = async (fileList) => {
          const files = [...(fileList ?? [])];
          if (files.length === 0 || busy) return;
          setBusy(true);
          try {
            for (const file of files.filter((candidate) => !isImageFile(candidate))) {
              setJob(addJob(file?.name || t('image')), 'error', t('dropNotImage'));
            }
            for (const file of files.filter(isImageFile)) {
              const id = addJob(file?.name || t('image'));
              setJob(id, 'working', null);
              try {
                const outcome = await generateRemote(file);
                const attachmentId = outcome?.record?.attachment?.attachmentId
                  ?? outcome?.record?.images?.[0]?.attachmentId;
                const known = outcome?.cached === true && typeof attachmentId === 'string'
                  ? cachedTileFor(attachmentId)
                  : undefined;
                if (known !== undefined) {
                  setJob(id, 'cached', t('dropCached'));
                  setPreview(known);
                  continue;
                }
                setJob(id, 'sent', outcome?.cached === true ? t('dropCached') : t('dropSent'));
                if (typeof onRefresh === 'function') onRefresh();
              } catch (error) {
                setJob(id, 'error', String(error?.message ?? error));
              }
            }
          } finally {
            setBusy(false);
          }
        };
        const carriesFiles = (event) => {
          const types = event?.dataTransfer?.types;
          if (types === undefined || types === null) return false;
          try { return Array.from(types).includes('Files'); } catch { return false; }
        };
        const onDragOver = (event) => {
          if (!carriesFiles(event)) return;
          event.preventDefault?.();
          if (!dragging) setDragging(true);
        };
        const onDragLeave = (event) => {
          const next = event?.relatedTarget;
          if (next !== null && next !== undefined && event?.currentTarget?.contains?.(next)) return;
          setDragging(false);
        };
        const onDrop = (event) => {
          event.preventDefault?.();
          setDragging(false);
          return handleFiles(event?.dataTransfer?.files);
        };

        const terms = useMemo(
          () => query.trim().toLowerCase().split(/\s+/).filter(Boolean),
          [query],
        );
        const visible = useMemo(() => {
          const matched = terms.length === 0
            ? tiles
            : tiles.filter((tile) => terms.every((term) => tile.haystack.includes(term)));
          const ordered = [...matched];
          ordered.sort((a, b) => (sort === 'oldest' ? (a.time ?? 0) - (b.time ?? 0) : (b.time ?? 0) - (a.time ?? 0)));
          return ordered;
        }, [tiles, terms, sort]);

        const filtered = terms.length > 0;
        const countText = filtered
          ? `${visible.length} of ${tiles.length}`
          : `${tiles.length} ${tiles.length === 1 ? 'image' : 'images'}`;

        const toolbar = h('div', { className: 'ipw-toolbar', key: 'toolbar' }, [
          h('div', { className: 'ipw-search', key: 'search' }, [
            h(SearchIcon, { key: 'icon' }),
            h('input', {
              className: 'ipw-search-input',
              key: 'input',
              type: 'text',
              inputMode: 'search',
              spellCheck: false,
              placeholder: t('searchPlaceholder'),
              value: query,
              'aria-label': t('searchPlaceholder'),
              onChange: (event) => setQuery(event?.target?.value ?? ''),
              onKeyDown: (event) => {
                if (event?.key === 'Escape') setQuery('');
                if (event?.key === 'Enter') event.preventDefault?.();
              },
            }),
            query === '' ? null : h('button', {
              className: 'ipw-search-clear', key: 'clear', type: 'button',
              title: t('clear'), 'aria-label': t('clear'),
              onClick: () => setQuery(''),
            }, '\u00d7'),
          ]),
          h('label', { className: 'ipw-sort', key: 'sort' }, [
            h('span', { className: 'ipw-sort-label', key: 'label' }, t('sortLabel')),
            h('select', {
              key: 'select',
              value: sort,
              'aria-label': t('sortLabel'),
              onChange: (event) => setSort(event?.target?.value === 'oldest' ? 'oldest' : 'newest'),
            }, [
              h('option', { value: 'newest', key: 'newest' }, t('sortNewest')),
              h('option', { value: 'oldest', key: 'oldest' }, t('sortOldest')),
            ]),
          ]),
          h('span', { className: 'ipw-count', key: 'count' }, countText),
          typeof onRefresh === 'function'
            ? h('button', { className: 'ipw-refresh', key: 'refresh', type: 'button', onClick: () => onRefresh() }, t('refresh'))
            : null,
        ]);

        let body;
        if (tiles.length === 0) body = emptyNode;
        else if (visible.length === 0) {
          body = h('div', { className: 'ipw-empty-block', key: 'no-match' }, [
            h('p', { className: 'ipw-empty', key: 'text' }, `${t('noMatch')} "${query.trim()}"`),
            h('button', {
              className: 'ipw-action is-static', key: 'clear', type: 'button',
              onClick: () => setQuery(''),
            }, t('clear')),
          ]);
        } else {
          body = h('div', { className: 'ipw-grid', key: 'grid' }, visible.map((tile) => h(GalleryTile, {
            key: `${tile.sessionId ?? 'local'}:${attachmentKey(tile.attachment)}`,
            tile,
            onOpen: setPreview,
            onRegenerate: regenerate,
            regenerating: regenerating === attachmentKey(tile.attachment),
            onDelete: removeImage,
          })));
        }

        return h('div', {
          className: 'ipw-surface',
          key: 'body',
          onDragOver,
          onDragEnter: onDragOver,
          onDragLeave,
          onDrop,
        }, [
          tiles.length === 0 ? null : toolbar,
          jobs.length === 0 ? null : h('div', { className: 'ipw-jobs', key: 'jobs' },
            jobs.map((job) => h('p', { className: 'ipw-job', 'data-state': job.state, key: job.id }, [
              h('span', { className: 'ipw-job-name', key: 'name' }, job.name),
              h('span', { key: 'text' }, ` - ${job.detail ?? t(JOB_LABEL[job.state] ?? 'dropFailed')}`),
            ]))),
          body,
          preview === null ? null : h(GalleryPreview, {
            key: `preview:${attachmentKey(preview.attachment)}`,
            tile: preview,
            onClose: () => setPreview(null),
            onRegenerate: regenerate,
            regenerating: regenerating === attachmentKey(preview.attachment),
            onDelete: removeImage,
          }),
          dragging
            ? h('div', { className: 'ipw-drop', key: 'drop' }, [
                h('span', { className: 'ipw-drop-title', key: 'title' }, t('dropTitle')),
                h('span', { className: 'ipw-drop-sub', key: 'sub' }, t('dropSubtitle')),
              ])
            : null,
        ]);
      }

      /** Every prompt version of one record, oldest first. */
      function versionsOf(record) {
        const list = Array.isArray(record?.versions) ? record.versions : EMPTY;
        const usable = list.filter((entry) => typeof entry?.prompt === 'string' && entry.prompt !== '');
        if (usable.length > 0) return usable;
        return typeof record?.prompt === 'string' && record.prompt !== ''
          ? [{ prompt: record.prompt, time: record.time, model: record.model }]
          : EMPTY;
      }

      /** One tile for one image record, carrying all of its prompt versions. */
      function tileOf(record, sessionId, sessionTitle, sessionLabel, stored) {
        const versions = versionsOf(record);
        const latest = versions[versions.length - 1];
        const attachment = record?.attachment ?? record?.images?.[0];
        const prompt = latest?.prompt ?? record?.prompt ?? '';
        const haystack = [
          record?.text ?? '',
          record?.prompt ?? '',
          ...versions.map((entry) => entry.prompt),
          sessionTitle ?? '',
          attachment?.name ?? '',
          attachment?.mediaType ?? '',
        ].join(' ').toLowerCase();
        return {
          attachment,
          prompt,
          versions,
          time: record?.time ?? 0,
          model: latest?.model ?? record?.model,
          sessionId,
          sessionTitle,
          sessionLabel,
          // Only a record this plugin owns can be deleted from here.
          storeId: stored === true ? attachment?.attachmentId : undefined,
          haystack,
        };
      }

      /** Flatten records into one tile per image. */
      function tilesOf(records, sessionId, sessionTitle, sessionLabel, stored) {
        return (records ?? EMPTY).map((record) => tileOf(record, sessionId, sessionTitle, sessionLabel, stored));
      }

      /** Keep the first tile per durable image, so a store record wins over its chat copy. */
      function mergeTiles(groups) {
        const seen = new Set();
        const merged = [];
        for (const group of groups) {
          for (const tile of group) {
            const key = attachmentKey(tile.attachment);
            if (seen.has(key)) continue;
            seen.add(key);
            merged.push(tile);
          }
        }
        return merged;
      }
      /**
       * The Session tab: every upload of this Session, image-first.
       * @param props - slot props: `sessionId` and `gallery` come from `inject`.
       */
      function GalleryView(props) {
        const sessionId = typeof props.sessionId === 'string' ? props.sessionId : undefined;
        const face = props.gallery ?? faceFor(sessionId);
        const source = props.gallery ? 'inject' : (face ? 'binding' : 'none');
        const subscribe = useCallback(
          (listener) => (face ? face.subscribe(listener) : noopSubscribe()),
          [face],
        );
        const getSnapshot = useCallback(
          () => (face ? face.getSnapshot() : undefined),
          [face],
        );
        const value = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

        // Stateless generations live in the host's record store, not in any
        // Session, so this tab reads them too; dropping here refreshes them.
        const [stored, setStored] = useState(EMPTY);
        const [revision, setRevision] = useState(0);

        useEffect(() => {
          let active = true;
          fetch('/api/plugins/image-prompt-gallery', { credentials: 'same-origin', cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : undefined))
            .then((body) => {
              if (!active || body === undefined) return;
              setStored(Array.isArray(body?.records) ? body.records : EMPTY);
            })
            .catch(() => { /* the session projection still renders */ });
          return () => { active = false; };
        }, [revision]);
        const reload = useCallback(() => setRevision((current) => current + 1), []);

        const tiles = useMemo(() => {
          const all = mergeTiles([
            tilesOf(stored, undefined, undefined, undefined, true),
            tilesOf(Array.isArray(value) ? [...value].reverse() : EMPTY, sessionId, undefined, undefined, false),
          ]);
          all.sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
          return all;
        }, [stored, value, sessionId]);

        const emptyNode = h('div', { key: 'empty' }, [
          h('p', { className: 'ipw-empty', key: 'text' }, t('empty')),
          h('p', { className: 'ipw-meta', style: { textAlign: 'center' }, key: 'diag' },
            `diagnostic: source=${source} session=${sessionId ?? 'none'} face=${face ? 'yes' : 'no'}`),
        ]);

        return h('div', { className: 'ipw-root' }, [
          h('style', { key: 'css' }, CSS),
          h('h2', { className: 'ipw-title', key: 'title' }, t('viewTitle')),
          h(GalleryBody, {
            key: 'body',
            tiles,
            emptyNode,
            onRefresh: reload,
          }),
        ]);
      }
      ctx.slots.inject('conversation.view', () => ctx.slots.register({
        name: 'conversation.view',
        id: 'image-prompt-gallery',
        order: 20,
        locale: NS,
        label: () => t('viewTitle'),
        inject: (sessionId) => ({ sessionId, gallery: faceFor(sessionId) }),
      }, GalleryView));

      function PanelIcon() {
        return h('svg', {
          viewBox: '0 0 64 64', width: 20, height: 20, 'aria-hidden': true,
          style: { display: 'block' },
        }, [
          h('rect', { x: 8, y: 14, width: 48, height: 36, rx: 6, fill: 'none', stroke: 'currentColor', 'stroke-width': 4, key: 'frame' }),
          h('circle', { cx: 24, cy: 27, r: 4, fill: 'currentColor', key: 'sun' }),
          h('path', { d: 'M12 46 L24 34 L31 41 L40 31 L52 46 Z', fill: 'currentColor', key: 'hills' }),
        ]);
      }

      /** The global gallery page: every Session's uploads, flattened. */
      function GalleryPanel() {
        const [data, setData] = useState(null);
        const [meta, setMeta] = useState(null);
        const [error, setError] = useState(null);
        const [revision, setRevision] = useState(0);

        const [catalog, setCatalog] = useState(null);
        const [choice, setChoice] = useState(() => readSelection());
        useEffect(() => {
          let active = true;
          fetch('/api/plugins/image-prompt-writer/vision-models', { credentials: 'same-origin', cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : undefined))
            .then((body) => {
              if (!active || body === undefined) return;
              const models = Array.isArray(body?.models) ? body.models : EMPTY;
              const grouped = [];
              for (const entry of models) {
                const existing = grouped.find((group) => group.id === entry.provider);
                const option = { id: entry.model, name: entry.name ?? entry.model };
                if (existing === undefined) grouped.push({ id: entry.provider, name: entry.providerName ?? entry.provider, models: [option] });
                else existing.models.push(option);
              }
              setCatalog({ providers: grouped });
              setChoice((current) => {
                // Keep the remembered route only while it is still a vision route.
                if (current !== null && models.some((entry) => entry.provider === current.provider && entry.model === current.model)) {
                  return current;
                }
                const first = models[0];
                return first === undefined ? null : { provider: first.provider, model: first.model };
              });
            })
            .catch(() => { /* the picker stays hidden */ });
          return () => { active = false; };
        }, []);
        const chooseRoute = useCallback((next) => {
          setChoice(next);
          writeSelection(next);
        }, []);

        useEffect(() => {
          let active = true;
          fetch('/api/plugins/image-prompt-gallery', { credentials: 'same-origin', cache: 'no-store' })
            .then((r) => {
              if (!r.ok) throw new Error(`HTTP ${r.status}`);
              return r.json();
            })
            .then((body) => {
              if (!active) return;
              setData({
                sessions: Array.isArray(body?.sessions) ? body.sessions : [],
                records: Array.isArray(body?.records) ? body.records : [],
              });
              setMeta({ scanned: body?.scanned, errors: body?.errors });
              setError(body?.error ?? null);
            })
            .catch((e) => { if (active) setError(String(e?.message ?? e)); });
          return () => { active = false; };
        }, [revision]);

        const reload = useCallback(() => setRevision((value) => value + 1), []);

        const tiles = useMemo(() => {
          const groups = [tilesOf(data?.records, undefined, undefined, undefined, true)];
          // Images sent inside a chat still come from that Session's projection.
          for (const session of data?.sessions ?? EMPTY) {
            groups.push(tilesOf(session.records, session.sessionId, session.title, session.title, false));
          }
          const all = mergeTiles(groups);
          all.sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
          return all;
        }, [data]);

        const emptyNode = h('p', { className: 'ipw-empty', key: 'empty' }, t('empty'));

        const selectableProviders = (catalog?.providers ?? EMPTY).filter((entry) => (entry.models ?? []).length > 0);
        const providerModels = selectableProviders.find((entry) => entry.id === choice?.provider)?.models ?? EMPTY;
        const modelOptions = [];
        const seenModels = new Set();
        for (const model of providerModels) {
          if (model?.id === undefined || seenModels.has(model.id)) continue;
          seenModels.add(model.id);
          modelOptions.push(h('option', { value: model.id, key: model.id }, model.name ?? model.id));
        }
        if (typeof choice?.model === 'string' && choice.model !== '' && !seenModels.has(choice.model)) {
          modelOptions.push(h('option', { value: choice.model, key: choice.model }, choice.model));
        }
        const routePicker = selectableProviders.length > 0
          ? h('div', { className: 'ipw-routes', key: 'routes' }, [
              h('select', {
                key: 'provider',
                className: 'ipw-route',
                value: choice?.provider ?? '',
                'aria-label': t('providerLabel'),
                title: t('routeLabel'),
                onChange: (event) => {
                  const provider = event?.target?.value ?? '';
                  const models = selectableProviders.find((entry) => entry.id === provider)?.models ?? EMPTY;
                  if (models.length > 0) chooseRoute({ provider, model: models[0].id });
                },
              }, selectableProviders.map((entry) => h('option', { value: entry.id, key: entry.id }, entry.name ?? entry.id))),
              h('select', {
                key: 'model',
                className: 'ipw-route',
                value: choice?.model ?? '',
                'aria-label': t('modelLabel'),
                title: t('routeLabel'),
                onChange: (event) => {
                  const model = event?.target?.value ?? '';
                  const provider = choice?.provider ?? selectableProviders[0]?.id ?? '';
                  chooseRoute(provider === '' || model === '' ? null : { provider, model });
                },
              }, modelOptions),
            ])
          : null;

        return h('div', { className: 'ipw-panel' }, [
          h('style', { key: 'css' }, CSS),
          h('div', { className: 'ipw-panel-head', key: 'head' }, [
            h('h2', { className: 'ipw-title', key: 'title' }, t('panelTitle')),
            routePicker,
          ]),          meta?.errors?.length ? h('p', { className: 'ipw-meta', key: 'meta' },
            `${meta.errors.length} chat record(s) could not be read`) : null,
          error ? h('p', { className: 'ipw-error', key: 'error' }, error) : null,
          h(PersonaEditor, { key: 'persona' }),
          data === null
            ? h('p', { className: 'ipw-empty', key: 'loading' }, '...')
            : h(GalleryBody, {
                key: 'body',
                tiles,
                emptyNode,
                onRefresh: reload,
              }),
        ]);
      }

      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: 'image-prompt-gallery',
        locale: NS,
      }, GalleryPanel));
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: 'image-prompt-gallery',
        order: 40,
        locale: NS,
        label: () => t('panelTitle'),
      }, PanelIcon));
    }

    return { inject: ['slots'], apply };
  },
});

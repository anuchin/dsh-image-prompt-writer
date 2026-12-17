# Image Prompt Writer — a DeepSeek Harness plugin

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) bundle that does two things:

1. **Image-prompt persona** — every session's agent answers image-description requests in a strict, self-contained two-section format (`Caption:` / `Art Style:`), with fixed character definitions (Tristan, Diana) restated explicitly. Output is ready to paste into any image generator.
2. **Prompt gallery** — every uploaded image is paired with the assistant reply that followed it, so you can always find images and their generated prompts again:
   - **Image prompts tab** in a session's view ring (live, per session)
   - **Image prompts panel** in the sidebar's panel strip (all sessions, open and closed, with per-session counts and an "Open session" button)

## How it works

- The Host half registers a system-prompt section with the persona and a session projection (`imagePromptGallery`) that folds the durable session log: `user/message` events with image attachments are paired with the next `assistant/message` text.
- A same-origin route (`/api/plugins/image-prompt-gallery`) serves the all-sessions gallery to the Client half, which reads projections and resolves image thumbnails through the harness's authorized attachment URL cache.

## Install

Requires a running DeepSeek Harness (the `desktop`/`web` profile provides the services the bundle needs).

```sh
# unzip this repository (or clone it) to a permanent folder, then run inside a Harness session:
# "Install the bundle from the directory C:\dsh-plugins\image-prompt-writer"
```

Or point your profile's `cordis.patch.yml` at the package manually:

```yaml
- insert:
    - id: image-prompt-writer
      name: '@local/image-prompt-writer'
```

and link/checkout this folder so the profile's package manager can resolve `@local/image-prompt-writer`.

After installing, refresh the browser page once.

## Files

| File | Role |
|---|---|
| `package.json` | Bundle + client manifest (`dsh.bundle`, `dsh.client`) |
| `cordis.patch.yml` | Loader patch inserting the `image-prompt-writer` row |
| `index.js` | Host half: persona section, projection unit, gallery data route |
| `client.js` | Client half: session tab + global panel UI |
| `locale/en.json` | Display metadata and UI labels |
| `icon.svg` | Panel/plugin icon |
| `vendor/zod` | Vendored zod v4 (the bundle links from outside a package registry, so its dependency is bundled) |

## License

MIT

---
# docs-goal: Show how to embed a local video clip with the Video block (core/video) in Gutenberg and block markup.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Video
order: 110
parent: blocks/index
seo:
  description: Use the Video block (core/video) to embed a local video file with a poster image, stored as Gutenberg block markup.
---

## What it is for

Use **Video** (`core/video`) to embed a short local screencast or UI recording directly on a documentation page.

## Example

<!-- wp:video -->
<figure class="wp-block-video"><video controls poster="./assets/demo-poster.png" src="./assets/demo.webm"></video></figure>
<!-- /wp:video -->

## In Gutenberg

Click `+` to insert **Video**, upload a local video file (`.mp4` or `.webm`), set a local **Poster image** or toggle **Autoplay**, **Loop**, **Muted**, **Playback controls**, and **Play inline** in the **Block** sidebar, and click **Save**.

![Gutenberg editor with a Video block selected showing a poster frame, Text tracks and Replace toolbar controls, and Autoplay, Loop, Muted, Playback controls, and Play inline toggles in the Block sidebar.](video-editor.png)

[Open full-size Video editor screenshot](video-editor.png)

## As block markup in the file

Gutendocs stores Video as `<!-- wp:video -->` block markup:

```md title="video.md"
<!-- wp:video -->
<figure class="wp-block-video"><video controls poster="./assets/demo-poster.png" src="./assets/demo.webm"></video></figure>
<!-- /wp:video -->
```

## Options

Set a local `poster="./assets/demo-poster.png"` attribute on `<video>` (or choose a poster image in Gutenberg) so readers see a preview frame before playing. `gutendocs build` copies both the video and poster image into `dist/assets/`.

## Limits

Video files and poster images must be local files under `docs/` referenced by relative paths; remote `http://` or `https://` URLs and missing files fail validation. Keep committed video clips short, or link to an externally hosted video with a regular Markdown link.

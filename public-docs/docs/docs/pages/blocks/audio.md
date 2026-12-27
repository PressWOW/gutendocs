---
# docs-goal: Show how to embed a local audio clip with the Audio block (core/audio) in Gutenberg and block markup.
# docs-audience: Single reader
# docs-proficiency: New to Gutendocs
title: Audio
order: 100
parent: blocks/index
seo:
  description: Use the Audio block (core/audio) to embed a local audio file, stored as Gutenberg block markup.
---

## What it is for

Use **Audio** (`core/audio`) to embed a short recorded walkthrough, pronunciation clip, or sound sample stored locally in your project.

## Example

<!-- wp:audio -->
<figure class="wp-block-audio"><audio controls src="./assets/walkthrough.wav"></audio><figcaption class="wp-element-caption">Short sample audio chime (1 second).</figcaption></figure>
<!-- /wp:audio -->

Provide a brief text summary or transcript near any audio clip so readers who cannot play sound still get the information.

## In Gutenberg

Click `+` to insert **Audio**, upload a local audio file (`.mp3`, `.ogg`, or `.wav`), add an optional caption below the player, and click **Save**.

![Gutenberg editor with an Audio block selected showing a playable audio bar with caption and Audio settings in the Block sidebar.](audio-editor.png)

[Open full-size Audio editor screenshot](audio-editor.png)

## As block markup in the file

Gutendocs stores Audio as `<!-- wp:audio -->` block markup:

```md title="audio.md"
<!-- wp:audio -->
<figure class="wp-block-audio"><audio controls src="./assets/walkthrough.wav"></audio><figcaption class="wp-element-caption">Short sample audio chime (1 second).</figcaption></figure>
<!-- /wp:audio -->
```

## Options

Add a `<figcaption class="wp-element-caption">` inside `<figure>` (or type a caption in Gutenberg) to label the clip. Store audio files beside the page (such as `./assets/`) so `gutendocs build` copies them into `dist/assets/`.

## Limits

The audio file must exist locally inside `docs/` at the relative path; remote `http://` or `https://` audio URLs and missing files fail validation.

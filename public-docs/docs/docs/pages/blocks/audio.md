---
# docs-goal: Document the Audio core block and local audio file rules
# docs-audience: Writers and developers
# docs-proficiency: intermediate
title: Audio
order: 100
parent: blocks/index
seo:
  description: Use the Audio block (core/audio) to embed a local audio file, stored as Gutenberg block markup.
---

## What it is for

Use Audio (`core/audio`) to embed a short recorded walkthrough, pronunciation clip, or sound sample stored in your project.

## Example

The example below shows an Audio block for a local file at `./assets/walkthrough.mp3`. On the built page it appears as an audio player with playback controls.

## In Gutenberg

Click `+`, choose **Audio**, and upload a local audio file (such as `.mp3`, `.ogg`, or `.wav`). Optionally add a caption beneath the player, then click **Save**.

## As block markup in the file

Plain Markdown has no audio syntax, so Gutendocs stores the block as balanced Gutenberg block markup (`<!-- wp:audio --> ... <!-- /wp:audio -->`) in the `.md` file:

```md title="audio.md"
<!-- wp:audio -->
<figure class="wp-block-audio"><audio controls src="./assets/walkthrough.mp3"></audio></figure>
<!-- /wp:audio -->
```

## Options

- Add a `<figcaption class="wp-element-caption">` inside `<figure>` (or in Gutenberg) to label the clip.
- Keep audio files beside the page (for example under `./assets/`) so `gutendocs build` copies them into the static output.

## Limits

The audio file must exist at the relative path under `docs/`. Remote `http://` or `https://` audio URLs and missing files fail validation. Provide a text summary or transcript near the clip for readers who cannot play audio.

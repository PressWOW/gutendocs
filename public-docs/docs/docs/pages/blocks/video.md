---
# docs-goal: Document the Video core block and local video file rules
# docs-audience: Writers and developers
# docs-proficiency: intermediate
title: Video
order: 110
parent: blocks/index
seo:
  description: Use the Video block (core/video) to embed a local video file, stored as Gutenberg block markup.
---

## What it is for

Use Video (`core/video`) to embed a short local screencast or UI recording directly in a documentation page.

## Example

The example below shows a Video block for a local file at `./assets/demo.mp4`. On the built page it appears as a video player with playback controls.

## In Gutenberg

Click `+`, choose **Video**, and upload a local video file (such as `.mp4` or `.webm`). In the Block settings sidebar you can set a local poster image, enable playback controls, or turn on loop and muted playback.

## As block markup in the file

Plain Markdown has no video syntax, so Gutendocs stores the block as balanced Gutenberg block markup (`<!-- wp:video --> ... <!-- /wp:video -->`) in the `.md` file:

```md title="video.md"
<!-- wp:video -->
<figure class="wp-block-video"><video controls src="./assets/demo.mp4"></video></figure>
<!-- /wp:video -->
```

## Options

- Set a local `poster="./assets/demo-poster.png"` attribute on `<video>` (or pick a poster image in Gutenberg) so readers see a preview frame before playing.
- Both the video file and any poster image are copied to the static output during `gutendocs build`.

## Limits

Video files and poster images must be local files under `docs/` referenced by relative path; remote `http://` or `https://` media URLs fail validation. Keep video files small if you commit them to Git, or link to an externally hosted video with a regular Markdown link instead.

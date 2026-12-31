---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Embed a local video or screencast.
# docs-goal: Embed a local video or screencast.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. core/video block markup, local video and poster paths, loop/muted/controls options, playable example asset.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Video
order: 190
seo:
  description: Embed a local video or screencast with the Video block (core/video). Set a poster, playback controls, autoplay, loop, muted, and preload in Gutenberg block markup.
---

## What it does

The Video block (`core/video`) embeds a video file in a page and plays it in the browser player. Use this block for a screencast that shows a workflow, a short product clip, or a recording that readers watch on the page.

Gutendocs stores the block as Gutenberg block markup in the Markdown file. The video file and its poster image stay as separate local files next to the page, and Gutendocs copies them to the built site so the player works in the static output.

## Example

Select play to watch the short screencast. It shows the My Docs home page in a browser window:

<!-- wp:video -->
<figure class="wp-block-video"><video controls poster="./assets/demo-poster.png" src="./assets/demo.webm"></video><figcaption class="wp-element-caption">Screencast of the My Docs home page.</figcaption></figure>
<!-- /wp:video -->

In Gutenberg, the selected block shows the screencast, its toolbar, and the **Block** settings sidebar:

![Gutenberg editor with a Video block selected. The block toolbar shows Text tracks and Replace, the video shows a My Docs home page screencast, the Block settings sidebar shows Settings with Autoplay, Loop, and Muted off, Playback controls on, and Play inline off, and the breadcrumb at the bottom reads Page and Video.](./assets/video-editor.png)

## In Gutenberg

Follow these steps to embed a video in Gutenberg:

1. Place the cursor where the video belongs.
2. Open the block inserter, search for **Video**, and select it.
3. Upload a video file, or select a file that is already in the project. Gutendocs stores the uploaded file next to the page and writes a relative path into the block.
4. Optional: In the **Block** settings sidebar, in the **Poster image** control, select **Select poster image** to set the still image that readers see before playback starts.
5. Select the caption line under the video and enter a short caption, or leave it empty.
6. When you need a different video, on the block toolbar, select **Replace**.
7. Select **Save** to write the block back to the Markdown file.

Select the block to set playback in the **Settings** section of the **Block** settings sidebar. Leave **Playback controls** on for most videos so readers can start, pause, and seek. Turn **Autoplay** on only for a short, silent clip, and turn **Muted** on with it, because browsers block autoplay with sound. The **Text tracks** button on the block toolbar adds caption or subtitle files to the video. When the video contains speech that readers need to follow, add a text track.

## In block markup

The Video block has no Markdown or directive form, so write the original Gutenberg block markup in the Markdown file. The following markup creates the player from the Example section with its poster and caption. Replace `./assets/demo.webm` and `./assets/demo-poster.png` with your video and poster paths:

```markdown
<!-- wp:video -->
<figure class="wp-block-video"><video controls poster="./assets/demo-poster.png" src="./assets/demo.webm"></video><figcaption class="wp-element-caption">Screencast of the My Docs home page.</figcaption></figure>
<!-- /wp:video -->
```

Start both paths with `./` and point them at files next to the page, such as `./assets/demo.webm` for the video and `./assets/demo-poster.png` for the poster. Each path is relative to the Markdown file, so moving the page means moving both files or updating both paths.

Gutenberg reads the playback settings from the `<video>` element itself. A muted loop that starts on its own and plays inside the page uses boolean attributes on that element, for example `<video autoplay loop muted playsinline src="./assets/demo.webm"></video>`. Change playback settings in Gutenberg so the editor writes the attributes for you. Edit the file paths and the caption text directly in the markup.

When the video needs no poster, remove the `poster` attribute. When it needs no caption, delete the `<figcaption class="wp-element-caption">` element.

## Options

You choose the video, the poster, the caption, and how the browser plays the file:

| Option | In Gutenberg | In block markup | Values |
| --- | --- | --- | --- |
| Video file | Upload, or **Replace** on the block toolbar | `src` on the `<video>` element | A relative path that starts with `./`, such as `./assets/demo.webm` |
| Poster image | **Poster image** control, then **Select poster image** | `poster` on the `<video>` element | A relative path that starts with `./`, such as `./assets/demo-poster.png`, or no poster |
| Caption | Caption line under the video | `<figcaption class="wp-element-caption">` inside `<figure>` | Short plain text that labels the video, or no caption |
| Playback controls | **Playback controls** toggle under **Settings** | `controls` on the `<video>` element | On by default. When off, readers get no play, pause, or seek controls |
| Autoplay | **Autoplay** toggle under **Settings** | `autoplay` on the `<video>` element | Off by default. Browsers often block autoplay until a reader interacts with the page |
| Loop | **Loop** toggle under **Settings** | `loop` on the `<video>` element | Off by default. When Loop is on, the video repeats until a reader pauses it |
| Muted | **Muted** toggle under **Settings** | `muted` on the `<video>` element | Off by default. The video starts with sound off, and autoplay needs this setting |
| Play inline | **Play inline** toggle under **Settings** | `playsinline` on the `<video>` element | Off by default. On a mobile device, the video plays inside the page instead of opening full screen |
| Preload | **Preload** menu under **Settings** | `preload` on the `<video>` element | Controls how much of the file the browser loads before a reader presses play |

A poster shows one still frame before playback. Pick a frame that tells readers what the video covers, and keep the caption short enough to scan. Neither one replaces a transcript.

When the video contains information that readers need, add a text track for speech and a transcript or summary as normal text on the page. Readers who cannot hear the audio, readers who cannot watch the video, and readers who prefer to scan text then still get the content.

## Limits

The Video block has the following limits:

- The video file must be a local file inside `docs/`, and the `src` path must be a relative path to it. A remote `http://` or `https://` video URL fails `gutendocs check`, and a path to a missing file fails validation too.
- The poster follows the same rule. The `poster` path must be a relative path to a local image inside `docs/`, such as `./assets/demo-poster.png`. A remote poster URL fails `gutendocs check`.
- The block has no Markdown or directive shortcut. Plain Markdown cannot express the player and its playback settings, so the block always uses Gutenberg block markup in the Markdown file.
- Each browser renders its own controls, so the exact buttons and layout vary between browsers. Gutendocs does not add its own player design.
- Autoplay does not guarantee playback, and a large video file loads slowly on a slow connection. Keep screencasts short, set **Preload** so the browser loads only what it needs, and test the page with the default settings first.
- A caption labels the video in a few words. It cannot carry speech, sound cues, or steps that appear only in the video, so add a text track and a transcript on the page when readers need that information.

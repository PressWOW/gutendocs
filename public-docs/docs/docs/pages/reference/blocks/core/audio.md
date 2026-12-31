---
# docs-prior-knowledge: Knows how to insert blocks in Gutenberg or edit a Markdown file in a Gutendocs project.
# docs-task: Embed a local audio clip with a browser player.
# docs-goal: Embed a local audio clip with a browser player.
# docs-scope: Fixed 6-section template with live example and current editor screenshot. core/audio block markup, local ./ audio file rule, caption, transcript guidance.
# docs-out-of-scope: Installing Gutendocs, general Gutenberg basics, or unrelated blocks.
title: Audio
order: 10
seo:
  description: Embed a local audio clip with the Audio block (core/audio), add a caption and transcript, and store the player as Gutenberg block markup in a Markdown file.
---

## What it does

The Audio block (`core/audio`) embeds an audio clip in a page and shows the standard browser audio player, with play and pause, a progress bar, and a volume control. Use it for a short narration, a pronunciation clip, or a sound sample that readers play on demand.

Gutendocs stores the block as Gutenberg block markup in the Markdown file. The audio file itself stays a separate local file next to the page, and Gutendocs copies it to the built site so the player works in the static output.

## Example

The following player plays a one-second sample tone:

<!-- wp:audio -->
<figure class="wp-block-audio"><audio controls src="./assets/walkthrough.wav"></audio><figcaption class="wp-element-caption">One-second sample tone.</figcaption></figure>
<!-- /wp:audio -->

In Gutenberg, the selected block shows the player, its caption, and the **Block** settings sidebar:

![Gutenberg editor with an Audio block selected. The block toolbar shows the Replace button over a gray audio player at 0:00 of 0:03, the caption under the player reads Short walkthrough of editing My Docs, the Block settings sidebar shows the Audio heading and a Settings section, and the breadcrumb at the bottom reads Page and Audio.](./assets/audio-editor.png)

## In Gutenberg

Follow these steps to embed an audio clip in Gutenberg:

1. Place the cursor where the player belongs.
2. Open the block inserter, search for **Audio**, and select it.
3. Upload an audio file, or select a file that is already in the project. Gutendocs stores the uploaded file next to the page and writes a relative path into the block.
4. Select the caption line under the player and enter a short caption, or leave it empty.
5. When you need to swap the clip for another clip, in the block toolbar, select **Replace**.
6. Select **Save** to write the block back to the Markdown file.

Select the block to see its settings in the **Block** settings sidebar. The **Settings** section contains the playback options that the Options section lists. Turn **Autoplay** on with care: most browsers block sound until a reader interacts with the page, so autoplay often does not start, especially on a mobile device, and unexpected sound can disrupt readers who use a screen reader.

## In block markup

The Audio block has no Markdown or directive form, so write the original Gutenberg block markup in the Markdown file. The following markup creates the player from the Example section with its caption:

```markdown
<!-- wp:audio -->
<figure class="wp-block-audio"><audio controls src="./assets/walkthrough.wav"></audio><figcaption class="wp-element-caption">One-second sample tone.</figcaption></figure>
<!-- /wp:audio -->
```

Start the `src` path with `./` and point it at an audio file next to the page, such as `./assets/walkthrough.wav`. The path is relative to the Markdown file, so moving the page means moving the audio file or updating the path.

When the player needs no caption, delete the `<figcaption class="wp-element-caption">` element. When you set playback options in Gutenberg, the editor stores them in the block comment on the first line, for example as autoplay or loop settings. Edit the file path and the caption text directly in the markup, and change playback options in Gutenberg so the comment and the `<audio>` element stay in sync.

## Options

You choose the clip, the caption, and how the browser loads and plays the audio:

| Option | In block markup | In Gutenberg | Values |
| --- | --- | --- | --- |
| Audio file | `src` on the `<audio>` element | Upload, or **Replace** in the block toolbar | A relative path that starts with `./`, such as `./assets/walkthrough.wav` |
| Caption | `<figcaption class="wp-element-caption">` inside `<figure>` | Caption line under the player | Short plain text that labels the clip, or no caption |
| Autoplay | Setting in the block comment and the `<audio>` element | **Autoplay** toggle under **Settings** | Off by default. Browsers often block autoplay until a reader interacts with the page |
| Loop | Setting in the block comment and the `<audio>` element | **Loop** toggle under **Settings** | Off by default. When Loop is on, the clip repeats until you pause the clip |
| Preload | Setting in the block comment and the `<audio>` element | **Preload** menu under **Settings** | Controls how much of the file the browser loads before you press play |

When the clip contains information that readers need, add a transcript or a short summary as normal text on the page. A caption labels the clip in a few words, but it cannot replace the words that a reader hears in the recording.

## Limits

The Audio block has the following limits:

- The audio file must be a local file inside `docs/`, and the `src` path must be a relative path to it. A remote `http://` or `https://` audio URL fails `gutendocs check`, and a path to a missing file fails validation too.
- The block has no Markdown or directive shortcut. Plain Markdown cannot express the player, so the block always uses Gutenberg block markup in the Markdown file.
- The block has no transcript field. Write the transcript as body text next to the player so readers who cannot play sound, and readers who prefer to read, still get the content.
- Each browser renders its own player, so the exact appearance and buttons vary between browsers. Gutendocs does not add its own player design.
- Autoplay does not guarantee playback. Test important clips with the default setting, where you press play to start them.

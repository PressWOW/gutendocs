import fs from 'node:fs';
import path from 'node:path';
import { discoverBlocks } from '../../blocks/index.js';
import { loadConfig } from '../../config/index.js';
import { COMMAND_HELP_TEXT } from '../help.js';
import { assertSafeAncestors, lstatKind } from './skill.js';

const BLOCK_SLUG_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const THEME_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const scaffoldError = (stage, message, extra = {}) => Object.assign(new Error(message), { stage, ...extra });
const titleFromSlug = (slug) => slug.split('-').map((p) => p[0].toUpperCase() + p.slice(1)).join(' ');
const wpVar = (group, slug) => `var(--wp--preset--${group}--${slug})`;

function assertCleanTarget(projectRoot, relativeParent, parentDir, slug) {
  assertSafeAncestors(projectRoot, relativeParent.split('/').filter(Boolean), {
    stage: 'scaffold',
    target: slug,
    hint: `Replace or remove the conflicting path under "${relativeParent}" before scaffolding.`,
  });

  const targetDir = path.join(parentDir, slug);
  const targetKind = lstatKind(targetDir);
  if (targetKind !== 'missing') {
    const label = targetKind === 'symlink' ? 'a symbolic link' : targetKind === 'dir' ? 'a directory' : 'a file';
    throw scaffoldError('scaffold', `Target "${relativeParent}/${slug}" already exists (${label}); refusing to overwrite.`, {
      path: targetDir,
      target: slug,
      hint: 'Choose a different slug or remove the existing target first.',
    });
  }

  if (lstatKind(parentDir) === 'dir') {
    const match = fs.readdirSync(parentDir).find((entry) => entry.toLowerCase() === slug.toLowerCase());
    if (match) {
      throw scaffoldError(
        'scaffold',
        `Target "${relativeParent}/${slug}" collides with existing "${relativeParent}/${match}" (case-insensitive match).`,
        {
          path: path.join(parentDir, match),
          target: slug,
          hint: 'Choose a distinct slug to avoid case-insensitive filesystem collisions.',
        },
      );
    }
  }

  return targetDir;
}

function writeScaffoldFiles(targetDir, files) {
  fs.mkdirSync(targetDir, { recursive: true });
  try {
    for (const { relPath, content } of files) {
      const destPath = path.join(targetDir, ...relPath.split('/'));
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, content, { encoding: 'utf8', flag: 'wx' });
    }
  } catch (err) {
    fs.rmSync(targetDir, { recursive: true, force: true });
    throw err;
  }
}

function validateSlug(kind, slug) {
  const isBlock = kind === 'block';
  const re = isBlock ? BLOCK_SLUG_RE : THEME_SLUG_RE;
  if (!re.test(slug)) {
    const detail = isBlock
      ? 'must start with a lowercase letter and contain only lowercase ASCII letters, digits, and interior hyphens'
      : 'expected lowercase ASCII letters, digits, and interior hyphens';
    throw scaffoldError('scaffold', `Invalid ${kind} slug "${slug}": ${detail}.`, {
      target: slug,
      hint: isBlock ? 'Use a lowercase block slug starting with a letter, such as "hint" or "feature-box".' : 'Use a lowercase theme slug such as "docs-editorial" or "my-theme".',
    });
  }
  if (!isBlock && slug === 'gutendocs') {
    throw scaffoldError('scaffold', 'Theme slug "gutendocs" is reserved for the bundled default theme.', {
      target: slug,
      hint: 'Choose a custom theme slug (or customize the bundled theme in the WordPress Site Editor).',
    });
  }
  if (WINDOWS_RESERVED_RE.test(slug)) {
    throw scaffoldError('scaffold', `Invalid ${kind} slug "${slug}": reserved Windows device name.`, {
      target: slug,
      hint: `Choose a non-reserved ${kind} slug.`,
    });
  }
}

function themeStyleHeader(slug, title, description, tags) {
  return `/*
Theme Name: ${title}
Description: ${description}
Requires at least: 6.6
Tested up to: 6.9
Requires PHP: 7.4
Version: 0.1.0
Text Domain: ${slug}
Tags: ${tags}
*/
`;
}

// Shared layout & slot CSS; avoids `>` child combinators for WP_Theme_JSON safety.
function buildThemeCss(c, extra = []) {
  return [
    '*, *::before, *::after { box-sizing: border-box; }',
    ...extra,
    `.site-header { border-top: 4px solid ${c.accent}; border-bottom: 1px solid ${c.border}; background: ${c.surface}; }`,
    '.site-header-inner, .site-footer-inner { max-width: 64rem; margin: 0 auto; padding: 1rem 1.25rem; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.75rem 1.25rem; }',
    '.site-nav ul { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 0.5rem 1.25rem; }',
    `.site-nav a { color: ${c.muted}; text-decoration: none; }`,
    `.site-nav a:hover, .site-nav a[aria-current="page"], .site-nav .current_page_item a { color: ${c.accent}; font-weight: 600; }`,
    '.site-main { flex: 1 0 auto; width: 100%; max-width: 46rem; margin: 0 auto; padding: 2rem 1.25rem 3rem; }',
    `.site-toc { margin-top: 2rem; padding: 1rem 1.25rem; border: 1px solid ${c.border}; border-radius: 6px; background: ${c.surface}; font-size: ${c.fontSm}; }`,
    '.site-toc ol { margin: 0.5rem 0 0; padding-left: 1.25rem; }',
    '[data-gutendocs]:empty, [data-gutendocs][hidden], .site-toc:has([data-gutendocs="toc"]:is(:empty, [hidden])) { display: none; }',
    `.gd-heading-anchor { margin-inline-start: 0.35rem; color: ${c.muted}; text-decoration: none; }`,
    '.gd-heading-anchor::after { content: "#"; }',
    `.gd-search-trigger { padding: 0.375rem 0.75rem; border: 1px solid ${c.borderStrong}; border-radius: 6px; background: ${c.bg}; color: ${c.fg}; font: inherit; font-size: ${c.fontSm}; cursor: pointer; }`,
    `.gd-search-dialog { width: min(38rem, calc(100vw - 2rem)); max-height: 80vh; padding: 0; border: 1px solid ${c.borderStrong}; border-radius: 8px; background: ${c.bg}; color: ${c.fg}; }`,
    `.gd-search-dialog::backdrop { background: ${c.backdrop}; }`,
    `.gd-search-controls { display: flex; gap: 0.5rem; padding: 0.75rem; border-bottom: 1px solid ${c.border}; }`,
    `.gd-search-input { flex: 1; padding: 0.5rem; border: 1px solid ${c.borderStrong}; border-radius: 6px; font: inherit; }`,
    '.gd-search-results { padding: 0.5rem 0.75rem; overflow-y: auto; max-height: 24rem; }',
    '.gd-search-result-link { display: block; padding: 0.5rem; color: inherit; text-decoration: none; border-radius: 6px; }',
    `.gd-search-result-link:hover { background: ${c.surface}; }`,
    `.site-footer { border-top: 1px solid ${c.border}; background: ${c.surface}; color: ${c.muted}; font-size: ${c.fontSm}; }`,
  ];
}

function buildBlockFiles(slug) {
  const title = titleFromSlug(slug);
  const blockName = `site/${slug}`;
  const cssClass = `wp-block-site-${slug}`;
  const titleLabel = JSON.stringify(`${title} title`);

  const blockJson = `${JSON.stringify({
    apiVersion: 3,
    name: blockName,
    title,
    category: 'text',
    attributes: { title: { type: 'string', default: '' } },
    gutendocs: { directive: slug },
  }, null, 2)}\n`;

  const renderPhp = `<?php
defined( 'ABSPATH' ) || exit;

$title = isset( $attributes['title'] ) ? (string) $attributes['title'] : '';
?>
<aside <?php echo get_block_wrapper_attributes(); ?>>
<?php if ( '' !== $title ) : ?>
\t<strong><?php echo esc_html( $title ); ?></strong>
<?php endif; ?>
<?php echo $content; ?>
</aside>
`;

  const editorJs = `(() => {
  const { createElement: h } = wp.element;
  const { InnerBlocks, useBlockProps } = wp.blockEditor;

  wp.blocks.registerBlockType(${JSON.stringify(blockName)}, {
    edit: ({ attributes, setAttributes }) =>
      h(
        'aside',
        useBlockProps(),
        h('input', {
          type: 'text',
          'aria-label': ${titleLabel},
          placeholder: ${titleLabel},
          value: attributes.title || '',
          onChange: (event) => setAttributes({ title: event.target.value }),
        }),
        h(InnerBlocks),
      ),
    save: () => h(InnerBlocks.Content),
  });
})();
`;

  const styleCss = `.${cssClass} {
  margin: 1.5rem 0;
  padding: 1rem 1.25rem;
  border-left: 4px solid currentColor;
  background: rgba(127, 127, 127, 0.08);
}
.${cssClass} > strong { display: block; margin-bottom: 0.5rem; }
.${cssClass} > input[type="text"] { display: block; width: 100%; margin-bottom: 0.5rem; font: inherit; font-weight: 700; }
`;

  return [
    { relPath: 'block.json', content: blockJson },
    { relPath: 'render.php', content: renderPhp },
    { relPath: 'editor.js', content: editorJs },
    { relPath: 'style.css', content: styleCss },
  ];
}

function buildBlockThemeFiles(slug) {
  const title = titleFromSlug(slug);
  const clr = (name) => wpVar('color', name);
  const fs = (name) => wpVar('font-size', name);

  const themeCss = buildThemeCss(
    {
      bg: clr('base'),
      surface: clr('surface'),
      fg: clr('contrast'),
      muted: clr('muted'),
      accent: clr('accent'),
      border: clr('border'),
      borderStrong: clr('border-strong'),
      backdrop: 'rgba(28, 25, 23, 0.45)',
      fontSm: fs('sm'),
    },
    [
      'body { margin: 0; }',
      '.wp-site-blocks { min-height: 100vh; display: flex; flex-direction: column; }',
      `.site-title a { color: ${clr('contrast')}; text-decoration: none; }`,
    ],
  ).join(' ');

  const themeJson = `${JSON.stringify({
    $schema: 'https://schemas.wp.org/wp/6.6/theme.json',
    version: 3,
    settings: {
      appearanceTools: true,
      useRootPaddingAwareAlignments: true,
      layout: { contentSize: '46rem', wideSize: '64rem' },
      color: {
        defaultPalette: false,
        defaultGradients: false,
        defaultDuotone: false,
        palette: [
          ['base', 'Base', '#faf8f5'],
          ['surface', 'Surface', '#f1ede6'],
          ['contrast', 'Contrast', '#1c1917'],
          ['muted', 'Muted', '#57534e'],
          ['accent', 'Accent', '#0f766e'],
          ['accent-strong', 'Accent Strong', '#115e59'],
          ['border', 'Border', '#d6d3cd'],
          ['border-strong', 'Border Strong', '#78716c'],
        ].map(([s, name, color]) => ({ slug: s, name, color })),
      },
      typography: {
        defaultFontSizes: false,
        dropCap: false,
        fontFamilies: [
          { slug: 'sans', name: 'System Sans', fontFamily: 'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif' },
          { slug: 'mono', name: 'System Mono', fontFamily: 'ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, monospace' },
        ],
        fontSizes: [
          ['sm', 'Small', '0.875rem'],
          ['base', 'Base', '1rem'],
          ['lg', 'Large', '1.25rem'],
          ['xl', 'Extra Large', '1.5rem'],
          ['xxl', '2X Large', '2rem'],
        ].map(([s, name, size]) => ({ slug: s, name, size })),
      },
    },
    styles: {
      color: { background: clr('base'), text: clr('contrast') },
      typography: { fontFamily: wpVar('font-family', 'sans'), fontSize: fs('base'), lineHeight: '1.65' },
      elements: {
        link: { color: { text: clr('accent') }, ':hover': { color: { text: clr('accent-strong') } } },
        heading: { color: { text: clr('contrast') }, typography: { fontWeight: '650', lineHeight: '1.25' } },
        h1: { typography: { fontSize: fs('xxl') } },
        h2: { typography: { fontSize: fs('xl') } },
        h3: { typography: { fontSize: fs('lg') } },
      },
      blocks: {
        'core/site-title': { typography: { fontSize: fs('lg'), fontWeight: '700' } },
        'core/code': {
          color: { background: clr('surface') },
          border: { color: clr('border'), width: '1px', style: 'solid', radius: '6px' },
          typography: { fontFamily: wpVar('font-family', 'mono'), fontSize: fs('sm') },
        },
      },
      css: themeCss,
    },
    templateParts: [
      { name: 'header', title: 'Header', area: 'header' },
      { name: 'footer', title: 'Footer', area: 'footer' },
    ],
  }, null, 2)}\n`;

  const headerHtml = `<!-- wp:group {"className":"site-header-inner","layout":{"type":"flex","flexWrap":"wrap","justifyContent":"space-between","verticalAlignment":"center"}} -->
<div class="wp-block-group site-header-inner">
<!-- wp:site-title {"level":0,"className":"site-title"} /-->
<!-- wp:navigation {"overlayMenu":"never","className":"site-nav","layout":{"type":"flex","flexWrap":"wrap"}} -->
<!-- wp:page-list /-->
<!-- /wp:navigation -->
<!-- wp:html -->
<div class="site-search" data-gutendocs="search" data-pagefind-ignore></div>
<!-- /wp:html -->
</div>
<!-- /wp:group -->
`;

  const footerHtml = `<!-- wp:group {"className":"site-footer-inner","layout":{"type":"flex","flexWrap":"wrap","justifyContent":"space-between","verticalAlignment":"center"}} -->
<div class="wp-block-group site-footer-inner">
<!-- wp:site-title {"level":0,"className":"site-footer-title"} /-->
<!-- wp:paragraph {"className":"site-footer-note"} -->
<p class="site-footer-note">Built with Gutendocs</p>
<!-- /wp:paragraph -->
</div>
<!-- /wp:group -->
`;

  const singularHtml = `<!-- wp:template-part {"slug":"header","tagName":"header","className":"site-header"} /-->

<!-- wp:group {"tagName":"main","className":"site-main","layout":{"type":"constrained"}} -->
<main class="wp-block-group site-main">
<!-- wp:group {"tagName":"article","className":"site-article","layout":{"type":"constrained"}} -->
<article class="wp-block-group site-article">
<!-- wp:post-title {"level":1,"className":"site-article-title"} /-->
<!-- wp:post-content {"className":"gd-heading-anchors","layout":{"type":"constrained"}} /-->
</article>
<!-- /wp:group -->
<!-- wp:html -->
<aside class="site-toc" aria-label="On this page" data-pagefind-ignore>
<nav class="site-toc-nav" aria-label="Table of contents" data-gutendocs="toc"></nav>
</aside>
<!-- /wp:html -->
</main>
<!-- /wp:group -->

<!-- wp:template-part {"slug":"footer","tagName":"footer","className":"site-footer"} /-->
`;

  const indexHtml = `<!-- wp:template-part {"slug":"header","tagName":"header","className":"site-header"} /-->

<!-- wp:group {"tagName":"main","className":"site-main","layout":{"type":"constrained"}} -->
<main class="wp-block-group site-main">
<!-- wp:heading {"level":1,"className":"gd-archive-title"} -->
<h1 class="wp-block-heading gd-archive-title">Documentation</h1>
<!-- /wp:heading -->
<!-- wp:query {"queryId":1,"query":{"perPage":50,"pages":0,"offset":0,"postType":"post","order":"desc","orderBy":"date","inherit":true}} -->
<div class="wp-block-query">
<!-- wp:post-template -->
<!-- wp:group {"tagName":"article","className":"site-list-item","layout":{"type":"default"}} -->
<article class="wp-block-group site-list-item">
<!-- wp:post-title {"isLink":true,"level":2} /-->
<!-- wp:post-excerpt {"moreText":""} /-->
</article>
<!-- /wp:group -->
<!-- /wp:post-template -->
<!-- wp:query-no-results -->
<!-- wp:paragraph -->
<p>No documents published yet.</p>
<!-- /wp:paragraph -->
<!-- /wp:query-no-results -->
</div>
<!-- /wp:query -->
</main>
<!-- /wp:group -->

<!-- wp:template-part {"slug":"footer","tagName":"footer","className":"site-footer"} /-->
`;

  return [
    { relPath: 'style.css', content: themeStyleHeader(slug, title, 'Minimal block theme for Gutendocs.', 'full-site-editing, one-column, documentation') },
    { relPath: 'theme.json', content: themeJson },
    { relPath: 'parts/header.html', content: headerHtml },
    { relPath: 'parts/footer.html', content: footerHtml },
    { relPath: 'templates/singular.html', content: singularHtml },
    { relPath: 'templates/index.html', content: indexHtml },
  ];
}

function buildClassicThemeFiles(slug) {
  const title = titleFromSlug(slug);
  const styleCss = `${themeStyleHeader(slug, title, 'Minimal classic PHP theme for Gutendocs.', 'one-column, documentation')}\n${buildThemeCss(
    {
      bg: '#ffffff',
      surface: '#f8fafc',
      fg: '#0f172a',
      muted: '#475569',
      accent: '#3730a3',
      border: '#e2e8f0',
      borderStrong: '#64748b',
      backdrop: 'rgba(15, 23, 42, 0.45)',
      fontSm: '0.875rem',
    },
    [
      'body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; background: #ffffff; color: #0f172a; font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.65; }',
      'a { color: #3730a3; }',
      'a:hover { color: #312e81; }',
      '.screen-reader-text { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }',
      '.skip-link.screen-reader-text:focus { position: fixed; top: 0.75rem; left: 0.75rem; z-index: 100; width: auto; height: auto; margin: 0; padding: 0.5rem 0.875rem; clip-path: none; background: #3730a3; color: #ffffff; border-radius: 6px; text-decoration: none; }',
      '.site-title { font-size: 1.25rem; font-weight: 700; color: #0f172a; text-decoration: none; }',
      '.site-nav ul ul { margin-left: 0.75rem; }',
      '.site-article-title { margin: 0 0 1.25rem; font-size: 2rem; line-height: 1.2; }',
      '.entry-content img { max-width: 100%; height: auto; }',
      '.entry-content pre { padding: 1rem 1.25rem; overflow-x: auto; border: 1px solid #e2e8f0; border-radius: 6px; background: #f8fafc; font-family: ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, monospace; font-size: 0.875rem; }',
    ],
  ).join('\n')}\n`;

  const functionsPhp = `<?php
defined( 'ABSPATH' ) || exit;

add_action( 'after_setup_theme', static function (): void {
\tforeach ( array( 'title-tag', 'post-thumbnails', 'wp-block-styles', 'responsive-embeds', 'editor-styles' ) as $feature ) {
\t\tadd_theme_support( $feature );
\t}
\tadd_theme_support( 'html5', array( 'style', 'script', 'caption', 'gallery' ) );
\tadd_editor_style( 'style.css' );
} );

add_action( 'wp_enqueue_scripts', static function (): void {
\twp_enqueue_style( '${slug}-style', get_stylesheet_uri(), array(), (string) ( wp_get_theme()->get( 'Version' ) ?: '0.1.0' ) );
} );
`;

  const indexPhp = `<?php
defined( 'ABSPATH' ) || exit;

$pages_nav = wp_list_pages( array( 'title_li' => '', 'echo' => false, 'sort_column' => 'menu_order,post_title' ) );
?><!doctype html>
<html <?php language_attributes(); ?>>
<head>
<meta charset="<?php bloginfo( 'charset' ); ?>">
<meta name="viewport" content="width=device-width, initial-scale=1">
<?php wp_head(); ?>
</head>
<body <?php body_class(); ?>>
<?php wp_body_open(); ?>
<a class="skip-link screen-reader-text" href="#main-content" data-pagefind-ignore>Skip to content</a>
<header class="site-header" data-pagefind-ignore>
\t<div class="site-header-inner">
\t\t<a class="site-title" href="<?php echo esc_url( home_url( '/' ) ); ?>"><?php echo esc_html( get_bloginfo( 'name' ) ); ?></a>
\t\t<?php if ( is_string( $pages_nav ) && '' !== trim( $pages_nav ) ) : ?>
\t\t<nav class="site-nav" aria-label="Pages"><ul><?php echo $pages_nav; ?></ul></nav>
\t\t<?php endif; ?>
\t\t<div class="site-search" data-gutendocs="search" data-pagefind-ignore></div>
\t</div>
</header>
<main id="main-content" class="site-main">
<?php if ( have_posts() ) : ?>
\t<?php if ( is_singular() ) : ?>
\t\t<?php while ( have_posts() ) : the_post(); ?>
\t\t<article <?php post_class( 'site-article' ); ?>>
\t\t\t<h1 class="site-article-title"><?php the_title(); ?></h1>
\t\t\t<?php if ( has_post_thumbnail() ) : ?><figure class="site-featured-image"><?php the_post_thumbnail( 'full' ); ?></figure><?php endif; ?>
\t\t\t<div class="entry-content gd-heading-anchors"><?php the_content(); ?></div>
\t\t</article>
\t\t<aside class="site-toc" aria-label="On this page" data-pagefind-ignore>
\t\t\t<nav class="site-toc-nav" aria-label="Table of contents" data-gutendocs="toc"></nav>
\t\t</aside>
\t\t<?php endwhile; ?>
\t<?php else : ?>
\t\t<div class="site-list">
\t\t<?php while ( have_posts() ) : the_post(); ?>
\t\t<article <?php post_class( 'site-list-item' ); ?>>
\t\t\t<h2><a href="<?php echo esc_url( get_permalink() ); ?>"><?php the_title(); ?></a></h2>
\t\t\t<?php the_excerpt(); ?>
\t\t</article>
\t\t<?php endwhile; ?>
\t\t</div>
\t<?php endif; ?>
<?php else : ?>
\t<p class="site-empty">No documents found.</p>
<?php endif; ?>
</main>
<footer class="site-footer" data-pagefind-ignore>
\t<div class="site-footer-inner"><span><?php echo esc_html( get_bloginfo( 'name' ) ); ?></span></div>
</footer>
<?php wp_footer(); ?>
</body>
</html>
`;

  return [
    { relPath: 'style.css', content: styleCss },
    { relPath: 'functions.php', content: functionsPhp },
    { relPath: 'index.php', content: indexPhp },
  ];
}

export function parseScaffoldArgs(args = []) {
  const rootUsage = 'Usage: gutendocs scaffold block <slug> | theme <slug> --type=classic|block';
  if (args.length === 0) throw scaffoldError('cli', 'Missing subcommand for "scaffold".', { hint: rootUsage });
  const [kind, ...rest] = args;
  if (kind === '-h' || kind === '--help') return { help: true };
  if (kind !== 'block' && kind !== 'theme') {
    throw scaffoldError('cli', `Unknown "scaffold" subcommand "${kind}".`, { hint: rootUsage });
  }

  const usage = kind === 'block'
    ? 'Usage: gutendocs scaffold block <slug>'
    : 'Usage: gutendocs scaffold theme <slug> --type=classic|block';
  let slug = null;
  let type = null;

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '-h' || arg === '--help') return { help: true };
    if (kind === 'theme' && (arg === '--type' || arg.startsWith('--type='))) {
      if (type !== null) throw scaffoldError('cli', 'Duplicate "--type" option for "scaffold theme".', { hint: usage });
      const value = arg === '--type' ? rest[++i] : arg.slice('--type='.length);
      if (!value || (arg === '--type' && value.startsWith('-'))) {
        throw scaffoldError('cli', 'Missing value for "--type" (expected "classic" or "block").', { hint: usage });
      }
      if (value !== 'classic' && value !== 'block') {
        throw scaffoldError('cli', `Invalid "--type" value "${value}": expected "classic" or "block".`, { hint: usage });
      }
      type = value;
    } else if (arg.startsWith('-')) {
      throw scaffoldError('cli', `Unknown option for "scaffold ${kind}": ${arg}`, { hint: usage });
    } else if (slug !== null) {
      throw scaffoldError('cli', `Unexpected extra argument for "scaffold ${kind}": ${arg}`, { hint: usage });
    } else {
      slug = arg;
    }
  }

  if (!slug) throw scaffoldError('cli', `Missing ${kind} slug for "scaffold ${kind}".`, { hint: usage });
  if (kind === 'theme' && !type) {
    throw scaffoldError('cli', 'Missing required "--type" option (expected "classic" or "block").', { hint: usage });
  }
  return kind === 'block' ? { help: false, kind, slug } : { help: false, kind, slug, type };
}

export function scaffoldBlock({ slug, cwd = process.cwd() } = {}) {
  validateSlug('block', slug);
  const config = loadConfig(cwd);
  const targetDir = assertCleanTarget(config.projectRoot, config.relativePaths.blocks, config.paths.blocks, slug);

  const registry = discoverBlocks({ blocks: config.paths.blocks });
  const existingDirective = registry.directives.get(slug);
  if (existingDirective) {
    throw scaffoldError(
      'scaffold',
      `Directive slug "${slug}" is already reserved or registered by "${existingDirective.name}".`,
      { target: slug, hint: 'Choose a unique lowercase slug that does not collide with built-in or existing directives.' },
    );
  }

  const blockName = `site/${slug}`;
  if (registry.blocks.has(blockName)) {
    throw scaffoldError('scaffold', `Block "${blockName}" is already registered in this project.`, {
      target: blockName,
      hint: 'Choose a different block slug.',
    });
  }

  const handleBase = blockName.replace('/', '-');
  const handleCollision = [...registry.blocks.values()].find((plugin) => plugin.name.replace('/', '-') === handleBase);
  if (handleCollision) {
    throw scaffoldError(
      'scaffold',
      `Block "${blockName}" collides with WordPress asset handle "${handleBase}" used by "${handleCollision.name}".`,
      { target: blockName, hint: 'Choose a different block slug.' },
    );
  }

  const files = buildBlockFiles(slug);
  writeScaffoldFiles(targetDir, files);
  return {
    kind: 'block',
    slug,
    name: blockName,
    targetDir,
    relativeDir: `${config.relativePaths.blocks}/${slug}`,
    created: files.map((f) => f.relPath),
  };
}

export function scaffoldTheme({ slug, type, cwd = process.cwd() } = {}) {
  validateSlug('theme', slug);
  if (type !== 'classic' && type !== 'block') {
    throw scaffoldError('cli', `Invalid theme type "${type}": expected "classic" or "block".`, {
      hint: 'Usage: gutendocs scaffold theme <slug> --type=classic|block',
    });
  }

  const config = loadConfig(cwd);
  const targetDir = assertCleanTarget(config.projectRoot, config.relativePaths.themes, config.paths.themes, slug);
  const files = type === 'block' ? buildBlockThemeFiles(slug) : buildClassicThemeFiles(slug);
  writeScaffoldFiles(targetDir, files);
  return {
    kind: 'theme',
    type,
    slug,
    targetDir,
    relativeDir: `${config.relativePaths.themes}/${slug}`,
    created: files.map((f) => f.relPath),
  };
}

export async function runScaffoldCommand({ args = [], cwd = process.cwd(), stdout = process.stdout } = {}) {
  const parsed = parseScaffoldArgs(args);
  if (parsed.help) {
    stdout.write(COMMAND_HELP_TEXT.scaffold);
    return null;
  }

  const result = parsed.kind === 'block'
    ? scaffoldBlock({ slug: parsed.slug, cwd })
    : scaffoldTheme({ slug: parsed.slug, type: parsed.type, cwd });
  const heading = result.kind === 'block'
    ? `Scaffolded custom block "${result.name}"`
    : `Scaffolded ${result.type} theme "${result.slug}"`;
  const nextStep = result.kind === 'block'
    ? `use :::${result.slug}[Title] in Markdown`
    : `set "theme": "${result.slug}" in gutendocs.json`;

  stdout.write(`${heading} in ${result.relativeDir}/\n`);
  stdout.write(`Created: ${result.created.join(', ')}\n`);
  stdout.write(`Next: ${nextStep}, then run "gutendocs check" and "gutendocs build"\n`);
  return result;
}

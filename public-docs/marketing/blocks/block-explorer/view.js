(() => {
  'use strict';

  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const TOKEN_RE =
    /^(?:#+ [^:\n]+|::::\w*|:::\w*|::button|```\w*)|:comment\[.*?\]|:tooltip\[.*?\]|\[.*?\]|"[^"]+"|^\d+\./gm;
  const MARK_SVG =
    '<svg class="gd-explorer__mark" viewBox="0 0 32 32" width="44" height="44" role="img" aria-label="Gutendocs"><path fill="#afe3ff" d="M1 3l13 5v22L1 25zm17 5 13-5v9l-13 5zm0 13 13-5v9l-13 5z"/></svg>';

  const EXAMPLES = {
    Callout: [
      ':::tip[Start here]\nThis page takes about five minutes.\n:::',
      '<div class="gd-explorer__callout" role="note"><strong>Start here</strong>This page takes about five minutes.</div>',
    ],
    Tabs: [
      '::::tabs\n:::tab {"label":"npm","key":"npm"}\n`npm install`\n:::\n:::tab {"label":"pnpm","key":"pnpm"}\n`pnpm install`\n:::\n::::',
      '<div class="gd-explorer__tools" role="group" aria-label="Package manager"><button type="button" aria-pressed="true">npm</button><button type="button" aria-pressed="false">pnpm</button></div><code class="gd-explorer__package">npm install</code>',
    ],
    Steps: [
      ':::steps\n1. Open the app.\n2. Create your first project.\n3. Invite your team.\n:::',
      '<ol><li>Open the app.</li><li>Create your first project.</li><li>Invite your team.</li></ol>',
    ],
    Code: [
      '```sh title="Terminal"\nnpm install\n```',
      '<div class="gd-explorer__terminal"><div><span>Terminal</span><span class="gd-explorer__term-status" role="status" aria-live="polite"></span><button type="button">Copy</button></div><code>npm install</code></div>',
    ],
    Tooltip: [
      'Open the workspace:tooltip[The folder that holds your project.].',
      '<p>Open the <button type="button" class="gd-explorer__term">workspace</button><span role="tooltip">The folder that holds your project.</span>.</p>',
    ],
    Columns: [
      '::::columns\n:::column\n### Writers\n\nWrite the draft here.\n:::\n\n:::column\n### Reviewers\n\nLeave comments here.\n:::\n::::',
      '<div class="gd-explorer__columns"><div><strong>Writers</strong>Write the draft here.</div><div><strong>Reviewers</strong>Leave comments here.</div></div>',
    ],
    Cards: [
      '::::cards\n:::card {"title":"First steps","href":"start.md"}\nSet up your project.\n:::\n:::card {"title":"Agent skill","href":"agent.md"}\nConnect your editor.\n:::\n::::',
      '<div class="gd-explorer__cards"><a href="https://docs.gutendocs.com/getting-started/"><strong>First steps</strong>Set up your project.</a><a href="https://docs.gutendocs.com/write-pages/agent-skill/"><strong>Agent skill</strong>Connect your editor.</a></div>',
    ],
    'Custom block': [
      ':::hint[Keep media nearby]\nSave images beside your page.\n:::',
      '<div class="gd-explorer__callout is-hint" role="note"><strong>Keep media nearby</strong>Save images beside your page.</div>',
    ],
    'WordPress core blocks': [
      '![Gutendocs](mark.svg)\n\n## Start here\n\nAsk your team lead before you change a published page.\n\n> Every change gets a second pair of eyes.\n\n| Who | Owns |\n| --- | --- |\n| Writers | The words |\n| Reviewers | The sign-off |\n\n:::group\n## Your first week\n\nRead this handbook, then shadow one publish.\n:::',
      MARK_SVG +
        '<h3>Start here</h3><p>Ask your team lead before you change a published page.</p><blockquote>Every change gets a second pair of eyes.</blockquote><table><thead><tr><th scope="col">Who</th><th scope="col">Owns</th></tr></thead><tbody><tr><td>Writers</td><td>The words</td></tr><tr><td>Reviewers</td><td>The sign-off</td></tr></tbody></table><div class="group"><strong>Your first week</strong>Read this handbook, then shadow one publish.</div>',
    ],
  };

  function highlight(node, text) {
    node.textContent = '';
    let start = 0;
    for (const match of text.matchAll(TOKEN_RE)) {
      const token = document.createElement(match[0][0] === '[' || match[0][0] === '"' ? 'i' : 'b');
      token.textContent = match[0];
      node.append(text.slice(start, match.index), token);
      start = match.index + match[0].length;
    }
    node.append(text.slice(start));
  }

  function initExplorer(root, instanceIndex) {
    const picker = root.querySelector('.gd-explorer__choices');
    const syntax = root.querySelector('.gd-explorer__syntax');
    const render = root.querySelector('.gd-explorer__render');
    const coreNote = root.querySelector('.gd-explorer__core');
    const customLink = root.querySelector('.gd-explorer__custom');
    if (!picker || !syntax || !render) return;

    const buttons = Array.from(picker.querySelectorAll('button'));

    picker.addEventListener('click', (event) => {
      const btn = event.target.closest('button[data-gd-example]');
      const name = btn?.dataset.gdExample;
      if (!name || !EXAMPLES[name]) return;

      const [source, html] = EXAMPLES[name];
      buttons.forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
      highlight(syntax, source);
      render.innerHTML = html;
      if (coreNote) coreNote.hidden = name !== 'WordPress core blocks';
      if (customLink) customLink.hidden = name !== 'Custom block';

      if (name === 'Tooltip') {
        const term = render.querySelector('.gd-explorer__term');
        const tip = render.querySelector('[role="tooltip"]');
        if (term && tip) {
          tip.id = `gd-explorer-def-${instanceIndex}`;
          term.setAttribute('aria-describedby', tip.id);
          const clear = () => term.classList.remove('dismissed');
          term.addEventListener('keydown', (e) => e.key === 'Escape' && term.classList.add('dismissed'));
          term.addEventListener('focus', clear);
          term.addEventListener('pointerenter', clear);
          term.addEventListener('click', clear);
        }
      }

      if (!reduced.matches && typeof syntax.animate === 'function') {
        const frames = [{ opacity: 0.3, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }];
        syntax.animate(frames, { duration: 330, easing: 'ease-out' });
        render.animate(frames, { duration: 330, easing: 'ease-out' });
      }
    });

    render.addEventListener('click', (event) => {
      const tabBtn = event.target.closest('.gd-explorer__tools button');
      if (tabBtn) {
        const group = tabBtn.parentElement;
        const pkg = render.querySelector('.gd-explorer__package');
        Array.from(group.children).forEach((b) => b.setAttribute('aria-pressed', String(b === tabBtn)));
        if (pkg) pkg.textContent = `${tabBtn.textContent} install`;
        return;
      }
      if (event.target.closest('.gd-explorer__terminal button')) {
        const code = render.querySelector('.gd-explorer__terminal code');
        const status = render.querySelector('.gd-explorer__term-status');
        if (code && status && window.gdCopy) window.gdCopy(code, status);
      }
    });
  }

  const init = () =>
    document.querySelectorAll('.gd-explorer-studio').forEach((el, idx) => initExplorer(el, idx + 1));

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();

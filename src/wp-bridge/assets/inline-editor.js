/**
 * Gutendocs Inline Tooltips & Comments - Gutenberg RichText Formats & Popovers
 */
/* global wp */
(() => {
  'use strict';

  const { registerFormatType, insertObject, applyFormat, removeFormat, remove, useAnchor } = wp.richText;
  const { RichTextToolbarButton } = wp.blockEditor;
  const { Popover, TextControl, SelectControl, Button } = wp.components;
  const { createElement: el, Fragment, useEffect, useRef, useState } = wp.element;
  const { __ } = wp.i18n;

  const FORMAT = 'gutendocs/tooltip';
  const COMMENT_FORMAT = 'gutendocs/comment';
  const ICONS = ['info', 'help', 'warning', 'tip'];
  const ICON_OPTIONS = ICONS.map((value) => ({ value, label: __(value[0].toUpperCase() + value.slice(1), 'gutendocs') }));

  const singleLine = (raw) => String(raw ?? '').replace(/\r?\n/g, ' ');
  const safeIcon = (raw) => (ICONS.includes(raw) ? raw : 'info');
  const decodeAttr = (raw) => {
    try {
      return singleLine(decodeURIComponent(raw || ''));
    } catch {
      return singleLine(raw || '');
    }
  };
  const BLOCKED_FORMATS = new Set(['core/link', 'core/code']);
  const sameBlocked = (a, b) =>
    a.type === b.type && (a.type !== 'core/link' || a.attributes?.url === b.attributes?.url);
  const isInsideBlocked = (formats, i) => {
    const before = typeof i === 'number' && formats?.[i - 1];
    const after = before && formats[i];
    return Boolean(after && before.some((f) => BLOCKED_FORMATS.has(f.type) && after.some((g) => sameBlocked(f, g))));
  };
  const insideBlocked = ({ formats, start, end }) =>
    isInsideBlocked(formats, start) || (end !== start && isInsideBlocked(formats, end));

  function InlineControl({
    icon, title, label, placeholder, value, onChange, extra, preview,
    contentRef, formatSettings, isActive, isDisabled, open, setOpen, onFocus, onToolbarClick, onApply, onRemove,
  }) {
    const anchor = useAnchor({ editableContentElement: contentRef?.current, settings: { ...formatSettings, isActive } });
    const close = () => {
      setOpen(false);
      onFocus();
    };
    const onSubmit = (e) => {
      e.preventDefault();
      const cleaned = singleLine(value);
      if (!cleaned.trim()) return;
      onApply(cleaned);
      close();
    };
    const onKeyDown = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    return el(
      Fragment,
      null,
      el(RichTextToolbarButton, { icon, title, onClick: onToolbarClick, isActive: open || isActive, isDisabled, disabled: isDisabled }),
      open &&
        el(
          Popover,
          { anchor, placement: 'bottom-start', offset: 8, shift: true, focusOnMount: 'firstElement', className: 'gd-tooltip-popover', onClose: close },
          el(
            'form',
            { className: 'gd-tooltip-popover__form', onSubmit, onKeyDown },
            el(TextControl, { label, value, placeholder, onChange, __nextHasNoMarginBottom: true }),
            extra,
            el(
              'div',
              { className: 'gd-tooltip-popover__actions' },
              el(Button, { type: 'submit', variant: 'primary', size: 'compact', disabled: !value.trim() }, __('Apply', 'gutendocs')),
              isActive &&
                el(Button, { type: 'button', variant: 'tertiary', isDestructive: true, size: 'compact', onClick: () => { onRemove(); close(); } }, __('Remove', 'gutendocs')),
            ),
          ),
        ),
      !open &&
        preview?.note &&
        el(
          Popover,
          { anchor: preview.anchor || anchor, placement: 'top', offset: 8, shift: true, focusOnMount: false, animate: false },
          el('span', { role: 'tooltip', style: { display: 'block', padding: '6px 10px', maxWidth: '20rem', whiteSpace: 'normal', overflowWrap: 'anywhere' } }, preview.note),
        ),
    );
  }

  function TooltipEdit({ value, onChange, onFocus, isObjectActive, activeObjectAttributes, contentRef }) {
    const activeKey = isObjectActive ? `${value.start}:${activeObjectAttributes?.tip ?? ''}:${activeObjectAttributes?.icon ?? ''}` : null;
    const [open, setOpen] = useState(false);
    const [text, setText] = useState('');
    const [icon, setIcon] = useState('info');
    const insertPosRef = useRef(value.end ?? value.text.length);
    const isDisabled = !isObjectActive && insideBlocked(value);

    const openWith = (attrs) => {
      setText(attrs ? decodeAttr(attrs.tip) : '');
      setIcon(attrs ? safeIcon(attrs.icon) : 'info');
      setOpen(true);
    };

    // Unwrap any blocked format (link or inline code) applied across a tooltip marker.
    useEffect(() => {
      if (!value.text?.includes('\uFFFC')) return;
      let next = null;
      for (let i = value.text.indexOf('\uFFFC'); i !== -1; i = value.text.indexOf('\uFFFC', i + 1)) {
        if (value.replacements[i]?.type === FORMAT && value.formats[i]?.some((f) => BLOCKED_FORMATS.has(f.type))) {
          next ??= value.formats.slice();
          const kept = value.formats[i].filter((f) => !BLOCKED_FORMATS.has(f.type));
          next[i] = kept.length ? kept : undefined;
        }
      }
      if (next) onChange({ ...value, formats: next });
    }, [value, onChange]);

    // Sync draft/popover on tooltip selection and reopen if clicked again after Escape.
    useEffect(() => {
      if (!isObjectActive) return setOpen(false);
      openWith(activeObjectAttributes);
      const node = contentRef?.current;
      if (!node) return;
      const onClick = (e) => e.target?.closest?.('span.gd-tooltip') && openWith(activeObjectAttributes);
      node.addEventListener('click', onClick, true);
      return () => node.removeEventListener('click', onClick, true);
    }, [contentRef, isObjectActive, activeKey]);

    const onToolbarClick = () => {
      if (isDisabled) return;
      insertPosRef.current = value.end ?? value.start ?? value.text.length;
      openWith(isObjectActive ? activeObjectAttributes : null);
    };
    const onApply = (cleaned) => {
      const replacement = { type: FORMAT, attributes: { tip: encodeURIComponent(cleaned), icon: safeIcon(icon) } };
      if (isObjectActive && typeof value.start === 'number') {
        const replacements = value.replacements.slice();
        replacements[value.start] = replacement;
        onChange({ ...value, replacements, start: value.start + 1, end: value.start + 1 });
      } else {
        const pos = Math.max(0, Math.min(insertPosRef.current, value.text.length));
        onChange(insertObject(value, replacement, pos, pos));
      }
    };

    return el(InlineControl, {
      icon: 'info-outline', title: __('Tooltip', 'gutendocs'), label: __('Tooltip text', 'gutendocs'),
      placeholder: __('Explain this term...', 'gutendocs'), value: text, onChange: setText,
      extra: el(SelectControl, { label: __('Icon', 'gutendocs'), value: icon, options: ICON_OPTIONS, onChange: setIcon, __nextHasNoMarginBottom: true }),
      contentRef, formatSettings: settings, isActive: isObjectActive, isDisabled, open, setOpen, onFocus, onToolbarClick, onApply,
      onRemove: () => typeof value.start === 'number' && onChange(remove(value, value.start, value.start + 1)),
    });
  }

  const commentAt = (formats, i) => formats?.[i]?.find((f) => f.type === COMMENT_FORMAT);

  function commentBounds(value) {
    let idx = value.start ?? 0;
    let fmt = commentAt(value.formats, idx) || (idx > 0 ? commentAt(value.formats, --idx) : null);
    if (!fmt && value.end > value.start) {
      for (idx = value.start; idx < value.end && !(fmt = commentAt(value.formats, idx)); idx++);
    }
    if (!fmt) return null;
    const note = fmt.attributes?.comment;
    let start = idx;
    let end = idx + 1;
    while (start > 0 && commentAt(value.formats, start - 1)?.attributes?.comment === note) start--;
    while (end < value.text.length && commentAt(value.formats, end)?.attributes?.comment === note) end++;
    return { start, end, comment: note };
  }

  function hoistCommentBeforeCode(value, start, end) {
    let formats = null;
    for (let i = start; i < end; i++) {
      const list = value.formats?.[i];
      const ci = list?.findIndex((f) => f.type === COMMENT_FORMAT) ?? -1;
      const ki = list?.findIndex((f) => f.type === 'core/code') ?? -1;
      if (ki !== -1 && ci > ki) {
        formats ??= value.formats.slice();
        formats[i] = list.slice();
        formats[i].splice(ki, 0, formats[i].splice(ci, 1)[0]);
      }
    }
    return formats ? { ...value, formats } : value;
  }

  function CommentEdit({ value, onChange, onFocus, isActive, activeAttributes, contentRef }) {
    const [open, setOpen] = useState(false);
    const [note, setNote] = useState('');
    const [hovered, setHovered] = useState(null);
    const [dismissed, setDismissed] = useState(null);
    const rangeRef = useRef(null);
    const isDisabled = !isActive && !(value.end > value.start && value.text.slice(value.start, value.end).trim());
    const onTooltip = value.replacements?.[value.start]?.type === FORMAT && value.end === value.start + 1;
    const activeBounds = isActive ? commentBounds(value) : null;
    const activeNote = isActive ? decodeAttr(activeAttributes?.comment ?? activeBounds?.comment) : '';
    const commentKey = isActive && activeNote.trim() ? `${activeBounds?.start ?? ''}:${activeAttributes?.comment ?? ''}` : null;

    useEffect(() => {
      if (!commentKey || dismissed !== commentKey) setDismissed(null);
    }, [commentKey]);

    useEffect(() => {
      const doc = contentRef?.current?.ownerDocument;
      if (open || !doc) return setHovered(null);
      const onOver = (e) => {
        if (e.pointerType === 'touch') return;
        if (e.target.closest?.('.gd-tooltip')) return setHovered(null);
        const span = e.target.closest?.('span.gd-comment[data-gd-comment]');
        const text = span ? decodeAttr(span.getAttribute('data-gd-comment')) : '';
        if (text.trim()) setHovered({ anchor: span, note: text });
      };
      const onOut = (e) => {
        if (e.pointerType === 'touch') return;
        setHovered((cur) => {
          if (!cur || !cur.anchor.contains(e.target)) return cur;
          const to = e.relatedTarget;
          return to && cur.anchor.contains(to) && !to.closest?.('.gd-tooltip') ? cur : null;
        });
      };
      const onKey = (e) => {
        if (e.key !== 'Escape') return;
        setHovered(null);
        if (commentKey) setDismissed(commentKey);
      };
      const onBlur = () => setHovered(null);
      doc.addEventListener('pointerover', onOver);
      doc.addEventListener('pointerout', onOut);
      doc.addEventListener('keydown', onKey);
      if (doc !== document) document.addEventListener('keydown', onKey);
      doc.defaultView?.addEventListener('blur', onBlur);
      return () => {
        doc.removeEventListener('pointerover', onOver);
        doc.removeEventListener('pointerout', onOut);
        doc.removeEventListener('keydown', onKey);
        if (doc !== document) document.removeEventListener('keydown', onKey);
        doc.defaultView?.removeEventListener('blur', onBlur);
      };
    }, [contentRef, open, commentKey]);

    const onToolbarClick = () => {
      if (isDisabled) return;
      rangeRef.current = activeBounds ?? { start: value.start, end: value.end };
      setNote(isActive ? activeNote : '');
      setHovered(null);
      setOpen(true);
    };
    const onApply = (cleaned) => {
      const target = (isActive && commentBounds(value)) || rangeRef.current;
      if (!target || target.end <= target.start) return;
      const next = applyFormat(value, { type: COMMENT_FORMAT, attributes: { comment: encodeURIComponent(cleaned) } }, target.start, target.end);
      onChange(hoistCommentBeforeCode(next, target.start, target.end));
    };
    const onRemove = () => {
      const target = commentBounds(value) ?? rangeRef.current;
      if (target && target.end > target.start) onChange(removeFormat(value, COMMENT_FORMAT, target.start, target.end));
    };

    const preview = hovered?.anchor?.isConnected ? hovered : commentKey && !onTooltip && dismissed !== commentKey ? { note: activeNote } : null;

    return el(InlineControl, {
      icon: 'admin-comments', title: __('Comment', 'gutendocs'), label: __('Comment text', 'gutendocs'),
      placeholder: __('Add an internal note...', 'gutendocs'), value: note, onChange: setNote, preview,
      contentRef, formatSettings: commentSettings, isActive, isDisabled, open, setOpen, onFocus, onToolbarClick, onApply, onRemove,
    });
  }

  const settings = {
    name: FORMAT, title: __('Tooltip', 'gutendocs'), tagName: 'span', className: 'gd-tooltip',
    attributes: { tip: 'data-gd-tip', icon: 'data-gd-icon' }, edit: TooltipEdit,
  };
  const commentSettings = {
    name: COMMENT_FORMAT, title: __('Comment', 'gutendocs'), tagName: 'span', className: 'gd-comment',
    attributes: { comment: 'data-gd-comment' }, edit: CommentEdit,
  };

  registerFormatType(FORMAT, settings);
  registerFormatType(COMMENT_FORMAT, commentSettings);
})();

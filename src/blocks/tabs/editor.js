(() => {
  const { createContext, createElement: h, useEffect, useRef, useState } = wp.element;
  const { InnerBlocks, useBlockProps, useInnerBlocksProps } = wp.blockEditor;
  const { createBlock } = wp.blocks;
  const { useDispatch, useSelect } = wp.data;

  const TabsContext =
    window.__gutendocsTabsContext || (window.__gutendocsTabsContext = createContext(null));

  wp.blocks.registerBlockType('gutendocs/tabs', {
    variations: [
      {
        name: 'default',
        title: 'Tabs',
        icon: 'table-row-after',
        isDefault: true,
        innerBlocks: [
          ['gutendocs/tab', { label: 'Tab 1' }, [['core/paragraph']]],
          ['gutendocs/tab', { label: 'Tab 2' }, [['core/paragraph']]],
        ],
        scope: ['inserter'],
      },
    ],
    edit({ clientId }) {
      const { tabBlocks, selectedTabId, selectedDirectTabId } = useSelect(
        (select) => {
          const editor = select('core/block-editor');
          const inner = editor.getBlocks(clientId) || [];
          const tabs = inner.every((block) => block.name === 'gutendocs/tab')
            ? inner
            : inner.filter((block) => block.name === 'gutendocs/tab');
          const selectedId = editor.getSelectedBlockClientId();
          let activeFromSelection = null;
          let directTabId = null;
          for (const tab of tabs) {
            if (tab.clientId === selectedId) {
              activeFromSelection = tab.clientId;
              directTabId = tab.clientId;
              break;
            }
            if (editor.hasSelectedInnerBlock(tab.clientId, true)) {
              activeFromSelection = tab.clientId;
              break;
            }
          }
          return {
            tabBlocks: tabs,
            selectedTabId: activeFromSelection,
            selectedDirectTabId: directTabId,
          };
        },
        [clientId],
      );

      const { insertBlock, selectBlock, updateBlockAttributes } = useDispatch('core/block-editor');
      const [lastActiveId, setLastActiveId] = useState(null);
      const tabControlRefs = useRef(new Map());
      const focusFrameRef = useRef(null);
      const keyboardNavTabIdRef = useRef(null);

      useEffect(() => {
        if (selectedTabId && selectedTabId !== lastActiveId) {
          setLastActiveId(selectedTabId);
        }
      }, [selectedTabId, lastActiveId]);

      useEffect(
        () => () => {
          if (focusFrameRef.current !== null && typeof window !== 'undefined' && window.cancelAnimationFrame) {
            window.cancelAnimationFrame(focusFrameRef.current);
            focusFrameRef.current = null;
          }
        },
        [],
      );

      const hasLastActive = Boolean(
        lastActiveId && tabBlocks.some((tab) => tab.clientId === lastActiveId),
      );
      const activeTabId =
        selectedTabId || (hasLastActive ? lastActiveId : tabBlocks[0]?.clientId ?? null);

      const blockProps = useBlockProps({ className: 'gd-tabs' });
      const { children, ...innerProps } = useInnerBlocksProps(blockProps, {
        allowedBlocks: ['gutendocs/tab'],
        renderAppender: false,
        __experimentalCaptureToolbars: true,
      });

      function activateTab(tabId, shouldFocusControl) {
        setLastActiveId(tabId);
        selectBlock(tabId, null);
        keyboardNavTabIdRef.current = shouldFocusControl ? tabId : null;
        if (focusFrameRef.current !== null && typeof window !== 'undefined' && window.cancelAnimationFrame) {
          window.cancelAnimationFrame(focusFrameRef.current);
          focusFrameRef.current = null;
        }
        if (shouldFocusControl && typeof window !== 'undefined' && window.requestAnimationFrame) {
          focusFrameRef.current = window.requestAnimationFrame(() => {
            focusFrameRef.current = null;
            const target = tabControlRefs.current.get(tabId);
            if (target && typeof target.focus === 'function') {
              target.focus();
            }
          });
        }
      }

      function handleTabKeyDown(event, index) {
        if (!tabBlocks.length) return;
        const listEl = event.currentTarget.closest('.gd-tabs__list');
        const step =
          listEl && window.getComputedStyle?.(listEl)?.direction === 'rtl' ? -1 : 1;
        let nextIndex = null;
        if (event.key === 'ArrowRight') nextIndex = (index + step + tabBlocks.length) % tabBlocks.length;
        else if (event.key === 'ArrowLeft') nextIndex = (index - step + tabBlocks.length) % tabBlocks.length;
        else if (event.key === 'Home') nextIndex = 0;
        else if (event.key === 'End') nextIndex = tabBlocks.length - 1;
        if (nextIndex === null) return;
        event.preventDefault();
        event.stopPropagation();
        activateTab(tabBlocks[nextIndex].clientId, true);
      }

      function handleAddTab() {
        const nextNumber = tabBlocks.length + 1;
        const newTab = createBlock(
          'gutendocs/tab',
          { label: 'Tab ' + nextNumber },
          [createBlock('core/paragraph')],
        );
        insertBlock(newTab, tabBlocks.length, clientId, true);
        setLastActiveId(newTab.clientId);
      }

      const tabItems = tabBlocks.map((tab, index) => {
        const placeholder = 'Tab ' + (index + 1);
        const rawLabel = typeof tab.attributes?.label === 'string' ? tab.attributes.label : '';
        const displayLabel = rawLabel.trim() || placeholder;
        const isActive = tab.clientId === activeTabId;

        if (isActive) {
          return h(
            'div',
            {
              key: tab.clientId,
              className: 'gd-tabs__tab gd-tabs__tab--active',
              'data-active': 'true',
              onClick: (event) => {
                setLastActiveId(tab.clientId);
                if (selectedDirectTabId !== tab.clientId) {
                  selectBlock(tab.clientId, null);
                }
                if (event.target === event.currentTarget) {
                  const input = tabControlRefs.current.get(tab.clientId);
                  if (input && typeof input.focus === 'function') {
                    input.focus();
                  }
                }
              },
            },
            h(
              'span',
              { className: 'gd-tabs__label-sizer', 'aria-hidden': 'true' },
              (rawLabel || placeholder) + '\u200b',
            ),
            h('input', {
              ref: (el) => {
                if (el) tabControlRefs.current.set(tab.clientId, el);
                else tabControlRefs.current.delete(tab.clientId);
              },
              type: 'text',
              size: 1,
              className: 'gd-tabs__label-input',
              'aria-label': 'Tab ' + (index + 1) + ' label',
              placeholder,
              value: rawLabel,
              onMouseDown: () => {
                keyboardNavTabIdRef.current = null;
              },
              onChange: (event) => {
                keyboardNavTabIdRef.current = null;
                updateBlockAttributes(tab.clientId, { label: event.target.value });
              },
              onFocus: () => {
                setLastActiveId(tab.clientId);
                if (selectedDirectTabId !== tab.clientId) {
                  selectBlock(tab.clientId, null);
                }
              },
              onBlur: () => {
                if (keyboardNavTabIdRef.current === tab.clientId) {
                  keyboardNavTabIdRef.current = null;
                }
              },
              onKeyDown: (event) => {
                if (
                  keyboardNavTabIdRef.current === tab.clientId &&
                  !event.ctrlKey &&
                  !event.metaKey &&
                  !event.altKey &&
                  !event.shiftKey &&
                  (event.key === 'ArrowLeft' ||
                    event.key === 'ArrowRight' ||
                    event.key === 'Home' ||
                    event.key === 'End')
                ) {
                  handleTabKeyDown(event, index);
                  return;
                }
                if (event.key === 'Escape') {
                  keyboardNavTabIdRef.current = tab.clientId;
                  event.stopPropagation();
                  return;
                }
                if (event.key === 'Enter') {
                  event.preventDefault();
                }
                if (
                  event.key === 'Backspace' ||
                  event.key === 'Delete' ||
                  event.key === 'ArrowLeft' ||
                  event.key === 'ArrowRight'
                ) {
                  event.stopPropagation();
                }
              },
            }),
          );
        }

        return h(
          'button',
          {
            key: tab.clientId,
            ref: (el) => {
              if (el) tabControlRefs.current.set(tab.clientId, el);
              else tabControlRefs.current.delete(tab.clientId);
            },
            type: 'button',
            className: 'gd-tabs__tab',
            'aria-pressed': 'false',
            onClick: () => activateTab(tab.clientId, false),
            onKeyDown: (event) => handleTabKeyDown(event, index),
          },
          displayLabel,
        );
      });

      const tabBar = h(
        'div',
        { className: 'gd-tabs__list', role: 'toolbar', 'aria-label': 'Tabs' },
        tabItems,
        h(
          'button',
          {
            type: 'button',
            className: 'gd-tabs__add',
            'aria-label': 'Add tab',
            title: 'Add tab',
            onClick: handleAddTab,
          },
          '+',
        ),
      );

      return h(
        'div',
        innerProps,
        h(TabsContext.Provider, { value: activeTabId }, tabBar, children),
      );
    },
    save: () => h(InnerBlocks.Content),
  });
})();

import type { Extension } from '@codemirror/state';
import type { EditorView, Panel } from '@codemirror/view';
import { drawSelection, showPanel } from '@codemirror/view';
import { getCM, Vim, vim, type CodeMirror } from '@replit/codemirror-vim';

import { parseVimMappings, type VimMapping } from './vimMappings';
import { timerCaretBlink } from './caretBlink';

type VimStatusPlugin = {
  updateStatus: () => void;
};

const readVimStatusPlugin = (cm: CodeMirror): VimStatusPlugin | null => {
  const plugin = cm.state.vimPlugin;
  if (
    plugin !== null
    && typeof plugin === 'object'
    && 'updateStatus' in plugin
    && typeof plugin.updateStatus === 'function'
  ) {
    return plugin;
  }
  return null;
};

const bottomVimStatusPanel = (view: EditorView): Panel => {
  const dom = document.createElement('div');
  dom.className = 'cm-vim-panel';

  const cm = getCM(view);
  if (!cm) {
    return { top: false, dom };
  }

  cm.state.statusbar = dom;
  // external: https://github.com/replit/codemirror-vim The Vim package exposes a top status panel, so the bottom panel reuses its updater.
  readVimStatusPlugin(cm)?.updateStatus();

  return {
    top: false,
    dom,
    destroy() {
      if (cm.state.statusbar === dom) {
        cm.state.statusbar = null;
      }
    },
  };
};

export function createVimModeExtensions(enabled: boolean | undefined): Extension[] {
  if (!enabled) {
    return [];
  }

  return [vim(), showPanel.of(bottomVimStatusPanel), drawSelection(), timerCaretBlink()];
}

let appliedSource: string | null = null;
let applied: VimMapping[] = [];

export function syncVimMappings(source: string): void {
  if (source === appliedSource) return;
  for (const mapping of applied) {
    Vim.unmap(mapping.lhs, mapping.context);
  }
  const { mappings } = parseVimMappings(source);
  for (const mapping of mappings) {
    if (mapping.recursive) {
      Vim.map(mapping.lhs, mapping.rhs, mapping.context);
    } else {
      Vim.noremap(mapping.lhs, mapping.rhs, mapping.context);
    }
  }
  applied = mappings;
  appliedSource = source;
}

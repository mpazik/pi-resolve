import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AutocompleteProviderFactory } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, Editor, type EditorTheme, type TUI } from "@earendil-works/pi-tui";
import type { WorkspaceFixture } from "./workspace.mock.ts";

/** Stands in for fd, which CI does not install. Pi's provider filters and ranks the paths. */
const FD = `#!/bin/sh
cd "$2" || exit 1
find . -mindepth 1 -type d ! -path './bin*' | sed 's|^\\./||; s|$|/|'
find . -type f ! -path './bin/*' | sed 's|^\\./||'
`;

export async function createPromptEditor(workspace: WorkspaceFixture) {
  await workspace.writeFiles({ "bin/fd": FD });
  const fd = join(workspace.root, "bin/fd");
  await chmod(fd, 0o755);
  const plain = (text: string) => text;
  const theme: EditorTheme = {
    borderColor: plain,
    selectList: { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain },
  };
  const tui = { requestRender() {}, terminal: { rows: 40, columns: 100 } } as unknown as TUI;
  const editor = new Editor(tui, theme);
  let provider: Parameters<AutocompleteProviderFactory>[0] = new CombinedAutocompleteProvider([], workspace.root, fd);
  editor.setAutocompleteProvider(provider);
  return {
    ui: {
      addAutocompleteProvider(factory: AutocompleteProviderFactory) {
        provider = factory(provider);
        editor.setAutocompleteProvider(provider);
      },
    },
    type(text: string) {
      for (const character of text) editor.handleInput(character);
    },
    async pick(query: string) {
      this.type(query);
      for (let attempts = 0; attempts < 200 && !editor.isShowingAutocomplete(); attempts++) await delay(10);
      // Let the request for the last typed character replace earlier suggestions.
      await delay(150);
      editor.handleInput("\t");
    },
    backspace(count: number) {
      for (let index = 0; index < count; index++) editor.handleInput("\x7f");
    },
    submit() {
      const text = editor.getText().trim();
      editor.setText("");
      return text;
    },
  };
}

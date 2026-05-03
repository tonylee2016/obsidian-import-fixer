const { Plugin, Notice, Modal, PluginSettingTab, Setting } = require('obsidian');

// Set to true to log per-link decisions to the developer console.
const DEBUG = false;
const log = (...args) => { if (DEBUG) console.log('[ImportFixer]', ...args); };

const DEFAULT_SETTINGS = {
  skipConfirmation: false,
};

// ───────────────────────────────────────────────────────────────
// Confirmation modal
// ───────────────────────────────────────────────────────────────
class ConfirmModal extends Modal {
  constructor(app, title, message, onResult) {
    super(app);
    this.title = title;
    this.message = message;
    this.onResult = onResult;
    this.result = false;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h3', { text: this.title });
    contentEl.createEl('p', { text: this.message });

    const buttons = contentEl.createDiv({ cls: 'modal-button-container' });

    const cancelBtn = buttons.createEl('button', { text: 'Cancel' });
    cancelBtn.addEventListener('click', () => { this.result = false; this.close(); });

    const okBtn = buttons.createEl('button', { text: 'Continue', cls: 'mod-warning' });
    okBtn.addEventListener('click', () => { this.result = true; this.close(); });
  }

  onClose() {
    this.contentEl.empty();
    this.onResult(this.result);
  }
}

// ───────────────────────────────────────────────────────────────
// Settings tab
// ───────────────────────────────────────────────────────────────
class ImportFixerSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName('Skip confirmation prompts')
      .setDesc('Run destructive commands (Repair broken resource links, Auto-fix) without asking for confirmation. Off by default.')
      .addToggle(t => t
        .setValue(this.plugin.settings.skipConfirmation)
        .onChange(async (value) => {
          this.plugin.settings.skipConfirmation = value;
          await this.plugin.saveSettings();
        }));
  }
}

module.exports = class ImportFixer extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.addSettingTab(new ImportFixerSettingTab(this.app, this));

    // Returns a promise that resolves to true (proceed) or false (cancel).
    // Skips the modal entirely if the user has opted in via settings.
    const confirm = (title, message) => new Promise((resolve) => {
      if (this.settings.skipConfirmation) { resolve(true); return; }
      new ConfirmModal(this.app, title, message, resolve).open();
    });

    // ─────────────────────────────────────────────────────────────
    // Helpers — pure transforms or async ops on note content
    // ─────────────────────────────────────────────────────────────

    // 1) Strip embedded ![[...]] images from inside [...](url) link text
    const cleanLinkTextInContent = (content) => {
      let changed = 0;
      const out = content.replace(
        /\[([^\]]*?)!\[\[[^\]]*\]\]([^\]]*?)\]\((https?:\/\/[^)]+)\)/g,
        (_m, a, b, url) => { changed++; return `[${a}${b}](${url})`; }
      );
      return { content: out, changed };
    };

    // 2) Shrink small UI/icon images by appending |48 to wiki-link embeds
    //    whose filename matches known icon patterns. Random-hash content
    //    image names don't match — content stays untouched.
    const ICON_WIDTH = 48;
    const ICON_PATTERNS = [
      // Favicons / touch icons / logo
      /^touch\.[a-z]+$/i,
      /^apple[-_]touch[-_]icon[^\/]*$/i,
      /^favicon[^\/]*$/i,
      /^logo[.\-_][^\/]*$/i,

      // Generic icon/emoji prefixes
      /^ico[-_][^\/]*$/i,
      /^icon[-_][^\/]*$/i,
      /^emoji[-_]?[a-z0-9_]*\.[a-z]+$/i,

      // Avatars / profile pictures (Reddit, Twitter, Medium, GitHub, Zhihu)
      /^avatar[^\/]*$/i,
      /^default[-_]?(avatar|profile)[^\/]*$/i,
      /^profile[-_](image|pic|photo)[^\/]*$/i,
      /^gravatar[^\/]*$/i,
      /^octocat[^\/]*$/i,

      // Reddit-specific UI
      /^communityIcon[^\/]*$/i,
      /^image_widget[^\/]*$/i,
      /^svg_\d+\.svg$/i,
      /^renderTimingPixel[^\/]*$/i,

      // Zhihu / Chinese blog UI
      /^embedded\.svg$/i,
      /^zhihu[-_][^\/]*$/i,

      // Twitter/X
      /^verified[^\/]*$/i,

      // Stack Overflow
      /^flair[^\/]*$/i,

      // Tracking / spacer / placeholder pixels
      /^(spacer|pixel|1x1|clear|transparent|blank|placeholder)\.[a-z]+$/i,

      // Loading indicators
      /^(loading|loader|spinner)[^\/]*$/i,

      // Common single-word UI element filenames
      /^(arrow|chevron|bullet|dot|bg|bar|line|left|right|up|down|prev|next|star|check|cross|tick|caret|plus|minus|close|center|top|bottom|divider|separator|corner|border|frame|tab|header|footer)[-_]?[a-z0-9]*\.[a-z]+$/i,
    ];
    const isIconFilename = (fname) => ICON_PATTERNS.some(re => re.test(fname));

    const shrinkIconsInContent = (content) => {
      let changed = 0;
      const out = content.replace(/!\[\[([^\]]+)\]\]/g, (full, inner) => {
        if (inner.includes('|')) return full;            // already constrained
        const fname = decodeURIComponent(inner.split('/').pop());
        if (!isIconFilename(fname)) return full;
        changed++;
        return `![[${inner}|${ICON_WIDTH}]]`;
      });
      return { content: out, changed };
    };

    // 3) Repair broken ![[…/X.resources/file.ext]] links by re-pointing to
    //    whichever res_*.resources folder actually contains the referenced
    //    files. Async — needs vault access.
    const repairResourceLinksInContent = async (vault, noteFolder, content) => {
      const resourcesBase = `${noteFolder}/_resources`;
      let baseListing;
      try { baseListing = await vault.adapter.list(resourcesBase); }
      catch (e) { return { content, fixed: 0, foldersRemapped: 0, noResourcesFolder: true }; }

      // Build index: filename -> [folder name, ...]
      const index = new Map();
      for (const folderPath of baseListing.folders) {
        let inner;
        try { inner = await vault.adapter.list(folderPath); } catch (e) { continue; }
        for (const f of inner.files) {
          const base = f.split('/').pop();
          if (!index.has(base)) index.set(base, []);
          index.get(base).push(folderPath.split('/').pop());
        }
      }

      const linkRe = /!\[\[((?:\.\/)?_resources\/)([^\/\]]+\.resources)\/([^\]\|]+?)((?:\|[^\]]*)?)\]\]/g;
      const brokenByFolder = new Map();
      const links = [];
      let m;
      while ((m = linkRe.exec(content)) !== null) {
        links.push({ prefix: m[1], folder: m[2], file: m[3], suffix: m[4] });
      }

      for (const l of links) {
        const folderExists = await vault.adapter.exists(`${resourcesBase}/${l.folder}`);
        if (!folderExists) {
          if (!brokenByFolder.has(l.folder)) brokenByFolder.set(l.folder, new Set());
          brokenByFolder.get(l.folder).add(decodeURIComponent(l.file).split('/').pop());
        }
      }

      const remap = new Map();
      for (const [oldFolder, files] of brokenByFolder) {
        const votes = new Map();
        for (const fname of files) {
          for (const c of (index.get(fname) || [])) votes.set(c, (votes.get(c) || 0) + 1);
        }
        if (votes.size === 0) continue;
        const best = [...votes.entries()].sort((a, b) => b[1] - a[1])[0];
        log(`${oldFolder} → ${best[0]} (${best[1]}/${files.size} files matched)`);
        remap.set(oldFolder, best[0]);
      }

      let fixed = 0;
      const out = content.replace(linkRe, (full, prefix, folder, file, suffix) => {
        if (remap.has(folder)) { fixed++; return `![[${prefix}${remap.get(folder)}/${file}${suffix}]]`; }
        return full;
      });

      return { content: out, fixed, foldersRemapped: remap.size, noResourcesFolder: false };
    };

    // ─────────────────────────────────────────────────────────────
    // Commands
    // ─────────────────────────────────────────────────────────────

    this.addCommand({
      id: 'strip-embedded-icons',
      name: 'Strip embedded icons',
      editorCallback: (editor) => {
        const selected = editor.getSelection();
        if (!selected) return;
        const { content } = cleanLinkTextInContent(selected);
        editor.replaceSelection(content);
      }
    });

    this.addCommand({
      id: 'repair-resource-links',
      name: 'Repair broken resource links in current note',
      callback: async () => {
        const f = this.app.workspace.getActiveFile();
        if (!f) { new Notice('No active file'); return; }
        const orig = await this.app.vault.read(f);
        const r = await repairResourceLinksInContent(this.app.vault, f.parent.path, orig);
        if (r.noResourcesFolder) { new Notice('No _resources folder found'); return; }
        if (r.fixed === 0) { new Notice('No broken links to repair'); return; }

        const ok = await confirm(
          'Repair broken resource links',
          `Rewrite ${r.fixed} link(s) across ${r.foldersRemapped} folder(s) in "${f.name}"? This modifies the note in place — back up your vault if you haven't.`
        );
        if (!ok) { new Notice('Cancelled'); return; }

        await this.app.vault.modify(f, r.content);
        new Notice(`✅ Repaired ${r.fixed} link(s) across ${r.foldersRemapped} folder(s)`);
      }
    });

    this.addCommand({
      id: 'shrink-icons-current',
      name: 'Shrink small UI icons in current note',
      callback: async () => {
        const f = this.app.workspace.getActiveFile();
        if (!f) { new Notice('No active file'); return; }
        const orig = await this.app.vault.read(f);
        const { content, changed } = shrinkIconsInContent(orig);
        if (changed > 0) await this.app.vault.modify(f, content);
        new Notice(`✅ Shrunk ${changed} icon(s)`);
      }
    });

    // Auto-fix: run safe transforms on the current note in order.
    //   1. Repair broken resource links  (so step 2 sees correct paths)
    //   2. Shrink small UI icons          (add |48 to icon-pattern embeds)
    // (Strip embedded icons is selection-only and not run automatically.)
    this.addCommand({
      id: 'auto-fix-current',
      name: 'Auto-fix current note (repair + shrink)',
      callback: async () => {
        const f = this.app.workspace.getActiveFile();
        if (!f) { new Notice('No active file'); return; }
        let content = await this.app.vault.read(f);

        const r = await repairResourceLinksInContent(this.app.vault, f.parent.path, content);
        content = r.content;
        const repaired = r.fixed;

        const s = shrinkIconsInContent(content);
        content = s.content;
        const shrunk = s.changed;

        if (repaired === 0 && shrunk === 0) { new Notice('Nothing to fix'); return; }

        const ok = await confirm(
          'Auto-fix current note',
          `Repair ${repaired} broken link(s) and shrink ${shrunk} icon(s) in "${f.name}"? This modifies the note in place.`
        );
        if (!ok) { new Notice('Cancelled'); return; }

        await this.app.vault.modify(f, content);
        log(`auto-fix: repaired=${repaired} shrunk=${shrunk}`);
        new Notice(`✅ Auto-fix: repaired ${repaired}, shrunk ${shrunk}`);
      }
    });

  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

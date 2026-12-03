/**
 * The id of an app command.
 */
export type AppCommandId =
  | 'graph.switch1'
  | 'graph.switch2'
  | 'graph.switch3'
  | 'graph.switch4'
  | 'graph.switch5'
  | 'graph.switch6'
  | 'graph.switch7'
  | 'graph.switch8'
  | 'graph.switch9'
  | 'pinned.open1'
  | 'pinned.open2'
  | 'pinned.open3'
  | 'pinned.open4'
  | 'pinned.open5'
  | 'pinned.open6'
  | 'pinned.open7'
  | 'pinned.open8'
  | 'pinned.open9'
  | 'pinned.open10'
  | 'nav.today'
  | 'nav.allNotes'
  | 'nav.attachments'
  | 'allNotes.sortByTitle'
  | 'allNotes.sortByUpdated'
  | 'allNotes.reverseOrder'
  | 'nav.wiki'
  | 'wiki.switchLanguage'
  | 'nav.tasks'
  | 'note.new'
  | 'note.openInNewWindow'
  | 'note.find'
  | 'note.findNext'
  | 'note.findPrevious'
  | 'chat.open'
  | 'chat.new'
  | 'history.back'
  | 'history.forward'
  | 'palette.open'
  | 'note.togglePin'
  | 'note.togglePrivate'
  | 'note.showDetails'
  | 'note.publishGist'
  | 'note.attachFile'
  | 'note.copyDeepLink'
  | 'note.copyPath'
  | 'note.print'
  | 'note.random'
  | 'template.insert'
  | 'outline.jumpToHeading'
  | 'template.new'
  | 'note.listen'
  | 'note.regenerateAudio'
  | 'note.toggleKeepAudio'
  | 'audioMemo.toggle'
  | 'theme.toggle'
  | 'sidebar.toggle'
  | 'settings.open'
  | 'whatsNew.show'
  | 'update.check'
  | 'shortcuts.show'
  | 'semantic.enable'
  | 'index.rebuild'
  | 'dev.toggleDevtools'

/**
 * How the palette, the native menu, and the keybindings present a command.
 */
export interface CommandDeclaration {
  /**
   * Palette display title.
   */
  readonly title: string
  /**
   * Extra match terms for palette filtering.
   */
  readonly keywords?: readonly string[] | undefined
  /**
   * Keymap-registry binding (app scope), e.g. `Mod-d`.
   */
  readonly keybinding?: string | undefined
}

/**
 * A command declaration with its id.
 */
export interface Command extends CommandDeclaration {
  /**
   * Stable id, e.g. `nav.today`.
   */
  readonly id: AppCommandId
}

const graphSwitchKeywords = ['graph', 'workspace', 'switch', 'recent'] as const
// ⌘1–⌘0 open the pinned notes in this fork, in their sidebar order; the graph
// switches keep their commands and lose the keys.
const pinnedNoteKeywords = ['pinned', 'note', 'open', 'sidebar'] as const

/**
 * The declarations of the app commands, in palette order.
 */
export const APP_COMMANDS = {
  'graph.switch1': {
    title: 'Switch to Graph 1',
    keywords: graphSwitchKeywords,
  },
  'graph.switch2': {
    title: 'Switch to Graph 2',
    keywords: graphSwitchKeywords,
  },
  'graph.switch3': {
    title: 'Switch to Graph 3',
    keywords: graphSwitchKeywords,
  },
  'graph.switch4': {
    title: 'Switch to Graph 4',
    keywords: graphSwitchKeywords,
  },
  'graph.switch5': {
    title: 'Switch to Graph 5',
    keywords: graphSwitchKeywords,
  },
  'graph.switch6': {
    title: 'Switch to Graph 6',
    keywords: graphSwitchKeywords,
  },
  'graph.switch7': {
    title: 'Switch to Graph 7',
    keywords: graphSwitchKeywords,
  },
  'graph.switch8': {
    title: 'Switch to Graph 8',
    keywords: graphSwitchKeywords,
  },
  'graph.switch9': {
    title: 'Switch to Graph 9',
    keywords: graphSwitchKeywords,
  },
  'pinned.open1': {
    title: 'Open Pinned Note 1',
    keywords: pinnedNoteKeywords,
    keybinding: 'Mod-1',
  },
  'pinned.open2': {
    title: 'Open Pinned Note 2',
    keywords: pinnedNoteKeywords,
    keybinding: 'Mod-2',
  },
  'pinned.open3': {
    title: 'Open Pinned Note 3',
    keywords: pinnedNoteKeywords,
    keybinding: 'Mod-3',
  },
  'pinned.open4': {
    title: 'Open Pinned Note 4',
    keywords: pinnedNoteKeywords,
    keybinding: 'Mod-4',
  },
  'pinned.open5': {
    title: 'Open Pinned Note 5',
    keywords: pinnedNoteKeywords,
    keybinding: 'Mod-5',
  },
  'pinned.open6': {
    title: 'Open Pinned Note 6',
    keywords: pinnedNoteKeywords,
    keybinding: 'Mod-6',
  },
  'pinned.open7': {
    title: 'Open Pinned Note 7',
    keywords: pinnedNoteKeywords,
    keybinding: 'Mod-7',
  },
  'pinned.open8': {
    title: 'Open Pinned Note 8',
    keywords: pinnedNoteKeywords,
    keybinding: 'Mod-8',
  },
  'pinned.open9': {
    title: 'Open Pinned Note 9',
    keywords: pinnedNoteKeywords,
    keybinding: 'Mod-9',
  },
  'pinned.open10': {
    title: 'Open Pinned Note 10',
    keywords: pinnedNoteKeywords,
    keybinding: 'Mod-0',
  },
  'nav.today': {
    title: 'Go to Today',
    keywords: ['daily', 'now'],
    keybinding: 'Mod-d',
  },
  'nav.allNotes': {
    title: 'All Notes',
    keywords: ['notes', 'list', 'browse', 'library'],
    keybinding: 'Mod-Shift-a',
  },
  'nav.attachments': {
    title: 'Attachments',
    keywords: ['all attachments', 'media', 'images', 'photos', 'gallery', 'pdf', 'video', 'audio'],
    keybinding: 'Mod-Shift-m',
  },
  // The sort-by commands set an absolute order (repeatable), unlike a header
  // click, which toggles.
  'allNotes.sortByTitle': {
    title: 'Sort Notes by Title',
    keywords: ['all notes', 'order', 'alphabetical', 'name', 'subject'],
  },
  'allNotes.sortByUpdated': {
    title: 'Sort Notes by Last Updated',
    keywords: ['all notes', 'order', 'recent', 'modified', 'newest'],
  },
  'allNotes.reverseOrder': {
    title: 'Reverse Note Order',
    keywords: ['all notes', 'sort', 'ascending', 'descending', 'oldest'],
  },
  'nav.wiki': {
    title: 'Wiki',
    keywords: ['knowledge', 'claims', 'sources', 'topics', 'certified', 'translation'],
    keybinding: 'Mod-Shift-w',
  },
  // No default keybinding: the palette and the note sidebar's language
  // switch keep it reachable.
  'wiki.switchLanguage': {
    title: 'Switch Wiki Language',
    keywords: ['wiki', 'translation', 'language', 'english', 'chinese', '中文'],
  },
  'nav.tasks': {
    title: 'Tasks',
    keywords: ['todo', 'todos', 'checklist', 'checkbox', 'open'],
    keybinding: 'Mod-t',
  },
  'note.new': {
    title: 'New Note',
    keywords: ['create'],
    keybinding: 'Mod-n',
  },
  'note.openInNewWindow': {
    title: 'Open Note in New Window',
    keywords: ['window', 'duplicate', 'pop out'],
    keybinding: 'Mod-Shift-o',
  },
  'note.find': {
    title: 'Find in Note…',
    keywords: ['search', 'text', 'page'],
    keybinding: 'Mod-f',
  },
  'note.findNext': {
    title: 'Find Next',
    keywords: ['search', 'match', 'forward'],
    keybinding: 'Mod-g',
  },
  'note.findPrevious': {
    title: 'Find Previous',
    keywords: ['search', 'match', 'backward'],
    keybinding: 'Mod-Shift-g',
  },
  'chat.open': {
    title: 'Chat',
    keywords: ['ai', 'assistant', 'copilot', 'ask'],
    keybinding: 'Mod-j',
  },
  'chat.new': {
    title: 'New Chat',
    keywords: ['ai', 'assistant', 'copilot', 'conversation'],
    keybinding: 'Mod-Shift-n',
  },
  'history.back': {
    title: 'Back',
    keybinding: 'Mod-[',
  },
  'history.forward': {
    title: 'Forward',
    keybinding: 'Mod-]',
  },
  'palette.open': {
    title: 'Search…',
    keywords: ['find', 'open'],
    keybinding: 'Mod-k',
  },
  'note.togglePin': {
    title: 'Pin or Unpin Note',
    keywords: ['pinned', 'favorite', 'bookmark', 'sidebar'],
    // The original app's pin shortcut.
    keybinding: 'Mod-o',
  },
  // No default keybinding for the next three: the palette keeps them
  // keyboard-reachable without spending a shortcut.
  'note.togglePrivate': {
    title: 'Mark or Unmark Note as Private',
    keywords: ['privacy', 'lock', 'secret', 'hide', 'ai'],
  },
  // Opens the status bar's menu for the note, so its privacy, edit state and
  // backup are reachable without the mouse.
  'note.showDetails': {
    title: 'Show Note Details',
    keywords: ['status', 'privacy', 'private', 'read-only', 'backup', 'version', 'info'],
  },
  'note.publishGist': {
    title: 'Share with Private Link',
    keywords: ['gist', 'github', 'share', 'publish', 'private link', 'export'],
  },
  'note.attachFile': {
    title: 'Attach File…',
    keywords: ['upload', 'attachment', 'import', 'pdf', 'document', 'insert'],
  },
  'note.copyDeepLink': {
    title: 'Copy Deep Link',
    keywords: ['url', 'share', 'clipboard', 'reflect://', 'address'],
    // The original app's copy-link shortcut.
    keybinding: 'Alt-Mod-l',
  },
  'note.copyPath': {
    title: 'Copy Note Path',
    keywords: ['file', 'absolute', 'filesystem', 'clipboard', 'location'],
    // Finder's Copy-as-Pathname chord.
    keybinding: 'Alt-Mod-c',
  },
  'note.print': {
    title: 'Print Note…',
    keywords: ['printer', 'paper', 'pdf', 'export'],
    keybinding: 'Mod-p',
  },
  'note.random': {
    title: 'Open Random Note',
    keywords: ['shuffle', 'serendipity'],
  },
  'template.insert': {
    title: 'Insert Template…',
    keywords: ['snippet', 'boilerplate', 'stamp'],
  },
  // Only the note route's editor publishes an outline.
  'outline.jumpToHeading': {
    title: 'Jump to Heading…',
    keywords: ['outline', 'section', 'table of contents', 'toc', 'go to'],
  },
  'template.new': {
    title: 'New Template',
    keywords: ['template', 'snippet', 'boilerplate', 'create'],
  },
  // The note as a two-host conversation, made on this Mac by the models
  // chosen in Settings → Podcast. Only the macOS desktop app handles these
  // three, so no other platform lists them.
  'note.listen': {
    title: 'Listen to Note',
    keywords: ['podcast', 'audio', 'play', 'pause', 'speak', 'read aloud', 'voice', 'hosts'],
  },
  'note.regenerateAudio': {
    title: 'Regenerate Note Audio',
    keywords: ['podcast', 'audio', 'again', 'refresh', 'remake', 'redo'],
  },
  // Flips the `podcast` frontmatter flag, which exempts the note's audio
  // from expiry on every Mac the note syncs to.
  'note.toggleKeepAudio': {
    title: 'Keep or Stop Keeping Note Audio',
    keywords: ['podcast', 'audio', 'save', 'expire', 'retain', 'pin'],
  },
  'audioMemo.toggle': {
    title: 'Record Audio',
    keywords: [
      'voice',
      'mic',
      'dictate',
      'transcribe',
      'speech',
      'capture',
      'memo',
      'meeting',
      'call',
    ],
    keybinding: 'Mod-Shift-r',
  },
  'theme.toggle': {
    title: 'Toggle Theme',
    keywords: ['dark', 'light', 'appearance'],
  },
  'sidebar.toggle': {
    title: 'Toggle Sidebar',
    keywords: ['collapse', 'expand', 'navigation', 'focus'],
    keybinding: 'Mod-\\',
  },
  'settings.open': {
    title: 'Open Settings',
    keywords: ['preferences', 'config', 'options'],
    keybinding: 'Mod-,',
  },
  'whatsNew.show': {
    title: 'What’s New',
    keywords: ['changelog', 'release notes', 'update', 'version'],
  },
  'update.check': {
    title: 'Check for Updates…',
    keywords: ['update', 'upgrade', 'version', 'release'],
  },
  'shortcuts.show': {
    title: 'Keyboard Shortcuts',
    keywords: ['cheat', 'sheet', 'keys', 'bindings', 'hotkeys', 'help'],
    keybinding: 'Mod-/',
  },
  'semantic.enable': {
    title: 'Enable Semantic Search',
    keywords: ['embeddings', 'ai', 'similar', 'model'],
  },
  'index.rebuild': {
    title: 'Rebuild Search Index',
    keywords: ['reindex', 'refresh'],
  },
  'dev.toggleDevtools': {
    title: 'Developer Tools',
    keywords: ['devtools', 'inspector', 'debug', 'console', 'inspect', 'web inspector'],
    keybinding: 'Mod-Shift-i',
  },
} as const satisfies Readonly<Record<AppCommandId, CommandDeclaration>>

import { describe, expect, it } from 'vitest'
import {
  CHAT_SYSTEM_PROMPT_MAX_LENGTH,
  DEFAULT_SETTINGS,
  resolveAllNotesPinnedFirst,
  settingsSchema,
} from './schema.ts'

describe('settingsSchema', () => {
  it('defaults every key on an empty document (fresh install)', () => {
    expect(settingsSchema.parse({})).toEqual({
      editorMarkdownSyntax: 'hide',
      editorSpellCheck: true,
      editorDefaultBullet: true,
      editorBulletAfterHeading: true,
      editorSmoothCaretAnimation: true,
      editorSelectionAiButton: true,
      editorTextSize: 'small',
      editorFullWidth: false,
      sidebarWidth: 260,
      contextSidebarWidth: 320,
      semanticSearchEnabled: false,
      autoInstallUpdates: true,
      describeAssets: true,
      aiSummaries: 'local',
      aiSummariesLocalModel: null,
      aiSummariesCloudModel: null,
      aiSummariesCloudConsent: null,
      aiSummariesCloudConfirmed: false,
      localOcrProviderId: null,
      podcastScriptModel: null,
      podcastSpeechModel: null,
      podcastSpeechConsent: null,
      podcastRetentionDays: 14,
      transcriptionFormat: true,
      transcriptionPrompt: '',
      transcriptionEngine: 'cloud',
      localTranscriptionModel: 'qwen3-asr-1.7b',
      transcriptionLanguages: [],
      recordingMenuBar: true,
      recordingShortcut: 'Control+Option+Command+M',
      recordingsFolder: '',
      quickNoteParent: '',
      contactsEnabled: false,
      mobileOnboarded: false,
      mobileStorage: 'local',
      mobileGraphName: '',
      theme: 'system',
      timeFormat: '12h',
      dateFormat: 'mdy',
      weekStartDay: 'monday',
      allNotesFilterTags: ['book', 'link', 'person'],
      allNotesPinnedFirst: 'auto',
      allNotesFilterAttachments: ['pdf', 'image', 'audio', 'video'],
      allNotesSort: { key: 'updated', direction: 'desc' },
      wikiLanguages: [
        { label: 'English', folder: 'wiki' },
        { label: '简体中文', folder: 'wiki-cn' },
      ],
      wikiSort: { key: 'title', direction: 'asc' },
      wikiGroupByTopic: false,
      wikiFoldedTopics: [],
      wikiTrustDisplay: 'inline',
      wikiTrustReportPath: '.harness/wiki-trust.json',
      activityHeatmapEnabled: true,
      statusBarEnabled: true,
      calendarEnabled: false,
      calendarIds: [],
      graphColors: {},
      aiProviders: [],
      defaultAiProviderId: null,
      chatModelSelection: null,
      chatSystemPrompt: '',
      aiPrompts: [],
      chatgptPlanNoticeShown: false,
    })
    expect(DEFAULT_SETTINGS.editorMarkdownSyntax).toBe('hide')
    expect(DEFAULT_SETTINGS.editorSpellCheck).toBe(true)
    expect(DEFAULT_SETTINGS.editorDefaultBullet).toBe(true)
    expect(DEFAULT_SETTINGS.editorBulletAfterHeading).toBe(true)
    expect(DEFAULT_SETTINGS.editorSmoothCaretAnimation).toBe(true)
    expect(DEFAULT_SETTINGS.editorSelectionAiButton).toBe(true)
    expect(DEFAULT_SETTINGS.editorTextSize).toBe('small')
    expect(DEFAULT_SETTINGS.editorFullWidth).toBe(false)
    expect(DEFAULT_SETTINGS.sidebarWidth).toBe(260)
    expect(DEFAULT_SETTINGS.contextSidebarWidth).toBe(320)
    expect(DEFAULT_SETTINGS.semanticSearchEnabled).toBe(false)
    expect(DEFAULT_SETTINGS.autoInstallUpdates).toBe(true)
    expect(DEFAULT_SETTINGS.describeAssets).toBe(true)
    expect(DEFAULT_SETTINGS.transcriptionFormat).toBe(true)
    expect(DEFAULT_SETTINGS.transcriptionPrompt).toBe('')
    expect(DEFAULT_SETTINGS.quickNoteParent).toBe('')
    expect(DEFAULT_SETTINGS.contactsEnabled).toBe(false)
    expect(DEFAULT_SETTINGS.mobileOnboarded).toBe(false)
    expect(DEFAULT_SETTINGS.mobileStorage).toBe('local')
    expect(DEFAULT_SETTINGS.theme).toBe('system')
    expect(DEFAULT_SETTINGS.timeFormat).toBe('12h')
    expect(DEFAULT_SETTINGS.dateFormat).toBe('mdy')
    expect(DEFAULT_SETTINGS.weekStartDay).toBe('monday')
    expect(DEFAULT_SETTINGS.allNotesFilterTags).toEqual(['book', 'link', 'person'])
    expect(DEFAULT_SETTINGS.calendarEnabled).toBe(false)
    expect(DEFAULT_SETTINGS.calendarIds).toEqual([])
    expect(DEFAULT_SETTINGS.graphColors).toEqual({})
    expect(DEFAULT_SETTINGS.aiProviders).toEqual([])
    expect(DEFAULT_SETTINGS.defaultAiProviderId).toBeNull()
    expect(DEFAULT_SETTINGS.chatModelSelection).toBeNull()
    expect(DEFAULT_SETTINGS.chatSystemPrompt).toBe('')
    expect(DEFAULT_SETTINGS.aiPrompts).toEqual([])
  })

  it('accepts valid values', () => {
    expect(settingsSchema.parse({ editorMarkdownSyntax: 'show' }).editorMarkdownSyntax).toBe('show')
    expect(settingsSchema.parse({ editorMarkdownSyntax: 'hide' }).editorMarkdownSyntax).toBe('hide')
    expect(settingsSchema.parse({ editorMarkdownSyntax: 'hybrid' }).editorMarkdownSyntax).toBe(
      'hybrid',
    )
    expect(settingsSchema.parse({ editorSpellCheck: false }).editorSpellCheck).toBe(false)
    expect(settingsSchema.parse({ editorSpellCheck: true }).editorSpellCheck).toBe(true)
    expect(settingsSchema.parse({ editorDefaultBullet: false }).editorDefaultBullet).toBe(false)
    expect(settingsSchema.parse({ editorDefaultBullet: true }).editorDefaultBullet).toBe(true)
    expect(settingsSchema.parse({ editorBulletAfterHeading: false }).editorBulletAfterHeading).toBe(
      false,
    )
    expect(settingsSchema.parse({ editorBulletAfterHeading: true }).editorBulletAfterHeading).toBe(
      true,
    )
    expect(
      settingsSchema.parse({ editorSmoothCaretAnimation: false }).editorSmoothCaretAnimation,
    ).toBe(false)
    expect(
      settingsSchema.parse({ editorSmoothCaretAnimation: true }).editorSmoothCaretAnimation,
    ).toBe(true)
    expect(settingsSchema.parse({ editorSelectionAiButton: false }).editorSelectionAiButton).toBe(
      false,
    )
    expect(settingsSchema.parse({ editorTextSize: 'small' }).editorTextSize).toBe('small')
    expect(settingsSchema.parse({ editorTextSize: 'medium' }).editorTextSize).toBe('medium')
    expect(settingsSchema.parse({ editorTextSize: 'large' }).editorTextSize).toBe('large')
    expect(settingsSchema.parse({ editorFullWidth: false }).editorFullWidth).toBe(false)
    expect(settingsSchema.parse({ editorFullWidth: true }).editorFullWidth).toBe(true)
    expect(settingsSchema.parse({ sidebarWidth: 300 }).sidebarWidth).toBe(300)
    expect(settingsSchema.parse({ sidebarWidth: 160 }).sidebarWidth).toBe(160)
    expect(settingsSchema.parse({ sidebarWidth: 200 }).sidebarWidth).toBe(200)
    expect(settingsSchema.parse({ sidebarWidth: 480 }).sidebarWidth).toBe(480)
    expect(settingsSchema.parse({ contextSidebarWidth: 360 }).contextSidebarWidth).toBe(360)
    expect(settingsSchema.parse({ contextSidebarWidth: 240 }).contextSidebarWidth).toBe(240)
    expect(settingsSchema.parse({ theme: 'dark' }).theme).toBe('dark')
    expect(settingsSchema.parse({ theme: 'light' }).theme).toBe('light')
    expect(settingsSchema.parse({ theme: 'system' }).theme).toBe('system')
    expect(settingsSchema.parse({ timeFormat: '24h' }).timeFormat).toBe('24h')
    expect(settingsSchema.parse({ timeFormat: '12h' }).timeFormat).toBe('12h')
    expect(settingsSchema.parse({ dateFormat: 'iso' }).dateFormat).toBe('iso')
    expect(settingsSchema.parse({ dateFormat: 'dmy' }).dateFormat).toBe('dmy')
    expect(settingsSchema.parse({ dateFormat: 'mdy' }).dateFormat).toBe('mdy')
    expect(settingsSchema.parse({ weekStartDay: 'monday' }).weekStartDay).toBe('monday')
    expect(settingsSchema.parse({ weekStartDay: 'sunday' }).weekStartDay).toBe('sunday')
    expect(settingsSchema.parse({ weekStartDay: 'saturday' }).weekStartDay).toBe('saturday')
    expect(settingsSchema.parse({ semanticSearchEnabled: true }).semanticSearchEnabled).toBe(true)
    expect(settingsSchema.parse({ semanticSearchEnabled: false }).semanticSearchEnabled).toBe(false)
    expect(settingsSchema.parse({ describeAssets: true }).describeAssets).toBe(true)
    expect(settingsSchema.parse({ describeAssets: false }).describeAssets).toBe(false)
    expect(settingsSchema.parse({ aiSummaries: 'off' }).aiSummaries).toBe('off')
    expect(settingsSchema.parse({ aiSummaries: 'cloud' }).aiSummaries).toBe('cloud')
    expect(settingsSchema.parse({ aiSummaries: 'local' }).aiSummaries).toBe('local')
    // Earlier builds' on-device-then-cloud mode is the cloud engine now.
    expect(settingsSchema.parse({ aiSummaries: 'local-and-cloud' }).aiSummaries).toBe('cloud')
    const choice = { configId: 'ollama', modelId: 'gemma4:31b' }
    expect(settingsSchema.parse({ aiSummariesLocalModel: choice }).aiSummariesLocalModel).toEqual(
      choice,
    )
    expect(settingsSchema.parse({ aiSummariesCloudModel: choice }).aiSummariesCloudModel).toEqual(
      choice,
    )
    expect(
      settingsSchema.parse({ aiSummariesCloudConsent: choice }).aiSummariesCloudConsent,
    ).toEqual(choice)
    expect(settingsSchema.parse({ transcriptionEngine: 'local' }).transcriptionEngine).toBe('local')
    expect(settingsSchema.parse({ transcriptionEngine: 'whisper' }).transcriptionEngine).toBe(
      'cloud',
    )
    expect(
      settingsSchema.parse({ localTranscriptionModel: 'qwen3-asr-0.6b' }).localTranscriptionModel,
    ).toBe('qwen3-asr-0.6b')
    expect(
      settingsSchema.parse({ localTranscriptionModel: 'qwen3-asr-1.7b' }).localTranscriptionModel,
    ).toBe('qwen3-asr-1.7b')
    expect(settingsSchema.parse({ localTranscriptionModel: 'tiny' }).localTranscriptionModel).toBe(
      'qwen3-asr-1.7b',
    )
    expect(
      settingsSchema.parse({ transcriptionLanguages: ['en', ' ZH ', 'zh', 'Chinese', 7, 'yue'] })
        .transcriptionLanguages,
    ).toEqual(['en', 'zh', 'yue'])
    expect(settingsSchema.parse({ transcriptionLanguages: 'zh' }).transcriptionLanguages).toEqual(
      [],
    )
    expect(settingsSchema.parse({ recordingMenuBar: false }).recordingMenuBar).toBe(false)
    expect(settingsSchema.parse({ recordingMenuBar: 'off' }).recordingMenuBar).toBe(true)
    expect(settingsSchema.parse({ recordingShortcut: ' Shift+Command+R ' }).recordingShortcut).toBe(
      'Shift+Command+R',
    )
    expect(settingsSchema.parse({ recordingShortcut: '' }).recordingShortcut).toBe('')
    expect(settingsSchema.parse({ recordingShortcut: 3 }).recordingShortcut).toBe(
      'Control+Option+Command+M',
    )
    expect(settingsSchema.parse({ recordingsFolder: '/Users/a/Meetings' }).recordingsFolder).toBe(
      '/Users/a/Meetings',
    )
    expect(settingsSchema.parse({ recordingsFolder: 'relative/path' }).recordingsFolder).toBe('')
    expect(settingsSchema.parse({ transcriptionFormat: true }).transcriptionFormat).toBe(true)
    expect(settingsSchema.parse({ transcriptionFormat: false }).transcriptionFormat).toBe(false)
    expect(settingsSchema.parse({ transcriptionPrompt: 'Ocavue' }).transcriptionPrompt).toBe(
      'Ocavue',
    )
    expect(settingsSchema.parse({ transcriptionPrompt: '  Ocavue\n' }).transcriptionPrompt).toBe(
      'Ocavue',
    )
    expect(
      settingsSchema.parse({ transcriptionPrompt: 'Names:\nOcavue' }).transcriptionPrompt,
    ).toBe('Names:\nOcavue')
    expect(
      settingsSchema.parse({ transcriptionPrompt: 'x'.repeat(600) }).transcriptionPrompt,
    ).toHaveLength(500)
    expect(settingsSchema.parse({ quickNoteParent: ' [[Inbox]] ' }).quickNoteParent).toBe(
      '[[Inbox]]',
    )
    expect(settingsSchema.parse({ quickNoteParent: 'My\n  inbox' }).quickNoteParent).toBe(
      'My inbox',
    )
    expect(settingsSchema.parse({ quickNoteParent: 'x'.repeat(300) }).quickNoteParent).toHaveLength(
      200,
    )
    expect(settingsSchema.parse({ autoInstallUpdates: false }).autoInstallUpdates).toBe(false)
    expect(settingsSchema.parse({ contactsEnabled: true }).contactsEnabled).toBe(true)
    expect(settingsSchema.parse({ contactsEnabled: false }).contactsEnabled).toBe(false)
    expect(settingsSchema.parse({ allNotesFilterTags: ['meeting'] }).allNotesFilterTags).toEqual([
      'meeting',
    ])
    expect(settingsSchema.parse({ allNotesFilterTags: [] }).allNotesFilterTags).toEqual([])
    expect(
      settingsSchema.parse({ allNotesFilterAttachments: ['video', 'pdf', 'pdf'] })
        .allNotesFilterAttachments,
    ).toEqual(['pdf', 'video'])
    expect(
      settingsSchema.parse({ allNotesFilterAttachments: ['hologram', 'audio'] })
        .allNotesFilterAttachments,
    ).toEqual(['audio'])
    expect(
      settingsSchema.parse({ allNotesFilterAttachments: [] }).allNotesFilterAttachments,
    ).toEqual([])
    expect(
      settingsSchema.parse({ allNotesFilterAttachments: 'pdf' }).allNotesFilterAttachments,
    ).toEqual(['pdf', 'image', 'audio', 'video'])
    expect(
      settingsSchema.parse({ allNotesSort: { key: 'title', direction: 'asc' } }).allNotesSort,
    ).toEqual({ key: 'title', direction: 'asc' })
    expect(
      settingsSchema.parse({ allNotesSort: { key: 'created', direction: 'asc' } }).allNotesSort,
    ).toEqual({ key: 'updated', direction: 'desc' })
    expect(settingsSchema.parse({ allNotesSort: 'title' }).allNotesSort).toEqual({
      key: 'updated',
      direction: 'desc',
    })
    expect(
      settingsSchema.parse({ wikiLanguages: [{ label: '日本語', folder: '/wiki-ja/' }] })
        .wikiLanguages,
    ).toEqual([{ label: '日本語', folder: 'wiki-ja' }])
    expect(settingsSchema.parse({ wikiLanguages: 'wiki' }).wikiLanguages).toEqual([
      { label: 'English', folder: 'wiki' },
      { label: '简体中文', folder: 'wiki-cn' },
    ])
    expect(settingsSchema.parse({ wikiSort: { key: 'stars', direction: 'asc' } }).wikiSort).toEqual(
      {
        key: 'title',
        direction: 'asc',
      },
    )
    expect(settingsSchema.parse({ wikiGroupByTopic: true }).wikiGroupByTopic).toBe(true)
    expect(settingsSchema.parse({ wikiGroupByTopic: 'yes' }).wikiGroupByTopic).toBe(false)
    expect(settingsSchema.parse({ wikiFoldedTopics: ['memory'] }).wikiFoldedTopics).toEqual([
      'memory',
    ])
    expect(settingsSchema.parse({ wikiTrustDisplay: 'margin' }).wikiTrustDisplay).toBe('margin')
    expect(settingsSchema.parse({ wikiTrustDisplay: 'loud' }).wikiTrustDisplay).toBe('inline')
    expect(
      settingsSchema.parse({ wikiTrustReportPath: '_meta/wiki-trust.json' }).wikiTrustReportPath,
    ).toBe('_meta/wiki-trust.json')
    expect(
      settingsSchema.parse({ wikiTrustReportPath: '../outside.json' }).wikiTrustReportPath,
    ).toBe('.harness/wiki-trust.json')
    expect(settingsSchema.parse({ activityHeatmapEnabled: false }).activityHeatmapEnabled).toBe(
      false,
    )
    expect(settingsSchema.parse({ activityHeatmapEnabled: 'no' }).activityHeatmapEnabled).toBe(true)
    expect(settingsSchema.parse({ statusBarEnabled: false }).statusBarEnabled).toBe(false)
    expect(settingsSchema.parse({ statusBarEnabled: 'no' }).statusBarEnabled).toBe(true)
    expect(settingsSchema.parse({ calendarEnabled: true }).calendarEnabled).toBe(true)
    expect(settingsSchema.parse({ calendarEnabled: false }).calendarEnabled).toBe(false)
    expect(settingsSchema.parse({ calendarIds: ['cal-1', 'cal-2'] }).calendarIds).toEqual([
      'cal-1',
      'cal-2',
    ])
    expect(settingsSchema.parse({ calendarIds: [] }).calendarIds).toEqual([])
    expect(settingsSchema.parse({ mobileStorage: 'icloud' }).mobileStorage).toBe('icloud')
    expect(settingsSchema.parse({ mobileStorage: 'local' }).mobileStorage).toBe('local')
    expect(
      settingsSchema.parse({ chatSystemPrompt: 'Answer as a Socratic coach.\nBe concise.' })
        .chatSystemPrompt,
    ).toBe('Answer as a Socratic coach.\nBe concise.')
    expect(settingsSchema.parse({ chatSystemPrompt: '  Be concise.  ' }).chatSystemPrompt).toBe(
      'Be concise.',
    )
    const oversizedPrompt = `${'x'.repeat(CHAT_SYSTEM_PROMPT_MAX_LENGTH)}trailing text`
    expect(settingsSchema.parse({ chatSystemPrompt: oversizedPrompt }).chatSystemPrompt).toBe(
      oversizedPrompt.slice(0, CHAT_SYSTEM_PROMPT_MAX_LENGTH),
    )
  })

  it('degrades an invalid value to its default instead of failing the load', () => {
    expect(settingsSchema.parse({ editorMarkdownSyntax: 'sideways' }).editorMarkdownSyntax).toBe(
      'hide',
    )
    expect(settingsSchema.parse({ editorMarkdownSyntax: 42 }).editorMarkdownSyntax).toBe('hide')
    expect(settingsSchema.parse({ editorSpellCheck: 'off' }).editorSpellCheck).toBe(true)
    expect(settingsSchema.parse({ editorSpellCheck: 0 }).editorSpellCheck).toBe(true)
    expect(settingsSchema.parse({ editorDefaultBullet: 'on' }).editorDefaultBullet).toBe(true)
    expect(settingsSchema.parse({ editorDefaultBullet: 0 }).editorDefaultBullet).toBe(true)
    expect(settingsSchema.parse({ editorBulletAfterHeading: 'on' }).editorBulletAfterHeading).toBe(
      true,
    )
    expect(settingsSchema.parse({ editorBulletAfterHeading: 0 }).editorBulletAfterHeading).toBe(
      true,
    )
    expect(
      settingsSchema.parse({ editorSmoothCaretAnimation: 'on' }).editorSmoothCaretAnimation,
    ).toBe(true)
    expect(settingsSchema.parse({ editorSmoothCaretAnimation: 0 }).editorSmoothCaretAnimation).toBe(
      true,
    )
    expect(settingsSchema.parse({ editorSelectionAiButton: 'no' }).editorSelectionAiButton).toBe(
      true,
    )
    expect(settingsSchema.parse({ editorTextSize: 'huge' }).editorTextSize).toBe('small')
    expect(settingsSchema.parse({ editorTextSize: 3 }).editorTextSize).toBe('small')
    expect(settingsSchema.parse({ editorFullWidth: 'yes' }).editorFullWidth).toBe(false)
    expect(settingsSchema.parse({ editorFullWidth: 1 }).editorFullWidth).toBe(false)
    expect(settingsSchema.parse({ sidebarWidth: 'wide' }).sidebarWidth).toBe(260)
    // Out-of-range numbers clamp instead of resetting: a near-miss hand-edit
    // keeps its intent.
    expect(settingsSchema.parse({ sidebarWidth: 100 }).sidebarWidth).toBe(160)
    expect(settingsSchema.parse({ sidebarWidth: 9000 }).sidebarWidth).toBe(480)
    expect(settingsSchema.parse({ sidebarWidth: 315.4 }).sidebarWidth).toBe(315)
    expect(settingsSchema.parse({ contextSidebarWidth: 'wide' }).contextSidebarWidth).toBe(320)
    expect(settingsSchema.parse({ contextSidebarWidth: 100 }).contextSidebarWidth).toBe(240)
    expect(settingsSchema.parse({ contextSidebarWidth: 9000 }).contextSidebarWidth).toBe(480)
    expect(settingsSchema.parse({ theme: 'sepia' }).theme).toBe('system')
    expect(settingsSchema.parse({ theme: 7 }).theme).toBe('system')
    expect(settingsSchema.parse({ timeFormat: '36h' }).timeFormat).toBe('12h')
    expect(settingsSchema.parse({ timeFormat: 24 }).timeFormat).toBe('12h')
    expect(settingsSchema.parse({ dateFormat: 'ymd' }).dateFormat).toBe('mdy')
    expect(settingsSchema.parse({ dateFormat: 10 }).dateFormat).toBe('mdy')
    expect(settingsSchema.parse({ weekStartDay: 'friday' }).weekStartDay).toBe('monday')
    expect(settingsSchema.parse({ weekStartDay: 42 }).weekStartDay).toBe('monday')
    expect(settingsSchema.parse({ semanticSearchEnabled: 'yes' }).semanticSearchEnabled).toBe(false)
    expect(settingsSchema.parse({ semanticSearchEnabled: 1 }).semanticSearchEnabled).toBe(false)
    // `.catch(true)` keeps the resilient-degrade pattern: an invalid value falls
    // back to the default rather than failing the whole settings load.
    expect(settingsSchema.parse({ describeAssets: 'yes' }).describeAssets).toBe(true)
    expect(settingsSchema.parse({ describeAssets: 0 }).describeAssets).toBe(true)
    expect(settingsSchema.parse({ aiSummaries: 'sideways' }).aiSummaries).toBe('local')
    expect(settingsSchema.parse({ aiSummaries: 1 }).aiSummaries).toBe('local')
    expect(
      settingsSchema.parse({ aiSummariesLocalModel: { configId: 'ollama' } }).aiSummariesLocalModel,
    ).toBeNull()
    expect(
      settingsSchema.parse({ aiSummariesCloudModel: { configId: '', modelId: 'gpt-5.4-nano' } })
        .aiSummariesCloudModel,
    ).toBeNull()
    // A speech model is a name; anything else reads as automatic.
    expect(
      settingsSchema.parse({ podcastSpeechModel: '  lfm3-audio:latest ' }).podcastSpeechModel,
    ).toBe('lfm3-audio:latest')
    expect(settingsSchema.parse({ podcastSpeechModel: '' }).podcastSpeechModel).toBeNull()
    expect(
      settingsSchema.parse({
        podcastSpeechModel: { baseUrl: 'http://localhost:11434/v1', model: 'x' },
      }).podcastSpeechModel,
    ).toBeNull()
    expect(settingsSchema.parse({ podcastRetentionDays: 0 }).podcastRetentionDays).toBe(14)
    expect(settingsSchema.parse({ podcastRetentionDays: 2.5 }).podcastRetentionDays).toBe(14)
    expect(settingsSchema.parse({ podcastRetentionDays: 30 }).podcastRetentionDays).toBe(30)
    expect(settingsSchema.parse({ transcriptionFormat: 'yes' }).transcriptionFormat).toBe(true)
    expect(settingsSchema.parse({ transcriptionFormat: 0 }).transcriptionFormat).toBe(true)
    expect(settingsSchema.parse({ transcriptionPrompt: 42 }).transcriptionPrompt).toBe('')
    expect(settingsSchema.parse({ transcriptionPrompt: null }).transcriptionPrompt).toBe('')
    expect(settingsSchema.parse({ quickNoteParent: 42 }).quickNoteParent).toBe('')
    expect(settingsSchema.parse({ autoInstallUpdates: 'no' }).autoInstallUpdates).toBe(true)
    expect(settingsSchema.parse({ contactsEnabled: 'yes' }).contactsEnabled).toBe(false)
    expect(settingsSchema.parse({ contactsEnabled: 1 }).contactsEnabled).toBe(false)
    expect(settingsSchema.parse({ allNotesFilterTags: 'book' }).allNotesFilterTags).toEqual([
      'book',
      'link',
      'person',
    ])
    expect(settingsSchema.parse({ allNotesFilterTags: [7] }).allNotesFilterTags).toEqual([
      'book',
      'link',
      'person',
    ])
    expect(settingsSchema.parse({ calendarEnabled: 'yes' }).calendarEnabled).toBe(false)
    expect(settingsSchema.parse({ calendarEnabled: 1 }).calendarEnabled).toBe(false)
    expect(settingsSchema.parse({ calendarIds: 'cal-1' }).calendarIds).toEqual([])
    expect(settingsSchema.parse({ calendarIds: [7] }).calendarIds).toEqual([])
    expect(settingsSchema.parse({ mobileStorage: 'dropbox' }).mobileStorage).toBe('local')
    expect(settingsSchema.parse({ mobileStorage: 1 }).mobileStorage).toBe('local')
    expect(settingsSchema.parse({ chatSystemPrompt: 42 }).chatSystemPrompt).toBe('')
  })

  it('seeds the spoken languages from the single language earlier versions stored', () => {
    const legacy = settingsSchema.parse({ transcriptionLanguage: ' ZH ' })
    expect(legacy.transcriptionLanguages).toEqual(['zh'])
    // Kept for older builds that share the document.
    expect(legacy).toHaveProperty('transcriptionLanguage', ' ZH ')
    expect(settingsSchema.parse({ transcriptionLanguage: '' }).transcriptionLanguages).toEqual([])
    expect(settingsSchema.parse({ transcriptionLanguage: 7 }).transcriptionLanguages).toEqual([])
    expect(
      settingsSchema.parse({ transcriptionLanguage: 'ja', transcriptionLanguages: ['en', 'zh'] })
        .transcriptionLanguages,
    ).toEqual(['en', 'zh'])
    expect(
      settingsSchema.parse({ transcriptionLanguage: 'ja', transcriptionLanguages: [] })
        .transcriptionLanguages,
    ).toEqual([])
  })

  it('keeps an earlier build’s saved on-device summaries on this Mac', () => {
    // An earlier build's `local`, with no model attested on-device yet, is never
    // moved to a cloud provider: the user adds a local model, or picks cloud.
    const earlier = settingsSchema.parse({ aiSummaries: 'local' })
    expect(earlier.aiSummaries).toBe('local')
    expect(earlier.aiSummariesCloudConsent).toBeNull()
    expect(earlier.aiSummariesLocalModel).toBeNull()
  })

  it('leaves an earlier build’s cloud go-ahead to it: it names no model', () => {
    // Every build shares the document. The old flag stays as written, for the
    // builds that read it, and grants nothing here.
    const earlier = settingsSchema.parse({ aiSummaries: 'cloud', aiSummariesCloudConfirmed: true })
    expect(earlier.aiSummariesCloudConfirmed).toBe(true)
    expect(earlier.aiSummariesCloudConsent).toBeNull()
    // A new document still carries it, as `false`: earlier builds read a
    // document without it as their own and would move a saved `local` to `cloud`.
    expect(DEFAULT_SETTINGS.aiSummariesCloudConfirmed).toBe(false)
  })

  it('upgrades the spoken language without touching the summary mode', () => {
    const upgraded = settingsSchema.parse({ transcriptionLanguage: 'zh', aiSummaries: 'local' })
    expect(upgraded.transcriptionLanguages).toEqual(['zh'])
    expect(upgraded).toHaveProperty('transcriptionLanguage', 'zh')
    expect(upgraded.aiSummaries).toBe('local')
  })

  it('carries the Rust-owned localOnlyFolders key through verbatim, typos included', () => {
    // Git exclusion and privacy hang off this key: a load-then-save must
    // never normalize it, drop an entry, or default it away.
    const localOnlyFolders = {
      '/Users/me/Notes': { folders: ['secure', 7], rawRoot: '/Users/me/Raw' },
      '/Users/me/Other': 'not even an object',
    }
    expect(settingsSchema.parse({ localOnlyFolders }).localOnlyFolders).toEqual(localOnlyFolders)
  })

  it('preserves unknown keys so newer-version settings survive a round trip', () => {
    const parsed = settingsSchema.parse({ editorMarkdownSyntax: 'show', futureKey: true })
    expect(parsed).toEqual({
      editorMarkdownSyntax: 'show',
      editorSpellCheck: true,
      editorDefaultBullet: true,
      editorBulletAfterHeading: true,
      editorSmoothCaretAnimation: true,
      editorSelectionAiButton: true,
      editorTextSize: 'small',
      editorFullWidth: false,
      sidebarWidth: 260,
      contextSidebarWidth: 320,
      semanticSearchEnabled: false,
      autoInstallUpdates: true,
      describeAssets: true,
      aiSummaries: 'local',
      aiSummariesLocalModel: null,
      aiSummariesCloudModel: null,
      aiSummariesCloudConsent: null,
      aiSummariesCloudConfirmed: false,
      localOcrProviderId: null,
      podcastScriptModel: null,
      podcastSpeechModel: null,
      podcastSpeechConsent: null,
      podcastRetentionDays: 14,
      transcriptionFormat: true,
      transcriptionPrompt: '',
      transcriptionEngine: 'cloud',
      localTranscriptionModel: 'qwen3-asr-1.7b',
      transcriptionLanguages: [],
      recordingMenuBar: true,
      recordingShortcut: 'Control+Option+Command+M',
      recordingsFolder: '',
      quickNoteParent: '',
      contactsEnabled: false,
      mobileOnboarded: false,
      mobileStorage: 'local',
      mobileGraphName: '',
      theme: 'system',
      timeFormat: '12h',
      dateFormat: 'mdy',
      weekStartDay: 'monday',
      allNotesFilterTags: ['book', 'link', 'person'],
      allNotesPinnedFirst: 'auto',
      allNotesFilterAttachments: ['pdf', 'image', 'audio', 'video'],
      allNotesSort: { key: 'updated', direction: 'desc' },
      wikiLanguages: [
        { label: 'English', folder: 'wiki' },
        { label: '简体中文', folder: 'wiki-cn' },
      ],
      wikiSort: { key: 'title', direction: 'asc' },
      wikiGroupByTopic: false,
      wikiFoldedTopics: [],
      wikiTrustDisplay: 'inline',
      wikiTrustReportPath: '.harness/wiki-trust.json',
      activityHeatmapEnabled: true,
      statusBarEnabled: true,
      calendarEnabled: false,
      calendarIds: [],
      graphColors: {},
      aiProviders: [],
      defaultAiProviderId: null,
      chatModelSelection: null,
      chatSystemPrompt: '',
      aiPrompts: [],
      chatgptPlanNoticeShown: false,
      futureKey: true,
    })
  })

  describe('allNotesPinnedFirst', () => {
    it('follows the platform on auto and the choice otherwise', () => {
      expect(resolveAllNotesPinnedFirst('auto', 'desktop')).toBe(false)
      expect(resolveAllNotesPinnedFirst('auto', 'ios')).toBe(true)
      expect(resolveAllNotesPinnedFirst('auto', 'android')).toBe(true)
      expect(resolveAllNotesPinnedFirst('on', 'desktop')).toBe(true)
      expect(resolveAllNotesPinnedFirst('off', 'ios')).toBe(false)
    })

    it('falls back to auto for an unknown value', () => {
      expect(settingsSchema.parse({ allNotesPinnedFirst: true }).allNotesPinnedFirst).toBe('auto')
    })
  })

  describe('graphColors', () => {
    it('passes valid entries through', () => {
      const colors = { '/graphs/work': 'teal', '/graphs/home': 'amber' }
      expect(settingsSchema.parse({ graphColors: colors }).graphColors).toEqual(colors)
    })

    it('drops a corrupt entry without losing the rest', () => {
      const parsed = settingsSchema.parse({
        graphColors: { '/graphs/work': 'teal', '/graphs/home': 'chartreuse', '/graphs/x': 42 },
      })
      expect(parsed.graphColors).toEqual({ '/graphs/work': 'teal' })
    })

    it('degrades a non-object value to the empty record', () => {
      expect(settingsSchema.parse({ graphColors: 'teal' }).graphColors).toEqual({})
      expect(settingsSchema.parse({ graphColors: ['teal'] }).graphColors).toEqual({})
    })
  })

  describe('aiProviders', () => {
    const valid = {
      id: 'abc',
      provider: 'anthropic',
      model: 'claude-opus-4-8',
      keyHint: 'wxyz1',
    }

    it('passes valid entries through', () => {
      expect(settingsSchema.parse({ aiProviders: [valid] }).aiProviders).toEqual([valid])
    })

    it('accepts OpenRouter entries', () => {
      const entry = {
        id: 'openrouter',
        provider: 'openrouter',
        model: 'openrouter/auto',
        keyHint: 'wxyz1',
      }
      expect(settingsSchema.parse({ aiProviders: [entry] }).aiProviders).toEqual([entry])
    })

    it('accepts OpenAI-compatible entries with an http base URL', () => {
      const entry = {
        id: 'local',
        provider: 'openai-compatible',
        model: 'llama-local',
        baseUrl: 'http://localhost:1234/v1/',
        keyHint: '',
      }
      expect(settingsSchema.parse({ aiProviders: [entry] }).aiProviders).toEqual([
        { ...entry, baseUrl: 'http://localhost:1234/v1' },
      ])
    })

    it('defaults the per-entry display fields', () => {
      const entry = { id: 'abc', provider: 'openai', model: 'gpt-5.1' }
      expect(settingsSchema.parse({ aiProviders: [entry] }).aiProviders).toEqual([
        { ...entry, keyHint: '' },
      ])
    })

    it('drops a corrupt entry without losing the rest', () => {
      const parsed = settingsSchema.parse({
        aiProviders: [valid, { provider: 'aliens' }, 42],
      })
      expect(parsed.aiProviders).toEqual([valid])
    })

    it('drops OpenAI-compatible entries without a safe base URL', () => {
      const parsed = settingsSchema.parse({
        aiProviders: [
          valid,
          { id: 'local', provider: 'openai-compatible', model: 'llama-local', keyHint: '' },
          {
            id: 'socket',
            provider: 'openai-compatible',
            model: 'llama-local',
            baseUrl: 'file:///tmp/model.sock',
            keyHint: '',
          },
          {
            id: 'query',
            provider: 'openai-compatible',
            model: 'llama-local',
            baseUrl: 'http://localhost:1234/v1?token=abc',
            keyHint: '',
          },
        ],
      })
      expect(parsed.aiProviders).toEqual([valid])
    })

    it('degrades a non-array value to the empty list', () => {
      expect(settingsSchema.parse({ aiProviders: 'nope' }).aiProviders).toEqual([])
      expect(settingsSchema.parse({ aiProviders: { id: 'x' } }).aiProviders).toEqual([])
    })

    describe('on-device fields', () => {
      const local = {
        id: 'ollama',
        provider: 'openai-compatible',
        model: 'llama3.2',
        baseUrl: 'http://localhost:11434/v1',
        keyHint: '',
      }

      function parsedEntry(entry: Record<string, unknown>): Record<string, unknown> {
        const [parsed] = settingsSchema.parse({ aiProviders: [entry] }).aiProviders
        expect(parsed).toBeDefined()
        return { ...parsed }
      }

      it('reads a missing or malformed attestation as not attested', () => {
        // Absent stays absent (zod keeps an optional key optional); a
        // malformed value becomes null. Both mean "not attested".
        expect(parsedEntry(local)['onDevice'] ?? null).toBeNull()
        for (const onDevice of ['yes', { baseUrl: 'file:///tmp/x' }, { baseUrl: local.baseUrl }]) {
          expect(parsedEntry({ ...local, onDevice })['onDevice']).toBeNull()
        }
      })

      it('keeps an attestation, a context window and image support across a save and load', () => {
        const entry = {
          ...local,
          onDevice: { baseUrl: 'http://localhost:11434/v1/', model: 'llama3.2' },
          contextWindow: 32_768,
          supportsImages: true,
        }
        const loaded = settingsSchema.parse({ aiProviders: [entry] })
        // Through JSON, as `settings_save` writes the document to disk.
        const written = JSON.stringify(loaded)
        const reloaded = settingsSchema.parse(JSON.parse(written))
        expect(reloaded.aiProviders).toEqual([
          { ...entry, onDevice: { baseUrl: local.baseUrl, model: 'llama3.2' } },
        ])
      })

      it('drops a malformed context window or image flag without dropping the entry', () => {
        expect(parsedEntry({ ...local, contextWindow: 1024 })).toEqual(local)
        expect(parsedEntry({ ...local, contextWindow: 4096.5 })).toEqual(local)
        expect(parsedEntry({ ...local, supportsImages: 'yes' })).toEqual({
          ...local,
          supportsImages: false,
        })
      })

      it('strips the fields from hosted entries', () => {
        const hosted = { id: 'openai', provider: 'openai', model: 'gpt-5.5', keyHint: 'wxyz1' }
        expect(
          parsedEntry({
            ...hosted,
            onDevice: { baseUrl: 'http://localhost:11434/v1', model: 'gpt-5.5' },
            contextWindow: 8192,
            supportsImages: true,
          }),
        ).toEqual(hosted)
      })
    })
  })

  describe('aiPrompts', () => {
    const valid = {
      id: 'prompt-1',
      label: 'Translate to French',
      body: 'Translate the following text to French.\n\n{{selectedText}}',
      mode: 'replace',
    }

    it('passes valid entries through', () => {
      expect(settingsSchema.parse({ aiPrompts: [valid] }).aiPrompts).toEqual([valid])
    })

    it('defaults an invalid mode to replace', () => {
      const entry = { ...valid, mode: 'sideways' }
      expect(settingsSchema.parse({ aiPrompts: [entry] }).aiPrompts).toEqual([
        { ...valid, mode: 'replace' },
      ])
    })

    it('drops a corrupt entry without losing the rest', () => {
      const parsed = settingsSchema.parse({
        aiPrompts: [valid, { label: 'no body' }, 42],
      })
      expect(parsed.aiPrompts).toEqual([valid])
    })

    it('degrades a non-array value to the empty list', () => {
      expect(settingsSchema.parse({ aiPrompts: 'nope' }).aiPrompts).toEqual([])
    })

    it('defaults to the empty list (built-ins live in code)', () => {
      expect(settingsSchema.parse({}).aiPrompts).toEqual([])
    })
  })

  describe('defaultAiProviderId', () => {
    it('passes a string id through and defaults invalid values to null', () => {
      expect(settingsSchema.parse({ defaultAiProviderId: 'abc' }).defaultAiProviderId).toBe('abc')
      expect(settingsSchema.parse({ defaultAiProviderId: null }).defaultAiProviderId).toBeNull()
      expect(settingsSchema.parse({ defaultAiProviderId: 42 }).defaultAiProviderId).toBeNull()
    })
  })

  describe('chatModelSelection', () => {
    it('passes a valid selection through', () => {
      const selection = { configId: 'abc', modelId: 'claude-opus-4-8' }
      expect(settingsSchema.parse({ chatModelSelection: selection }).chatModelSelection).toEqual(
        selection,
      )
      expect(settingsSchema.parse({ chatModelSelection: null }).chatModelSelection).toBeNull()
    })

    it('degrades an invalid value to null', () => {
      expect(settingsSchema.parse({ chatModelSelection: 'gpt-5.5' }).chatModelSelection).toBeNull()
      expect(
        settingsSchema.parse({ chatModelSelection: { configId: 'abc' } }).chatModelSelection,
      ).toBeNull()
      expect(
        settingsSchema.parse({ chatModelSelection: { configId: '', modelId: 'gpt-5.5' } })
          .chatModelSelection,
      ).toBeNull()
    })
  })
})

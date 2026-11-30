import { describe, expect, it } from 'vitest'
import {
  MAX_PODCAST_SECTIONS,
  MAX_PODCAST_TURNS,
  parsePodcastScript,
  podcastSections,
} from './podcast-script.ts'

describe('parsePodcastScript', () => {
  it('reads the title and the turns', () => {
    const script = parsePodcastScript(
      ['TITLE: Recording on the Mac', 'A: Ever lost a meeting?', 'B: All the time.'].join('\n'),
    )

    expect(script).toEqual({
      title: 'Recording on the Mac',
      turns: [
        { speaker: 'A', text: 'Ever lost a meeting?', section: null },
        { speaker: 'B', text: 'All the time.', section: null },
      ],
    })
  })

  it('accepts full-width colons and drops everything that is not a turn', () => {
    const script = parsePodcastScript(
      ['好的，脚本如下：', '', 'A：先说结论。', '（停顿）', 'B： 为什么？', '---'].join('\r\n'),
    )

    expect(script).toEqual({
      title: '',
      turns: [
        { speaker: 'A', text: '先说结论。', section: null },
        { speaker: 'B', text: '为什么？', section: null },
      ],
    })
  })

  it('answers null when there is no conversation', () => {
    expect(parsePodcastScript('')).toBeNull()
    expect(parsePodcastScript('Here is a summary of the note.')).toBeNull()
    expect(parsePodcastScript('A: Only one line.')).toBeNull()
    expect(parsePodcastScript('A:   \nB: Still one line.')).toBeNull()
  })

  it('keeps at most the turn limit', () => {
    const lines = Array.from(
      { length: MAX_PODCAST_TURNS + 6 },
      (_, index) => `${index % 2 === 0 ? 'A' : 'B'}: Line ${index}.`,
    )

    expect(parsePodcastScript(lines.join('\n'))?.turns).toHaveLength(MAX_PODCAST_TURNS)
  })
})

describe('parsePodcastScript with sections', () => {
  const answer = [
    'TITLE: Coffee',
    'A: Here is a hook.',
    'SECTION: 1',
    'A: The basics.',
    'B: Got it.',
    'SECTION：2',
    'A: The steps.',
    'SECTION: 3',
    'B: And the pitfalls?',
  ].join('\n')

  it('puts each turn in the section marked before it', () => {
    expect(parsePodcastScript(answer, 3)?.turns.map((turn) => turn.section)).toEqual([
      null,
      0,
      0,
      1,
      2,
    ])
  })

  it('reads no sections when the script was written for none', () => {
    expect(parsePodcastScript(answer)?.turns.map((turn) => turn.section)).toEqual([
      null,
      null,
      null,
      null,
      null,
    ])
  })

  it('drops a mark that is out of range, goes back or repeats', () => {
    const wandering = [
      'SECTION: 2',
      'A: Second.',
      'SECTION: 1',
      'B: Still second.',
      'SECTION: 2',
      'A: Still second.',
      'SECTION: 9',
      'B: Still second.',
      'SECTION: 3',
      'A: Third.',
    ].join('\n')

    expect(parsePodcastScript(wandering, 3)?.turns.map((turn) => turn.section)).toEqual([
      1, 1, 1, 1, 2,
    ])
  })

  it('does not take a mark for a turn', () => {
    expect(parsePodcastScript('SECTION: 1\nA: One.\nB: Two.', 1)?.turns).toHaveLength(2)
  })
})

describe('podcastSections', () => {
  it('lists the headings in order, without the title', () => {
    const headings = [
      { level: 1, text: 'Coffee notes' },
      { level: 2, text: 'Basics' },
      { level: 3, text: '  Water   temperature ' },
      { level: 2, text: '' },
      { level: 1, text: 'Appendix' },
    ]

    expect(podcastSections(headings, '# Coffee notes\n\n## Basics\n')).toEqual([
      'Basics',
      'Water temperature',
      'Appendix',
    ])
  })

  it('lists a heading as the outline shows it, and leaves out a nested one', () => {
    const headings = [
      { level: 2, text: '[[Brewing|How to brew]] with **care**', topLevel: true },
      { level: 2, text: 'Quoted', topLevel: false },
      { level: 2, text: 'See [the guide](https://example.com)', topLevel: true },
    ]

    expect(podcastSections(headings, '## x\n')).toEqual(['How to brew with care', 'See the guide'])
  })

  it('keeps a first H1 that is not the first thing in the note', () => {
    expect(podcastSections([{ level: 1, text: 'Later' }], 'Some text.\n\n# Later\n')).toEqual([
      'Later',
    ])
  })

  it('asks for no marks when the note has too many headings', () => {
    const headings = Array.from({ length: MAX_PODCAST_SECTIONS + 1 }, (_, index) => ({
      level: 2,
      text: `Part ${index}`,
    }))

    expect(podcastSections(headings, '## Part 0\n')).toEqual([])
  })
})

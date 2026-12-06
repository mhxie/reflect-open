import { DefaultMap } from '@ocavue/utils'
import { displayNoteTitle } from '../markdown/note-title.ts'
import { compareTaskPaths } from '../markdown/task-path.ts'
import { comparePinPrecedence } from '../indexing/pin-precedence.ts'
import type { OpenTask } from './open-task.ts'

/**
 * Grouping for the Tasks view (Plan 18), faithful to Reflect Classic's
 * `task-view.ts`: open tasks split into the date buckets Current, Overdue,
 * and Upcoming, then one section per note that holds undated tasks.
 *
 * A task's date is its due date (the first `[[YYYY-MM-DD]]` link inside the
 * item), else its source note's daily date. Overdue is asymmetric: only a due
 * date in the past makes a task overdue. A bare checkbox in a past daily note
 * is Current, as in Reflect Classic.
 */

/**
 * A date bucket (tasks aggregated across daily notes) or a single regular note.
 */
export type TaskGroupKind = 'current' | 'overdue' | 'upcoming' | 'note'

type DateGroupKind = Exclude<TaskGroupKind, 'note'>

/**
 * The date buckets in display order, with their section headings.
 */
const DATE_GROUPS: ReadonlyArray<readonly [DateGroupKind, string]> = [
  ['current', 'Current'],
  ['overdue', 'Overdue'],
  ['upcoming', 'Upcoming'],
]

export interface TaskGroup {
  kind: TaskGroupKind
  /**
   * The bucket name, or the note's display title for `note` groups.
   */
  label: string
  /**
   * The note a `note` group's header opens. Null for the date buckets.
   */
  notePath: string | null
  tasks: OpenTask[]
}

const PUNCTUATION_RE = /[\p{P}\p{S}]/gu

/**
 * What a label reduces to, spacing and punctuation removed, when it only says
 * "these are tasks".
 */
const GENERIC_TASK_WORDS: ReadonlySet<string> = new Set(['task', 'tasks', 'todo', 'todos'])

/**
 * A parent that only says "these are tasks": `Tasks`, `TODO:`, `To do`, …
 * in any casing, spacing, or punctuation.
 */
export function isGenericTaskLabel(label: string): boolean {
  const word = label.replaceAll(/\s+/g, '').replaceAll(PUNCTUATION_RE, '').toLowerCase()
  return GENERIC_TASK_WORDS.has(word)
}

/**
 * Trim breadcrumb labels and hide the one chain that says nothing: a lone
 * generic parent, whether the note's `## Tasks` section or a list item wrote
 * it. A longer chain is shown as is, because every label in it, `Tasks`
 * included, is a real level of the outline.
 */
export function visibleTaskBreadcrumbs(breadcrumbs: readonly string[]): string[] {
  const visible = breadcrumbs.map((text) => text.trim()).filter((text) => text.length > 0)
  const lone = visible.length === 1 ? visible[0] : undefined
  return lone !== undefined && isGenericTaskLabel(lone) ? [] : visible
}

/**
 * One consecutive run of task rows sharing the same parent outline labels.
 */
export interface TaskContext {
  readonly breadcrumbs: readonly string[]
  /**
   * {@link visibleTaskBreadcrumbs} of the run. Empty means unlabeled.
   */
  readonly visibleBreadcrumbs: readonly string[]
  readonly tasks: readonly OpenTask[]
}

function haveSameBreadcrumbs(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((part, index) => part === right[index])
}

/**
 * Group consecutive task rows of one note that share the same visible context.
 */
export function groupTaskContexts(tasks: readonly OpenTask[]): TaskContext[] {
  const contexts: {
    breadcrumbs: readonly string[]
    visibleBreadcrumbs: readonly string[]
    tasks: OpenTask[]
  }[] = []

  for (const task of tasks) {
    const previous = contexts.at(-1)
    const visibleBreadcrumbs = visibleTaskBreadcrumbs(task.breadcrumbs)
    if (
      previous !== undefined &&
      previous.tasks[0]?.notePath === task.notePath &&
      haveSameBreadcrumbs(previous.visibleBreadcrumbs, visibleBreadcrumbs)
    ) {
      previous.tasks.push(task)
    } else {
      contexts.push({ breadcrumbs: task.breadcrumbs, visibleBreadcrumbs, tasks: [task] })
    }
  }

  return contexts
}

function effectiveDate(task: OpenTask): string | null {
  return task.dueDate ?? task.dailyDate
}

/**
 * `today` is an ISO `YYYY-MM-DD`. `'note'` means undated (grouped under its
 * source note).
 */
export function taskDateBucket(task: OpenTask, today: string): TaskGroupKind {
  const date = effectiveDate(task)
  if (date === null) {
    return 'note'
  }
  if (task.dueDate !== null && task.dueDate < today) {
    // Only the due date makes a task overdue (Reflect Classic's asymmetry).
    return 'overdue'
  }
  if (date > today) {
    return 'upcoming'
  }
  return 'current'
}

/**
 * Within a date bucket: earliest effective date first, then document order.
 */
function compareDated(left: OpenTask, right: OpenTask): number {
  // Every task in a date bucket has an effective date, so `?? ''` only
  // satisfies the type. ISO `YYYY-MM-DD` sorts chronologically.
  const leftDate = effectiveDate(left) ?? ''
  const rightDate = effectiveDate(right) ?? ''
  if (leftDate !== rightDate) {
    return leftDate < rightDate ? -1 : 1
  }
  if (left.notePath !== right.notePath) {
    return left.notePath < right.notePath ? -1 : 1
  }
  return compareTaskPaths(left.astPath, right.astPath)
}

/** One day's open tasks for a daily sidebar (see {@link tasksForDay}). */
export interface DayTasks {
  /** Explicitly due before today, earliest due first — listed only on today. */
  overdue: OpenTask[]
  /** The day's tasks; on today, also every older daily task still open. */
  due: OpenTask[]
}

/** Newest effective date first, then document order — today's tasks before stale ones. */
function compareRecentFirst(left: OpenTask, right: OpenTask): number {
  const leftDate = effectiveDate(left) ?? ''
  const rightDate = effectiveDate(right) ?? ''
  if (leftDate !== rightDate) {
    return leftDate > rightDate ? -1 : 1
  }
  if (left.notePath !== right.notePath) {
    return left.notePath < right.notePath ? -1 : 1
  }
  return compareTaskPaths(left.astPath, right.astPath)
}

/**
 * The open tasks a daily sidebar lists for `day`. On `today`: Overdue, then
 * Current newest first, so an unfinished task carries over without crowding
 * out today's. Any other day: the tasks dated that day.
 */
export function tasksForDay(tasks: readonly OpenTask[], day: string, today: string): DayTasks {
  if (day !== today) {
    return {
      overdue: [],
      due: tasks.filter((task) => effectiveDate(task) === day).sort(compareDated),
    }
  }
  const overdue: OpenTask[] = []
  const due: OpenTask[] = []
  for (const task of tasks) {
    const bucket = taskDateBucket(task, today)
    if (bucket === 'overdue') {
      overdue.push(task)
    } else if (bucket === 'current') {
      due.push(task)
    }
  }
  return { overdue: overdue.sort(compareDated), due: due.sort(compareRecentFirst) }
}

/**
 * Pinned notes first, then most recently edited, then by path. All tasks of a
 * group share the note metadata, so the first task carries the sort key.
 */
function compareNoteGroups(left: TaskGroup, right: TaskGroup): number {
  // Groups are never built empty.
  const first = left.tasks[0]!
  const second = right.tasks[0]!
  const byPin = comparePinPrecedence(first, second)
  if (byPin !== 0) {
    return byPin
  }
  if (first.updatedAt !== second.updatedAt) {
    return second.updatedAt - first.updatedAt // most recent first
  }
  return first.notePath < second.notePath ? -1 : first.notePath > second.notePath ? 1 : 0
}

/**
 * `today` is an ISO `YYYY-MM-DD` date (the app's local day). Empty buckets are
 * omitted. The result is ordered Current, Overdue, Upcoming, then per-note,
 * whatever the input order.
 */
export function groupTasks(tasks: readonly OpenTask[], today: string): TaskGroup[] {
  const dated = new DefaultMap<DateGroupKind, OpenTask[]>(() => [])
  const byNote = new DefaultMap<string, OpenTask[]>(() => [])
  for (const task of tasks) {
    const kind = taskDateBucket(task, today)
    const bucket = kind === 'note' ? byNote.get(task.notePath) : dated.get(kind)
    bucket.push(task)
  }

  const dateGroups = DATE_GROUPS.flatMap(([kind, label]): TaskGroup[] => {
    const bucket = dated.get(kind)
    return bucket.length === 0
      ? []
      : [{ kind, label, notePath: null, tasks: bucket.sort(compareDated) }]
  })
  const noteGroups = [...byNote.values()]
    .map((noteTasks): TaskGroup => ({
      kind: 'note',
      // A `byNote` entry only exists once a task has been pushed into it.
      label: displayNoteTitle(noteTasks[0]!.noteTitle),
      notePath: noteTasks[0]!.notePath,
      tasks: noteTasks.sort((left, right) => compareTaskPaths(left.astPath, right.astPath)),
    }))
    .sort(compareNoteGroups)

  return [...dateGroups, ...noteGroups]
}

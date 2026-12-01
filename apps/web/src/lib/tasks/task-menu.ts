import type { ContextMenuAction, ContextMenuSeparator } from '@reflect/app'
import type { OpenTask } from '@reflect/core'
import { getTaskDatePresets } from './task-date-presets.ts'

export type TaskMenuId =
  | 'toggle'
  | `schedule:${string}`
  | 'clear-date'
  | 'convert'
  | 'open-note'
  | 'open-note-in-new-window'
  | 'delete'

type TaskMenuItem =
  | (ContextMenuAction & { id: TaskMenuId })
  | ContextMenuSeparator
  | { type: 'submenu'; title: string; items: TaskMenuItem[] }

interface TaskMenuOptions {
  /**
   * True when a targeted task is in a note the app never edits (a read-only
   * local-only folder): the menu then only offers to open the note.
   */
  readOnly?: boolean | undefined
}

export function getTaskMenuItems(
  tasks: readonly OpenTask[],
  today: string,
  options?: TaskMenuOptions,
): TaskMenuItem[] {
  const notePath = tasks[0]?.notePath
  const sameNote = tasks.every((task) => task.notePath === notePath)
  const openNote: TaskMenuItem[] = [
    { type: 'action', id: 'open-note', title: 'Open Note' },
    { type: 'action', id: 'open-note-in-new-window', title: 'Open Note in New Window' },
  ]
  if (options?.readOnly === true) {
    return sameNote ? openNote : []
  }
  const items: TaskMenuItem[] = [
    {
      type: 'action',
      id: 'toggle',
      title: tasks.some((task) => !task.checked) ? 'Mark as Completed' : 'Mark as Incomplete',
    },
    {
      type: 'submenu',
      title: 'Due Date',
      items: [
        ...getTaskDatePresets(today).map((preset): TaskMenuItem => {
          return {
            type: 'action',
            id: `schedule:${preset.date}`,
            title: preset.title,
            checked: tasks.every((task) => task.dueDate === preset.date),
          }
        }),
        { type: 'separator' },
        {
          type: 'action',
          id: 'clear-date',
          title: 'None',
          checked: tasks.every((task) => task.dueDate === null),
        },
      ],
    },
    { type: 'action', id: 'convert', title: 'Convert to Bullet' },
  ]
  if (sameNote) {
    items.push({ type: 'separator' }, ...openNote)
  }
  items.push({ type: 'separator' }, { type: 'action', id: 'delete', title: 'Delete' })
  return items
}

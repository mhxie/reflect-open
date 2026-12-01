import { useMemo } from 'react'
import { tasksForDay, withStruckRows, type DayTasks } from '@reflect/core'
import { useCoreServices } from '@/services/services-provider.tsx'
import { useStore } from '@/lib/use-store.ts'

/**
 * {@link tasksForDay} over the open tasks `TaskService` keeps fresh, with the
 * tasks completed in this run of the app, so a task checked here stays struck
 * and reopenable. `undefined` until the open tasks have loaded, so a caller
 * can tell a day with no tasks from one whose tasks are still being read.
 */
export function useDayTasks(day: string, today: string): DayTasks | undefined {
  const { tasks } = useCoreServices()
  const { open, struck } = useStore(tasks)
  return useMemo(
    () => (open === undefined ? undefined : tasksForDay(withStruckRows(open, struck), day, today)),
    [open, struck, day, today],
  )
}

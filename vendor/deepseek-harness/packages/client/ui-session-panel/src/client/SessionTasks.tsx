/** The projected plan in the Session panel. */
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './SessionPanel.module.css'

type TasksProps = PropsRuntime<'conversation.session.panel.section'> & PropsLocale<'conversation'>

const states = {
  completed: { dot: 'done', label: 'todo.status.completed' },
  in_progress: { dot: 'ongoing', label: 'todo.status.inProgress' },
  pending: { dot: 'idle', label: 'todo.status.pending' },
} as const

/**
 * @param props - Session projections and localized task labels.
 * @returns The plan in its authored order, or no section for an empty plan.
 */
export function SessionTasks({ useProjection, t }: TasksProps) {
  const tasks = useProjection('todos')
  if (!tasks?.length) return null
  return (
    <ul className={css.tasks}>
      {tasks.map((task, index) => (
        <li key={index} data-session-panel-row="">
          <span data-row-part="icon" role="img" aria-label={t(states[task.status].label)}>
            <StateDot state={states[task.status].dot} />
          </span>
          {task.content}
        </li>
      ))}
    </ul>
  )
}

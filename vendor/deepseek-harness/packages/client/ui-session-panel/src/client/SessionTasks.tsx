/** The projected plan in the Session panel and its compact header progress. */
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './SessionPanel.module.css'

type TasksProps = PropsRuntime<'conversation.session.panel.section'> & PropsLocale<'conversation'>
type ActivityProps = PropsRuntime<'conversation.session.panel.indicator'>
  & PropsLocale<'sessionPanel'>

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

/**
 * @param props - Session plan, panel visibility and the localized task heading.
 * @returns An activity dot with an accessible count while the plan is unfinished.
 */
export function SessionActivity({ useProjection, panelShown, t }: ActivityProps) {
  const tasks = useProjection('todos')
  if (panelShown || !tasks?.length) return null
  const done = tasks.filter(task => task.status === 'completed').length
  if (done === tasks.length) return null
  return <span data-session-panel-progress="">{t('panel.tasks')} {done}/{tasks.length}</span>
}

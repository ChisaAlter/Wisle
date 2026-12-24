import { InfoTip } from './Primitives';

interface CrewRulesChoiceProps {
  zh: boolean;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

export function CrewRulesChoice({ zh, checked, onChange }: CrewRulesChoiceProps) {
  const title = zh ? '共享团队约定' : 'Share team conventions';
  return (
    <div className="dsh-bots-field">
      <span className="dsh-bots-crew-choice">
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
          <input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked)} />
          <span>{zh ? '从下一轮开始共享团队约定' : 'Share team conventions from the next turn'}</span>
        </label>
        <InfoTip
          subject={title}
          content={zh
            ? '• 不勾选：仅关联会话，保持原有历史、模型、工具和权限不变。\n• 勾选后：从下一轮开始，每轮自动读取该队友的团队约定文件，不共享私人笔记和其他任务。\n• 解除关联后：停止继续读取，此前已读入的内容仍保留在会话历史中。'
            : '• Unchecked: links the session only; history, model, tools, and permissions stay unchanged.\n• Checked: starting from the next turn, reads the teammate’s team conventions file each turn without sharing private notes or other tasks.\n• After unlinking: stops future reads; earlier messages remain in history.'}
        />
      </span>
    </div>
  );
}

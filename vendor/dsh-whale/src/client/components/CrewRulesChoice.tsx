interface CrewRulesChoiceProps {
  zh: boolean;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

export function CrewRulesChoice({ zh, checked, onChange }: CrewRulesChoiceProps) {
  return (
    <label className="dsh-bots-field">
      <span className="dsh-bots-crew-choice">
        <input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked)} />
        {zh ? '从下一轮开始共享团队约定' : 'Share team conventions from the next turn'}
      </span>
      <span className="dsh-bots-muted">
        {zh
          ? '默认只关联会话，保留历史、模型、工具和权限。勾选后每轮读取队友的团队约定文件，不共享私人笔记和其他任务。解除关联后停止读取，已读内容仍在历史中。'
          : 'Leave unchecked to link only. Sharing reads the teammate’s team conventions each turn, not private notes or other tasks. History, model, tools, and permissions stay unchanged. Unlinking stops future reads without changing earlier messages.'}
      </span>
    </label>
  );
}

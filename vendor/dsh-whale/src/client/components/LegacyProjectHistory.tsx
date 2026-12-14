import { useEffect, useState } from 'react';
import { botsStore, useBotsLocale } from '../store/bots-store';
import { callBotRpc, RPC_METHODS } from '../store/rpc';

interface Task {
  id: string;
  title: string;
  status: string;
  closed: boolean;
  brief: string;
  childName: string;
  output: string;
  verification: string;
  evidence: string;
  pendingNotes?: string[];
  comments: string[];
  itemUid?: string;
  ownerBotId?: string;
}
interface Archive { title: string; file: string; goal: string; tasks: Task[]; canContinue: boolean }
const statuses: Record<string, string> = {
  queued: '待处理', running: '执行中', review: '待验收', failed: '失败', blocked: '受阻', resolved: '已完成', done: '已完成',
};
const verificationLabels: Record<string, string> = {
  passed: '已通过', failed: '未通过', not_required: '无需验证',
};

export function LegacyProjectHistory({ botId, projectId }: { botId: string; projectId: string }) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const [open, setOpen] = useState(false);
  const [archive, setArchive] = useState<Archive | null>(null);
  const [error, setError] = useState('');
  const [pendingId, setPendingId] = useState('');
  useEffect(() => {
    if (!open) return;
    let active = true;
    setArchive(null);
    setError('');
    void callBotRpc<Archive>(RPC_METHODS.PROJECTS_HISTORY, { botId, projectId }).then(result => {
      if (active) setArchive(result);
    }).catch(err => { if (active) setError(err instanceof Error ? err.message : String(err)); });
    return () => { active = false; };
  }, [botId, open, projectId]);

  const resume = async (task: Task) => {
    setPendingId(task.id);
    try {
      const { item } = await callBotRpc<{ item: { uid: string; ownerBotId: string } }>(RPC_METHODS.PROJECTS_CONTINUE, {
        botId, projectId, taskId: task.id,
      });
      if (item.ownerBotId !== botId) {
        botsStore.pushToast({ message: zh ? '该任务已由其他队友接手' : 'This task already belongs to another teammate.', tone: 'info' });
      } else if (botsStore.getState().activeBotId === botId) {
        botsStore.setRightPanelItemId(item.uid);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPendingId('');
    }
  };

  return (
    <details className="dsh-bots-pcard" data-dsh-legacy-project={projectId} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>{zh ? '旧项目记录（只读）' : 'Previous project history (read-only)'}</summary>
      {error && <div role="alert">{error}</div>}
      {open && !archive && !error && <div role="status">{zh ? '读取中…' : 'Loading…'}</div>}
      {open && archive && <>
        <strong>{archive.title}</strong>
        <div className="dsh-bots-muted" style={{ overflowWrap: 'anywhere' }}>{archive.file}</div>
        {archive.goal && <p>{archive.goal}</p>}
        <p>{zh ? '继续任务会创建带来源的工作项，并通知这位队友。原记录保持不变。' : 'Continuing creates a linked work item and notifies this teammate. The original stays unchanged.'}</p>
        {!archive.canContinue && <p>{zh ? '工作目录或队友主对话不可用，目前只能查看历史。' : 'History only: project folder or teammate home conversation unavailable.'}</p>}
        {!archive.tasks.length && <p>{zh ? '此项目暂无任务。' : 'No tasks in this project.'}</p>}
        {archive.tasks.map(task => (
          <details key={task.id} style={{ paddingBlock: 5, overflowWrap: 'anywhere' }}>
            <summary>{task.title} · {zh ? statuses[task.status] || task.status : task.status}</summary>
            <div className="dsh-bots-muted">{task.id}{task.childName && ' · ' + task.childName}</div>
            {task.pendingNotes?.map((note, index) => <p key={index}>{zh ? '待跟进：' : 'Pending: '}{note}</p>)}
            {task.brief && <p>{task.brief}</p>}
            {task.output && <p style={{ whiteSpace: 'pre-wrap' }}>{task.output}</p>}
            {task.verification && <p>{zh ? '原验证记录：' : 'Previous verification: '}{zh ? verificationLabels[task.verification] || task.verification : task.verification}</p>}
            {task.evidence && <pre className="dsh-bots-code-pre">{task.evidence}</pre>}
            {task.comments.map((comment, index) => <p key={index}>{comment}</p>)}
            {task.itemUid && task.ownerBotId !== botId ? (
              <span className="dsh-bots-muted">{zh ? '已由其他队友接手' : 'Already transferred to another teammate'}</span>
            ) : !task.closed && (
              <button type="button" className="dsh-bots-pbtn" disabled={!!pendingId || (!task.itemUid && !archive.canContinue)}
                onClick={() => task.itemUid ? botsStore.setRightPanelItemId(task.itemUid) : void resume(task)}>
                {task.itemUid ? (zh ? '查看工作项' : 'Open item') : (zh ? '继续这项任务' : 'Continue this task')}
              </button>
            )}
          </details>
        ))}
      </>}
    </details>
  );
}

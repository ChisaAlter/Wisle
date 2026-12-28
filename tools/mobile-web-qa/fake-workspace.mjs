/** Workspace clients for local interaction tests. Every mutation stays in this fixture. */
export function workspaceClients(record) {
  const terminals = [
    { id: 'term-1', title: 'zsh' },
    { id: 'term-2', title: '前端构建与本地预览' },
    { id: 'term-3', title: '日志检查' },
  ];
  const loops = [];
  const schedules = Array.from({ length: 9 }, (_, index) => ({
    id: 'daily-' + index, name: index === 8 ? '每日摘要' : '定时检查 ' + (index + 1),
    status: 'active', cadence: { type: 'cron', expression: '0 9 * * *' },
  }));
  return {
    terminalClient: {
      async listTerminals(cwd) {
        return record('terminal.list', [cwd]) || { terminals: terminals.map(row => ({ ...row })) };
      },
      async createTerminal(cwd) {
        const failure = record('terminal.create', [cwd]);
        if (failure) return failure;
        const terminal = { id: 'term-' + (terminals.length + 1), title: '临时终端' };
        terminals.push(terminal);
        return { terminal };
      },
      async subscribeTerminal(id) {
        record('terminal.subscribe', [id]);
        return { slot: terminals.findIndex(row => row.id === id) };
      },
      onStreamEvent() { return () => {}; },
      sendInput(id, event) { record('terminal.input', [id, event]); },
      async renameTerminal({ terminalId, title }) {
        const failure = record('terminal.rename', [terminalId, title]);
        if (failure) return failure;
        const row = terminals.find(item => item.id === terminalId);
        if (row) row.title = title;
        return { success: Boolean(row) };
      },
      async killTerminal(id) {
        const failure = record('terminal.kill', [id]);
        if (failure) return failure;
        const index = terminals.findIndex(row => row.id === id);
        if (index < 0) return { error: '终端不存在' };
        terminals.splice(index, 1);
        return { success: true };
      },
    },
    automationCommands: {
      async scheduleList() { return record('schedule.list', []) || { schedules: schedules.map(row => ({ ...row })) }; },
      async loopList() { return record('loop.list', []) || { loops: loops.map(row => ({ ...row })) }; },
      async loopRun(input) {
        const failure = record('loop.run', [input]);
        if (failure) return failure;
        const loop = { ...input, id: 'new-loop', status: 'running' };
        loops.push(loop);
        return { loop };
      },
      async loopStop({ id }) {
        const failure = record('loop.stop', [id]);
        if (failure) return failure;
        const loop = loops.find(row => row.id === id);
        if (!loop) return { error: '循环不存在' };
        loop.status = 'stopped';
        return { loop };
      },
      async scheduleCreate(input) {
        const failure = record('schedule.create', [input]);
        if (failure) return failure;
        const schedule = { ...input, id: 'new-schedule', status: 'active' };
        schedules.unshift(schedule);
        return { schedule };
      },
      async scheduleDelete({ id }) {
        const failure = record('schedule.delete', [id]);
        if (failure) return failure;
        const index = schedules.findIndex(row => row.id === id);
        if (index < 0) return { error: '任务不存在' };
        schedules.splice(index, 1);
        return { scheduleId: id };
      },
    },
  };
}

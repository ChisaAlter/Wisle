/** `approval` namespace dictionaries. */

/** Simplified Chinese dictionary and key-set source of truth. */
export const zh = {
  waiting: '等待审批',
  'detail.aria': '审批详情',
  escalation: '工具 {toolName} 请求提升权限执行',
  reject: '拒绝',
  rejectCountdown: '拒绝 ({seconds}s)',
  allow: '允许',
  allowOnce: '允许一次',
  allowAlways: '始终允许',
  submitFailed: '审批提交失败，请重试',
  rememberChoice: '记住我的选择',
  rememberChoiceForApp: '记住对此应用的选择',
} satisfies Record<string, string>

/** Approval dictionary key union. */
export type ApprovalKey = keyof typeof zh

/** English dictionary, checked against the Chinese key set. */
export const en = {
  waiting: 'Waiting for approval',
  'detail.aria': 'Approval details',
  escalation: 'Tool {toolName} requests privileged execution',
  reject: 'Reject',
  rejectCountdown: 'Reject ({seconds}s)',
  allow: 'Allow',
  allowOnce: 'Allow once',
  allowAlways: 'Always allow',
  submitFailed: 'Failed to submit decision; please try again',
  rememberChoice: 'Remember my choice',
  rememberChoiceForApp: 'Remember my choice for this app',
} satisfies Record<ApprovalKey, string>

/** Japanese copy, checked against the English keys. */
export const ja = {
  'waiting': '承認待ち',
  'detail.aria': '承認の詳細',
  'escalation': 'ツール {toolName} が特権実行を要求しています',
  'reject': '拒否',
  'rejectCountdown': '拒否 ({seconds}s)',
  'allow': '許可',
  'allowOnce': '1 回だけ許可',
  'allowAlways': '常に許可',
  'submitFailed': '承認結果の送信に失敗しました。再試行してください',
  'rememberChoice': '選択を記憶する',
  'rememberChoiceForApp': 'このアプリの選択を記憶する',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  waiting: 'Esperando aprobación',
  'detail.aria': 'Detalles de aprobación',
  escalation: 'La herramienta {toolName} solicita ejecución privilegiada',
  reject: 'Rechazar',
  rejectCountdown: 'Rechazar ({seconds}s)',
  allow: 'Permitir',
  allowOnce: 'permitir una vez',
  allowAlways: 'Permitir siempre',
  submitFailed: 'Error al enviar la decisión; inténtalo de nuevo',
  rememberChoice: 'Recordar mi elección',
  rememberChoiceForApp: 'Recordar mi elección para esta aplicación',
} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  waiting: "En attente d'approbation",
  'detail.aria': "Détails de l'approbation",
  escalation: "L'outil {toolName} demande une exécution privilégiée",
  reject: 'Rejeter',
  rejectCountdown: 'Rejeter ({seconds}s)',
  allow: 'Autoriser',
  allowOnce: 'Autoriser une fois',
  allowAlways: 'Toujours autoriser',
  submitFailed: "Échec de l'envoi de la décision ; veuillez réessayer",
  rememberChoice: 'Mémoriser mon choix',
  rememberChoiceForApp: 'Mémoriser mon choix pour cette application',
} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  waiting: 'Warten auf Genehmigung',
  'detail.aria': 'Einzelheiten zur Genehmigung',
  escalation: 'Tool {toolName} fordert privilegierte Ausführung an',
  reject: 'Ablehnen',
  rejectCountdown: 'Ablehnen ({seconds}s)',
  allow: 'Erlauben',
  allowOnce: 'Einmal zulassen',
  allowAlways: 'Immer zulassen',
  submitFailed: 'Entscheidung konnte nicht gesendet werden; bitte erneut versuchen',
  rememberChoice: 'Meine Auswahl merken',
  rememberChoiceForApp: 'Meine Auswahl für diese App merken',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  waiting: 'Ожидание одобрения',
  'detail.aria': 'Детали утверждения',
  escalation: 'Инструмент {toolName} запрашивает привилегированное выполнение',
  reject: 'Отклонить',
  rejectCountdown: 'Отклонить ({seconds}s)',
  allow: 'Разрешить',
  allowOnce: 'Разрешить один раз',
  allowAlways: 'Всегда разрешать',
  submitFailed: 'Не удалось отправить решение; повторите попытку',
  rememberChoice: 'Запомнить мой выбор',
  rememberChoiceForApp: 'Запомнить мой выбор для этого приложения',
} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  waiting: 'Aguardando aprovação',
  'detail.aria': 'Detalhes de aprovação',
  escalation: 'A ferramenta {toolName} solicita execução privilegiada',
  reject: 'Rejeitar',
  rejectCountdown: 'Rejeitar ({seconds}s)',
  allow: 'Permitir',
  allowOnce: 'Permitir uma vez',
  allowAlways: 'Sempre permitir',
  submitFailed: 'Falha ao enviar a decisão; tente novamente',
  rememberChoice: 'Lembrar minha escolha',
  rememberChoiceForApp: 'Lembrar minha escolha para este aplicativo',
} satisfies Record<keyof typeof en, string>

/** Locale bundles for the shell executor's settings page. */

import type { SettingsFormLabels } from '@deepseek-ai/dsh-client-ui-primitives/client'

/** Locale keys the page renders. */
export type ShellSettingsLocaleKey =
  | 'title' | 'description'
  | 'timeoutMs' | 'timeoutMsHint' | 'maxOutputBytes' | 'maxOutputBytesHint'
  | 'overridden' | 'reset' | 'readOnly' | 'unavailable'
  | 'save' | 'saving' | 'saveFailed' | 'dirty' | 'discard' | 'invalidNumber'

/** English copy. */
export const en: Record<ShellSettingsLocaleKey, string> = {
  title: 'Shell',
  description: 'Configure the per-command timeout and per-stream output cap for agent shell commands (Bash on macOS/Linux, PowerShell on Windows). Shown only when a local shell executor is available.',
  timeoutMs: 'Command timeout (ms)',
  timeoutMsHint: 'Maximum runtime in milliseconds for a single foreground command run by the agent. Commands exceeding this limit are stopped automatically. Clear and save to restore the default.',
  maxOutputBytes: 'Output cap (bytes)',
  maxOutputBytesHint: 'Maximum bytes kept in memory per output stream (stdout and stderr) for a single command. Excess output is automatically saved to a temporary file instead of being lost. Clear and save to restore the default.',
  overridden: 'Overridden',
  reset: 'Reset',
  readOnly: 'Settings are read-only in this environment.',
  unavailable: 'This feature isn’t available right now, so it can’t be configured.',
  save: 'Save',
  saving: 'Saving…',
  saveFailed: 'These settings couldn’t be saved; your edits were kept so you can adjust them.',
  dirty: 'Unsaved changes',
  discard: 'Discard',
  invalidNumber: 'Enter a number, or leave blank to use the default.',
}

/** Simplified Chinese copy. */
export const zh: Record<ShellSettingsLocaleKey, string> = {
  title: '终端',
  description: '配置智能体运行本地终端命令（macOS / Linux 为 Bash，Windows 为 PowerShell）时的单条命令超时时间与单次输出大小上限。仅在当前环境具备本地终端执行器时显示。',
  timeoutMs: '命令超时（毫秒）',
  timeoutMsHint: '智能体执行单条前台命令的最长允许运行时间（单位：毫秒）。超过该时长后命令会被自动停止。留空并保存可恢复默认值。',
  maxOutputBytes: '输出上限（字节）',
  maxOutputBytesHint: '单条命令每条输出流（标准输出、标准错误）在内存中保留的最大字节数。超出上限的内容会自动转存到临时文件，不会丢失。留空并保存可恢复默认值。',
  overridden: '已覆盖默认值',
  reset: '恢复默认',
  readOnly: '当前环境的设置为只读。',
  unavailable: '该功能当前不可用，暂时无法配置。',
  save: '保存',
  saving: '保存中…',
  saveFailed: '无法保存这些设置，已保留你的修改以便调整。',
  dirty: '有未保存修改',
  discard: '放弃',
  invalidNumber: '请填数字；留空表示使用默认值。',
}

/**
 * The form frame's copy, read from this page's dictionary.
 * @param t - the page's locale reader.
 * @returns the labels the shared settings form renders.
 */
export function formLabels(t: (key: ShellSettingsLocaleKey) => string): SettingsFormLabels {
  return {
    unavailable: t('unavailable'),
    readOnly: t('readOnly'),
    saveFailed: t('saveFailed'),
    save: t('save'),
    saving: t('saving'),
    dirty: t('dirty'),
    discard: t('discard'),
  }
}

/** Japanese copy, checked against the English keys. */
export const ja = {
  'title': 'シェル',
  'description': '各コマンドの実行時間と出力量を制限します。',
  'timeoutMs': 'コマンドのタイムアウト (ms)',
  'timeoutMsHint': '1つのコマンドが強制終了されるまでに実行できる時間。',
  'maxOutputBytes': 'ストリームごとの出力上限 (バイト)',
  'maxOutputBytesHint': 'この上限を超えた出力は失われず、一時ファイルに書き出されます。',
  'overridden': '上書き済み',
  'reset': 'デフォルトに戻す',
  'readOnly': 'このデプロイでは設定が読み取り専用で保存されます。',
  'unavailable': 'このプラグインは読み込まれていないため、現在設定できません。',
  'save': '保存',
  'saving': '保存中…',
  'dirty': '未保存の変更があります',
  'discard': '破棄',
  'saveFailed': 'デプロイがこれらの値を受け付けませんでした。修正のため残されています。',
  'invalidNumber': '数値を入力するか、空欄のままにするとデフォルトが使用されます。',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  title: 'Shell',
  description: 'Limite cuánto tiempo puede ejecutarse cada comando y cuánto puede generar.',
  timeoutMs: 'Tiempo de espera del comando (ms)',
  timeoutMsHint: 'Cuánto tiempo puede ejecutarse un comando antes de finalizar.',
  maxOutputBytes: 'Límite de salida por flujo (bytes)',
  maxOutputBytesHint: 'La salida más allá de esto se transfiere a un archivo temporal en lugar de perderse.',
  overridden: 'Anulado',
  reset: 'Restablecer los valores predeterminados',
  readOnly: 'Esta implementación almacena configuraciones de solo lectura.',
  unavailable: 'Este complemento no está cargado, por lo que no se puede configurar en este momento.',
  save: 'Guardar',
  saving: 'Guardando…',
  saveFailed: 'El despliegue no aceptó estos valores; quedaron para que usted los corrigiera.',
  dirty: 'Tienes cambios sin guardar',
  discard: 'Descartar',
  invalidNumber: 'Ingrese un número o déjelo en blanco para usar el valor predeterminado.',
} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  title: 'Shell',
  description: "Limitez la durée d'exécution de chaque commande et le volume de résultats qu'elle peut générer.",
  timeoutMs: "Délai d'expiration de la commande (ms)",
  timeoutMsHint: "Combien de temps une commande peut s'exécuter avant d'être terminée.",
  maxOutputBytes: 'Limite de sortie par flux (octets)',
  maxOutputBytesHint: "La sortie au-delà de cela se déverse dans un fichier temporaire plutôt que d'être perdue.",
  overridden: 'Remplacé',
  reset: 'Réinitialiser aux valeurs par défaut',
  readOnly: 'Ce déploiement stocke les paramètres en lecture seule.',
  unavailable: "Ce plugin n'est pas chargé, il ne peut donc pas être configuré pour le moment.",
  save: 'Enregistrer',
  saving: 'Sauvegarde…',
  saveFailed: "Le déploiement n'a pas accepté ces valeurs ; ils vous ont été laissés à corriger.",
  dirty: 'Vous avez des modifications non enregistrées',
  discard: 'Ignorer',
  invalidNumber: 'Entrez un numéro ou laissez ce champ vide pour utiliser la valeur par défaut.',
} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  title: 'Shell',
  description: 'Begrenzen Sie, wie lange jeder Befehl ausgeführt werden darf und wie viel er ausgeben darf.',
  timeoutMs: 'Befehls-Timeout (ms)',
  timeoutMsHint: 'Wie lange ein Befehl ausgeführt werden darf, bevor er beendet wird.',
  maxOutputBytes: 'Ausgabeobergrenze pro Stream (Byte)',
  maxOutputBytesHint: 'Darüber hinausgehende Ausgaben werden in eine temporäre Datei übertragen und gehen nicht verloren.',
  overridden: 'Überschrieben',
  reset: 'Auf Standard zurücksetzen',
  readOnly: 'Diese Bereitstellung speichert Einstellungen schreibgeschützt.',
  unavailable: 'Dieses Plugin ist nicht geladen und kann daher derzeit nicht konfiguriert werden.',
  save: 'Speichern',
  saving: 'Speichern…',
  saveFailed: 'Die Bereitstellung hat diese Werte nicht akzeptiert. Sie mussten sie korrigieren.',
  dirty: 'Es gibt ungespeicherte Änderungen',
  discard: 'Verwerfen',
  invalidNumber: 'Geben Sie eine Zahl ein oder lassen Sie das Feld leer, um den Standardwert zu verwenden.',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  title: 'Shell',
  description: 'Ограничьте продолжительность выполнения каждой команды и объем вывода.',
  timeoutMs: 'Таймаут команды (мс)',
  timeoutMsHint: 'Как долго может выполняться одна команда до ее завершения.',
  maxOutputBytes: 'Ограничение вывода на поток (байты)',
  maxOutputBytesHint: 'Вывод, выходящий за пределы этого, сохраняется во временный файл, а не теряется.',
  overridden: 'Переопределено',
  reset: 'Сбросить настройки по умолчанию',
  readOnly: 'В этом развертывании параметры сохраняются только для чтения.',
  unavailable: 'Этот плагин не загружен, поэтому его невозможно настроить прямо сейчас.',
  save: 'Сохранить',
  saving: 'Сохранение…',
  saveFailed: 'Развертывание не приняло эти значения; их оставили вам на исправление.',
  dirty: 'Есть несохранённые изменения',
  discard: 'Отменить',
  invalidNumber: 'Введите число или оставьте поле пустым, чтобы использовать значение по умолчанию.',
} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  title: 'Shell',
  description: 'Limite quanto tempo cada comando pode ser executado e quanto ele pode gerar.',
  timeoutMs: 'Tempo limite do comando (ms)',
  timeoutMsHint: 'Quanto tempo um comando pode ser executado antes de ser encerrado.',
  maxOutputBytes: 'Limite de saída por stream (bytes)',
  maxOutputBytesHint: 'A saída além disso é transferida para um arquivo temporário em vez de ser perdida.',
  overridden: 'Substituído',
  reset: 'Redefinir para o padrão',
  readOnly: 'Esta implantação armazena configurações somente leitura.',
  unavailable: 'Este plugin não está carregado, portanto não pode ser configurado agora.',
  save: 'Salvar',
  saving: 'Salvando…',
  saveFailed: 'A implantação não aceitou esses valores; eles foram deixados para você corrigir.',
  dirty: 'Há alterações não salvas',
  discard: 'Descartar',
  invalidNumber: 'Insira um número ou deixe em branco para usar o padrão.',
} satisfies Record<keyof typeof en, string>

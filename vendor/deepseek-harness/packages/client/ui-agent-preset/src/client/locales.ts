/** Locale bundles for the agent-preset hero chip, header label, and management section. */

import { guideEn, guideJa, guideEs, guideFr, guideDe, guideRu, guidePt, guideZh, type PresetGuideKey } from './guide-locales.ts'

/** Locale keys these surfaces render. */
export type AgentPresetSettingsKey =
  | PresetGuideKey
  | 'builtInGroup'
  | 'customGroup'
  | 'seatHint'
  | 'composerSeatHint'
  | 'composerSeatLabel'
  | 'composerNoticeTitle'
  | 'composerNoticeBody'
  | 'headerHint'
  | 'nav'
  | 'sectionIntro'
  | 'setDefault'
  | 'view'
  | 'presetStandardName'
  | 'presetStandardDescription'
  | 'presetChatName'
  | 'presetChatDescription'
  | 'presetPtcName'
  | 'presetPtcDescription'
  | 'presetMinimalName'
  | 'presetMinimalDescription'
  | 'presetCordisName'
  | 'presetCordisDescription'
  | 'inUse'
  | 'noDescription'
  | 'brokenBadge'
  | 'switchRefused'
  | 'standardUnavailable'
  | 'close'
  | 'creatorDraft'
  | 'createPlugin'
  | 'createPluginChecking'
  | 'createPluginUnavailable'
  | 'createPluginMissing'

/** English copy. */
export const en: Record<AgentPresetSettingsKey, string> = {
  ...guideEn,
  builtInGroup: 'Built-in', customGroup: 'Custom',
  sectionIntro: 'Choose the default operating mode for new sessions, which sets the agent’s tools and workflow.\n• Built-in modes include Standard, Chat, PTC, Minimal, and Creator (PTC and Minimal require coding view)\n• Create custom presets via Creator mode\n• A session’s preset is fixed after its first turn starts',

  seatHint: 'Choose the agent preset for your new task',
  composerSeatHint: 'Choose the agent preset this task continues with',
  composerSeatLabel: 'Agent preset: {name}',
  composerNoticeTitle: 'You can switch modes before starting the conversation',
  composerNoticeBody:
    'Use Standard mode for tasks, or Chat mode for everyday conversation and search.',
  headerHint: 'The agent preset chosen when this task started',
  nav: 'Agent presets',

  setDefault: 'Set as default',
  view: 'View configuration',

  presetStandardName: 'Standard mode',
  presetStandardDescription:
    'Code editing, file work, and terminal commands',
  presetChatName: 'Chat mode',
  presetChatDescription:
    'Chat and web search; no files or commands',
  presetPtcName: 'PTC mode',
  presetPtcDescription:
    'Batch tool calls, filtering, and aggregation in code',
  presetMinimalName: 'Minimal mode',
  presetMinimalDescription:
    'Shell and image reading only, for baselines',
  presetCordisName: 'Creator mode',
  presetCordisDescription:
    'Create plugins or custom modes via chat',

  inUse: 'Default',

  noDescription: 'No description.',
  brokenBadge: 'Couldn’t load',

  switchRefused: 'Couldn’t switch to “{name}”. Choose another mode.',
  standardUnavailable: 'Standard mode is unavailable. Restore it or choose another mode.',

  close: 'Close',

  creatorDraft: 'Create custom preset',
  createPlugin: 'Create plugin',
  createPluginChecking: 'Checking availability…',
  createPluginUnavailable: 'Unavailable. Reopen the menu and try again.',
  createPluginMissing: 'Creator mode unavailable',

}

/** Simplified Chinese copy. */
export const zh: Record<AgentPresetSettingsKey, string> = {
  ...guideZh,
  builtInGroup: '内置', customGroup: '自定义',
  sectionIntro: '为新会话选择默认的工作模式，决定智能体可用的工具集与协作方式。\n• 内置包含标准、聊天、PTC、极简与创造模式（PTC 与极简模式需开启「显示代码工作视图」）\n• 可通过创造模式制作自定义预设\n• 会话在发送第一条消息后即固定所用模式',

  seatHint: '选择新任务使用的智能体预设',
  composerSeatHint: '选择继续本任务使用的智能体预设',
  composerSeatLabel: '智能体预设：{name}',
  composerNoticeTitle: '开始对话前可以切换模式',
  composerNoticeBody: '执行任务用「标准模式」，日常聊天搜索用「聊天模式」。',
  headerHint: '本任务的智能体预设，在任务开始时确定',
  nav: '智能体预设',

  setDefault: '设为默认',
  view: '查看配置',

  presetStandardName: '标准模式',
  presetStandardDescription: '代码编辑、文件处理与终端命令',
  presetChatName: '聊天模式',
  presetChatDescription:
    '对话与联网搜索，不读写文件或运行命令',
  presetPtcName: 'PTC 模式',
  presetPtcDescription: '用代码批量调用、筛选与汇总',
  presetMinimalName: '极简模式',
  presetMinimalDescription: '仅终端与读图，适合基准对比',
  presetCordisName: '创造模式',
  presetCordisDescription: '通过对话创建插件或自定义模式',

  inUse: '默认',

  noDescription: '暂无描述。',
  brokenBadge: '加载失败',

  switchRefused: '无法切换到「{name}」，请改选其他模式。',
  standardUnavailable: '标准模式不可用，请恢复或改选其他模式。',

  close: '关闭',

  creatorDraft: '创建自定义预设',
  createPlugin: '创建插件',
  createPluginChecking: '检查可用性…',
  createPluginUnavailable: '暂不可用，请重开菜单后重试',
  createPluginMissing: '当前配置未启用创造模式',

}

// The resolution itself is the shared fold in `dsh-agent-preset-registry/display`,
// re-exported here so every surface in this plugin reads one path; the
// Settings plugin list inlines the same fold over this plugin's dictionaries.
export { isBuiltInPreset, presetDisplayText } from '@deepseek-ai/dsh-agent-preset-registry/display'
export type { PresetDisplaySource, PresetDisplayText } from '@deepseek-ai/dsh-agent-preset-registry/types'

/** Japanese copy, checked against the English keys. */
export const ja = {
  ...guideJa,
  'builtInGroup': '組み込み',
  'customGroup': 'カスタム',
  'sectionIntro': 'エージェントのツールと動作を選択します。日々のタスクには標準モードを、Wisle に機能を追加するにはクリエイターモードを使用してください。',
  'seatHint': '新しいタスクで使用するエージェントプリセットを選択',
  'composerSeatHint': 'このタスクを続けるエージェントプリセットを選択',
  'composerSeatLabel': 'エージェントプリセット: {name}',
  'composerNoticeTitle': '会話を始める前にモードを切り替えられます',
  'composerNoticeBody':
    'モードによって、エージェントのツールと動作が変わります。タスクの実行には標準モードを、会話や日常の検索にはチャットモードを使用してください。',
  'headerHint': 'このタスクの開始時に選択されたエージェントプリセット',
  'nav': 'エージェントプリセット',
  'setDefault': '新しいタスクの既定に設定',
  'view': '設定を表示',
  'presetStandardName': '標準モード',
  'presetStandardDescription': 'コード、ファイル、情報を扱います。検索、編集、ターミナルコマンドなどのツールを必要に応じて利用でき、ほとんどのタスクに適しています。',
  'presetChatName': 'チャットモード',
  'presetChatDescription':
    'DeepSeek ウェブ版に近い会話体験です。必要に応じてウェブ検索やリンクの読み取りを行って回答します。ファイルの読み書きやコマンドの実行は行いません。',
  'presetPtcName': 'PTC モード',
  'presetPtcDescription': '標準モードのすべての機能を含みます。ツールを一括で呼び出し、その結果を絞り込み、整理、重複排除、集計、要約するタスクに適しています。',
  'presetMinimalName': '最小モード',
  'presetMinimalDescription': 'エージェントはターミナルと画像読み取りを使用し、コンテキスト圧縮にも対応します。基本的な性能のテストや比較に役立ちます。',
  'presetCordisName': 'クリエイターモード',
  'presetCordisDescription': '会話を通じて Wisle をカスタマイズします。機能や UI を追加するプラグインをエージェントに書かせたり、ツールとプロンプトを組み合わせて独自のモードを作成したりできます。',
  'inUse': '新しいタスクの既定',
  'noDescription': '説明はありません。',
  'brokenBadge': '読み込みに失敗',
  'switchRefused': '{name} に切り替えられませんでした: {reason}',
  'standardUnavailable': '標準モードは利用できません。復元するか、利用可能な別のモードを選択してください。',
  'close': '閉じる',
  'creatorDraft': 'エージェントにプリセット作成を手伝ってもらう',
  'createPlugin': 'エージェントにプラグインを作成してもらう',
  'createPluginChecking': 'クリエイターモードが利用可能か確認中',
  'createPluginUnavailable': '一時的に利用できません。このメニューを開き直して再試行してください',
  'createPluginMissing': 'この構成にはクリエイターモードが含まれていません',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  ...guideEs,
  builtInGroup: 'Incorporado', customGroup: 'personalizado',
  sectionIntro: 'Elija las herramientas del agente y cómo funciona. Utilice el modo Estándar para las tareas diarias o el modo Creador para agregar capacidades a Wisle.',

  seatHint: 'Elija el agente preestablecido para su nueva tarea',
  composerSeatHint: 'Elija el agente preestablecido con el que continúa esta tarea',
  composerSeatLabel: 'Agente preestablecido: {name}',
  composerNoticeTitle: 'Puede cambiar de modo antes de iniciar la conversación',
  composerNoticeBody:
    'El modo define las herramientas del agente y cómo funciona. Utilice el modo Estándar para realizar tareas o el modo Chat para conversar y hacer búsquedas cotidianas.',
  headerHint: 'El agente preestablecido elegido cuando comenzó esta tarea',
  nav: 'Ajustes preestablecidos del agente',

  setDefault: 'Establecer como nueva tarea predeterminada',
  view: 'Ver configuración',

  presetStandardName: 'Modo estándar',
  presetStandardDescription:
    'Trabaje con código, archivos e información. Adecuado para la mayoría de las tareas, con búsqueda, edición, comandos de terminal y otras herramientas disponibles según sea necesario.',
  presetChatName: 'Modo chat',
  presetChatDescription:
    'Una conversación parecida a la de DeepSeek en la web. El agente busca en la web y lee enlaces cuando hace falta; no lee ni modifica archivos ni ejecuta comandos.',
  presetPtcName: 'Modo PTC',
  presetPtcDescription:
    'Incluye todas las capacidades del modo Estándar. Más adecuado para tareas que llaman a herramientas en lotes y luego filtran, organizan, deduplican, cuentan o resumen los resultados.',
  presetMinimalName: 'modo mínimo',
  presetMinimalDescription:
    'El agente utiliza un terminal y lectura de imágenes, con compactación de contexto. Útil para probar y comparar su rendimiento básico.',
  presetCordisName: 'Modo creador',
  presetCordisDescription:
    'Personaliza Wisle a través de la conversación. Deje que el agente escriba complementos que agreguen funciones o interfaz de usuario, o combine herramientas e indicaciones para crear su propio modo.',

  inUse: 'Nueva tarea predeterminada',

  noDescription: 'Sin descripción.',
  brokenBadge: 'No se pudo cargar',

  switchRefused: 'No se pudo cambiar a {name}: {reason}',
  standardUnavailable: 'El modo estándar no está disponible. Restáuralo o elige otro modo disponible.',

  close: 'Cerrar',

  creatorDraft: 'Deja que el agente me ayude a crear un preset',
  createPlugin: 'Deje que el agente cree un complemento',
  createPluginChecking: 'Comprobando si el modo Creador está disponible',
  createPluginUnavailable: 'Temporalmente no disponible. Vuelve a abrir este menú para volver a intentarlo.',
  createPluginMissing: 'El modo creador no está incluido en esta configuración.',

} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  ...guideFr,
  builtInGroup: 'Intégré', customGroup: 'Personnalisé',
  sectionIntro: 'Choisissez les outils de l’agent et son fonctionnement. Utilisez le mode Standard pour les tâches quotidiennes ou le mode Créateur pour ajouter des fonctionnalités à Wisle.',

  seatHint: "Choisissez le préréglage d'agent pour votre nouvelle tâche",
  composerSeatHint: "Choisissez le préréglage d'agent avec lequel cette tâche continue",
  composerSeatLabel: "Préréglage d'agent : {name}",
  composerNoticeTitle: 'Vous pouvez changer de mode avant de commencer la conversation',
  composerNoticeBody:
    'Le mode définit les outils de l’agent et son fonctionnement. Utilisez le mode Standard pour réaliser des tâches ou le mode Discussion pour converser et faire des recherches courantes.',
  headerHint: "Le préréglage d'agent choisi au démarrage de cette tâche",
  nav: "Préréglages d'agent",

  setDefault: 'Définir comme nouvelle tâche par défaut',
  view: 'Afficher la configuration',

  presetStandardName: 'Mode standard',
  presetStandardDescription:
    'Travaillez avec du code, des fichiers et des informations. Convient à la plupart des tâches, avec recherche, édition, commandes de terminal et autres outils disponibles selon les besoins.',
  presetChatName: 'Mode discussion',
  presetChatDescription:
    "Une conversation proche de celle de DeepSeek sur le web. L'agent recherche sur le web et lit des liens au besoin ; il ne lit ni ne modifie de fichiers et n'exécute aucune commande.",
  presetPtcName: 'Mode PTC',
  presetPtcDescription:
    'Inclut toutes les fonctionnalités du mode Standard. Mieux adapté aux tâches qui appellent des outils par lots, puis filtrent, organisent, dédupliquent, comptent ou résument les résultats.',
  presetMinimalName: 'Mode minimal',
  presetMinimalDescription:
    "L'agent utilise un terminal et une lecture d'image, avec compactage du contexte. Utile pour tester et comparer ses performances de base.",
  presetCordisName: 'Mode Créateur',
  presetCordisDescription:
    "Personnalisez Wisle via la conversation. Laissez l'agent écrire des plugins qui ajoutent des fonctionnalités ou une interface utilisateur, ou combinez des outils et des invites pour créer votre propre mode.",

  inUse: 'Nouvelle tâche par défaut',

  noDescription: 'Aucune description.',
  brokenBadge: 'Échec du chargement',

  switchRefused: 'Impossible de passer à {name} : {reason}',
  standardUnavailable: "Le mode standard n'est pas disponible. Restaurez-le ou choisissez un autre mode disponible.",

  close: 'Fermer',

  creatorDraft: "Laissez l'agent m'aider à créer un préréglage",
  createPlugin: "Laissez l'agent créer un plugin",
  createPluginChecking: 'Vérifier si le mode Créateur est disponible',
  createPluginUnavailable: 'Temporairement indisponible. Rouvrez ce menu pour réessayer',
  createPluginMissing: "Le mode Créateur n'est pas inclus dans cette configuration",

} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  ...guideDe,
  builtInGroup: 'Eingebaut', customGroup: 'Benutzerdefiniert',
  sectionIntro: 'Wählen Sie die Tools des Agenten und deren Funktionsweise aus. Verwenden Sie den Standardmodus für alltägliche Aufgaben oder den Creator-Modus, um Wisle Funktionen hinzuzufügen.',

  seatHint: 'Wählen Sie die Agentenvoreinstellung für Ihre neue Aufgabe',
  composerSeatHint: 'Wählen Sie die Agentenvoreinstellung, mit der diese Aufgabe fortgesetzt wird',
  composerSeatLabel: 'Agentenvoreinstellung: {name}',
  composerNoticeTitle: 'Sie können den Modus wechseln, bevor Sie die Unterhaltung beginnen',
  composerNoticeBody:
    'Der Modus legt die Tools des Agenten und seine Arbeitsweise fest. Verwenden Sie den Standardmodus für Aufgaben oder den Chatmodus für Unterhaltungen und alltägliche Suchen.',
  headerHint: 'Die Agentenvoreinstellung, die beim Start dieser Aufgabe ausgewählt wurde',
  nav: 'Agentenvoreinstellungen',

  setDefault: 'Als Standard für neue Aufgabe festlegen',
  view: 'Konfiguration anzeigen',

  presetStandardName: 'Standardmodus',
  presetStandardDescription:
    'Arbeiten Sie mit Code, Dateien und Informationen. Geeignet für die meisten Aufgaben, da bei Bedarf Suche, Bearbeitung, Terminalbefehle und andere Tools verfügbar sind.',
  presetChatName: 'Chatmodus',
  presetChatDescription:
    'Eine Unterhaltung ähnlich wie mit DeepSeek im Web. Der Agent sucht bei Bedarf im Web und liest Links; er liest und ändert keine Dateien und führt keine Befehle aus.',
  presetPtcName: 'PTC-Modus',
  presetPtcDescription:
    'Beinhaltet alle Funktionen des Standardmodus. Besser geeignet für Aufgaben, bei denen Tools stapelweise aufgerufen und die Ergebnisse dann gefiltert, organisiert, dedupliziert, gezählt oder zusammengefasst werden.',
  presetMinimalName: 'Minimalmodus',
  presetMinimalDescription:
    'Der Agent verwendet ein Terminal und das Lesen von Bildern mit Kontextkomprimierung. Nützlich zum Testen und Vergleichen der Grundleistung.',
  presetCordisName: 'Erstellermodus',
  presetCordisDescription:
    'Passen Sie Wisle durch Gespräche an. Lassen Sie den Agenten Plugins schreiben, die Funktionen oder Benutzeroberflächen hinzufügen, oder kombinieren Sie Tools und Eingabeaufforderungen, um Ihren eigenen Modus zu erstellen.',

  inUse: 'Neuer Aufgabenstandard',

  noDescription: 'Keine Beschreibung.',
  brokenBadge: 'Laden fehlgeschlagen',

  switchRefused: 'Konnte nicht zu {name} wechseln: {reason}',
  standardUnavailable: 'Der Standardmodus ist nicht verfügbar. Stellen Sie es wieder her oder wählen Sie einen anderen verfügbaren Modus.',

  close: 'Schließen',

  creatorDraft: 'Lassen Sie sich vom Agenten beim Erstellen einer Voreinstellung helfen',
  createPlugin: 'Lassen Sie den Agenten ein Plugin erstellen',
  createPluginChecking: 'Prüfen, ob der Creator-Modus verfügbar ist',
  createPluginUnavailable: 'Vorübergehend nicht verfügbar. Öffnen Sie dieses Menü erneut, um es erneut zu versuchen',
  createPluginMissing: 'Der Creator-Modus ist in dieser Konfiguration nicht enthalten',

} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  ...guideRu,
  builtInGroup: 'Встроенный', customGroup: 'Пользовательский',
  sectionIntro: 'Выбирайте инструменты агента и то, как они работают. Используйте стандартный режим для повседневных задач или режим Creator, чтобы расширить возможности Wisle.',

  seatHint: 'Выберите предустановку агента для вашей новой задачи',
  composerSeatHint: 'Выберите предустановку агента, с которой продолжится эта задача',
  composerSeatLabel: 'Предустановка агента: {name}',
  composerNoticeTitle: 'Перед началом диалога можно сменить режим',
  composerNoticeBody:
    'Режим определяет инструменты агента и то, как он работает. Используйте стандартный режим для выполнения задач или режим чата для общения и повседневного поиска.',
  headerHint: 'Предварительная настройка агента, выбранная при запуске этой задачи',
  nav: 'Настройки агента',

  setDefault: 'Установить в качестве новой задачи по умолчанию',
  view: 'Посмотреть конфигурацию',

  presetStandardName: 'Стандартный режим',
  presetStandardDescription:
    'Работайте с кодом, файлами и информацией. Подходит для большинства задач, с поиском, редактированием, командами терминала и другими инструментами, доступными по мере необходимости.',
  presetChatName: 'Режим чата',
  presetChatDescription:
    'Диалог, близкий к DeepSeek в веб-версии. Агент при необходимости ищет в интернете и читает ссылки; он не читает и не изменяет файлы и не выполняет команды.',
  presetPtcName: 'Режим PTC',
  presetPtcDescription:
    'Включает все возможности стандартного режима. Лучше подходит для задач, которые вызывают инструменты в пакетном режиме, а затем фильтруют, организуют, дедуплицируют, подсчитывают или суммируют результаты.',
  presetMinimalName: 'Минимальный режим',
  presetMinimalDescription:
    'Агент использует терминал и чтение изображений со сжатием контекста. Полезно для тестирования и сравнения его базовой производительности.',
  presetCordisName: 'Режим автора',
  presetCordisDescription:
    'Настройте Wisle через разговор. Позвольте агенту писать плагины, которые добавляют функции или пользовательский интерфейс, или комбинируйте инструменты и подсказки для создания собственного режима.',

  inUse: 'Новая задача по умолчанию',

  noDescription: 'Нет описания.',
  brokenBadge: 'Не удалось загрузить',

  switchRefused: 'Не удалось переключиться на {name}: {reason}',
  standardUnavailable: 'Стандартный режим недоступен. Восстановите его или выберите другой доступный режим.',

  close: 'Закрыть',

  creatorDraft: 'Позвольте агенту помочь мне создать пресет',
  createPlugin: 'Позвольте агенту создать плагин',
  createPluginChecking: 'Проверка доступности режима Creator',
  createPluginUnavailable: 'Временно недоступен. Откройте это меню еще раз, чтобы повторить попытку.',
  createPluginMissing: 'Режим Creator не включен в эту конфигурацию.',

} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  ...guidePt,
  builtInGroup: 'Integrado', customGroup: 'Personalizado',
  sectionIntro: 'Escolha as ferramentas do agente e como funciona. Use o modo Padrão para tarefas diárias ou o modo Criador para adicionar recursos ao Wisle.',

  seatHint: 'Escolha a predefinição de agente para sua nova tarefa',
  composerSeatHint: 'Escolha a predefinição de agente com a qual esta tarefa continua',
  composerSeatLabel: 'Predefinição de agente: {name}',
  composerNoticeTitle: 'Você pode trocar de modo antes de começar a conversa',
  composerNoticeBody:
    'O modo define as ferramentas do agente e como ele funciona. Use o modo Padrão para executar tarefas ou o modo de conversa para conversar e fazer buscas do dia a dia.',
  headerHint: 'A predefinição do agente escolhida quando esta tarefa foi iniciada',
  nav: 'Predefinições de agente',

  setDefault: 'Definir como nova tarefa padrão',
  view: 'Ver configuração',

  presetStandardName: 'Modo padrão',
  presetStandardDescription:
    'Trabalhe com código, arquivos e informações. Adequado para a maioria das tarefas, com pesquisa, edição, comandos de terminal e outras ferramentas disponíveis conforme necessário.',
  presetChatName: 'Modo de conversa',
  presetChatDescription:
    'Uma conversa parecida com a do DeepSeek na web. O agente pesquisa na web e lê links quando necessário; ele não lê nem altera arquivos e não executa comandos.',
  presetPtcName: 'modo PTC',
  presetPtcDescription:
    'Inclui todos os recursos do modo Padrão. Mais adequado para tarefas que chamam ferramentas em lotes e depois filtram, organizam, desduplicam, contam ou resumem os resultados.',
  presetMinimalName: 'Modo mínimo',
  presetMinimalDescription:
    'O agente utiliza terminal e leitura de imagens, com compactação de contexto. Útil para testar e comparar seu desempenho básico.',
  presetCordisName: 'Modo criador',
  presetCordisDescription:
    'Personalize Wisle por meio de conversa. Deixe o agente escrever plug-ins que adicionem recursos ou UI, ou combine ferramentas e prompts para criar seu próprio modo.',

  inUse: 'Novo padrão de tarefa',

  noDescription: 'Nenhuma descrição.',
  brokenBadge: 'Falha ao carregar',

  switchRefused: 'Não foi possível mudar para {name}: {reason}',
  standardUnavailable: 'O modo padrão não está disponível. Restaure-o ou escolha outro modo disponível.',

  close: 'Fechar',

  creatorDraft: 'Deixe o agente me ajudar a criar uma predefinição',
  createPlugin: 'Deixe o agente criar um plugin',
  createPluginChecking: 'Verificando se o modo Criador está disponível',
  createPluginUnavailable: 'Temporariamente indisponível. Reabra este menu para tentar novamente',
  createPluginMissing: 'O modo criador não está incluído nesta configuração',

} satisfies Record<keyof typeof en, string>

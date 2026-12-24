/** Copy of the Select Workspace Directory dialog. */

/** Dictionary namespace owned by this plugin. */
export const NS = 'directory-browser'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Select Workspace Directory dialog copy. */
    'directory-browser': DirectoryBrowserLocaleKey
  }
}

/** Simplified Chinese dictionary and key source of truth. */
export const zh = {
  'browser.title': '选择工作区文件夹',
  'browser.home': '主目录',
  'browser.newFolder': '新建文件夹',
  'browser.folderName': '文件夹名称',
  'browser.createIn': '在"{name}"中新建文件夹',
  'browser.untitledFolder': '未命名文件夹',
  'browser.create': '创建',
  'browser.cancel': '取消',
  'browser.open': '打开',
  'browser.editPath': '编辑路径',
  'browser.loading': '加载中…',
  'browser.truncated': '文件夹过多，仅显示开头部分。',
  'browser.showHidden': '显示隐藏文件',
  'browser.goHome': '转到主目录',
  'browser.computer': '此电脑',
  'browser.retry': '重试',
  'browser.dismiss': '关闭提示',
  'browser.close': '关闭',
  'browser.tabLocal': '本机',
  'browser.tabRemote': '远程连接',
  'browser.nativePicker': 'Windows 文件夹选择器',
  'browser.nativeDescription': '通过系统窗口选择本地文件夹；关闭下方开关可切回应用内浏览。',
  'browser.openNative': '选择文件夹',
  'browser.openingNative': '选择中…',
}

/** Every key the dialog translates. */
export type DirectoryBrowserLocaleKey = keyof typeof zh

/** English dictionary. */
export const en: Record<DirectoryBrowserLocaleKey, string> = {
  'browser.title': 'Select workspace folder',
  'browser.home': 'Home',
  'browser.newFolder': 'New folder',
  'browser.folderName': 'Folder name',
  'browser.createIn': 'New folder in "{name}"',
  'browser.untitledFolder': 'Untitled folder',
  'browser.create': 'Create',
  'browser.cancel': 'Cancel',
  'browser.open': 'Open',
  'browser.editPath': 'Edit path',
  'browser.loading': 'Loading…',
  'browser.truncated': 'Too many folders to list; only the beginning is shown.',
  'browser.showHidden': 'Show hidden files',
  'browser.goHome': 'Go to Home',
  'browser.computer': 'This PC',
  'browser.retry': 'Retry',
  'browser.dismiss': 'Dismiss notification',
  'browser.close': 'Close',
  'browser.tabLocal': 'Local',
  'browser.tabRemote': 'Remote connection',
  'browser.nativePicker': 'Windows folder picker',
  'browser.nativeDescription': 'Choose a local folder with the system dialog, or turn off the switch below to browse in-app.',
  'browser.openNative': 'Choose folder',
  'browser.openingNative': 'Choosing…',
}

const enExtras = {
  'browser.goHome': en['browser.goHome'],
  'browser.computer': en['browser.computer'],
  'browser.retry': en['browser.retry'],
  'browser.dismiss': en['browser.dismiss'],
  'browser.tabLocal': en['browser.tabLocal'],
  'browser.tabRemote': en['browser.tabRemote'],
  'browser.nativePicker': en['browser.nativePicker'],
  'browser.nativeDescription': en['browser.nativeDescription'],
  'browser.openNative': en['browser.openNative'],
  'browser.openingNative': en['browser.openingNative'],
} as const

/** Japanese dictionary. */
export const ja: Record<DirectoryBrowserLocaleKey, string> = {
  'browser.title': 'ワークスペースディレクトリを選択',
  'browser.home': 'ホーム',
  'browser.newFolder': '新しいフォルダ',
  'browser.folderName': 'フォルダ名',
  'browser.createIn': '「{name}」内に新しいフォルダ',
  'browser.untitledFolder': '名称未設定フォルダ',
  'browser.create': '作成',
  'browser.cancel': 'キャンセル',
  'browser.open': '開く',
  'browser.editPath': 'パスを編集',
  'browser.loading': '読み込み中…',
  'browser.truncated': 'フォルダが多すぎて一覧表示できません。先頭のみ表示しています。',
  'browser.showHidden': '隠しファイルを表示',
  ...enExtras,
  'browser.close': '閉じる',
}

/** Spanish dictionary. */
export const es: Record<DirectoryBrowserLocaleKey, string> = {
  'browser.title': 'Seleccionar carpeta de trabajo',
  'browser.home': 'Inicio',
  'browser.newFolder': 'Nueva carpeta',
  'browser.folderName': 'Nombre de la carpeta',
  'browser.createIn': 'Nueva carpeta en "{name}"',
  'browser.untitledFolder': 'Carpeta sin título',
  'browser.create': 'Crear',
  'browser.cancel': 'Cancelar',
  'browser.open': 'Abrir',
  'browser.editPath': 'Editar ruta',
  'browser.loading': 'Cargando…',
  'browser.truncated': 'Hay demasiadas carpetas; solo se muestra el principio.',
  'browser.showHidden': 'Mostrar archivos ocultos',
  ...enExtras,
  'browser.close': 'Cerrar',
}

/** French dictionary. */
export const fr: Record<DirectoryBrowserLocaleKey, string> = {
  'browser.title': 'Choisir le dossier de travail',
  'browser.home': 'Dossier personnel',
  'browser.newFolder': 'Nouveau dossier',
  'browser.folderName': 'Nom du dossier',
  'browser.createIn': 'Nouveau dossier dans « {name} »',
  'browser.untitledFolder': 'Dossier sans titre',
  'browser.create': 'Créer',
  'browser.cancel': 'Annuler',
  'browser.open': 'Ouvrir',
  'browser.editPath': 'Modifier le chemin',
  'browser.loading': 'Chargement…',
  'browser.truncated': 'Trop de dossiers à afficher ; seul le début est affiché.',
  'browser.showHidden': 'Afficher les fichiers cachés',
  ...enExtras,
  'browser.close': 'Fermer',
}

/** German dictionary. */
export const de: Record<DirectoryBrowserLocaleKey, string> = {
  'browser.title': 'Arbeitsverzeichnis auswählen',
  'browser.home': 'Persönlicher Ordner',
  'browser.newFolder': 'Neuer Ordner',
  'browser.folderName': 'Ordnername',
  'browser.createIn': 'Neuer Ordner in „{name}“',
  'browser.untitledFolder': 'Unbenannter Ordner',
  'browser.create': 'Erstellen',
  'browser.cancel': 'Abbrechen',
  'browser.open': 'Öffnen',
  'browser.editPath': 'Pfad bearbeiten',
  'browser.loading': 'Laden…',
  'browser.truncated': 'Zu viele Ordner; nur der Anfang wird angezeigt.',
  'browser.showHidden': 'Versteckte Dateien anzeigen',
  ...enExtras,
  'browser.close': 'Schließen',
}

/** Russian dictionary. */
export const ru: Record<DirectoryBrowserLocaleKey, string> = {
  'browser.title': 'Выбрать рабочую папку',
  'browser.home': 'Домашняя папка',
  'browser.newFolder': 'Новая папка',
  'browser.folderName': 'Имя папки',
  'browser.createIn': 'Новая папка в «{name}»',
  'browser.untitledFolder': 'Папка без названия',
  'browser.create': 'Создать',
  'browser.cancel': 'Отмена',
  'browser.open': 'Открыть',
  'browser.editPath': 'Изменить путь',
  'browser.loading': 'Загрузка…',
  'browser.truncated': 'Папок слишком много; показана только начальная часть списка.',
  'browser.showHidden': 'Показать скрытые файлы',
  ...enExtras,
  'browser.close': 'Закрыть',
}

/** Portuguese dictionary. */
export const pt: Record<DirectoryBrowserLocaleKey, string> = {
  'browser.title': 'Selecionar pasta de trabalho',
  'browser.home': 'Pasta pessoal',
  'browser.newFolder': 'Nova pasta',
  'browser.folderName': 'Nome da pasta',
  'browser.createIn': 'Nova pasta em "{name}"',
  'browser.untitledFolder': 'Pasta sem nome',
  'browser.create': 'Criar',
  'browser.cancel': 'Cancelar',
  'browser.open': 'Abrir',
  'browser.editPath': 'Editar caminho',
  'browser.loading': 'Carregando…',
  'browser.truncated': 'Há pastas demais; apenas o início é exibido.',
  'browser.showHidden': 'Mostrar arquivos ocultos',
  ...enExtras,
  'browser.close': 'Fechar',
}

/** English card frame, fallback and settings copy. */
export const en = {
  expandBrief: 'Show more', collapseBrief: 'Show less',
  dismiss: 'Not now', dismissed: 'Dismissed',
  unavailable: 'This action is unavailable. Check the plugin in Plugins.',
  transport: 'Couldn’t confirm the result. Reconnect, check the card, and try again.',
  'settings.title': 'Personalized recommendations',
  'settings.details': 'Shows recommendation cards below answers based on your needs:\n• Proposes a reusable personalized page or small tool, built in the background after you click Create.\n• Recommends a built-in plugin or connector when you ask how to use the app, lack a capability, or need an external app, enabled or installed after you click Enable.\nTurning this off stops new cards without affecting existing pages or enabled plugins.',
  'settings.detailsLabel': 'About personalized recommendations',
  'settings.error': 'Couldn’t save. Try again.',
}

/** Keys shared by every dictionary. */
export type ActionCardKey = keyof typeof en

/** Chinese card frame, fallback and settings copy. */
export const zh: Record<ActionCardKey, string> = {
  expandBrief: '展开', collapseBrief: '收起',
  dismiss: '暂不需要', dismissed: '已忽略',
  unavailable: '暂时无法执行，请到插件页面查看',
  transport: '无法确认结果，请重连并查看卡片状态后重试。',
  'settings.title': '个性化推荐',
  'settings.details': '在回答下方根据你的需求展示推荐卡片：\n• 需要可长期使用的页面或小工具时，提议新建个性化页面，点击「创建」后在后台生成。\n• 询问本应用用法、缺少某项能力或任务需要外部应用时，推荐对应内置插件或连接器，点击「启用」即可开启或安装。\n关闭后不再展示新的推荐卡片，不影响已创建的页面和已启用的插件。',
  'settings.detailsLabel': '个性化推荐说明',
  'settings.error': '保存失败，请重试',
}

/** Japanese card frame, fallback and settings copy. */
export const ja: Record<ActionCardKey, string> = {
  expandBrief: 'すべて表示', collapseBrief: '折りたたむ',
  dismiss: '今はしない', dismissed: '却下済み',
  unavailable: 'この操作は利用できません。プラグイン画面でプラグインを確認してください。',
  transport: '結果を確認できませんでした。再接続してカードを確認してから再試行してください。',
  'settings.title': 'パーソナライズされたおすすめ',
  'settings.details': '長く使えるページや小さなツールが欲しいときは新しいパーソナルページを提案し、「作成」をクリックするとバックグラウンドで生成します。このアプリで何かをする方法を尋ねたときや機能が足りないと言ったときは、それを提供する内蔵プラグインを推薦し、「有効にする」をクリックすると有効になります。',
  'settings.detailsLabel': 'パーソナライズされたおすすめについて',
  'settings.error': '保存できませんでした。再試行してください。',
}

/** Spanish card frame, fallback and settings copy. */
export const es: Record<ActionCardKey, string> = {
  expandBrief: 'Mostrar más', collapseBrief: 'Mostrar menos',
  dismiss: 'Ahora no', dismissed: 'Descartado',
  unavailable: 'Esta acción no está disponible. Revisa el complemento en Complementos.',
  transport: 'No se pudo confirmar el resultado. Vuelve a conectarte y revisa la tarjeta antes de reintentar.',
  'settings.title': 'Recomendaciones personalizadas',
  'settings.details': 'Cuando quieres una página o una pequeña herramienta para conservar, propone una nueva página personalizada, que se genera en segundo plano al hacer clic en Crear; cuando preguntas cómo hacer algo en esta aplicación o dices que falta una función, recomienda el complemento integrado que la ofrece, que se activa al hacer clic en Habilitar.',
  'settings.detailsLabel': 'Acerca de las recomendaciones personalizadas',
  'settings.error': 'No se pudo guardar. Por favor inténtalo de nuevo.',
}

/** French card frame, fallback and settings copy. */
export const fr: Record<ActionCardKey, string> = {
  expandBrief: 'Afficher plus', collapseBrief: 'Afficher moins',
  dismiss: 'Pas maintenant', dismissed: 'Ignoré',
  unavailable: "Cette action n'est pas disponible. Vérifiez le plugin dans Plugins.",
  transport: 'Impossible de confirmer le résultat. Reconnectez-vous et vérifiez la carte avant de réessayer.',
  'settings.title': 'Recommandations personnalisées',
  'settings.details': 'Lorsque vous voulez une page ou un petit outil à conserver, propose une nouvelle page personnalisée, générée en arrière-plan après un clic sur Créer ; lorsque vous demandez comment faire quelque chose dans cette application ou signalez qu’une fonctionnalité manque, recommande le plugin intégré qui la fournit, activé lorsque vous cliquez sur Activer.',
  'settings.detailsLabel': 'À propos des recommandations personnalisées',
  'settings.error': "Impossible d'enregistrer. Veuillez réessayer.",
}

/** German card frame, fallback and settings copy. */
export const de: Record<ActionCardKey, string> = {
  expandBrief: 'Mehr anzeigen', collapseBrief: 'Weniger anzeigen',
  dismiss: 'Nicht jetzt', dismissed: 'Verworfen',
  unavailable: 'Diese Aktion ist nicht verfügbar. Prüfen Sie das Plugin unter Plugins.',
  transport: 'Das Ergebnis konnte nicht bestätigt werden. Verbinden Sie sich erneut und prüfen Sie die Karte, bevor Sie es erneut versuchen.',
  'settings.title': 'Personalisierte Empfehlungen',
  'settings.details': 'Wenn Sie eine Seite oder ein kleines Tool zur dauerhaften Nutzung möchten, wird eine neue personalisierte Seite vorgeschlagen, die nach einem Klick auf Erstellen im Hintergrund erstellt wird; wenn Sie fragen, wie etwas in dieser App geht, oder sagen, dass eine Funktion fehlt, wird das integrierte Plugin empfohlen, das sie bereitstellt, und nach einem Klick auf Aktivieren eingeschaltet.',
  'settings.detailsLabel': 'Über personalisierte Empfehlungen',
  'settings.error': 'Konnte nicht gespeichert werden. Bitte versuchen Sie es erneut.',
}

/** Russian card frame, fallback and settings copy. */
export const ru: Record<ActionCardKey, string> = {
  expandBrief: 'Показать больше', collapseBrief: 'Показать меньше',
  dismiss: 'Не сейчас', dismissed: 'Отклонено',
  unavailable: 'Это действие недоступно. Проверьте плагин в разделе «Плагины».',
  transport: 'Не удалось подтвердить результат. Переподключитесь и проверьте карточку перед повторной попыткой.',
  'settings.title': 'Персональные рекомендации',
  'settings.details': 'Когда вам нужна страница или небольшой инструмент для постоянного использования, предлагает новую персональную страницу, которая создается в фоне после нажатия «Создать»; когда вы спрашиваете, как что-то сделать в этом приложении, или говорите, что не хватает какой-то возможности, рекомендует встроенный плагин, который ее предоставляет, и включает его после нажатия «Включить».',
  'settings.detailsLabel': 'О персональных рекомендациях',
  'settings.error': 'Не удалось сохранить. Пожалуйста, попробуйте еще раз.',
}

/** Portuguese card frame, fallback and settings copy. */
export const pt: Record<ActionCardKey, string> = {
  expandBrief: 'Mostrar mais', collapseBrief: 'Mostrar menos',
  dismiss: 'Agora não', dismissed: 'Dispensado',
  unavailable: 'Esta ação não está disponível. Verifique o plug-in em Plug-ins.',
  transport: 'Não foi possível confirmar o resultado. Reconecte-se e verifique o cartão antes de tentar novamente.',
  'settings.title': 'Recomendações personalizadas',
  'settings.details': 'Quando você quer uma página ou uma pequena ferramenta para manter, propõe uma nova página personalizada, gerada em segundo plano depois que você clica em Criar; quando você pergunta como fazer algo neste aplicativo ou diz que falta um recurso, recomenda o plug-in integrado que o oferece, ativado quando você clica em Ativar.',
  'settings.detailsLabel': 'Sobre as recomendações personalizadas',
  'settings.error': 'Não foi possível salvar. Por favor, tente novamente.',
}

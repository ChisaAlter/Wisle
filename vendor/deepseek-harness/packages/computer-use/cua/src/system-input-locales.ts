/** Scope and interruption shown before the user grants system input. */
export const systemInputControlPrompt = {
  question: {
    en: 'Allow the agent to directly control your keyboard and mouse?',
    zh: '允许智能体直接控制你的键盘和鼠标吗？',
    ja: 'エージェントにキーボードとマウスの直接操作を許可しますか？',
    es: '¿Permitir que el agente controle directamente tu teclado y ratón?',
    fr: 'Autoriser l’agent à contrôler directement votre clavier et votre souris ?',
    de: 'Darf der Agent Ihre Tastatur und Maus direkt steuern?',
    ru: 'Разрешить агенту напрямую управлять вашей клавиатурой и мышью?',
    pt: 'Permitir que o agente controle diretamente seu teclado e mouse?',
  },
  detail: {
    en: 'The agent will send keystrokes and move or click the mouse, which may interrupt you. Valid for this session only; expires when you close it or restart Wisle.',
    zh: '允许后智能体可直接操作键鼠，可能打断当前操作。授权仅本次会话有效，关闭会话或重启 Wisle 后失效。',
    ja: '許可すると、エージェントがキー入力やマウスの移動・クリックを直接行えるようになり、作業が中断される場合があります。この許可は現在のセッション中のみ有効で、セッションを閉じるか DeepSeek Harness を再起動すると自動的に失効します。',
    es: 'Si lo permites, el agente podrá pulsar teclas y mover o hacer clic con el ratón, lo que puede interrumpir tu actividad actual. Este permiso solo es válido en esta sesión y caduca al cerrarla o reiniciar DeepSeek Harness.',
    fr: 'Une fois autorisé, l’agent peut saisir des touches, déplacer la souris et cliquer, ce qui peut interrompre votre activité en cours. Cette autorisation ne s’applique qu’à cette session et expire lorsque vous la fermez ou redémarrez DeepSeek Harness.',
    de: 'Nach der Freigabe kann der Agent Tasten drücken sowie die Maus bewegen und klicken, was Ihre laufende Arbeit unterbrechen kann. Diese Erlaubnis gilt nur für diese Sitzung und endet beim Schließen der Sitzung oder Neustart von DeepSeek Harness.',
    ru: 'После разрешения агент сможет нажимать клавиши, перемещать курсор и кликать мышью, что может прервать ваши текущие действия. Разрешение действует только в этом сеансе и сбрасывается при его закрытии или перезапуске DeepSeek Harness.',
    pt: 'Depois de permitido, o agente poderá digitar teclas e mover ou clicar com o mouse, o que pode interromper o que você está fazendo. Esta permissão vale apenas para esta sessão e expira ao encerrá-la ou reiniciar o DeepSeek Harness.',
  },
}

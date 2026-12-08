/** Shell frame chrome copy across all 8 supported languages. */
export const zh = {
  'layout.switchToClassic': '切换经典双栏布局',
  'sidebar.open': '打开侧边栏',
  'sidebar.close': '关闭侧边栏',
}

/** English shell frame chrome copy. */
export const en: Record<keyof typeof zh, string> = {
  'layout.switchToClassic': 'Switch to Classic Layout',
  'sidebar.open': 'Open sidebar',
  'sidebar.close': 'Close sidebar',
}

/** Japanese shell frame chrome copy. */
export const ja = {
  'layout.switchToClassic': 'クラシック 2 ペインに切替',
  'sidebar.open': 'サイドバーを開く',
  'sidebar.close': 'サイドバーを閉じる',
} satisfies Record<keyof typeof en, string>

/** Spanish shell frame chrome copy. */
export const es = {
  'layout.switchToClassic': 'Cambiar a diseño clásico',
  'sidebar.open': 'Abrir barra lateral',
  'sidebar.close': 'Cerrar barra lateral',
} satisfies Record<keyof typeof en, string>

/** French shell frame chrome copy. */
export const fr = {
  'layout.switchToClassic': 'Passer à la vue classique',
  'sidebar.open': 'Ouvrir la barre latérale',
  'sidebar.close': 'Fermer la barre latérale',
} satisfies Record<keyof typeof en, string>

/** German shell frame chrome copy. */
export const de = {
  'layout.switchToClassic': 'Zum klassischen Layout wechseln',
  'sidebar.open': 'Seitenleiste öffnen',
  'sidebar.close': 'Seitenleiste schließen',
} satisfies Record<keyof typeof en, string>

/** Russian shell frame chrome copy. */
export const ru = {
  'layout.switchToClassic': 'Классический двухпанельный вид',
  'sidebar.open': 'Открыть боковую панель',
  'sidebar.close': 'Закрыть боковую панель',
} satisfies Record<keyof typeof en, string>

/** Portuguese shell frame chrome copy. */
export const pt = {
  'layout.switchToClassic': 'Alternar para layout clássico',
  'sidebar.open': 'Abrir barra lateral',
  'sidebar.close': 'Fechar barra lateral',
} satisfies Record<keyof typeof en, string>

/** Keys exported by the `layout` locale namespace. */
export type LayoutLocaleKey = keyof typeof zh

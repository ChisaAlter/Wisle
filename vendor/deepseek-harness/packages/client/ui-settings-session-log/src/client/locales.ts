/** Copy for the API Session-log upload preference. */
export const en = {
  title: 'Upload session logs',
  description: 'When enabled, incrementally uploads session logs and basic runtime environment info (app version, OS, shell, and sandbox info) with requests to the official DeepSeek model API (deepseek.com and subdomains) to help improve DeepSeek models and products.\n• Applies only to official DeepSeek endpoints and doesn’t affect other providers or separate telemetry settings.\n• Turning this off stops uploads from the next request; turning it back on resumes uploading unconfirmed logs, including events recorded while off.',
  failed: 'Couldn’t save your preference. Try again.',
}

/** Chinese preference copy. */
export const zh: Record<keyof typeof en, string> = {
  title: '上传会话日志',
  description: '开启后，使用 DeepSeek 官方模型 API（deepseek.com 及子域名）时，会随请求增量上传会话记录与基础运行环境信息（应用版本、系统、终端与沙箱信息），用于改进 DeepSeek 模型与产品。\n• 仅对 DeepSeek 官方接口生效，不影响其他模型提供商，也不影响独立遥测设置。\n• 关闭后从下一次请求起停止上传；重新开启后会补传此前尚未上传的记录（包括关闭期间产生的记录）。',
  failed: '无法保存设置，请重试。',
}

/** Japanese copy, checked against the English keys. */
export const ja = {
  'title': '公式モデル API 使用時にセッションログをアップロード',
  'description': 'DeepSeek のモデルと製品の改善にご協力ください。',
  'failed': '設定を保存できませんでした',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  title: 'Cargar registro de sesión cuando utilice el modelo oficial API',
  description: 'Ayude a mejorar los modelos y productos DeepSeek.',
  failed: 'No se pudo guardar la preferencia',
} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  title: "Téléchargez le journal de session lors de l'utilisation du modèle officiel API",
  description: 'Aidez à améliorer les modèles et produits DeepSeek.',
  failed: "Impossible d'enregistrer la préférence",
} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  title: 'Laden Sie das Sitzungsprotokoll hoch, wenn Sie das offizielle Modell API verwenden',
  description: 'Helfen Sie mit, DeepSeek-Modelle und -Produkte zu verbessern.',
  failed: 'Präferenz konnte nicht gespeichert werden',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  title: 'Загрузить журнал сеансов при использовании официальной модели API',
  description: 'Помогите улучшить модели и продукты DeepSeek.',
  failed: 'Не удалось сохранить предпочтения.',
} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  title: 'Carregar log de sessão ao usar o modelo oficial API',
  description: 'Ajude a melhorar DeepSeek modelos e produtos.',
  failed: 'Não foi possível salvar a preferência',
} satisfies Record<keyof typeof en, string>

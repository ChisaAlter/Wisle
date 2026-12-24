/** Component chrome follows the host document language without a second locale store. */
export const messages = {
  loadingImage: ["Finding image…", "正在查找图片…"], imageSearchFailed: ["Image search failed", "图片搜索失败"], noImages: ["No images found", "未找到图片"], imagesFailed: ["Images could not be loaded", "图片加载失败"], retry: ["Retry", "重试"],
  noChartData: ["No chart data", "暂无图表数据"], noNumericSeries: ["No numeric series", "暂无数值系列"], noPositiveValues: ["No positive values to draw", "暂无可绘制的正值数据"],
  chartLegendScope: ["Chart series only; filters unchanged.", "仅切换图内系列，不影响筛选。"],
  chartGraphic: ["Chart", "图表"], chartDataTable: ["Chart data table", "图表数据表"], category: ["Category", "类别"],
  chartBar: ["Bar chart", "柱状图"], chartLine: ["Line chart", "折线图"], chartArea: ["Area chart", "面积图"], chartPie: ["Pie chart", "饼图"], chartDonut: ["Donut chart", "环形图"], chartScatter: ["Scatter chart", "散点图"], chartRows: ["rows", "行数据"],
  copied: ["Copied", "已复制"], copy: ["Copy", "复制"], copyFailed: ["Couldn’t copy. Try again.", "复制失败，请重试。"], actionFailed: ["The action didn’t complete. Try again.", "操作未完成，请重试。"], select: ["Select", "选择"], input: ["Input", "输入"], text: ["Text", "文本"], choices: ["Choices", "选项"], value: ["Value", "数值"], date: ["Date", "日期"],
  timer: ["Timer", "计时器"], start: ["Start", "开始"], pause: ["Pause", "暂停"], reset: ["Reset", "重置"], details: ["Details", "详情"], scrollableItems: ["Scrollable items", "可滚动列表"], table: ["Data table", "数据表"],
  video: ["YouTube video", "YouTube 视频"], invalidVideo: ["Invalid YouTube video URL or ID", "YouTube 视频链接或 ID 无效"], front: ["Front of flashcard; reveal answer", "闪卡正面；点击显示答案"], back: ["Back of flashcard; show front", "闪卡背面；点击显示正面"], showFront: ["Show front", "查看正面"], reveal: ["Reveal answer", "查看答案"], celebration: ["Celebration", "庆祝"], congratulations: ["Congratulations!", "恭喜！"],
  streetRouteUnavailable: ["Street route unavailable", "街道路线不可用"], noRoute: ["No street route found", "未找到街道路线"], route: ["Route", "路线"], mapTilesUnavailable: ["Map tiles unavailable", "地图图层加载失败"], mapFailed: ["Map could not be loaded", "地图加载失败"], streetMap: ["Street map", "街道地图"], noLocations: ["No valid map locations", "暂无有效的地图位置"], retryMap: ["Reload map", "重新加载地图"], loadingRoute: ["Loading street route…", "正在加载街道路线…"],
  streamingMap: ["Preparing map…", "正在准备地图…"], streamingEchart: ["Preparing chart…", "正在准备图表…"], streamingPlot: ["Preparing plot…", "正在准备函数图像…"], streamingScene3d: ["Preparing 3D scene…", "正在准备 3D 场景…"], streamingMermaid: ["Preparing diagram…", "正在准备流程图…"], streamingDiagram: ["Preparing diagram…", "正在准备示意图…"], streamingVisual: ["Preparing view…", "正在准备视图…"],
  html: ["Interactive HTML", "交互式 HTML"], drawing: ["Interactive drawing", "交互式绘图"],
} as const;
export type MessageKey = keyof typeof messages;
export function t(key: MessageKey): string {
  const chinese = typeof document !== "undefined" && /^zh\b/i.test(document.documentElement.lang);
  return messages[key][chinese ? 1 : 0];
}

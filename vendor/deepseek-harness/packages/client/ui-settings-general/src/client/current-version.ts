/**
 * Keep the General row and its search entry in sync, including partial builds.
 * @param format - Localize the full accessible label with the supplied version.
 * @returns The visible label and optional badge, or nothing without build metadata.
 */
export function currentVersionText(format: (version: string) => string): {
  formatted: string
  label: string
  version: string | undefined
} | undefined {
  const version = process.env.DSH_CLIENT_VERSION
  if (version === undefined) return undefined
  const formatted = format(version)
  const index = formatted.indexOf(version)
  if (index === -1) return { formatted, label: formatted, version: undefined }
  return { formatted, label: formatted.slice(0, index).replace(/[:：\s]+$/u, ''), version }
}

export const MAX_MIGRATION_BYTES = 1_000_000_000_000

export function formatMigrationSize(bytes: number, language: string): string {
  const units = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"] as const
  const rank = Math.min(4, Math.floor(Math.log10(Math.max(1, bytes)) / 3))
  return new Intl.NumberFormat(language, { style: "unit", unit: units[rank], maximumFractionDigits: 2 }).format(bytes / 1000 ** rank)
}

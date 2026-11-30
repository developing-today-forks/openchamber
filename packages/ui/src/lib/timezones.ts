const LEGACY_TIMEZONE_ALIASES = {
  'Europe/Kiev': 'Europe/Kyiv',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'America/Godthab': 'America/Nuuk',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Pacific/Enderbury': 'Pacific/Kanton',
} satisfies Record<string, string>;

export const canonicalizeTimezone = (timezone: string): string =>
  LEGACY_TIMEZONE_ALIASES[timezone as keyof typeof LEGACY_TIMEZONE_ALIASES] ?? timezone;

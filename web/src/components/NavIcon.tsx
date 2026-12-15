const ICON_PATHS = {
  home: 'M3 9l7-6 7 6v8h-4.5v-5h-5v5H3V9z',
  bell: 'M15.5 13.5H4.5c1-1 1.5-2.2 1.5-5a4 4 0 1 1 8 0c0 2.8.5 4 1.5 5zM8.5 16a1.5 1.5 0 0 0 3 0',
  pulse: 'M2 10.5h3.5L8 4l4 12 2.5-5.5H18',
  layers: 'M10 2.5l7.5 3.75L10 10 2.5 6.25 10 2.5zM2.5 10 10 13.75 17.5 10M2.5 13.75 10 17.5l7.5-3.75',
  log: 'M5.5 2.5h6l3 3v12h-9v-15zM11.5 2.5v3h3M8 9.5h4M8 12.5h4',
  files: 'M7 6.5h9.5V18H7V6.5zM4 13.5V2.5h9',
  funnel: 'M3 3.5h14l-5.5 6.5v5l-3 2v-7L3 3.5z',
  flag: 'M5 17.5v-15M5 3.5h9.5l-2 3 2 3H5',
  trash: 'M3.5 5.5h13M8 5.5v-2h4v2M5.5 5.5l1 12h7l1-12M8.5 8.5v6M11.5 8.5v6',
  grid: 'M3 3h6v6H3V3zM11 3h6v6h-6V3zM3 11h6v6H3v-6zM11 11h6v6h-6v-6z',
}

export function NavIcon({ name }: { name: keyof typeof ICON_PATHS }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="shrink-0"
      aria-hidden
    >
      <path d={ICON_PATHS[name]} />
    </svg>
  )
}

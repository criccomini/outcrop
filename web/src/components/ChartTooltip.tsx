export function ChartTooltip({ x, bottom, id, value, time, label, widthRem = 11.5 }: {
  x: number
  bottom: number
  id: number
  value: string
  time: string
  label: string
  widthRem?: number
}) {
  return (
    <div
      role="tooltip"
      className="pointer-events-none absolute z-10 max-w-full rounded-lg bg-ink-1 px-3 py-2 text-xs text-white shadow-lg"
      style={{
        width: `${widthRem}rem`,
        left: `clamp(0px, ${x}px - ${widthRem / 2}rem, 100% - ${widthRem}rem)`,
        bottom,
      }}
    >
      <div className="flex flex-wrap justify-between gap-x-2 font-semibold">
        <span className="font-mono">#{id}</span>
        <span>{value}</span>
      </div>
      <div className="mt-1 flex flex-wrap justify-between gap-x-2 text-[11px] text-ink-7">
        <span>{time}</span><span>{label}</span>
      </div>
    </div>
  )
}

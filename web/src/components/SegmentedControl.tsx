export function SegmentedControl<T extends string | number>({
  label,
  options,
  value,
  onChange,
  format = String,
}: {
  label: string
  options: readonly T[]
  value: T
  onChange: (value: T) => void
  format?: (value: T) => string
}) {
  return (
    <div role="group" aria-label={label} className="flex shrink-0 gap-px rounded-lg bg-surface-2 p-[3px]">
      {options.map((option) => (
        <button
          type="button"
          key={option}
          aria-pressed={value === option}
          onClick={() => onChange(option)}
          className="h-7 min-w-10 cursor-pointer rounded-md px-2.5 text-xs font-semibold text-ink-4 hover:text-ink-1 aria-pressed:bg-surface-1 aria-pressed:text-ink-1 aria-pressed:shadow-sm"
        >
          {format(option)}
        </button>
      ))}
    </div>
  )
}

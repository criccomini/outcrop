import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useDbPath } from '../lib/dbroute'

/** A third pick replaces the oldest pick. Compare in ascending version order. */
export function useVersionPicker(section: 'manifests' | 'compactions') {
  const [picked, setPicked] = useState<number[]>([])
  const [a, b] = [...picked].sort((x, y) => x - y)
  const prefix = section === 'manifests' ? '#' : 'v'
  const dbPath = useDbPath()
  const navigate = useNavigate()

  function toggle(id: number) {
    setPicked((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev.slice(-1), id],
    )
  }

  return {
    checkbox: (id: number) => (
      <input
        type="checkbox"
        aria-label={`Compare ${prefix}${id}`}
        checked={picked.includes(id)}
        onChange={() => toggle(id)}
        className="accent-[#b26844]"
      />
    ),
    diffButton: (
      <button
        disabled={picked.length !== 2}
        onClick={() => navigate(dbPath(`/${section}/diff?a=${a}&b=${b}`))}
        className="rounded-md bg-accent px-4 py-1.5 text-sm font-medium text-white transition-colors hover:bg-accent-high disabled:cursor-not-allowed disabled:bg-ink-6"
      >
        Diff {picked.length === 2 ? `${prefix}${a} → ${prefix}${b}` : 'two versions'}
      </button>
    ),
  }
}

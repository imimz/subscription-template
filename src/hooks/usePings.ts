import { useCallback, useEffect, useRef, useState } from 'react'
import type { ParsedLink } from '@/lib/linkParser'
import { measurePing, pingTarget, type PingResult } from '@/lib/latency'

const CONCURRENCY = 3

/** Pings every measurable config once on mount; `run` measures them again. Keyed by "host:port". */
export function usePings(links: ParsedLink[]) {
  const [results, setResults] = useState<Record<string, PingResult | 'pending'>>({})
  const [running, setRunning] = useState(false)
  const runId = useRef(0)

  const run = useCallback(async () => {
    const targets = [...new Set(links.map(pingTarget).filter((t): t is string => t !== null))]
    if (targets.length === 0) return
    const id = ++runId.current
    setRunning(true)
    setResults(Object.fromEntries(targets.map(t => [t, 'pending' as const])))

    const queue = [...targets]
    const worker = async () => {
      for (let target = queue.shift(); target; target = queue.shift()) {
        const result = await measurePing(target)
        if (runId.current !== id) return
        setResults(prev => ({ ...prev, [target]: result }))
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker))
    if (runId.current === id) setRunning(false)
  }, [links])

  useEffect(() => {
    run()
    // Bumping the run id makes results of a run that is still in flight be ignored.
    const ids = runId
    return () => {
      ids.current++
    }
  }, [run])

  return { results, running, run }
}

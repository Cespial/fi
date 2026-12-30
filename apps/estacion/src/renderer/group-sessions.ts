import type { SessionInfo } from '@estacion/protocol'

export interface SessionGroup {
  key: string
  label: string
  sessions: SessionInfo[]
}

function labelFor(cwd: string, home: string): string {
  if (cwd === home) return '~'
  const segments = cwd.split('/').filter(Boolean)
  return segments.at(-1) ?? '/'
}

export function groupSessions(sessions: SessionInfo[], home: string): SessionGroup[] {
  const byCwd = new Map<string, SessionInfo[]>()
  for (const session of sessions) {
    const bucket = byCwd.get(session.liveCwd)
    if (bucket) bucket.push(session)
    else byCwd.set(session.liveCwd, [session])
  }

  return [...byCwd.entries()]
    .map(([cwd, list]) => ({
      key: cwd,
      label: labelFor(cwd, home),
      // Orden estable: la más antigua primero. Warp no reordena solo, y de
      // esto depende que Cmd+1..9 apunte siempre a la misma sesión.
      sessions: [...list].sort((a, b) => a.createdAt - b.createdAt),
    }))
    .sort((a, b) => a.sessions[0]!.createdAt - b.sessions[0]!.createdAt)
}

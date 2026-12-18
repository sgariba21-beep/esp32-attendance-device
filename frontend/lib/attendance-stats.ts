// Shared attendance totals: the attendance page and the Excel export both
// build their Summary / By-member numbers here, so the two always agree.
//
// Counting rule: ARRIVAL rows only. A time-in/time-out member has two rows per
// visit but is one person present, so `time_out` rows are not counted.

export type StatRow = {
  member_id: string
  status: string
  date: string
  scan_type: string | null
  student: { fullname: string; sid: string; member_type: string } | null
  academic: { term: string; year: string } | null
  device: { group_name: string; unit_name: string } | null
  meeting: { id: string; title: string | null; starts_at: string; absences_written_at: string | null } | null
}

/** Columns to select (joined) for StatRow. */
export const STAT_SELECT = `
  id, member_id, status, date, scan_type,
  student:member_id(fullname, sid, member_type),
  academic:period_id(term, year),
  device:device_id(group_name, unit_name),
  meeting:meeting_id(id, title, starts_at, absences_written_at)
`

export type AttendanceFilter = {
  institutionId?: string | null
  fromDate?: string
  toDate?: string
  termId?: string
  meetingId?: string
  memberIds: string[]
  deviceIds: string[]
  /** null = no member-type filter */
  typeMemberIds: string[] | null
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export function applyAttendanceFilter(q: any, f: AttendanceFilter): any {
  if (f.institutionId) q = q.eq('institution_id', f.institutionId)
  if (f.fromDate) q = q.gte('date', f.fromDate)
  if (f.toDate) q = q.lte('date', f.toDate)
  if (f.termId) q = q.eq('period_id', f.termId)
  if (f.meetingId) q = q.eq('meeting_id', f.meetingId)
  if (f.memberIds.length) q = q.in('member_id', f.memberIds)
  if (f.deviceIds.length) q = q.in('device_id', f.deviceIds)
  if (f.typeMemberIds !== null) q = q.in('member_id', f.typeMemberIds)
  return q
}

const PAGE = 1000
const MAX_PAGES = 100

/** Reads every row a query matches (Supabase caps one response at 1000). */
export async function fetchAllRows<T>(build: () => any): Promise<T[]> {
  const out: T[] = []
  for (let i = 0; i < MAX_PAGES; i++) {
    const { data, error } = await build().range(i * PAGE, i * PAGE + PAGE - 1)
    if (error) throw new Error(error.message)
    const rows = (data ?? []) as T[]
    out.push(...rows)
    if (rows.length < PAGE) break
  }
  return out
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export type Totals = { present: number; absent: number; total: number; rate: number | null }

export function makeTotals(present: number, absent: number): Totals {
  const total = present + absent
  return { present, absent, total, rate: total > 0 ? Math.round((present / total) * 100) : null }
}

const isArrival = (r: StatRow) => r.scan_type !== 'time_out'

export function totalsOf(rows: StatRow[]): Totals {
  let present = 0
  let absent = 0
  for (const r of rows) {
    if (!isArrival(r)) continue
    if (r.status === 'present') present++
    else absent++
  }
  return makeTotals(present, absent)
}

export type MemberStat = {
  id: string
  fullname: string
  sid: string
  member_type: string
  present: number
  absent: number
  lastSeen: string | null
}

export function buildMemberStats(rows: StatRow[]): MemberStat[] {
  const map = new Map<string, MemberStat>()
  for (const r of rows) {
    if (!isArrival(r)) continue
    let s = map.get(r.member_id)
    if (!s) {
      s = {
        id: r.member_id,
        fullname: r.student?.fullname ?? '—',
        sid: r.student?.sid ?? '—',
        member_type: r.student?.member_type ?? 'student',
        present: 0, absent: 0, lastSeen: null,
      }
      map.set(r.member_id, s)
    }
    if (r.status === 'present') {
      s.present++
      if (!s.lastSeen || r.date > s.lastSeen) s.lastSeen = r.date
    } else {
      s.absent++
    }
  }
  return Array.from(map.values()).sort((a, b) => a.fullname.localeCompare(b.fullname))
}

export type SummaryRow = {
  key: string
  classLabel: string
  term: string
  year: string
  present: number
  absent: number
  total: number
}

export function buildUnitSummary(rows: StatRow[]): SummaryRow[] {
  const map = new Map<string, SummaryRow>()
  for (const r of rows) {
    if (!isArrival(r)) continue
    const term = r.academic?.term ?? '—'
    const year = r.academic?.year ?? '—'
    const classLabel = r.device ? `${r.device.group_name} ${r.device.unit_name}` : '—'
    const key = `${classLabel}||${term}||${year}`
    let row = map.get(key)
    if (!row) {
      row = { key, classLabel, term, year, present: 0, absent: 0, total: 0 }
      map.set(key, row)
    }
    row.total++
    if (r.status === 'present') row.present++
    else row.absent++
  }
  return Array.from(map.values()).sort((a, b) => {
    if (a.year !== b.year) return b.year.localeCompare(a.year)
    if (a.term !== b.term) return a.term.localeCompare(b.term)
    return a.classLabel.localeCompare(b.classLabel)
  })
}

export type MeetingSummaryRow = {
  key: string
  meeting: NonNullable<StatRow['meeting']>
  present: number
  absent: number
}

export function buildMeetingSummary(rows: StatRow[]): MeetingSummaryRow[] {
  const map = new Map<string, MeetingSummaryRow>()
  for (const r of rows) {
    if (!r.meeting || !isArrival(r)) continue
    let row = map.get(r.meeting.id)
    if (!row) {
      row = { key: r.meeting.id, meeting: r.meeting, present: 0, absent: 0 }
      map.set(r.meeting.id, row)
    }
    if (r.status === 'present') row.present++
    else row.absent++
  }
  return Array.from(map.values()).sort((a, b) => b.meeting.starts_at.localeCompare(a.meeting.starts_at))
}

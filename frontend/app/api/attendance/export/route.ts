import type { NextRequest } from 'next/server'
import { createAuthClient, createAdminClient } from '@/lib/supabase/server'
import { resolveInstitutionScope, resolveDeviceScope } from '@/lib/supabase/dal'
import type { Session } from '@/lib/supabase/dal'
import { utcToZonedParts } from '@/lib/zoned-time'
import ExcelJS from 'exceljs'
import {
  STAT_SELECT, applyAttendanceFilter, fetchAllRows, buildMemberStats, buildUnitSummary,
  buildMeetingSummary, totalsOf, type AttendanceFilter, type StatRow,
} from '@/lib/attendance-stats'

export async function GET(req: NextRequest) {
  const authClient = await createAuthClient()
  const { data: { user }, error: authError } = await authClient.auth.getUser()
  if (authError || !user) return new Response('Unauthorized', { status: 401 })

  const admin = createAdminClient()
  const { data: profile } = await admin
    .from('profiles')
    .select('role, institution_id, assigned_unit, assigned_device_id')
    .eq('id', user.id)
    .single()

  const role = profile?.role as string | undefined
  const institutionId = profile?.institution_id as string | null ?? null
  const assignedUnit = profile?.assigned_unit as string | null ?? null
  const assignedDeviceId = profile?.assigned_device_id as string | null ?? null

  const allowedRoles = ['super_admin', 'admin', 'teacher', 'staff', 'platform_admin']
  if (!role || !allowedRoles.includes(role)) return new Response('Forbidden', { status: 403 })

  const p = req.nextUrl.searchParams
  const fromDate = p.get('from') ?? undefined
  const toDate = p.get('to') ?? undefined
  const termId = p.get('term') ?? undefined
  const studentIds = p.get('students')?.split(',').filter(Boolean) ?? []
  const staffIds = p.get('staff')?.split(',').filter(Boolean) ?? []
  const deviceIds = p.get('classes')?.split(',').filter(Boolean) ?? []
  const typeFilter = p.get('type') ?? undefined
  const statusFilter = p.get('status') ?? undefined
  const institutionParam = p.get('institution') ?? null

  // T6: resolveInstitutionScope closes the fail-open for non-platform roles.
  const session: Session = {
    user: { id: user.id },
    role: role as Session['role'],
    assignedUnit,
    assignedDeviceId,
    institutionId,
  }
  const effectiveInstitutionId = resolveInstitutionScope(session, institutionParam)

  // Club mode: records belong to meetings, so the export filters on and
  // labels by meeting. Read from the institution being exported (a platform
  // admin may be exporting someone else's).
  const { data: inst } = effectiveInstitutionId
    ? await admin.from('institutions').select('type, timezone, label_period, label_unit, label_member, track_absences').eq('id', effectiveInstitutionId).single()
    : { data: null }
  const isClub = inst?.type === 'club'
  const clubTz = (inst?.timezone as string | undefined) ?? 'UTC'
  const meetingId = isClub ? (p.get('meeting') ?? undefined) : undefined

  // Device scoping — teacher/staff always, admin when bound. resolveDeviceScope
  // does the FK-first / assigned_unit-fallback resolution.
  const deviceScope = await resolveDeviceScope(session)
  let effectiveDeviceIds = deviceIds
  let teacherNoMatch = false
  if (deviceScope.mode === 'device') effectiveDeviceIds = [deviceScope.deviceId]
  else if (deviceScope.mode === 'none') teacherNoMatch = true

  let typeMemberIds: string[] | null = null
  if (typeFilter) {
    let q = admin.from('members').select('id').eq('member_type', typeFilter)
    if (effectiveInstitutionId) q = q.eq('institution_id', effectiveInstitutionId)
    const { data } = await q
    typeMemberIds = data?.map((m: { id: string }) => m.id) ?? []
  }

  const filter: AttendanceFilter = {
    institutionId: effectiveInstitutionId,
    fromDate, toDate, termId, meetingId,
    memberIds: [...studentIds, ...staffIds],
    deviceIds: effectiveDeviceIds,
    typeMemberIds,
  }

  type RecordRow = {
    date: string; time: string | null; status: string | null; scan_type: string | null; punctuality: string | null
    student: { id: string; fullname: string; sid: string } | null
    academic: { term: string; year: string } | null
    device: { group_name: string; unit_name: string } | null
    institution: { name: string } | null
    meeting: { title: string | null; starts_at: string } | null
  }

  const none = teacherNoMatch
  const [records, statRows] = none ? [[], []] as [RecordRow[], StatRow[]] : await Promise.all([
    fetchAllRows<RecordRow>(() => {
      let q = admin
        .from('attendance')
        .select(`
          id, date, time, status, scan_type, punctuality,
          student:member_id(id, fullname, sid),
          academic:period_id(term, year),
          device:device_id(group_name, unit_name),
          institution:institution_id(name),
          meeting:meeting_id(title, starts_at)
        `)
        .order('date', { ascending: false })
        .order('time', { ascending: false })
        .order('id')
      q = applyAttendanceFilter(q, filter)
      return statusFilter ? q.eq('status', statusFilter) : q
    }),
    // Totals ignore the status filter so rates always have both sides.
    fetchAllRows<StatRow>(() =>
      applyAttendanceFilter(admin.from('attendance').select(STAT_SELECT).order('id'), filter)),
  ])

  const isPlatformAdmin = role === 'platform_admin'
  const periodLabel = isClub ? 'Meeting' : ((inst?.label_period as string | undefined) ?? 'Period')
  const unitLabel = (inst?.label_unit as string | undefined) ?? 'Unit'
  const memberLabel = isPlatformAdmin ? 'Member' : ((inst?.label_member as string | undefined) ?? 'Member')
  const rateApplies = !isClub || !!inst?.track_absences

  // Dates are written as real date cells in a column wide enough to show them —
  // Excel fills a too-narrow date column with ####.
  const toDate_ = (iso: string) => new Date(`${iso}T00:00:00Z`)
  const DATE_FMT = 'yyyy-mm-dd'

  const wb = new ExcelJS.Workbook()
  wb.created = new Date()

  const styleHeader = (ws: ExcelJS.Worksheet, row = 1) => {
    const r = ws.getRow(row)
    r.font = { bold: true }
    r.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF4' } }
    r.alignment = { vertical: 'middle' }
  }
  const styleTotal = (r: ExcelJS.Row) => {
    r.font = { bold: true }
    r.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } }
    r.border = { top: { style: 'thin' } }
  }
  const pct = (present: number, absent: number) => (present + absent > 0 ? present / (present + absent) : null)

  const members = buildMemberStats(statRows)
  const memberById = new Map(members.map((m) => [m.id, m]))

  // ── Sheet 1: Attendance ────────────────────────────────────────────────
  const att = wb.addWorksheet('Attendance', { views: [{ state: 'frozen', ySplit: 1 }] })
  const cols: Partial<ExcelJS.Column>[] = [
    { header: 'Date', key: 'date', width: 14, style: { numFmt: DATE_FMT } },
    { header: memberLabel, key: 'name', width: 28 },
    { header: 'ID', key: 'sid', width: 14 },
    { header: unitLabel, key: 'unit', width: 20 },
    { header: periodLabel, key: 'period', width: isClub ? 40 : 18 },
    { header: 'Time', key: 'time', width: 12 },
    { header: 'Status', key: 'status', width: 10 },
    { header: 'Scan Type', key: 'scan', width: 12 },
    { header: 'Punctuality', key: 'punct', width: 13 },
  ]
  // Each row carries its member's totals, so no lookup in another sheet is needed.
  cols.push(
    { header: 'Member Present', key: 'mp', width: 15 },
    { header: 'Member Absent', key: 'ma', width: 15 },
    { header: 'Member Total', key: 'mt', width: 14 },
    { header: 'Member Rate %', key: 'mr', width: 15, style: { numFmt: '0%' } },
  )
  if (isPlatformAdmin) cols.push({ header: 'Institution', key: 'inst', width: 26 })
  att.columns = cols
  for (const r of records) {
    let period = r.academic ? `${r.academic.term} ${r.academic.year}` : ''
    if (isClub) {
      const start = r.meeting ? utcToZonedParts(r.meeting.starts_at, clubTz) : null
      period = r.meeting ? `${r.meeting.title ?? 'Untitled meeting'} (${start!.date} ${start!.time})` : ''
    }
    const ms = r.student ? memberById.get(r.student.id) : undefined
    att.addRow({
      mp: ms?.present ?? null,
      ma: ms?.absent ?? null,
      mt: ms ? ms.present + ms.absent : null,
      mr: ms && rateApplies ? pct(ms.present, ms.absent) : null,
      date: toDate_(r.date),
      name: r.student?.fullname ?? '',
      sid: r.student?.sid ?? '',
      unit: r.device ? `${r.device.group_name} ${r.device.unit_name}` : '',
      period,
      time: r.time ?? '',
      status: r.status ?? '',
      scan: r.scan_type ?? 'present',
      punct: r.punctuality ?? '',
      inst: r.institution?.name ?? '',
    })
  }
  styleHeader(att)
  att.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } }

  // ── Sheet 2: Summary ───────────────────────────────────────────────────
  const totals = totalsOf(statRows)
  const sum = wb.addWorksheet('Summary')
  const setRate = (row: ExcelJS.Row, col: number, present: number, absent: number) => {
    const v = rateApplies ? pct(present, absent) : null
    const c = row.getCell(col)
    c.value = v
    c.numFmt = '0%'
    c.alignment = { horizontal: 'right' }
  }

  sum.addRow(['Overall']).font = { bold: true, size: 12 }
  const overall: [string, number][] = [['Present', totals.present], ['Absent', totals.absent], ['Total', totals.total]]
  for (const [k, v] of overall) sum.addRow([k, v])
  const overallRate = sum.addRow(['Attendance %'])
  setRate(overallRate, 2, totals.present, totals.absent)
  sum.addRow([])

  if (isClub) {
    const hdr = sum.addRow(['Meeting', 'Attendance %', 'Present', 'Absent', 'Total'])
    styleHeader(sum, hdr.number)
    for (const m of buildMeetingSummary(statRows)) {
      const start = utcToZonedParts(m.meeting.starts_at, clubTz)
      const row = sum.addRow([`${m.meeting.title ?? 'Untitled meeting'} (${start.date} ${start.time})`, null, m.present, m.absent, m.present + m.absent])
      // A meeting's rate needs its absences, written when it closes.
      if (m.meeting.absences_written_at) setRate(row, 2, m.present, m.absent)
    }
  } else {
    const hdr = sum.addRow([unitLabel, periodLabel, 'Year', 'Attendance %', 'Present', 'Absent', 'Total'])
    styleHeader(sum, hdr.number)
    for (const u of buildUnitSummary(statRows)) {
      const row = sum.addRow([u.classLabel, u.term, u.year, null, u.present, u.absent, u.total])
      setRate(row, 4, u.present, u.absent)
    }
  }
  const sumTotal = isClub
    ? sum.addRow(['Total', null, totals.present, totals.absent, totals.total])
    : sum.addRow(['Total', null, null, null, totals.present, totals.absent, totals.total])
  setRate(sumTotal, isClub ? 2 : 4, totals.present, totals.absent)
  styleTotal(sumTotal)
  sum.columns = [{ width: 40 }, { width: 16 }, { width: 12 }, { width: 14 }, { width: 10 }, { width: 10 }, { width: 10 }]

  // ── Sheet 3: By Member ─────────────────────────────────────────────────
  const byM = wb.addWorksheet('By Member', { views: [{ state: 'frozen', ySplit: 1 }] })
  byM.columns = [
    { header: memberLabel, key: 'name', width: 28 },
    { header: 'ID', key: 'sid', width: 14 },
    { header: 'Present', key: 'present', width: 10 },
    { header: 'Absent', key: 'absent', width: 10 },
    { header: 'Total', key: 'total', width: 10 },
    { header: 'Rate %', key: 'rate', width: 10, style: { numFmt: '0%' } },
    { header: 'Last Seen', key: 'last', width: 14, style: { numFmt: DATE_FMT } },
  ]
  for (const m of members) {
    byM.addRow({
      name: m.fullname, sid: m.sid, present: m.present, absent: m.absent, total: m.present + m.absent,
      rate: rateApplies ? pct(m.present, m.absent) : null,
      last: m.lastSeen ? toDate_(m.lastSeen) : null,
    })
  }
  styleHeader(byM)
  const byTotal = byM.addRow({
    name: `Total (${members.length})`, present: totals.present, absent: totals.absent, total: totals.total,
    rate: rateApplies ? pct(totals.present, totals.absent) : null,
  })
  styleTotal(byTotal)

  const buf = await wb.xlsx.writeBuffer()
  return new Response(buf as ArrayBuffer, {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': 'attachment; filename="attendance-export.xlsx"',
    },
  })
}

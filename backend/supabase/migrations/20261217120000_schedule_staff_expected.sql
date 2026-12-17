-- =====================================================================
-- Club mode — choose which recurring meetings organisers must attend
-- =====================================================================
-- Purpose:
--   Some clubs only expect their organisers (members with member_type =
--   'staff') at part of the timetable — e.g. OLAG Robotics: organisers come
--   for the Saturday meeting only. The close sweep marked every active
--   organiser absent from EVERY meeting on their device, so those who
--   rightly stayed away from the other days carried false absences.
--
--   meeting_schedules.staff_expected   per recurring meeting: are organisers
--                                      expected? (default true = old behaviour)
--   meetings.staff_expected            copy on each occurrence, so the sweep
--                                      needs no join and a deleted schedule
--                                      cannot change history.
--   set_schedule_staff_expected()      flips the setting and applies it.
--
-- What "not expected" does:
--   - close_due_meetings writes NO absence for an organiser at such a meeting.
--     An organiser who comes anyway still scans in as present; that is never
--     touched, and a present scan still makes the meeting "held".
--   - Turning it OFF also DELETES the organisers' absent placeholders already
--     recorded for that schedule's meetings (past and future). Present scans
--     are kept.
--   - Turning it back ON affects meetings the sweep has not processed yet.
--     Absences already deleted are NOT recreated: re-arming old meetings would
--     also mark members who joined later absent from meetings before they
--     joined.
--
-- Rollout: apply BEFORE deploying the dashboard that reads staff_expected
--   (PostgREST rejects a select of an unknown column).
--
-- Security: unchanged — SECURITY INVOKER, empty search_path, service_role only.
--
-- NOTE: Do NOT apply to cloud blind. Run this migration manually after review.
-- =====================================================================


-- 1. Columns (constant default: metadata-only, no table rewrite) --------------------
alter table public.meeting_schedules
  add column staff_expected boolean not null default true;

alter table public.meetings
  add column staff_expected boolean not null default true;

comment on column public.meeting_schedules.staff_expected is
  'Club mode: false = organisers (member_type staff) are not expected at this '
  'recurring meeting, so the sweep records no absence for them.';
comment on column public.meetings.staff_expected is
  'Club mode: copied from the schedule that generated this meeting. false = the '
  'close sweep writes no absence for organisers (member_type staff).';


-- 2. generate_scheduled_meetings: copy the setting onto each occurrence ---------------
-- Replaces 20260926140000. Only change: staff_expected is carried through.
create or replace function public.generate_scheduled_meetings(
  p_schedule_id  uuid        default null,
  p_now          timestamptz default now(),
  p_horizon_days integer     default 56
) returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_created integer := 0;
begin
  with sched as (
    select s.*, i.timezone,
           (p_now at time zone i.timezone)::date as today_local
      from public.meeting_schedules s
      join public.institutions i on i.id = s.institution_id
     where s.active
       and (p_schedule_id is null or s.id = p_schedule_id)
       and i.status = 'active'
       and exists (select 1 from pg_catalog.pg_timezone_names tz where tz.name = i.timezone)
  ),
  occurrences as (
    select s.id as schedule_id, s.institution_id, s.device_id, s.title, s.timezone,
           s.start_time, s.duration_minutes, s.staff_expected, d::date as day
      from sched s
     cross join lateral generate_series(
             greatest(s.starts_on,
                      coalesce(s.generated_through + 1, s.starts_on),
                      s.today_local),
             least(coalesce(s.ends_on, 'infinity'::date),
                   s.today_local + p_horizon_days),
             interval '1 day') as d
     where extract(isodow from d)::int = s.weekday
       and case s.freq
             when 'weekly' then
               -- weeks since the first matching weekday on/after starts_on
               ((d::date - (s.starts_on + ((s.weekday - extract(isodow from s.starts_on)::int + 7) % 7))) / 7)
                 % s.interval_n = 0
             else
               case when s.nth = -1
                    then extract(month from d + interval '7 days') <> extract(month from d)
                    else (extract(day from d)::int - 1) / 7 + 1 = s.nth
               end
           end
  ),
  ins as (
    insert into public.meetings
      (institution_id, device_id, title, origin, status, starts_at, ends_at, schedule_id, staff_expected)
    select o.institution_id, o.device_id, o.title, 'scheduled', 'scheduled',
           (o.day + o.start_time) at time zone o.timezone,
           ((o.day + o.start_time) at time zone o.timezone) + make_interval(mins => o.duration_minutes),
           o.schedule_id, o.staff_expected
      from occurrences o
     -- Never create an occurrence that has already ENDED (e.g. a schedule
     -- made at 09:00 for 08:00–09:00 today): the sweep would close it at once
     -- and mark every member absent from a meeting that "happened" unrecorded.
     -- One still in progress is created, so scans from now on land in it.
     where ((o.day + o.start_time) at time zone o.timezone)
             + make_interval(mins => o.duration_minutes) > p_now
    on conflict (schedule_id, starts_at) do nothing
    returning 1
  ),
  advanced as (
    update public.meeting_schedules s
       set generated_through = greatest(
             coalesce(s.generated_through, sc.today_local - 1),
             least(coalesce(s.ends_on, 'infinity'::date), sc.today_local + p_horizon_days))
      from sched sc
     where sc.id = s.id
    returning 1
  )
  select count(*) into v_created from ins;

  return v_created;
end;
$$;

comment on function public.generate_scheduled_meetings(uuid, timestamptz, integer) is
  'Club mode: materialise active schedules into meetings up to p_horizon_days '
  'ahead (all schedules, or one). Idempotent; never re-creates a deleted '
  'occurrence. Returns the number of meetings created.';

revoke execute on function public.generate_scheduled_meetings(uuid, timestamptz, integer) from public, anon, authenticated;
grant  execute on function public.generate_scheduled_meetings(uuid, timestamptz, integer) to service_role;


-- 3. close_due_meetings: no organiser absences where they are not expected ------------
-- Replaces 20261116120000. Steps (a), (b), (c0) are verbatim. In (c),
-- pending carries meetings.staff_expected and `expected` skips staff when it
-- is false.
create or replace function public.close_due_meetings(p_now timestamptz default now())
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_scheduled integer := 0;
  v_device    integer := 0;
  v_rearmed   integer := 0;
  v_absent    integer := 0;
  v_not_held  integer := 0;
begin
  -- a. Scheduled meetings whose acceptance window has ended.
  with due as (
    update public.meetings m
       set status = 'closed', closed_at = p_now
      from public.institutions i
     where i.id = m.institution_id
       and m.origin = 'scheduled'
       and m.status in ('scheduled', 'open')
       and m.ends_at + make_interval(mins => i.meeting_postroll_minutes) <= p_now
    returning 1
  )
  select count(*) into v_scheduled from due;

  -- b. Ad-hoc device meetings: BACKSTOP only, at local midnight after opening,
  --    once that has passed. The device closes its own meetings (second
  --    press, or its idle rule) and reports when; the server cannot apply the
  --    idle rule, because an offline device's queued scans are invisible to
  --    it. Midnight is the latest the device could have closed, so a device
  --    close arriving later still wins (it only moves closed_at earlier).
  --    MATERIALIZED: as a plain subquery the planner flattens it into the
  --    UPDATE, and may then evaluate the AT TIME ZONE before the timezone
  --    filter — one tenant with an unknown zone would fail the whole sweep.
  with backstop as materialized (
    select m2.id,
           (date_trunc('day', coalesce(m2.opened_at, m2.starts_at) at time zone i.timezone)
              + interval '1 day') at time zone i.timezone as close_at
      from public.meetings m2
      join public.institutions i on i.id = m2.institution_id
     where m2.origin = 'device'
       and m2.status = 'open'
       and exists (select 1 from pg_catalog.pg_timezone_names tz where tz.name = i.timezone)
  ),
  due as (
    update public.meetings m
       set status = 'closed', closed_at = b.close_at, ends_at = b.close_at
      from backstop b
     where b.id = m.id
       and b.close_at <= p_now
    returning 1
  )
  select count(*) into v_device from due;

  -- c0. A meeting flagged not held that has since gained a present scan (an
  --     offline device's queue, uploaded late) was held after all: hand it
  --     back to step (c), which writes its absences in this same run.
  with rearmed as (
    update public.meetings m
       set not_held = false, absences_written_at = null
     where m.not_held
       and m.status = 'closed'
       and exists (select 1 from public.attendance a
                    where a.meeting_id = m.id
                      and a.status = 'present')
    returning 1
  )
  select count(*) into v_rearmed from rearmed;

  -- c. Absence pass for every closed meeting not yet processed (including the
  --    ones closed or re-armed above: each statement here sees the earlier
  --    ones' writes). A meeting no one scanned in for (held = false) was not
  --    held: it is flagged and gets no absences. Organisers (staff) are only
  --    expected where the meeting's staff_expected is true. The arrival scan
  --    type follows the member type's scan mode, as mark-absent does.
  --    Target-less ON CONFLICT DO NOTHING tolerates a re-run and any unique
  --    key, old or new.
  with pending as (
    select m.id, m.institution_id, m.device_id, m.starts_at, m.staff_expected,
           i.timezone, i.type, i.status as inst_status, i.track_absences,
           i.track_students, i.track_staff, i.student_scan_mode, i.staff_scan_mode,
           exists (select 1 from public.attendance a
                    where a.meeting_id = m.id
                      and a.status = 'present') as held
      from public.meetings m
      join public.institutions i on i.id = m.institution_id
     where m.status = 'closed'
       and m.absences_written_at is null
       and exists (select 1 from pg_catalog.pg_timezone_names tz where tz.name = i.timezone)
  ),
  expected as (
    select p.id as meeting_id, p.institution_id, p.starts_at, p.timezone,
           coalesce(p.device_id, mem.device_id) as device_id,
           mem.id as member_id,
           case when (mem.member_type = 'staff'   and p.staff_scan_mode   = 'time_in_out')
                  or (mem.member_type = 'student' and p.student_scan_mode = 'time_in_out')
                then 'time_in' else 'present' end as scan_type
      from pending p
      join public.members mem on mem.institution_id = p.institution_id
     where p.held
       and p.type = 'club'
       and p.track_absences
       and p.inst_status = 'active'
       and mem.status = 'active'
       and ((mem.member_type = 'student' and p.track_students)
         or (mem.member_type = 'staff'   and p.track_staff and p.staff_expected))
       and (p.device_id is null or mem.device_id = p.device_id)
  ),
  ins as (
    insert into public.attendance
      (member_id, institution_id, device_id, meeting_id, period_id,
       date, "time", status, scan_type, scan_id)
    select e.member_id, e.institution_id, e.device_id, e.meeting_id, null,
           (e.starts_at at time zone e.timezone)::date,
           date_trunc('second', e.starts_at at time zone e.timezone)::time,
           'absent', e.scan_type, null
      from expected e
     where not exists (
             select 1 from public.attendance a
              where a.meeting_id = e.meeting_id
                and a.member_id  = e.member_id
                and a.scan_type  = e.scan_type
                and a.status     = 'present')
    on conflict do nothing
    returning 1
  ),
  done as (
    update public.meetings m
       set absences_written_at = p_now,
           not_held            = not p.held
      from pending p
     where p.id = m.id
    returning m.not_held
  )
  select (select count(*) from ins),
         (select count(*) from done where done.not_held)
    into v_absent, v_not_held;

  return jsonb_build_object(
    'closed_scheduled', v_scheduled,
    'closed_device',    v_device,
    'rearmed',          v_rearmed,
    'absences_written', v_absent,
    'not_held',         v_not_held
  );
end;
$$;

comment on function public.close_due_meetings(timestamptz) is
  'Club mode sweep (pg_cron, every 15 min): closes due scheduled meetings, '
  'closes ad-hoc device meetings still open at local midnight (backstop), then '
  'writes absences for closed, unprocessed meetings — except a meeting no one '
  'scanned in for, which is flagged not held instead (and re-armed if a late '
  'scan arrives), and except organisers at a meeting whose staff_expected is '
  'false. The only writer of club absences. p_now is overridable for testing.';

revoke execute on function public.close_due_meetings(timestamptz) from public, anon, authenticated;
grant  execute on function public.close_due_meetings(timestamptz) to service_role;


-- 4. set_schedule_staff_expected ------------------------------------------------------
-- One statement-level unit: flips the schedule, its meetings, and (when turning
-- the expectation off) removes the organisers' absent placeholders. Returns the
-- number of absence rows deleted (0 when turning it on, or for an unknown id).
create or replace function public.set_schedule_staff_expected(
  p_schedule_id uuid,
  p_expected    boolean
) returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_removed integer := 0;
begin
  update public.meeting_schedules
     set staff_expected = p_expected
   where id = p_schedule_id;
  if not found then
    return 0;
  end if;

  if p_expected then
    -- Only meetings the sweep has not processed: it then writes the organisers'
    -- absences as usual. Processed ones stay as they are (see header).
    update public.meetings
       set staff_expected = true
     where schedule_id = p_schedule_id
       and absences_written_at is null;
  else
    -- Every occurrence, past and future.
    update public.meetings
       set staff_expected = false
     where schedule_id = p_schedule_id;

    -- Their false absences. Absent placeholders only: a present scan (an
    -- organiser who came anyway) is untouched.
    with removed as (
      delete from public.attendance a
       using public.meetings m, public.members mem
       where m.schedule_id = p_schedule_id
         and a.meeting_id  = m.id
         and a.status      = 'absent'
         and mem.id        = a.member_id
         and mem.member_type = 'staff'
      returning 1
    )
    select count(*) into v_removed from removed;
  end if;

  return v_removed;
end;
$$;

comment on function public.set_schedule_staff_expected(uuid, boolean) is
  'Club mode: set whether organisers are expected at a recurring meeting. '
  'false also deletes the organisers'' absent rows for all of its meetings '
  '(present scans kept) and returns how many were deleted.';

revoke execute on function public.set_schedule_staff_expected(uuid, boolean) from public, anon, authenticated;
grant  execute on function public.set_schedule_staff_expected(uuid, boolean) to service_role;

-- Consistency migration for the scoreboard domain.
-- Run this file once in the Supabase SQL editor before deploying V.1.2.73.

begin;

alter table public.profiles drop constraint if exists profiles_role_check;
alter table public.profiles
  add constraint profiles_role_check check (role in ('master', 'observer', 'scoreboard'));

-- The database, not a browser clock, orders every live update.
alter table public.live_game add column if not exists revision bigint not null default 0;
alter table public.live_game add column if not exists business_date text;
alter table public.live_game add column if not exists started_at timestamptz;

alter table public.live_game drop constraint if exists live_game_status_check;
alter table public.live_game
  add constraint live_game_status_check
  check (status in ('ready', 'running', 'paused', 'ended'));

create or replace function public.stamp_live_game()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'UPDATE'
    and old.status = 'running'
    and old.started_at is not null
    and new.time_left is not distinct from old.time_left then
    new.time_left := greatest(0, old.time_left - floor(extract(epoch from (clock_timestamp() - old.started_at)))::int);
    new.started_at := clock_timestamp();
  end if;
  new.updated_at := clock_timestamp();
  if tg_op = 'INSERT' then
    new.revision := greatest(coalesce(new.revision, 0), 1);
  else
    new.revision := coalesce(old.revision, 0) + 1;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_live_game_revision on public.live_game;
create trigger trg_live_game_revision
before insert or update on public.live_game
for each row execute function public.stamp_live_game();

update public.live_game lg
set business_date = coalesce(lg.business_date, m.date_iso),
    started_at = case
      when lg.status = 'running' then coalesce(lg.started_at, clock_timestamp())
      else null
    end
from public.matches m
where lg.match_id = m.id;

-- Stable scorer identity. Names remain snapshots used only for display/legacy data.
alter table public.player_entries
  add column if not exists visitor_id uuid references public.daily_visitors(id) on delete cascade;

alter table public.basket_events
  add column if not exists player_user_id uuid references auth.users(id) on delete set null;
alter table public.basket_events
  add column if not exists visitor_id uuid references public.daily_visitors(id) on delete set null;

create index if not exists idx_player_entries_match on public.player_entries(match_id);
create index if not exists idx_basket_events_player_user on public.basket_events(player_user_id);
create index if not exists idx_basket_events_visitor on public.basket_events(visitor_id);

-- These partial indexes prevent duplicate assignments without affecting legacy rows.
create unique index if not exists player_entries_match_user_unique
  on public.player_entries(match_id, user_id)
  where user_id is not null;
create unique index if not exists player_entries_match_visitor_unique
  on public.player_entries(match_id, visitor_id)
  where visitor_id is not null;

-- Central role checks used by policies and transactional RPCs.
create or replace function public.current_app_role()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select role from public.profiles where id = auth.uid() and is_active is true;
$$;

create or replace function public.can_manage_game()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(public.current_app_role() in ('master', 'scoreboard'), false);
$$;

create or replace function public.is_scoreboard_user()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(public.current_app_role() = 'scoreboard', false);
$$;

-- Recalculate every derived total from the immutable basket events.
create or replace function public.recalculate_match_totals(match_id_input uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  total_a int;
  total_b int;
  total_1 int;
  total_2 int;
  total_3 int;
begin
  select
    coalesce(sum(points) filter (where team_side = 'A'), 0)::int,
    coalesce(sum(points) filter (where team_side = 'B'), 0)::int,
    count(*) filter (where points = 1)::int,
    count(*) filter (where points = 2)::int,
    count(*) filter (where points = 3)::int
  into total_a, total_b, total_1, total_2, total_3
  from public.basket_events
  where match_id = match_id_input;

  update public.match_results
  set score_a = total_a,
      score_b = total_b,
      baskets1 = total_1,
      baskets2 = total_2,
      baskets3 = total_3
  where match_id = match_id_input;

  update public.live_game
  set score_a = total_a,
      score_b = total_b
  where id = 1
    and match_id = match_id_input
    and status <> 'ended';
end;
$$;

-- One transaction records both the scorer event and the official live score.
create or replace function public.record_live_basket_atomic(
  match_id_input uuid,
  team_side_input text,
  player_name_input text,
  points_input int,
  player_user_id_input uuid default null,
  visitor_id_input uuid default null
)
returns setof public.live_game
language plpgsql
security definer
set search_path = public
as $$
declare
  live_row public.live_game%rowtype;
begin
  if not public.is_scoreboard_user() then
    raise exception 'Only the scoreboard user can record baskets';
  end if;
  if points_input not in (1, 2, 3) then
    raise exception 'Invalid points';
  end if;
  if team_side_input not in ('A', 'B') then
    raise exception 'Invalid team';
  end if;

  select * into live_row from public.live_game where id = 1 for update;
  if live_row.match_id is distinct from match_id_input or live_row.status = 'ended' then
    raise exception 'The requested match is not the active live game';
  end if;

  insert into public.basket_events(
    match_id, date_iso, mode, match_no, team_side, player_name, points,
    created_by, player_user_id, visitor_id
  ) values (
    match_id_input,
    coalesce(live_row.business_date, (select date_iso from public.matches where id = match_id_input)),
    live_row.mode,
    live_row.match_no,
    team_side_input,
    coalesce(nullif(trim(player_name_input), ''), 'Outros'),
    points_input,
    auth.uid(),
    player_user_id_input,
    visitor_id_input
  );

  update public.live_game
  set score_a = case when team_side_input = 'A' then score_a + points_input else score_a end,
      score_b = case when team_side_input = 'B' then score_b + points_input else score_b end
  where id = 1;

  return query select * from public.live_game where id = 1;
end;
$$;

create or replace function public.delete_live_basket_atomic(event_id_input uuid)
returns setof public.live_game
language plpgsql
security definer
set search_path = public
as $$
declare
  event_row public.basket_events%rowtype;
  live_row public.live_game%rowtype;
begin
  if not public.is_scoreboard_user() then
    raise exception 'Only the scoreboard user can delete live baskets';
  end if;
  select * into event_row from public.basket_events where id = event_id_input for update;
  if event_row.id is null then raise exception 'Basket not found'; end if;
  select * into live_row from public.live_game where id = 1 for update;
  if live_row.match_id is distinct from event_row.match_id or live_row.status = 'ended' then
    raise exception 'Basket does not belong to the active game';
  end if;

  delete from public.basket_events where id = event_id_input;
  update public.live_game
  set score_a = case when event_row.team_side = 'A' then greatest(0, score_a - event_row.points) else score_a end,
      score_b = case when event_row.team_side = 'B' then greatest(0, score_b - event_row.points) else score_b end
  where id = 1;
  return query select * from public.live_game where id = 1;
end;
$$;

-- Clock updates never carry scores or team names, so they cannot overwrite a basket.
create or replace function public.sync_live_clock(
  match_id_input uuid,
  status_input text,
  time_left_input int,
  quarter_input int default null
)
returns setof public.live_game
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_scoreboard_user() then
    raise exception 'Only the scoreboard user can control the clock';
  end if;
  if status_input not in ('ready', 'running', 'paused') then
    raise exception 'Invalid live status';
  end if;
  update public.live_game
  set status = status_input,
      time_left = greatest(0, time_left_input),
      quarter = coalesce(quarter_input, quarter),
      started_at = case when status_input = 'running' then clock_timestamp() else null end
  where id = 1
    and match_id = match_id_input
    and status <> 'ended';
  if not found then raise exception 'Active live game changed'; end if;
  return query select * from public.live_game where id = 1;
end;
$$;

-- Atomic team assignment: selecting the other team always replaces the old one.
create or replace function public.assign_player_to_match(
  match_id_input uuid,
  date_iso_input text,
  team_side_input text,
  player_name_input text,
  user_id_input uuid default null,
  visitor_id_input uuid default null
)
returns public.player_entries
language plpgsql
security definer
set search_path = public
as $$
declare
  saved public.player_entries%rowtype;
begin
  if not public.can_manage_game() then raise exception 'Not authorized'; end if;
  if team_side_input not in ('A', 'B') then raise exception 'Invalid team'; end if;
  if user_id_input is null and visitor_id_input is null then
    raise exception 'Player identity is required';
  end if;

  if user_id_input is not null then
    delete from public.player_entries where match_id = match_id_input and user_id = user_id_input;
  else
    delete from public.player_entries where match_id = match_id_input and visitor_id = visitor_id_input;
  end if;

  insert into public.player_entries(match_id, user_id, visitor_id, player_name, team_side, date_iso)
  values (match_id_input, user_id_input, visitor_id_input, player_name_input, team_side_input, date_iso_input)
  returning * into saved;
  return saved;
end;
$$;

-- Prepare or restore a quick game under an advisory lock. This prevents duplicate numbers.
create or replace function public.prepare_quick_game(
  date_iso_input text,
  team_a_input text,
  team_b_input text,
  duration_input int,
  requested_match_no int default null
)
returns setof public.live_game
language plpgsql
security definer
set search_path = public
as $$
declare
  live_row public.live_game%rowtype;
  match_row public.matches%rowtype;
  next_no int;
begin
  if not public.can_manage_game() then raise exception 'Not authorized'; end if;
  perform pg_advisory_xact_lock(hashtext('quick:' || date_iso_input));
  select * into live_row from public.live_game where id = 1 for update;

  if live_row.match_id is not null and live_row.status <> 'ended' and live_row.business_date = date_iso_input then
    if live_row.mode = 'tournament' then
      return query select * from public.live_game where id = 1;
      return;
    end if;
    return query select * from public.live_game where id = 1;
    return;
  end if;

  select coalesce(requested_match_no, coalesce(max(match_no), 0) + 1)
  into next_no
  from public.matches
  where date_iso = date_iso_input and mode = 'quick';

  select * into match_row
  from public.matches
  where date_iso = date_iso_input and mode = 'quick' and match_no = next_no and status = 'pending'
  order by created_at desc limit 1;

  if match_row.id is null then
    insert into public.matches(date_iso, mode, team_a_name, team_b_name, quarters, durations, match_no, status)
    values (date_iso_input, 'quick', team_a_input, team_b_input, 1, array[duration_input], next_no, 'pending')
    returning * into match_row;
  end if;

  insert into public.live_game(
    id, status, mode, match_id, match_no, business_date, quarter, time_left,
    team_a, team_b, score_a, score_b, reset_at, started_at
  ) values (
    1, 'ready', 'quick', match_row.id, next_no, date_iso_input, 1, duration_input,
    team_a_input, team_b_input, 0, 0, null, null
  )
  on conflict (id) do update set
    status = 'ready', mode = 'quick', match_id = excluded.match_id,
    match_no = excluded.match_no, business_date = excluded.business_date,
    quarter = 1, time_left = excluded.time_left, team_a = excluded.team_a,
    team_b = excluded.team_b, score_a = 0, score_b = 0,
    reset_at = null, started_at = null;

  return query select * from public.live_game where id = 1;
end;
$$;

-- Preparing a tournament is explicit and makes it sovereign over a quick game.
create or replace function public.prepare_tournament_game(match_id_input uuid)
returns setof public.live_game
language plpgsql
security definer
set search_path = public
as $$
declare
  live_row public.live_game%rowtype;
  match_row public.matches%rowtype;
  initial_duration int;
begin
  if not public.can_manage_game() then raise exception 'Not authorized'; end if;
  perform pg_advisory_xact_lock(hashtext('live-game'));
  select * into live_row from public.live_game where id = 1 for update;
  select * into match_row from public.matches where id = match_id_input and mode = 'tournament';
  if match_row.id is null then raise exception 'Tournament match not found'; end if;

  if live_row.mode = 'tournament' and live_row.status <> 'ended' then
    if live_row.match_id = match_id_input then
      return query select * from public.live_game where id = 1;
      return;
    end if;
    raise exception 'Another tournament match is already active';
  end if;

  -- Preserve a non-zero quick result before the tournament replaces it.
  if live_row.mode = 'quick' and live_row.match_id is not null and live_row.status <> 'ended' then
    if live_row.score_a <> 0 or live_row.score_b <> 0 then
      insert into public.match_results(match_id, score_a, score_b, baskets1, baskets2, baskets3, finished_at)
      select live_row.match_id, live_row.score_a, live_row.score_b,
        count(*) filter (where points = 1), count(*) filter (where points = 2), count(*) filter (where points = 3), clock_timestamp()
      from public.basket_events where match_id = live_row.match_id
      on conflict (match_id) do update set
        score_a = excluded.score_a, score_b = excluded.score_b,
        baskets1 = excluded.baskets1, baskets2 = excluded.baskets2,
        baskets3 = excluded.baskets3, finished_at = excluded.finished_at;
      update public.matches set status = 'done' where id = live_row.match_id;
    else
      delete from public.matches where id = live_row.match_id;
    end if;
  end if;

  initial_duration := coalesce(match_row.durations[1], 600);
  insert into public.live_game(
    id, status, mode, match_id, match_no, business_date, quarter, time_left,
    team_a, team_b, score_a, score_b, reset_at, started_at
  ) values (
    1, 'ready', 'tournament', match_row.id, match_row.match_no, match_row.date_iso, 1, initial_duration,
    match_row.team_a_name, match_row.team_b_name, 0, 0, null, null
  )
  on conflict (id) do update set
    status = 'ready', mode = 'tournament', match_id = excluded.match_id,
    match_no = excluded.match_no, business_date = excluded.business_date,
    quarter = 1, time_left = excluded.time_left, team_a = excluded.team_a,
    team_b = excluded.team_b, score_a = 0, score_b = 0,
    reset_at = null, started_at = null;

  return query select * from public.live_game where id = 1;
end;
$$;

create or replace function public.create_tournament_match_atomic(
  tournament_id_input uuid,
  date_iso_input text,
  team_a_id_input uuid,
  team_b_id_input uuid,
  team_a_name_input text,
  team_b_name_input text,
  quarters_input int,
  durations_input int[]
)
returns public.matches
language plpgsql
security definer
set search_path = public
as $$
declare
  next_no int;
  saved public.matches%rowtype;
begin
  if public.current_app_role() <> 'master' then raise exception 'Not authorized'; end if;
  perform pg_advisory_xact_lock(hashtext('tournament:' || tournament_id_input::text));
  select coalesce(max(match_no), 0) + 1 into next_no
  from public.matches where tournament_id = tournament_id_input;
  insert into public.matches(
    date_iso, mode, tournament_id, team_a_id, team_b_id, team_a_name,
    team_b_name, quarters, durations, match_no, status
  ) values (
    date_iso_input, 'tournament', tournament_id_input, team_a_id_input,
    team_b_id_input, team_a_name_input, team_b_name_input,
    quarters_input, durations_input, next_no, 'pending'
  ) returning * into saved;
  return saved;
end;
$$;

-- Finish the active match and persist totals from basket_events in one transaction.
create or replace function public.finish_live_match(match_id_input uuid)
returns setof public.live_game
language plpgsql
security definer
set search_path = public
as $$
declare
  live_row public.live_game%rowtype;
  total_1 int;
  total_2 int;
  total_3 int;
begin
  if not public.is_scoreboard_user() then raise exception 'Only the scoreboard user can finish a live match'; end if;
  select * into live_row from public.live_game where id = 1 for update;
  if live_row.match_id is distinct from match_id_input or live_row.status = 'ended' then
    raise exception 'Active live game changed';
  end if;

  select count(*) filter (where points = 1), count(*) filter (where points = 2), count(*) filter (where points = 3)
  into total_1, total_2, total_3
  from public.basket_events where match_id = match_id_input;

  if live_row.score_a = 0 and live_row.score_b = 0 then
    delete from public.matches where id = match_id_input;
  else
    insert into public.match_results(match_id, score_a, score_b, baskets1, baskets2, baskets3, finished_at)
    values (match_id_input, live_row.score_a, live_row.score_b, total_1, total_2, total_3, clock_timestamp())
    on conflict (match_id) do update set
      score_a = excluded.score_a, score_b = excluded.score_b,
      baskets1 = excluded.baskets1, baskets2 = excluded.baskets2,
      baskets3 = excluded.baskets3, finished_at = excluded.finished_at;
    update public.matches set status = 'done' where id = match_id_input;
  end if;

  update public.live_game
  set status = 'ended', time_left = 0, started_at = null
  where id = 1;
  return query select * from public.live_game where id = 1;
end;
$$;

-- Natural day rollover saves a non-zero old game and never emits a late reset signal.
create or replace function public.rollover_live_day(today_input text)
returns setof public.live_game
language plpgsql
security definer
set search_path = public
as $$
declare
  live_row public.live_game%rowtype;
  live_date text;
  total_1 int;
  total_2 int;
  total_3 int;
begin
  if not public.can_manage_game() then raise exception 'Not authorized'; end if;
  select * into live_row from public.live_game where id = 1 for update;
  if live_row.id is null then return; end if;
  live_date := coalesce(live_row.business_date, (select date_iso from public.matches where id = live_row.match_id));
  if live_row.status = 'ended' or live_date is null or live_date = today_input then
    return query select * from public.live_game where id = 1;
    return;
  end if;

  if live_row.match_id is not null then
    if live_row.score_a <> 0 or live_row.score_b <> 0 then
      select count(*) filter (where points = 1), count(*) filter (where points = 2), count(*) filter (where points = 3)
      into total_1, total_2, total_3 from public.basket_events where match_id = live_row.match_id;
      insert into public.match_results(match_id, score_a, score_b, baskets1, baskets2, baskets3, finished_at)
      values (live_row.match_id, live_row.score_a, live_row.score_b, total_1, total_2, total_3, clock_timestamp())
      on conflict (match_id) do update set
        score_a = excluded.score_a, score_b = excluded.score_b,
        baskets1 = excluded.baskets1, baskets2 = excluded.baskets2,
        baskets3 = excluded.baskets3, finished_at = excluded.finished_at;
      update public.matches set status = 'done' where id = live_row.match_id;
    else
      delete from public.matches where id = live_row.match_id;
    end if;
  end if;

  update public.live_game
  set status = 'ended', time_left = 0, reset_at = null, started_at = null
  where id = 1;
  return query select * from public.live_game where id = 1;
end;
$$;

-- Administrative correction keeps events, final results and the live row coherent.
create or replace function public.admin_delete_basket_event(event_id_input uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare target_match uuid;
begin
  if public.current_app_role() <> 'master' then raise exception 'Not authorized'; end if;
  select match_id into target_match from public.basket_events where id = event_id_input;
  if target_match is null then raise exception 'Basket not found'; end if;
  delete from public.basket_events where id = event_id_input;
  perform public.recalculate_match_totals(target_match);
end;
$$;

create or replace function public.admin_update_basket_event(
  event_id_input uuid,
  points_input int,
  player_name_input text,
  player_user_id_input uuid default null,
  visitor_id_input uuid default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare target_match uuid;
begin
  if public.current_app_role() <> 'master' then raise exception 'Not authorized'; end if;
  if points_input not in (1, 2, 3) then raise exception 'Invalid points'; end if;
  update public.basket_events
  set points = points_input,
      player_name = player_name_input,
      player_user_id = player_user_id_input,
      visitor_id = visitor_id_input
  where id = event_id_input
  returning match_id into target_match;
  if target_match is null then raise exception 'Basket not found'; end if;
  perform public.recalculate_match_totals(target_match);
end;
$$;

-- Transactional destructive actions used by the administration screens.
create or replace function public.delete_match_activity(match_id_input uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.current_app_role() <> 'master' then raise exception 'Not authorized'; end if;
  update public.live_game
  set status = 'ended', time_left = 0, match_id = null, reset_at = clock_timestamp(), started_at = null
  where id = 1 and match_id = match_id_input;
  delete from public.matches where id = match_id_input;
end;
$$;

create or replace function public.delete_day_activity(date_iso_input text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.current_app_role() <> 'master' then raise exception 'Not authorized'; end if;
  update public.live_game
  set status = 'ended', time_left = 0, match_id = null, match_no = null,
      score_a = 0, score_b = 0, reset_at = clock_timestamp(), started_at = null
  where id = 1
    and coalesce(business_date, (select date_iso from public.matches where id = live_game.match_id)) = date_iso_input;
  delete from public.matches where date_iso = date_iso_input;
  delete from public.player_entries where date_iso = date_iso_input;
  delete from public.daily_attendance where date_iso = date_iso_input;
  delete from public.daily_visitors where date_iso = date_iso_input;
end;
$$;

create or replace function public.remove_day_attendee(
  date_iso_input text,
  attendance_id_input uuid,
  source_input text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  target_user uuid;
  target_visitor uuid;
begin
  if public.current_app_role() <> 'master' then raise exception 'Not authorized'; end if;
  if source_input = 'guest' then
    target_visitor := attendance_id_input;
    delete from public.player_entries where date_iso = date_iso_input and visitor_id = target_visitor;
    delete from public.daily_visitors where id = target_visitor and date_iso = date_iso_input;
  else
    select user_id into target_user from public.daily_attendance where id = attendance_id_input and date_iso = date_iso_input;
    delete from public.player_entries where date_iso = date_iso_input and user_id = target_user;
    delete from public.daily_attendance where id = attendance_id_input and date_iso = date_iso_input;
  end if;
end;
$$;

-- Database authorization is authoritative; hiding a button is not security.
drop policy if exists "auth insert matches" on public.matches;
drop policy if exists "auth update matches" on public.matches;
drop policy if exists "auth delete matches" on public.matches;
drop policy if exists "game managers insert matches" on public.matches;
drop policy if exists "game managers update matches" on public.matches;
drop policy if exists "game managers delete matches" on public.matches;
create policy "game managers insert matches" on public.matches for insert with check (public.can_manage_game());
create policy "game managers update matches" on public.matches for update using (public.can_manage_game()) with check (public.can_manage_game());
create policy "game managers delete matches" on public.matches for delete using (public.can_manage_game());

drop policy if exists "auth insert results" on public.match_results;
drop policy if exists "auth update results" on public.match_results;
drop policy if exists "game managers insert results" on public.match_results;
drop policy if exists "game managers update results" on public.match_results;
create policy "game managers insert results" on public.match_results for insert with check (public.can_manage_game());
create policy "game managers update results" on public.match_results for update using (public.can_manage_game()) with check (public.can_manage_game());

drop policy if exists "auth upsert live" on public.live_game;
drop policy if exists "auth update live" on public.live_game;
drop policy if exists "public update live" on public.live_game;
drop policy if exists "game managers insert live" on public.live_game;
drop policy if exists "game managers update live" on public.live_game;
create policy "game managers insert live" on public.live_game for insert with check (public.can_manage_game());
create policy "game managers update live" on public.live_game for update using (public.can_manage_game()) with check (public.can_manage_game());

drop policy if exists "auth insert basket_events" on public.basket_events;
drop policy if exists "auth delete basket_events" on public.basket_events;
drop policy if exists "scoreboard insert basket events" on public.basket_events;
drop policy if exists "scoreboard delete basket events" on public.basket_events;
create policy "scoreboard insert basket events" on public.basket_events for insert with check (public.is_scoreboard_user());
create policy "scoreboard delete basket events" on public.basket_events for delete using (public.is_scoreboard_user());

drop policy if exists "insert own entries" on public.player_entries;
drop policy if exists "update own entries" on public.player_entries;
drop policy if exists "delete own entries" on public.player_entries;

drop policy if exists "auth insert tournaments" on public.tournaments;
drop policy if exists "auth update tournaments" on public.tournaments;
drop policy if exists "masters insert tournaments" on public.tournaments;
drop policy if exists "masters update tournaments" on public.tournaments;
create policy "masters insert tournaments" on public.tournaments for insert with check (public.current_app_role() = 'master');
create policy "masters update tournaments" on public.tournaments for update using (public.current_app_role() = 'master') with check (public.current_app_role() = 'master');

commit;

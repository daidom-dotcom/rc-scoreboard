import { supabase } from './supabase';
import { toSaoPauloDateTime } from '../utils/time';
import { sanitizeQuickTeamName } from '../utils/storage';
import { preferredDisplayName } from '../utils/names';

function normalizeMatchRows(data) {
  return (data || []).map((m) => {
    const list = m.match_results && !Array.isArray(m.match_results) ? [m.match_results] : (m.match_results || []);
    const withTz = list.map((r) => ({
      ...r,
      finished_at_sp: toSaoPauloDateTime(r.finished_at)
    }));
    return {
      ...m,
      team_a_name: sanitizeQuickTeamName(m.team_a_name, 'Com Colete'),
      team_b_name: sanitizeQuickTeamName(m.team_b_name, 'Sem Colete'),
      match_results: withTz
    };
  });
}

export async function fetchTeams() {
  const { data, error } = await supabase
    .from('teams')
    .select('*')
    .order('name', { ascending: true });
  if (error) throw error;
  return data || [];
}

export async function fetchAppSettings() {
  const { data, error } = await supabase
    .from('app_settings')
    .select('*')
    .eq('id', 1)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function fetchDailyAttendance(dateISO) {
  const { data, error } = await supabase
    .from('daily_attendance')
    .select('id,user_id,player_name,date_iso,checked_at')
    .eq('date_iso', dateISO)
    .order('player_name', { ascending: true });
  if (error) throw error;
  const { data: visitors, error: visitorsError } = await supabase
    .from('daily_visitors')
    .select('id,player_name,date_iso,created_at')
    .eq('date_iso', dateISO)
    .order('player_name', { ascending: true });
  const safeVisitors = visitorsError ? [] : (visitors || []);
  const rows = data || [];
  const userIds = rows.map((row) => row.user_id).filter(Boolean);
  const { data: profiles } = userIds.length
    ? await supabase
      .from('profiles')
      .select('id,full_name,nickname,email')
      .in('id', userIds)
    : { data: [], error: null };
  const namesById = new Map((profiles || []).map((profile) => [profile.id, preferredDisplayName(profile)]));
  const userRows = rows.map((row) => ({
    ...row,
    player_name: namesById.get(row.user_id) || row.player_name,
    source: 'user',
    attendee_key: row.user_id ? `user:${row.user_id}` : `attendance:${row.id}`
  }));
  const guestRows = safeVisitors.map((row) => ({
    ...row,
    user_id: null,
    checked_at: row.created_at,
    source: 'guest',
    attendee_key: `visitor:${row.id}`
  }));
  return [...userRows, ...guestRows].sort((a, b) => String(a.player_name || '').localeCompare(String(b.player_name || ''), 'pt-BR'));
}

export async function upsertDailyAttendance(payload) {
  const { data, error } = await supabase
    .from('daily_attendance')
    .upsert(payload, { onConflict: 'user_id,date_iso' })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function createDailyVisitor(payload) {
  const { data, error } = await supabase
    .from('daily_visitors')
    .insert(payload)
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function deleteDailyVisitor(id) {
  const { error } = await supabase
    .from('daily_visitors')
    .delete()
    .eq('id', id);
  if (error) throw error;
}

export async function upsertAppSettings(payload) {
  const { data, error } = await supabase
    .from('app_settings')
    .upsert({ id: 1, ...payload })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function createTeam(name) {
  const { data, error } = await supabase
    .from('teams')
    .insert({ name })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function deleteTeam(id) {
  const { error } = await supabase
    .from('teams')
    .delete()
    .eq('id', id);
  if (error) throw error;
}

export async function fetchMatchesByDate(dateISO) {
  const { data, error } = await supabase
    .from('matches')
    .select(`*, match_results(*)`)
    .eq('date_iso', dateISO)
    .order('created_at', { ascending: false });
  if (error) throw error;
  const rows = normalizeMatchRows(data);
  const missing = rows.filter((m) => !m.match_results || m.match_results.length === 0).map((m) => m.id);
  if (missing.length) {
    const { data: results } = await supabase
      .from('match_results')
      .select('*')
      .in('match_id', missing);
    const map = new Map((results || []).map((r) => [r.match_id, { ...r, finished_at_sp: toSaoPauloDateTime(r.finished_at) }]));
    return rows.map((m) => ({
      ...m,
      match_results: m.match_results?.length ? m.match_results : (map.get(m.id) ? [map.get(m.id)] : [])
    }));
  }
  return rows;
}

export async function fetchMatchesByRange({ dateFrom, dateTo, mode, team }) {
  let query = supabase
    .from('matches')
    .select(`*, match_results(*)`)
    .gte('date_iso', dateFrom)
    .lte('date_iso', dateTo)
    .order('date_iso', { ascending: false })
    .order('created_at', { ascending: false });

  if (mode && mode !== 'all') query = query.eq('mode', mode);
  if (team && team !== 'all') {
    query = query.or(`team_a_name.ilike.%${team}%,team_b_name.ilike.%${team}%`);
  }

  const { data, error } = await query;
  if (error) throw error;
  const rows = normalizeMatchRows(data);
  const missing = rows.filter((m) => !m.match_results || m.match_results.length === 0).map((m) => m.id);
  if (missing.length) {
    const { data: results } = await supabase
      .from('match_results')
      .select('*')
      .in('match_id', missing);
    const map = new Map((results || []).map((r) => [r.match_id, { ...r, finished_at_sp: toSaoPauloDateTime(r.finished_at) }]));
    return rows.map((m) => ({
      ...m,
      match_results: m.match_results?.length ? m.match_results : (map.get(m.id) ? [map.get(m.id)] : [])
    }));
  }
  return rows;
}

export async function createMatch(payload) {
  const { data, error } = await supabase
    .from('matches')
    .insert(payload)
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function findPendingQuickMatch(dateISO, matchNo) {
  const { data, error } = await supabase
    .from('matches')
    .select('*')
    .eq('date_iso', dateISO)
    .eq('mode', 'quick')
    .eq('status', 'pending')
    .eq('match_no', matchNo)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function findLatestPendingQuick(dateISO) {
  const { data, error } = await supabase
    .from('matches')
    .select('*')
    .eq('date_iso', dateISO)
    .eq('mode', 'quick')
    .eq('status', 'pending')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function updateMatch(id, payload) {
  const { data, error } = await supabase
    .from('matches')
    .update(payload)
    .eq('id', id)
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function deleteMatch(id) {
  const { error } = await supabase
    .from('matches')
    .delete()
    .eq('id', id);
  if (error) throw error;
}

export async function deletePendingQuickMatch(dateISO, matchNo) {
  const { error } = await supabase
    .from('matches')
    .delete()
    .eq('date_iso', dateISO)
    .eq('mode', 'quick')
    .eq('status', 'pending')
    .eq('match_no', matchNo);
  if (error) throw error;
}

export async function fetchNextMatchNo({ dateISO, mode, tournamentId, status }) {
  let query = supabase
    .from('matches')
    .select('match_no')
    .eq('date_iso', dateISO)
    .eq('mode', mode)
    .order('match_no', { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle();

  if (tournamentId) query = query.eq('tournament_id', tournamentId);
  if (status) query = query.eq('status', status);

  const { data, error } = await query;
  if (error) throw error;
  const last = data?.match_no || 0;
  if (last > 0) return last + 1;

  let countQuery = supabase
    .from('matches')
    .select('id', { count: 'exact', head: true })
    .eq('date_iso', dateISO)
    .eq('mode', mode);
  if (tournamentId) countQuery = countQuery.eq('tournament_id', tournamentId);
  if (status) countQuery = countQuery.eq('status', status);
  const { count, error: countError } = await countQuery;
  if (countError) throw countError;
  return (count || 0) + 1;
}

export async function upsertMatchResult(payload) {
  const { data, error } = await supabase
    .from('match_results')
    .upsert(payload)
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function upsertLiveGame(payload) {
  const { updated_at: _updatedAt, revision: _revision, ...safePayload } = payload || {};
  const { data, error } = await supabase
    .from('live_game')
    .upsert(safePayload)
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function updateLiveGame(payload) {
  const { updated_at: _updatedAt, revision: _revision, ...safePayload } = payload || {};
  const { data, error } = await supabase
    .from('live_game')
    .update(safePayload)
    .eq('id', 1)
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function fetchLiveGame() {
  const { data, error } = await supabase
    .from('live_game')
    .select('*')
    .eq('id', 1)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

function firstRpcRow(data) {
  return Array.isArray(data) ? (data[0] || null) : (data || null);
}

export async function prepareQuickGame({ dateISO, teamA, teamB, durationSeconds, matchNo = null }) {
  const { data, error } = await supabase.rpc('prepare_quick_game', {
    date_iso_input: dateISO,
    team_a_input: teamA,
    team_b_input: teamB,
    duration_input: durationSeconds,
    requested_match_no: matchNo
  });
  if (error) throw error;
  return firstRpcRow(data);
}

export async function prepareTournamentGame(matchId) {
  const { data, error } = await supabase.rpc('prepare_tournament_game', {
    match_id_input: matchId
  });
  if (error) throw error;
  return firstRpcRow(data);
}

export async function createTournamentMatchAtomic(payload) {
  const { data, error } = await supabase.rpc('create_tournament_match_atomic', {
    tournament_id_input: payload.tournamentId,
    date_iso_input: payload.dateISO,
    team_a_id_input: payload.teamAId,
    team_b_id_input: payload.teamBId,
    team_a_name_input: payload.teamAName,
    team_b_name_input: payload.teamBName,
    quarters_input: payload.quarters,
    durations_input: payload.durations
  });
  if (error) throw error;
  return data;
}

export async function syncLiveClock({ matchId, status, timeLeft, quarter = null }) {
  const { data, error } = await supabase.rpc('sync_live_clock', {
    match_id_input: matchId,
    status_input: status,
    time_left_input: timeLeft,
    quarter_input: quarter
  });
  if (error) throw error;
  return firstRpcRow(data);
}

export async function recordLiveBasket({ matchId, teamSide, playerName, points, playerUserId = null, visitorId = null }) {
  const { data, error } = await supabase.rpc('record_live_basket_atomic', {
    match_id_input: matchId,
    team_side_input: teamSide,
    player_name_input: playerName,
    points_input: points,
    player_user_id_input: playerUserId,
    visitor_id_input: visitorId
  });
  if (error) throw error;
  return firstRpcRow(data);
}

export async function deleteLiveBasket(eventId) {
  const { data, error } = await supabase.rpc('delete_live_basket_atomic', {
    event_id_input: eventId
  });
  if (error) throw error;
  return firstRpcRow(data);
}

export async function finishLiveMatch(matchId) {
  const { data, error } = await supabase.rpc('finish_live_match', {
    match_id_input: matchId
  });
  if (error) throw error;
  return firstRpcRow(data);
}

export async function rolloverLiveDay(todayISO) {
  const { data, error } = await supabase.rpc('rollover_live_day', {
    today_input: todayISO
  });
  if (error) throw error;
  return firstRpcRow(data);
}

export async function assignPlayerToMatch({ matchId, dateISO, teamSide, playerName, userId = null, visitorId = null }) {
  const { data, error } = await supabase.rpc('assign_player_to_match', {
    match_id_input: matchId,
    date_iso_input: dateISO,
    team_side_input: teamSide,
    player_name_input: playerName,
    user_id_input: userId,
    visitor_id_input: visitorId
  });
  if (error) throw error;
  return data;
}

export async function adminDeleteBasketEvent(eventId) {
  const { error } = await supabase.rpc('admin_delete_basket_event', {
    event_id_input: eventId
  });
  if (error) throw error;
}

export async function adminUpdateBasketEvent({ eventId, points, playerName, playerUserId = null, visitorId = null }) {
  const { error } = await supabase.rpc('admin_update_basket_event', {
    event_id_input: eventId,
    points_input: points,
    player_name_input: playerName,
    player_user_id_input: playerUserId,
    visitor_id_input: visitorId
  });
  if (error) throw error;
}

export async function deleteMatchActivity(matchId) {
  const { error } = await supabase.rpc('delete_match_activity', {
    match_id_input: matchId
  });
  if (error) throw error;
}

export async function deleteDayActivity(dateISO) {
  const { error } = await supabase.rpc('delete_day_activity', {
    date_iso_input: dateISO
  });
  if (error) throw error;
}

export async function removeDayAttendee({ dateISO, attendanceId, source }) {
  const { error } = await supabase.rpc('remove_day_attendee', {
    date_iso_input: dateISO,
    attendance_id_input: attendanceId,
    source_input: source
  });
  if (error) throw error;
}

export async function fetchLiveControlLock() {
  const { data, error } = await supabase
    .from('live_control_lock')
    .select('*')
    .eq('id', 1)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function sendMatchSummaryEmail(matchId) {
  const { data, error } = await supabase.functions.invoke('send-match-summary', {
    body: { matchId }
  });
  if (error) throw error;
  return data;
}

export async function ensureLiveControlLockRow() {
  const { error } = await supabase
    .from('live_control_lock')
    .upsert({ id: 1 });
  if (error) throw error;
}

export async function acquireLiveControl({ userId, email, fullName, deviceId }) {
  const staleIso = new Date(Date.now() - 30000).toISOString();
  const nowIso = new Date().toISOString();
  await ensureLiveControlLockRow();
  const payload = {
    controller_user_id: userId,
    controller_email: email || null,
    controller_name: fullName || null,
    controller_device_id: deviceId,
    heartbeat_at: nowIso
  };
  const filter = `controller_user_id.is.null,heartbeat_at.lt.${staleIso},controller_user_id.eq.${userId}`;
  const { data, error } = await supabase
    .from('live_control_lock')
    .update(payload)
    .eq('id', 1)
    .or(filter)
    .select()
    .maybeSingle();
  if (error) throw error;
  if (data) return { acquired: true, lock: data };
  const current = await fetchLiveControlLock();
  return { acquired: false, lock: current };
}

export async function heartbeatLiveControl({ userId, deviceId }) {
  const { data, error } = await supabase
    .from('live_control_lock')
    .update({ heartbeat_at: new Date().toISOString() })
    .eq('id', 1)
    .eq('controller_user_id', userId)
    .eq('controller_device_id', deviceId)
    .select()
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function releaseLiveControl({ userId, deviceId }) {
  const { data, error } = await supabase
    .from('live_control_lock')
    .update({
      controller_user_id: null,
      controller_email: null,
      controller_name: null,
      controller_device_id: null,
      heartbeat_at: null
    })
    .eq('id', 1)
    .eq('controller_user_id', userId)
    .eq('controller_device_id', deviceId)
    .select()
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function forceAcquireLiveControl({ userId, email, fullName, deviceId }) {
  const payload = {
    controller_user_id: userId,
    controller_email: email || null,
    controller_name: fullName || null,
    controller_device_id: deviceId,
    heartbeat_at: new Date().toISOString()
  };
  const { data, error } = await supabase
    .from('live_control_lock')
    .update(payload)
    .eq('id', 1)
    .select()
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

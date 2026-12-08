import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createMatch, deleteMatch, fetchAppSettings, fetchLiveGame, fetchNextMatchNo, findLatestPendingQuick, findPendingQuickMatch, finishLiveMatch, prepareQuickGame, prepareTournamentGame, rolloverLiveDay, sendMatchSummaryEmail, syncLiveClock, updateMatch, updateLiveGame, upsertLiveGame, upsertMatchResult } from '../lib/api';
import { supabase } from '../lib/supabase';
import { formatTime, todayISOInSaoPaulo } from '../utils/time';
import { loadAppDate, loadSettings, sanitizeSettings, saveAppDate, saveSettings } from '../utils/storage';
import { useAuth } from './AuthContext';

const GameContext = createContext(null);

const defaultSettings = {
  quickDurationSeconds: 7 * 60,
  quickMinPlayersPerTeam: 0,
  alertSeconds: 20,
  defaultTeamA: 'Com Colete',
  defaultTeamB: 'Sem Colete',
  quickTimerScale: 2,
  quickScoreScale: 2,
  quickLogoScale: 1,
  quickMatchLabelScale: 1,
  quickTeamNameScale: 1,
  quickPlayerNameScale: 1,
  quickControlsScale: 1,
  scoringPositiveButtonScale: 1,
  scoringNegativeButtonScale: 1,
  soundEnabled: true,
  theme: 'dark-green'
};

export function GameProvider({ children }) {
  const { user, isScoreboard, isMaster } = useAuth();
  const canControlLive = !!user && isScoreboard;
  const [settings, setSettings] = useState(() => loadSettings() || defaultSettings);
  const [settingsReady, setSettingsReady] = useState(false);
  const [dateISO, setDateISO] = useState(() => loadAppDate() || todayISOInSaoPaulo());

  const quickTeamA = (settings.defaultTeamA || 'Com Colete').trim() || 'Com Colete';
  const quickTeamB = (settings.defaultTeamB || 'Sem Colete').trim() || 'Sem Colete';
  const [mode, setMode] = useState('quick');
  const [matchId, setMatchId] = useState(null);
  const [quarterIndex, setQuarterIndex] = useState(0);
  const [currentDurationSeconds, setCurrentDurationSeconds] = useState(settings.quickDurationSeconds);
  const [totalSeconds, setTotalSeconds] = useState(settings.quickDurationSeconds);
  const [running, setRunning] = useState(false);
  const [ajusteFinalAtivo, setAjusteFinalAtivo] = useState(false);

  const [teamAName, setTeamAName] = useState(quickTeamA);
  const [teamBName, setTeamBName] = useState(quickTeamB);
  const [scoreA, setScoreA] = useState(0);
  const [scoreB, setScoreB] = useState(0);
  const [basketsA, setBasketsA] = useState({ one: 0, two: 0, three: 0 });
  const [basketsB, setBasketsB] = useState({ one: 0, two: 0, three: 0 });
  const [quickMatchNumber, setQuickMatchNumber] = useState(1);
  const [confirmState, setConfirmState] = useState({ open: false, message: '', resolve: null });
  const [alertState, setAlertState] = useState({ open: false, message: '' });
  const [overtimeState, setOvertimeState] = useState({ open: false, minutes: 10, resolve: null });
  const [lastError, setLastError] = useState(null);
  const [debugTrail, setDebugTrail] = useState([]);
  const [currentMatchQuarters, setCurrentMatchQuarters] = useState(1);
  const [overtimeCount, setOvertimeCount] = useState(0);
  const [currentTournamentId, setCurrentTournamentId] = useState(null);
  const [tournamentSummaryTarget, setTournamentSummaryTarget] = useState(null);

  const intervalRef = useRef(null);
  const currentMatchRef = useRef(null);
  const matchIdRef = useRef(null);
  const scoreARef = useRef(0);
  const scoreBRef = useRef(0);
  const basketsARef = useRef({ one: 0, two: 0, three: 0 });
  const basketsBRef = useRef({ one: 0, two: 0, three: 0 });
  const alertPulseAudioRef = useRef(null);
  const audioCtxRef = useRef(null);
  const finalHornAudioRef = useRef(null);
  const lastAlertSecondRef = useRef(null);
  const lastHornSecondRef = useRef(null);
  const lastResetRef = useRef(null);
  const remoteResetRef = useRef(false);
  const resettingRef = useRef(false);
  const startQuickInFlightRef = useRef(null);
  const liveRestoreRef = useRef(false);
  const lastLiveRestoreAtRef = useRef(0);
  const lastAppliedLiveRef = useRef(null);
  const clockSyncInFlightRef = useRef(false);
  const pendingClockSyncRef = useRef(null);
  const clockSyncWaitersRef = useRef([]);

  function getActiveDateISO() {
    const today = todayISOInSaoPaulo();
    if (isScoreboard && dateISO !== today) return today;
    return dateISO || today;
  }

  function isActiveLiveGame(live) {
    return !!live?.match_id && live.status !== 'ended';
  }

  function isActiveTournamentLive(live) {
    return isActiveLiveGame(live) && live.mode === 'tournament';
  }

  function parseLiveTimestampMs(value) {
    const parsed = value ? new Date(value).getTime() : 0;
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function numberOrFallback(value, fallback = 0) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
  }

  async function getLiveMatchDate(live) {
    if (!live?.match_id) return null;
    const { data, error } = await supabase
      .from('matches')
      .select('date_iso')
      .eq('id', live.match_id)
      .maybeSingle();
    if (error) return null;
    return data?.date_iso || null;
  }

  async function isLiveFromActiveDate(live) {
    if (!isActiveLiveGame(live)) return false;
    if (live.business_date) return live.business_date === getActiveDateISO();
    const matchDate = await getLiveMatchDate(live);
    return !!matchDate && matchDate === getActiveDateISO();
  }

  async function endStaleLiveGame(live, source = 'staleLive') {
    if (!live?.match_id || live.status === 'ended') return;
    logDebug(`${source}.endStaleLive`, {
      liveMode: live.mode || null,
      liveMatchId: live.match_id,
      liveMatchNo: live.match_no || null,
      activeDate: getActiveDateISO()
    });
    try {
      await rolloverLiveDay(getActiveDateISO());
    } catch (err) {
      logDebug(`${source}.endStaleLiveError`, err?.message || 'unknown');
    }
    lastAppliedLiveRef.current = null;
  }

  function acceptLiveMutation(live, { includeClock = false } = {}) {
    if (!live) return;
    lastAppliedLiveRef.current = live;
    const nextScoreA = numberOrFallback(live.score_a, scoreARef.current);
    const nextScoreB = numberOrFallback(live.score_b, scoreBRef.current);
    scoreARef.current = nextScoreA;
    scoreBRef.current = nextScoreB;
    setScoreA(nextScoreA);
    setScoreB(nextScoreB);
    if (includeClock) {
      setTotalSeconds(numberOrFallback(live.time_left, totalSeconds));
      setQuarterIndex(Math.max(0, numberOrFallback(live.quarter, 1) - 1));
      setRunning(live.status === 'running');
    }
  }

  async function flushClockSync() {
    if (clockSyncInFlightRef.current) return;
    clockSyncInFlightRef.current = true;
    try {
      while (pendingClockSyncRef.current) {
        const payload = pendingClockSyncRef.current;
        pendingClockSyncRef.current = null;
        try {
          const live = await syncLiveClock(payload);
          if (live) lastAppliedLiveRef.current = live;
        } catch (err) {
          logDebug('clockSync.error', err?.message || 'unknown');
        }
      }
    } finally {
      clockSyncInFlightRef.current = false;
      if (pendingClockSyncRef.current) {
        flushClockSync();
      } else {
        const waiters = clockSyncWaitersRef.current.splice(0);
        waiters.forEach((resolve) => resolve());
      }
    }
  }

  function queueClockSync(payload) {
    if (!canControlLive || !payload?.matchId) return Promise.resolve();
    pendingClockSyncRef.current = payload;
    flushClockSync();
    return new Promise((resolve) => {
      clockSyncWaitersRef.current.push(resolve);
    });
  }

  useEffect(() => {
    matchIdRef.current = matchId;
  }, [matchId]);

  useEffect(() => {
    try {
      const alertAudio = new Audio('/alerta-segundos.wav');
      alertAudio.preload = 'auto';
      alertAudio.volume = 1;
      alertAudio.playsInline = true;
      alertPulseAudioRef.current = alertAudio;
    } catch {
      alertPulseAudioRef.current = null;
    }
    try {
      const hornAudio = new Audio('/corneta-final.mp3');
      hornAudio.preload = 'auto';
      hornAudio.volume = 1;
      hornAudio.playsInline = true;
      finalHornAudioRef.current = hornAudio;
    } catch {
      finalHornAudioRef.current = null;
    }
  }, []);

  async function ensureAudioReady() {
    try {
      if (!audioCtxRef.current) {
        audioCtxRef.current = new (window.AudioContext || window.webkitAudioContext)();
      }
      if (audioCtxRef.current.state === 'suspended') {
        await audioCtxRef.current.resume();
      }
      return audioCtxRef.current;
    } catch {
      return null;
    }
  }

  function getTournamentPeriodLabel(index = quarterIndex) {
    const regularQuarters = Number(currentMatchRef.current?.quarters || currentMatchQuarters || 1);
    return index < regularQuarters
      ? `Quarter ${index + 1}`
      : `Prorrogação ${Math.max(1, index - regularQuarters + 1)}`;
  }

  function logDebug(message, extra = null) {
    const stamp = new Date().toLocaleTimeString('pt-BR', { hour12: false });
    const line = extra == null
      ? `[${stamp}] ${message}`
      : `[${stamp}] ${message} :: ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`;
    setDebugTrail((prev) => [...prev.slice(-39), line]);
  }

  function clearDebugTrail() {
    setDebugTrail([]);
  }

  function withTimeout(promise, ms, label) {
    return Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timeout`)), ms))
    ]);
  }

  function syncQuickMatch(match, fallbackNo = null) {
    if (!match?.id) return null;
    setMatchId(match.id);
    matchIdRef.current = match.id;
    currentMatchRef.current = match;
    const resolvedNo = Number(match.match_no || fallbackNo || quickMatchNumber || 1);
    if (resolvedNo > 0) setQuickMatchNumber(resolvedNo);
    return match;
  }

  async function createQuickMatch(matchNo) {
    const date = getActiveDateISO();
    const targetNo = Number(matchNo || quickMatchNumber || 1);
    logDebug('createQuickMatch.begin', { date, targetNo });
    const match = await createMatch({
      date_iso: date,
      mode: 'quick',
      team_a_name: quickTeamA,
      team_b_name: quickTeamB,
      quarters: 1,
      durations: [settings.quickDurationSeconds],
      match_no: targetNo,
      status: 'pending'
    });
    logDebug('createQuickMatch.success', { id: match?.id, match_no: match?.match_no });
    return syncQuickMatch(match, targetNo);
  }
  async function playAlarmPulse() {
    try {
      const ctx = await ensureAudioReady();
      if (!ctx) {
        const source = alertPulseAudioRef.current;
        if (!source) return;
        const audio = source.cloneNode(true);
        audio.volume = 1;
        audio.playsInline = true;
        await audio.play();
        return;
      }
      const now = ctx.currentTime;
      const makePulse = (start, fromFreq, toFreq, duration, gainValue, type = 'square') => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        const filter = ctx.createBiquadFilter();
        osc.type = type;
        osc.frequency.setValueAtTime(fromFreq, start);
        osc.frequency.exponentialRampToValueAtTime(toFreq, start + duration);
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(2200, start);
        filter.Q.setValueAtTime(0.7, start);
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(gainValue, start + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
        osc.connect(filter);
        filter.connect(gain);
        gain.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + duration + 0.01);
      };
      makePulse(now, 900, 900, 0.10, 0.8, 'square');
    } catch {
      // ignore audio errors
    }
  }

  async function playFinalHorn() {
    try {
      const ctx = await ensureAudioReady();
      if (ctx) {
        const now = ctx.currentTime;
        const makeHorn = (start, fromFreq, toFreq, duration, gainValue, type = 'sawtooth') => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          const filter = ctx.createBiquadFilter();
          osc.type = type;
          osc.frequency.setValueAtTime(fromFreq, start);
          osc.frequency.exponentialRampToValueAtTime(toFreq, start + duration);
          filter.type = 'lowpass';
          filter.frequency.setValueAtTime(1500, start);
          filter.Q.setValueAtTime(1.1, start);
          gain.gain.setValueAtTime(0.0001, start);
          gain.gain.exponentialRampToValueAtTime(gainValue, start + 0.03);
          gain.gain.exponentialRampToValueAtTime(gainValue * 0.88, start + duration * 0.38);
          gain.gain.exponentialRampToValueAtTime(gainValue * 0.72, start + duration * 0.72);
          gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
          osc.connect(filter);
          filter.connect(gain);
          gain.connect(ctx.destination);
          osc.start(start);
          osc.stop(start + duration + 0.02);
        };
        makeHorn(now, 340, 320, 1.15, 1.05, 'sawtooth');
        makeHorn(now + 0.02, 510, 480, 1.05, 0.62, 'triangle');
        return;
      }
      const source = finalHornAudioRef.current;
      if (!source) return;
      const audio = source.cloneNode(true);
      audio.volume = 1;
      audio.playsInline = true;
      await audio.play();
    } catch {
      // ignore audio errors
    }
  }

  function triggerClockAudio(second) {
    if (!canControlLive || !running || !settings.soundEnabled) return;
    if (second === 1) {
      if (lastHornSecondRef.current !== 1) {
        lastHornSecondRef.current = 1;
        playFinalHorn();
      }
      return;
    }
    if (second > 1 && second <= settings.alertSeconds && lastAlertSecondRef.current !== second) {
      lastAlertSecondRef.current = second;
      playAlarmPulse();
    }
  }
  async function shouldBlockQuickLiveWrite(payload, source) {
    const payloadMode = payload?.mode || mode;
    if (payloadMode !== 'quick') return false;
    const applied = lastAppliedLiveRef.current;
    if (isActiveTournamentLive(applied)) {
      logDebug('liveWrite.blockQuickLocalTournament', {
        source,
        tournamentMatchId: applied.match_id,
        payloadMatchId: payload?.match_id || null
      });
      return true;
    }
    try {
      const remoteLive = await withTimeout(fetchLiveGame(), 1500, 'fetchLiveGame');
      if (isActiveTournamentLive(remoteLive)) {
        if (await isLiveFromActiveDate(remoteLive)) {
          lastAppliedLiveRef.current = remoteLive;
          logDebug('liveWrite.blockQuickRemoteTournament', {
            source,
            tournamentMatchId: remoteLive.match_id,
            tournamentScore: `${remoteLive.score_a || 0}x${remoteLive.score_b || 0}`,
            payloadMatchId: payload?.match_id || null
          });
          return true;
        }
        await endStaleLiveGame(remoteLive, 'liveWrite');
      }
    } catch (err) {
      logDebug('liveWrite.remoteCheckFailed', { source, error: err?.message || 'unknown' });
      return true;
    }
    return false;
  }

  async function guardedUpsertLiveGame(payload, source = 'liveUpsert') {
    if (await shouldBlockQuickLiveWrite(payload, source)) return null;
    return upsertLiveGame(payload);
  }

  async function guardedUpdateLiveGame(payload, source = 'liveUpdate') {
    if (await shouldBlockQuickLiveWrite(payload, source)) return null;
    return updateLiveGame(payload);
  }

  function buildLivePayload(overrides = {}) {
    const applied = lastAppliedLiveRef.current;
    const activeTournament = isActiveTournamentLive(applied);
    const effectiveMode = activeTournament ? 'tournament' : mode;
    const effectiveMatchId = effectiveMode === 'tournament'
      ? (applied?.match_id || currentMatchRef.current?.id || matchId)
      : matchId;
    const effectiveMatchNo = effectiveMode === 'quick'
      ? quickMatchNumber
      : (applied?.match_no || currentMatchRef.current?.match_no || null);
    const effectiveQuarter = effectiveMode === 'tournament'
      ? (mode === 'tournament' ? quarterIndex + 1 : numberOrFallback(applied?.quarter, quarterIndex + 1))
      : quarterIndex + 1;
    const effectiveTeamA = effectiveMode === 'tournament'
      ? (applied?.team_a || teamAName)
      : teamAName;
    const effectiveTeamB = effectiveMode === 'tournament'
      ? (applied?.team_b || teamBName)
      : teamBName;
    const effectiveTimeLeft = totalSeconds;
    return {
      id: 1,
      status: running ? 'running' : 'paused',
      mode: effectiveMode,
      match_id: effectiveMatchId || null,
      match_no: effectiveMatchNo,
      quarter: effectiveQuarter,
      time_left: effectiveTimeLeft,
      team_a: effectiveTeamA,
      team_b: effectiveTeamB,
      score_a: scoreARef.current,
      score_b: scoreBRef.current,
      reset_at: null,
      ...overrides
    };
  }

  async function pushLiveGame(payload) {
    if (!canControlLive) return null;
    if (remoteResetRef.current) return null;
    if (liveRestoreRef.current) return null;
    // Never overwrite quick live with null match_id.
    if (payload?.mode === 'quick' && !payload?.match_id) return null;
    const applied = lastAppliedLiveRef.current;
    const payloadScoreA = numberOrFallback(payload?.score_a, 0);
    const payloadScoreB = numberOrFallback(payload?.score_b, 0);
    const payloadLooksZero = payloadScoreA === 0 && payloadScoreB === 0;
    const appliedScoreA = numberOrFallback(applied?.score_a, 0);
    const appliedScoreB = numberOrFallback(applied?.score_b, 0);
    const appliedHadScore = appliedScoreA !== 0 || appliedScoreB !== 0;
    const appliedIsActive = !!applied?.match_id && applied.status !== 'ended';
    const payloadIsDifferentGame = !!payload?.match_id && !!applied?.match_id && payload.match_id !== applied.match_id;
    const payloadIsSameGame = !!payload?.match_id && !!applied?.match_id && payload.match_id === applied.match_id;
    const justRestoredLive = Date.now() - lastLiveRestoreAtRef.current < 5000;

    if (appliedIsActive && applied.mode === 'tournament' && payload?.mode !== 'tournament') {
      logDebug('pushLiveGame.skipQuickOverTournament', {
        appliedMatchId: applied.match_id,
        payloadMode: payload.mode || null
      });
      return null;
    }

    if (appliedIsActive && payloadIsDifferentGame && payloadLooksZero && payload.status !== 'ended') {
      logDebug('pushLiveGame.skipStaleZeroOverwrite', {
        appliedMode: applied.mode,
        appliedMatchId: applied.match_id,
        payloadMode: payload.mode,
        payloadMatchId: payload.match_id
      });
      return null;
    }

    if (appliedIsActive && payloadIsSameGame && justRestoredLive && payloadLooksZero && appliedHadScore && payload.status !== 'ended') {
      logDebug('pushLiveGame.skipPostRestoreZeroOverwrite', {
        mode: applied.mode,
        matchId: applied.match_id,
        appliedScoreA,
        appliedScoreB
      });
      return null;
    }

    try {
      const written = await guardedUpsertLiveGame(payload, 'pushLiveGame');
      if (written) {
        lastAppliedLiveRef.current = written;
        logDebug('pushLiveGame.written', {
          mode: written.mode,
          match_id: written.match_id || null,
          quarter: written.quarter || null,
          score: `${written.score_a || 0}x${written.score_b || 0}`,
          time_left: written.time_left ?? null
        });
      }
      return written;
    } catch (err) {
      logDebug('pushLiveGame.error', err?.message || 'unknown');
      return null;
    }
  }

  useEffect(() => {
    saveSettings(settings);
  }, [settings]);

  useEffect(() => {
    let active = true;
    async function loadRemoteSettings() {
      try {
        const remote = await fetchAppSettings();
        if (!active || !remote) return;
        const merged = sanitizeSettings({
          ...defaultSettings,
          ...settings,
          quickDurationSeconds: Number(remote.quick_duration_seconds ?? settings.quickDurationSeconds ?? defaultSettings.quickDurationSeconds),
          quickMinPlayersPerTeam: Number(remote.quick_min_players_per_team ?? settings.quickMinPlayersPerTeam ?? defaultSettings.quickMinPlayersPerTeam),
          alertSeconds: Number(remote.alert_seconds ?? settings.alertSeconds ?? defaultSettings.alertSeconds),
          soundEnabled: remote.sound_enabled ?? settings.soundEnabled ?? defaultSettings.soundEnabled,
          defaultTeamA: remote.default_team_a ?? settings.defaultTeamA ?? defaultSettings.defaultTeamA,
          defaultTeamB: remote.default_team_b ?? settings.defaultTeamB ?? defaultSettings.defaultTeamB,
          quickTimerScale: Number(remote.quick_timer_scale ?? settings.quickTimerScale ?? defaultSettings.quickTimerScale),
          quickScoreScale: Number(remote.quick_score_scale ?? settings.quickScoreScale ?? defaultSettings.quickScoreScale),
          quickLogoScale: Number(remote.quick_logo_scale ?? settings.quickLogoScale ?? defaultSettings.quickLogoScale),
          quickMatchLabelScale: Number(remote.quick_match_label_scale ?? settings.quickMatchLabelScale ?? defaultSettings.quickMatchLabelScale),
          quickTeamNameScale: Number(remote.quick_team_name_scale ?? settings.quickTeamNameScale ?? defaultSettings.quickTeamNameScale),
          quickPlayerNameScale: Number(remote.quick_player_name_scale ?? settings.quickPlayerNameScale ?? defaultSettings.quickPlayerNameScale),
          quickControlsScale: Number(remote.quick_controls_scale ?? settings.quickControlsScale ?? defaultSettings.quickControlsScale),
          scoringPositiveButtonScale: Number(remote.scoring_positive_button_scale ?? settings.scoringPositiveButtonScale ?? defaultSettings.scoringPositiveButtonScale),
          scoringNegativeButtonScale: Number(remote.scoring_negative_button_scale ?? settings.scoringNegativeButtonScale ?? defaultSettings.scoringNegativeButtonScale)
        });
        setSettings(merged);
      } catch {
        // fallback local
      } finally {
        if (active) setSettingsReady(true);
      }
    }
    loadRemoteSettings();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    saveAppDate(dateISO);
  }, [dateISO]);

  useEffect(() => {
    if (isScoreboard) refreshQuickNumber();
  }, [dateISO, isScoreboard]);

  useEffect(() => {
    if (!running) return;
    intervalRef.current = setInterval(() => {
      setTotalSeconds((prev) => {
        if (prev <= 1) {
          triggerClockAudio(1);
          clearInterval(intervalRef.current);
          intervalRef.current = null;
          setRunning(false);
          setTimeout(() => handleTimerEnd(), 0);
          return 0;
        }
        const nextSecond = prev - 1;
        triggerClockAudio(nextSecond);
        return nextSecond;
      });
    }, 1000);

    return () => {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    };
  }, [running]);

  useEffect(() => {
    let active = true;
    async function pollReset() {
      try {
        const live = await fetchLiveGame();
        const resetAt = live?.reset_at ? new Date(live.reset_at).getTime() : null;
        if (resetAt && (!lastResetRef.current || resetAt > lastResetRef.current)) {
          lastResetRef.current = resetAt;
          applyRemoteReset();
        }
      } catch {
        // ignore
      }
    }
    pollReset();
    const t = setInterval(pollReset, 3000);
    return () => {
      active = false;
      clearInterval(t);
    };
  }, [settings.quickDurationSeconds]);

  useEffect(() => {
    let active = true;
    async function hydrateTournamentMatch() {
      if (mode !== 'tournament' || !matchId) return;
      if (currentMatchRef.current?.id === matchId && Number(currentMatchRef.current?.quarters || 0) > 0) return;
      const { data, error } = await supabase
        .from('matches')
        .select('*')
        .eq('id', matchId)
        .maybeSingle();
      if (!active || error || !data?.id) return;
      currentMatchRef.current = data;
      setCurrentMatchQuarters(Number(data.quarters || 1));
      setCurrentTournamentId(data.tournament_id || null);
      setTeamAName(data.team_a_name || data.teamA || 'TIME 1');
      setTeamBName(data.team_b_name || data.teamB || 'TIME 2');
      const currentIndex = Math.max(0, Number(quarterIndex || 0));
      const currentSeconds = Number(data.durations?.[currentIndex] || totalSeconds || settings.quickDurationSeconds);
      setCurrentDurationSeconds(currentSeconds);
      setOvertimeCount(Math.max(0, (currentIndex + 1) - Number(data.quarters || 1)));
    }
    hydrateTournamentMatch();
    return () => {
      active = false;
    };
  }, [mode, matchId, quarterIndex, running, totalSeconds, settings.quickDurationSeconds]);

  useEffect(() => {
    let active = true;
    async function hydrateBasketCounters() {
      if (!matchId) {
        setBasketsA({ one: 0, two: 0, three: 0 });
        setBasketsB({ one: 0, two: 0, three: 0 });
        basketsARef.current = { one: 0, two: 0, three: 0 };
        basketsBRef.current = { one: 0, two: 0, three: 0 };
        return;
      }
      const { data, error } = await supabase
        .from('basket_events')
        .select('team_side,points')
        .eq('match_id', matchId);
      if (!active || error) return;
      const nextA = { one: 0, two: 0, three: 0 };
      const nextB = { one: 0, two: 0, three: 0 };
      (data || []).forEach((event) => {
        const target = event.team_side === 'A' ? nextA : nextB;
        if (Number(event.points) === 1) target.one += 1;
        if (Number(event.points) === 2) target.two += 1;
        if (Number(event.points) === 3) target.three += 1;
      });
      basketsARef.current = nextA;
      basketsBRef.current = nextB;
      setBasketsA(nextA);
      setBasketsB(nextB);
    }
    hydrateBasketCounters();
    return () => {
      active = false;
    };
  }, [matchId]);

  useEffect(() => {
    if (running && totalSeconds > 0) return;
    lastAlertSecondRef.current = null;
    lastHornSecondRef.current = null;
  }, [running, totalSeconds, mode, matchId, quarterIndex]);

  function askConfirm(message) {
    return new Promise((resolve) => {
      setConfirmState({ open: true, message, resolve });
    });
  }

  function resolveConfirm(result) {
    if (confirmState.resolve) confirmState.resolve(result);
    setConfirmState({ open: false, message: '', resolve: null });
  }

  function showAlert(message) {
    setAlertState({ open: true, message });
  }

  function askOvertime(defaultMinutes = 10) {
    return new Promise((resolve) => {
      setOvertimeState({ open: true, minutes: defaultMinutes, resolve });
    });
  }

  function resolveOvertime(result) {
    overtimeState.resolve?.(result);
    setOvertimeState({ open: false, minutes: 10, resolve: null });
  }

  function closeAlert() {
    setAlertState({ open: false, message: '' });
  }

  function resetCounters() {
    setScoreA(0);
    setScoreB(0);
    setBasketsA({ one: 0, two: 0, three: 0 });
    setBasketsB({ one: 0, two: 0, three: 0 });
    scoreARef.current = 0;
    scoreBRef.current = 0;
    basketsARef.current = { one: 0, two: 0, three: 0 };
    basketsBRef.current = { one: 0, two: 0, three: 0 };
  }

  async function normalizePendingQuick(date) {
    const { data, error } = await supabase
      .from('matches')
      .select('id,match_no,created_at')
      .eq('date_iso', date)
      .eq('mode', 'quick')
      .eq('status', 'pending')
      .order('match_no', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false });
    if (error) return null;
    const list = data || [];
    if (!list.length) return null;
    // Never delete pending rows while discovering state. Database constraints/RPCs
    // decide which match is active; reads must remain side-effect free.
    return list[0];
  }

  async function settlePreviousPendingQuick(date, nextNo) {
    const { data: pendings, error } = await supabase
      .from('matches')
      .select('id,match_no')
      .eq('date_iso', date)
      .eq('mode', 'quick')
      .eq('status', 'pending')
      .lt('match_no', Number(nextNo || 0));
    if (error) return;
    const list = pendings || [];
    if (!list.length) return;
    const ids = list.map((m) => m.id);
    const { data: results } = await supabase
      .from('match_results')
      .select('match_id')
      .in('match_id', ids);
    const doneIds = new Set((results || []).map((r) => r.match_id));
    const toDone = ids.filter((id) => doneIds.has(id));
    const toDelete = ids.filter((id) => !doneIds.has(id));
    if (toDone.length) {
      await supabase.from('matches').update({ status: 'done' }).in('id', toDone);
    }
    if (toDelete.length) {
      await supabase.from('matches').delete().in('id', toDelete);
    }
  }

  async function refreshQuickNumber() {
    try {
      const date = getActiveDateISO();
      logDebug('refreshQuickNumber.begin', { date });
      const live = await withTimeout(fetchLiveGame(), 2500, 'fetchLiveGame').catch(() => null);
      if (isActiveLiveGame(live)) {
        if (await isLiveFromActiveDate(live)) {
          if (isActiveTournamentLive(live)) {
            logDebug('refreshQuickNumber.skipActiveTournament', {
              match_id: live.match_id,
              status: live.status || null
            });
            return Number(quickMatchNumber || 1);
          }
          logDebug('refreshQuickNumber.skipActiveLive', {
            mode: live.mode || null,
            match_id: live.match_id || null,
            status: live.status || null
          });
          if (live.mode === 'quick' && live.match_no) {
            setQuickMatchNumber(Number(live.match_no));
          }
          return Number(live?.match_no || quickMatchNumber || 1);
        }
        await endStaleLiveGame(live, 'refreshQuickNumber');
      }
      if (live?.mode === 'quick' && !live?.match_id) {
        logDebug('refreshQuickNumber.invalidateLiveWithoutMatch', {
          live_match_no: live.match_no || null,
          live_status: live.status || null
        });
        await guardedUpsertLiveGame({
          id: 1,
          status: 'ended',
          mode: 'quick',
          match_id: null,
          match_no: null,
          quarter: 1,
          time_left: 0,
          team_a: '',
          team_b: '',
          score_a: 0,
          score_b: 0,
          reset_at: null
        });
      }
      const pending = await normalizePendingQuick(date) || await findLatestPendingQuick(date);
      if (pending?.match_no) {
        syncQuickMatch(pending, pending.match_no);
        logDebug('refreshQuickNumber.pendingFound', { id: pending.id, match_no: pending.match_no });
        return pending.match_no;
      }
      const next = await fetchNextMatchNo({ dateISO: date, mode: 'quick' });
      setQuickMatchNumber(next);
      logDebug('refreshQuickNumber.nextCalculated', { next });
      return next;
    } catch {
      setQuickMatchNumber(1);
      logDebug('refreshQuickNumber.fallbackTo1');
      return 1;
    }
  }

  function applyRemoteReset() {
    if (resettingRef.current) return;
    resettingRef.current = true;
    remoteResetRef.current = true;
    setRunning(false);
    setAjusteFinalAtivo(false);
    setMode('quick');
    setQuarterIndex(0);
    setTeamAName(quickTeamA);
    setTeamBName(quickTeamB);
    resetCounters();
    setCurrentDurationSeconds(settings.quickDurationSeconds);
    setTotalSeconds(settings.quickDurationSeconds);
    setMatchId(null);
    currentMatchRef.current = null;
    setQuickMatchNumber(1);
    setTimeout(() => {
      resettingRef.current = false;
    }, 1000);
  }

  async function ensureQuickMatch(desiredNo) {
    try {
      if (remoteResetRef.current) return;
      const targetNo = Number(desiredNo || quickMatchNumber || 1);
      logDebug('ensureQuickMatch.begin', {
        targetNo,
        matchId: matchIdRef.current,
        currentMatchNo: currentMatchRef.current?.match_no || null,
        date: getActiveDateISO()
      });
      if (
        matchIdRef.current &&
        currentMatchRef.current?.id === matchIdRef.current &&
        Number(currentMatchRef.current?.match_no || 0) === targetNo
      ) {
        logDebug('ensureQuickMatch.usingCurrent', { matchId: matchIdRef.current, targetNo });
        return currentMatchRef.current;
      }
      const date = getActiveDateISO();
      const normalizedPending = await normalizePendingQuick(date);
      if (normalizedPending) {
        if (targetNo && Number(normalizedPending.match_no || 0) !== targetNo) {
          logDebug('ensureQuickMatch.deleteMismatchedPending', { id: normalizedPending.id, pendingNo: normalizedPending.match_no, targetNo });
          await deleteMatch(normalizedPending.id);
        } else {
          logDebug('ensureQuickMatch.useNormalizedPending', { id: normalizedPending.id, match_no: normalizedPending.match_no });
          return syncQuickMatch(normalizedPending, targetNo);
        }
      }
      const existing = await findPendingQuickMatch(date, targetNo);
      if (existing) {
        logDebug('ensureQuickMatch.useExistingPending', { id: existing.id, match_no: existing.match_no });
        return syncQuickMatch(existing, targetNo);
      }
      const nextNo = targetNo || (await fetchNextMatchNo({ dateISO: date, mode: 'quick' }));
      const match = await createQuickMatch(nextNo);
      logDebug('ensureQuickMatch.created', { id: match?.id, match_no: nextNo });
      pushLiveGame({
        id: 1,
        status: running ? 'running' : 'paused',
        mode: 'quick',
        match_id: match?.id || null,
        match_no: nextNo,
        quarter: 1,
        time_left: totalSeconds,
        team_a: quickTeamA,
        team_b: quickTeamB,
        score_a: scoreARef.current,
        score_b: scoreBRef.current,
        reset_at: null
      });
      return match;
    } catch (err) {
      logDebug('ensureQuickMatch.error', err?.message || 'unknown');
      return null;
    }
  }

  async function startQuick() {
    if (startQuickInFlightRef.current) {
      logDebug('startQuick.reuseInFlight');
      return startQuickInFlightRef.current;
    }
    const run = (async () => {
    clearDebugTrail();
    logDebug('startQuick.begin', { dateISO: getActiveDateISO() });
    if (!settingsReady) {
      logDebug('startQuick.settingsNotReady');
      showAlert('Aguarde as configurações oficiais carregarem.');
      return null;
    }
    let live = null;
    try {
      live = await withTimeout(fetchLiveGame(), 2500, 'fetchLiveGame');
    } catch (err) {
      logDebug('startQuick.liveCheckFailedAbortQuick', err?.message || 'unknown');
      return null;
    }
    if (isActiveLiveGame(live)) {
      if (await isLiveFromActiveDate(live)) {
        if (isActiveTournamentLive(live)) {
          logDebug('startQuick.restoreActiveTournamentInstead', {
            match_id: live.match_id,
            match_no: live.match_no || null,
            status: live.status || null
          });
          applyLiveSnapshot(live);
          return live;
        }
        if (live.mode === 'quick') {
          logDebug('startQuick.restoreActiveQuickInstead', {
            match_id: live.match_id,
            match_no: live.match_no || null,
            status: live.status || null
          });
          applyLiveSnapshot(live);
          return live;
        }
      } else {
        await endStaleLiveGame(live, 'startQuick');
      }
    }
    try {
      await rolloverLiveDay(getActiveDateISO());
      const preparedLive = await prepareQuickGame({
        dateISO: getActiveDateISO(),
        teamA: quickTeamA,
        teamB: quickTeamB,
        durationSeconds: settings.quickDurationSeconds
      });
      if (!preparedLive?.match_id) throw new Error('O banco não preparou a partida rápida.');
      remoteResetRef.current = false;
      applyLiveSnapshot(preparedLive);
      logDebug('startQuick.liveReady', {
        match_id: preparedLive.match_id,
        match_no: preparedLive.match_no,
        revision: preparedLive.revision || null
      });
      return preparedLive;
    } catch (err) {
      setLastError(err);
      logDebug('startQuick.error', err?.message || 'unknown');
      throw err;
    }
    })();
    startQuickInFlightRef.current = run;
    try {
      return await run;
    } finally {
      startQuickInFlightRef.current = null;
    }
  }

  async function startTournamentMatch(match) {
    if (!match?.id) return;
    try {
      const live = await withTimeout(fetchLiveGame(), 1500, 'fetchLiveGame').catch(() => null);
      if (isActiveTournamentLive(live)) {
        currentMatchRef.current = live.match_id === match.id ? match : currentMatchRef.current;
        setCurrentTournamentId((live.match_id === match.id ? match.tournament_id : currentMatchRef.current?.tournament_id) || null);
        logDebug('startTournamentMatch.restoreActiveLive', {
          requestedMatchId: match.id,
          liveMatchId: live.match_id,
          liveQuarter: live.quarter,
          liveScore: `${live.score_a || 0}x${live.score_b || 0}`
        });
        applyLiveSnapshot(live);
        return;
      }
    } catch (err) {
      logDebug('startTournamentMatch.liveCheckFailed', err?.message || 'unknown');
    }

    const preparedLive = await prepareTournamentGame(match.id);
    if (!preparedLive?.match_id) throw new Error('O banco não preparou a partida do torneio.');
    if (match.date_iso) setDateISO(match.date_iso);
    currentMatchRef.current = match;
    setCurrentTournamentId(match.tournament_id || null);
    setCurrentMatchQuarters(Number(match.quarters || 1));
    remoteResetRef.current = false;
    applyLiveSnapshot(preparedLive);
    return preparedLive;
  }

  async function play() {
    if (!canControlLive) return;
    if (totalSeconds === 0 && ajusteFinalAtivo) return;
    if (remoteResetRef.current) {
      remoteResetRef.current = false;
    }
    setAjusteFinalAtivo(false);
    // Unlock only the WebAudio context on user gesture; do not prime HTMLAudio here.
    // Priming the horn pauses Apple Music on iPad.
    ensureAudioReady().catch(() => {});
    let activeMatchId = lastAppliedLiveRef.current?.match_id || matchId;
    if (!activeMatchId && mode === 'quick') {
      const prepared = await startQuick();
      activeMatchId = prepared?.match_id || null;
    }
    if (!activeMatchId) return;
    setRunning(true);
    queueClockSync({
      matchId: activeMatchId,
      status: 'running',
      timeLeft: totalSeconds,
      quarter: mode === 'tournament' ? quarterIndex + 1 : 1
    });
  }

  function pause() {
    if (!canControlLive) return Promise.resolve();
    if (remoteResetRef.current) return Promise.resolve();
    if (mode === 'quick' && !matchId) return Promise.resolve();
    setRunning(false);
    return queueClockSync({
      matchId: lastAppliedLiveRef.current?.match_id || matchId,
      status: 'paused',
      timeLeft: totalSeconds,
      quarter: mode === 'tournament' ? quarterIndex + 1 : 1
    });
  }

  async function handleTimerEnd() {
    try {
      const stoppedLive = await syncLiveClock({
        matchId: lastAppliedLiveRef.current?.match_id || matchId || currentMatchRef.current?.id,
        status: 'paused',
        timeLeft: 0,
        quarter: mode === 'tournament' ? quarterIndex + 1 : 1
      });
      if (stoppedLive) lastAppliedLiveRef.current = stoppedLive;
    } catch (err) {
      logDebug('timerEnd.clockStopError', err?.message || 'unknown');
    }
    if (mode === 'tournament') {
      const ok = await askConfirm(`Tempo encerrado! Todas as cestas deste período foram registradas? Finalizar ${getTournamentPeriodLabel()}?`);
      if (ok) await advanceQuarterOrFinish();
      else {
        setAjusteFinalAtivo(true);
        showAlert(`${getTournamentPeriodLabel()} ficou aberto em 00:00. Registre todas as cestas faltantes e finalize o período pela chave.`);
      }
    } else {
      const ok = await askConfirm('Tempo encerrado! Deseja encerrar a partida?');
      if (ok) await finishQuick();
      else {
        setAjusteFinalAtivo(true);
        showAlert('Cronômetro ficou em 00:00. Ajuste o placar se precisar e clique em ENCERRAR PARTIDA.');
        queueClockSync({
          matchId,
          status: 'paused',
          timeLeft: 0,
          quarter: 1
        });
      }
    }
  }

  async function finishQuick() {
    try {
      logDebug('finishQuick.begin', {
        matchId,
        quickMatchNumber,
        scoreA: Number(scoreARef.current || 0),
        scoreB: Number(scoreBRef.current || 0)
      });
      const snapshotScoreA = Number(scoreARef.current || 0);
      const snapshotScoreB = Number(scoreBRef.current || 0);
      const closingMatchNo = quickMatchNumber;
      const closingMatchId = matchId || matchIdRef.current || lastAppliedLiveRef.current?.match_id || null;
      if (!closingMatchId) throw new Error('Partida ativa não encontrada.');
      const carryEntries = await fetchQuickEntriesForCarry(closingMatchId);
      const endedLive = await finishLiveMatch(closingMatchId);
      if (endedLive) lastAppliedLiveRef.current = endedLive;
      if (snapshotScoreA !== 0 || snapshotScoreB !== 0) {
        logDebug('finishQuick.saved', { savedMatchId: closingMatchId });
        await trySendSummaryEmail(closingMatchId);
      } else {
        logDebug('finishQuick.deletedZeroZero', { matchId: closingMatchId });
      }
      await prepareNextQuick(false, closingMatchNo + 1, carryEntries);
      logDebug('finishQuick.nextPrepared', { nextNo: closingMatchNo + 1 });
    } catch (err) {
      setLastError(err);
      logDebug('finishQuick.error', err?.message || 'unknown');
      showAlert(err.message || 'Erro ao salvar partida rápida.');
    }
  }

  async function fetchQuickEntriesForCarry(sourceMatchId) {
    if (!sourceMatchId) return [];
    try {
      const { data, error } = await supabase
        .from('player_entries')
        .select('user_id,visitor_id,player_name,team_side')
        .eq('match_id', sourceMatchId);
      if (error) throw error;
      return data || [];
    } catch (err) {
      logDebug('quickEntriesCarry.readError', err?.message || 'unknown');
      return [];
    }
  }

  async function copyQuickEntriesToMatch(entries, targetMatchId, targetDate) {
    if (!targetMatchId || !entries?.length) return;
    try {
      const seen = new Set();
      const payload = entries
        .filter((entry) => {
          const key = entry.user_id
            ? `user:${entry.user_id}`
            : (entry.visitor_id ? `visitor:${entry.visitor_id}` : `guest:${String(entry.player_name || '').trim().toLowerCase()}`);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .map((entry) => ({
          match_id: targetMatchId,
          user_id: entry.user_id || null,
          visitor_id: entry.visitor_id || null,
          player_name: entry.player_name,
          team_side: entry.team_side,
          date_iso: targetDate
        }));
      if (!payload.length) return;
      const { error } = await supabase.from('player_entries').insert(payload);
      if (error) throw error;
      logDebug('quickEntriesCarry.copied', { count: payload.length, targetMatchId });
    } catch (err) {
      logDebug('quickEntriesCarry.copyError', err?.message || 'unknown');
    }
  }

  async function prepareNextQuick(resetDay = false, forcedNextNo = null, carryEntries = []) {
    setAjusteFinalAtivo(false);
    setRunning(false);
    setCurrentDurationSeconds(settings.quickDurationSeconds);
    setTotalSeconds(settings.quickDurationSeconds);
    resetCounters();
    const nextNo = resetDay ? 1 : (forcedNextNo || (quickMatchNumber + 1));
    const date = getActiveDateISO();
    const preparedLive = await prepareQuickGame({
      dateISO: date,
      teamA: quickTeamA,
      teamB: quickTeamB,
      durationSeconds: settings.quickDurationSeconds,
      matchNo: nextNo
    });
    if (!preparedLive?.match_id) throw new Error('Não foi possível preparar a próxima partida.');
    await copyQuickEntriesToMatch(carryEntries, preparedLive.match_id, date);
    applyLiveSnapshot(preparedLive);
  }

  async function saveQuickMatch(forcedMatchId = null, snapshot = null) {
    try {
      const sA = Number(snapshot?.scoreA ?? scoreARef.current ?? scoreA ?? 0);
      const sB = Number(snapshot?.scoreB ?? scoreBRef.current ?? scoreB ?? 0);
      const bA = snapshot?.basketsA || basketsARef.current || basketsA;
      const bB = snapshot?.basketsB || basketsBRef.current || basketsB;
      const totalC1 = Number(bA.one || 0) + Number(bB.one || 0);
      const totalC2 = Number(bA.two || 0) + Number(bB.two || 0);
      const totalC3 = Number(bA.three || 0) + Number(bB.three || 0);
      let id = forcedMatchId || matchId;
      if (!id) {
        const match = await createQuickMatch(quickMatchNumber);
        id = match.id;
      }

      await upsertMatchResult({
        match_id: id,
        score_a: sA,
        score_b: sB,
        baskets1: totalC1,
        baskets2: totalC2,
        baskets3: totalC3,
        finished_at: new Date().toISOString()
      });

      await updateMatch(id, { status: 'done', match_no: quickMatchNumber });
      return id;
    } catch (err) {
      setLastError(err);
      throw err;
    }
  }

  async function trySendSummaryEmail(matchIdToSend) {
    if (!matchIdToSend) return;
    try {
      await sendMatchSummaryEmail(matchIdToSend);
    } catch (err) {
      setLastError(err);
    }
  }

  async function advanceQuarterOrFinish() {
    const match = currentMatchRef.current;
    if (!match) return;
    setRunning(false);
    setAjusteFinalAtivo(false);

    const regularQuarters = Number(match.quarters || currentMatchQuarters || 1);
    const isRegularQuarter = quarterIndex < regularQuarters;
    const isLastRegularQuarter = quarterIndex === (regularQuarters - 1);

    if (!isRegularQuarter || isLastRegularQuarter) {
      const overtimeMinutes = await askOvertime(10);
      if (!overtimeMinutes) {
        await finishTournamentMatch(true);
        return;
      }
      const overtimeSeconds = Math.max(60, Number(overtimeMinutes) * 60);
      const nextIndex = quarterIndex + 1;
      setQuarterIndex(nextIndex);
      setOvertimeCount(Math.max(1, nextIndex - regularQuarters + 1));
      currentMatchRef.current = {
        ...match,
        durations: [...(match.durations || []), overtimeSeconds]
      };
      await updateMatch(match.id, { durations: currentMatchRef.current.durations });
      setCurrentDurationSeconds(overtimeSeconds);
      setTotalSeconds(overtimeSeconds);
      setAjusteFinalAtivo(false);
      const nextLive = await syncLiveClock({
        matchId: currentMatchRef.current?.id,
        status: 'ready',
        timeLeft: overtimeSeconds,
        quarter: nextIndex + 1
      });
      if (nextLive) lastAppliedLiveRef.current = nextLive;
      return;
    }

    const nextIndex = quarterIndex + 1;
    setQuarterIndex(nextIndex);
    const nextDur = match.durations?.[nextIndex] || settings.quickDurationSeconds;
    setCurrentDurationSeconds(nextDur);
    setTotalSeconds(nextDur);
    setAjusteFinalAtivo(false);
    const nextLive = await syncLiveClock({
      matchId: currentMatchRef.current?.id,
      status: 'ready',
      timeLeft: nextDur,
      quarter: nextIndex + 1
    });
    if (nextLive) lastAppliedLiveRef.current = nextLive;
  }

  function resetTimer() {
    if (!canControlLive) return;
    setRunning(false);
    setAjusteFinalAtivo(false);
    setTotalSeconds(currentDurationSeconds);
    queueClockSync({
      matchId: mode === 'tournament' ? currentMatchRef.current?.id : matchId,
      status: 'paused',
      timeLeft: currentDurationSeconds,
      quarter: mode === 'tournament' ? quarterIndex + 1 : 1
    });
  }

  async function endLiveGame() {
    const activeMatchId = lastAppliedLiveRef.current?.match_id || matchId || currentMatchRef.current?.id;
    if (!activeMatchId || lastAppliedLiveRef.current?.status === 'ended') return;
    const endedLive = await finishLiveMatch(activeMatchId);
    if (endedLive) lastAppliedLiveRef.current = endedLive;
  }

  async function prepareNextTournamentMatch() {
    const currentMatch = currentMatchRef.current;
    const tournamentId = currentMatch?.tournament_id || null;
    if (!tournamentId) return false;
    const { data, error } = await supabase
      .from('matches')
      .select('*')
      .eq('tournament_id', tournamentId)
      .eq('status', 'pending')
      .order('match_no', { ascending: true })
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    if (error || !data?.id) return false;
    await startTournamentMatch(data);
    return true;
  }

  async function finishTournamentMatch(silent = false) {
    const match = currentMatchRef.current;
    if (!match) return;
    const finalScoreA = Number(scoreARef.current ?? scoreA ?? 0);
    const finalScoreB = Number(scoreBRef.current ?? scoreB ?? 0);

    try {
      const endedLive = await finishLiveMatch(match.id);
      if (endedLive) lastAppliedLiveRef.current = endedLive;
      if (finalScoreA !== 0 || finalScoreB !== 0) await trySendSummaryEmail(match.id);
      const startedNext = await prepareNextTournamentMatch();
      if (!startedNext && match.tournament_id) setTournamentSummaryTarget(match.tournament_id);
      return startedNext;
    } catch (err) {
      setLastError(err);
      showAlert(err.message || 'Erro ao salvar partida do torneio.');
    }
    return false;
  }

  async function saveCurrentIfNeeded() {
    if (Number(scoreARef.current || 0) === 0 && Number(scoreBRef.current || 0) === 0) return;
    try {
      const activeMatchId = lastAppliedLiveRef.current?.match_id || matchId || currentMatchRef.current?.id;
      if (!activeMatchId) throw new Error('Partida ativa não encontrada.');
      const endedLive = await finishLiveMatch(activeMatchId);
      if (endedLive) lastAppliedLiveRef.current = endedLive;
      await trySendSummaryEmail(activeMatchId);
    } catch (err) {
      setLastError(err);
      showAlert(err.message || 'Erro ao salvar partida.');
    }
  }

  function clearGameState() {
    setRunning(false);
    setAjusteFinalAtivo(false);
    setTotalSeconds(currentDurationSeconds);
    setOvertimeCount(0);
    resetCounters();
  }

  function applyLiveSnapshot(live) {
    if (!live) return;
    if (live.reset_at) return;
    liveRestoreRef.current = true;
    lastLiveRestoreAtRef.current = Date.now();
    lastAppliedLiveRef.current = live;

    const liveMode = live.mode || 'quick';
    const isQuick = liveMode === 'quick';
    const period = Math.max(1, numberOrFallback(live.quarter, 1));
    const periodIndex = period - 1;
    const liveScoreA = numberOrFallback(live.score_a, 0);
    const liveScoreB = numberOrFallback(live.score_b, 0);
    const baseTimeLeft = numberOrFallback(live.time_left, settings.quickDurationSeconds);
    const liveClockAnchor = live.started_at || live.updated_at;
    const elapsedSinceWrite = live.status === 'running'
      ? Math.max(0, Math.floor((Date.now() - parseLiveTimestampMs(liveClockAnchor)) / 1000))
      : 0;
    const restoredTimeLeft = Math.max(0, baseTimeLeft - elapsedSinceWrite);
    const matchDuration = numberOrFallback(
      currentMatchRef.current?.durations?.[periodIndex],
      numberOrFallback(currentDurationSeconds, Math.max(restoredTimeLeft, settings.quickDurationSeconds))
    );
    const durationForPeriod = isQuick ? settings.quickDurationSeconds : Math.max(matchDuration, restoredTimeLeft);

    setMode(liveMode);
    setQuarterIndex(periodIndex);
    const regularQuarters = Number(currentMatchRef.current?.quarters || currentMatchQuarters || 1);
    setCurrentMatchQuarters(regularQuarters);
    setOvertimeCount(isQuick ? 0 : Math.max(0, period - regularQuarters));
    const fallbackA = isQuick ? quickTeamA : (currentMatchRef.current?.team_a_name || currentMatchRef.current?.teamA || teamAName || 'TIME 1');
    const fallbackB = isQuick ? quickTeamB : (currentMatchRef.current?.team_b_name || currentMatchRef.current?.teamB || teamBName || 'TIME 2');
    // In quick mode, names are fixed and must never fallback to TIME 1/TIME 2.
    setTeamAName(isQuick ? (live.team_a || quickTeamA) : (live.team_a || fallbackA));
    setTeamBName(isQuick ? (live.team_b || quickTeamB) : (live.team_b || fallbackB));
    setScoreA(liveScoreA);
    setScoreB(liveScoreB);
    scoreARef.current = liveScoreA;
    scoreBRef.current = liveScoreB;
    setTotalSeconds(restoredTimeLeft);
    setCurrentDurationSeconds(durationForPeriod);
    setMatchId(live.match_id || null);
    matchIdRef.current = live.match_id || null;
    if (live.business_date) setDateISO(live.business_date);
    if (live.match_no != null) setQuickMatchNumber(Number(live.match_no));
    setAjusteFinalAtivo(false);
    setRunning(live.status === 'running');
    setTimeout(() => {
      liveRestoreRef.current = false;
    }, 1500);
  }

  const value = useMemo(() => ({
    settings,
    settingsReady,
    setSettings,
    dateISO,
    setDateISO,
    mode,
    matchId,
    quarterIndex,
    currentMatchQuarters,
    overtimeCount,
    currentTournamentId,
    tournamentSummaryTarget,
    totalSeconds,
    running,
    ajusteFinalAtivo,
    teamAName,
    teamBName,
    scoreA,
    scoreB,
    basketsA,
    basketsB,
    quickMatchNumber,
    formatTime,
    startQuick,
    startTournamentMatch,
    play,
    pause,
    resetTimer,
    finishQuick,
    finishTournamentMatch,
    advanceQuarterOrFinish,
    endLiveGame,
    clearGameState,
    applyRemoteReset,
    applyLiveSnapshot,
    acceptLiveMutation,
    saveCurrentIfNeeded,
    confirmState,
    askConfirm,
    resolveConfirm,
    overtimeState,
    resolveOvertime,
    alertState,
    showAlert,
    closeAlert,
    setTournamentSummaryTarget,
    lastError,
    debugTrail,
    logDebug,
    clearDebugTrail
  }), [
    settings,
    settingsReady,
    dateISO,
    mode,
    matchId,
    quarterIndex,
    totalSeconds,
    running,
    ajusteFinalAtivo,
    teamAName,
    teamBName,
    scoreA,
    scoreB,
    basketsA,
    basketsB,
    quickMatchNumber,
    currentMatchQuarters,
    overtimeCount,
    currentTournamentId,
    tournamentSummaryTarget,
    currentDurationSeconds,
    confirmState,
    alertState,
    overtimeState,
    lastError,
    debugTrail,
    applyRemoteReset,
    applyLiveSnapshot
  ]);

  return <GameContext.Provider value={value}>{children}</GameContext.Provider>;
}

export function useGame() {
  return useContext(GameContext);
}

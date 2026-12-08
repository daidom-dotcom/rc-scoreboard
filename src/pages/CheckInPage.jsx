import { useEffect, useMemo, useRef, useState } from 'react';
import { useGame } from '../contexts/GameContext';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';
import { formatDateBR, todayISOInSaoPaulo } from '../utils/time';

const IMAGE_WIDTH = 1080;
const IMAGE_HEIGHT = 1920;
const LIME = '#c8ff19';
const MONTHS = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
const EMPTY_STATS = Object.freeze({ games: 0, minutes: 0, baskets: 0, points: 0, one: 0, two: 0, three: 0 });

function normalizeName(value) {
  return String(value || '').trim().toLocaleLowerCase('pt-BR');
}

function monthFromDate(dateISO) {
  return Number(String(dateISO || '').slice(5, 7)) - 1;
}

function matchDurationMinutes(match) {
  const seconds = Array.isArray(match?.durations)
    ? match.durations.reduce((sum, duration) => sum + Number(duration || 0), 0)
    : 0;
  return Math.round(seconds / 60);
}

function loadCanvasImage(src) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = reject;
    image.src = src;
  });
}

function drawRoundedCard(ctx, x, y, width, height, radius, fillStyle, strokeStyle = null) {
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + width - radius, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + radius);
  ctx.lineTo(x + width, y + height - radius);
  ctx.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
  ctx.lineTo(x + radius, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
  ctx.fillStyle = fillStyle;
  ctx.fill();
  if (strokeStyle) {
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = 3;
    ctx.stroke();
  }
}

function fitCanvasText(ctx, text, maxWidth, initialSize, minSize = 30) {
  let size = initialSize;
  while (size > minSize) {
    ctx.font = `900 ${size}px Arial, sans-serif`;
    if (ctx.measureText(text).width <= maxWidth) break;
    size -= 2;
  }
  return size;
}

function blankStats() {
  return { ...EMPTY_STATS };
}

function addBasket(stats, points) {
  const value = Number(points || 0);
  if (![1, 2, 3].includes(value)) return;
  stats.baskets += 1;
  stats.points += value;
  if (value === 1) stats.one += 1;
  if (value === 2) stats.two += 1;
  if (value === 3) stats.three += 1;
}

function trendFor(current, previous) {
  if (current > previous) return { symbol: '▲', label: 'aumentou', className: 'up' };
  if (current < previous) return { symbol: '▼', label: 'diminuiu', className: 'down' };
  return { symbol: '–', label: 'sem mudança', className: 'same' };
}

function resultForMatch(match, side) {
  const result = Array.isArray(match?.match_results) ? match.match_results[0] : match?.match_results;
  if (!result) return { label: 'Sem resultado', className: 'pending', scoreA: '-', scoreB: '-' };
  const scoreA = Number(result.score_a || 0);
  const scoreB = Number(result.score_b || 0);
  if (scoreA === scoreB) return { label: 'Empate', className: 'draw', scoreA, scoreB };
  const winner = scoreA > scoreB ? 'A' : 'B';
  return {
    label: winner === side ? 'Vitória' : 'Derrota',
    className: winner === side ? 'win' : 'loss',
    scoreA,
    scoreB
  };
}

function matchLabel(match) {
  const number = match?.match_no || '-';
  return match?.mode === 'tournament' ? `Jogo ${number}` : `Partida ${number}`;
}

export default function CheckInPage() {
  const { showAlert } = useGame();
  const { user, profile } = useAuth();
  const currentYear = Number(todayISOInSaoPaulo().slice(0, 4));
  const [selectedYear, setSelectedYear] = useState(currentYear);
  const [selectedMonth, setSelectedMonth] = useState(null);
  const [entries, setEntries] = useState([]);
  const [basketEvents, setBasketEvents] = useState([]);
  const [allMatchBaskets, setAllMatchBaskets] = useState([]);
  const [resolvedPlayerName, setResolvedPlayerName] = useState('');
  const [loading, setLoading] = useState(false);
  const [imageSrc, setImageSrc] = useState('');
  const [imageOpen, setImageOpen] = useState(false);
  const [generatingImage, setGeneratingImage] = useState(false);
  const canvasRef = useRef(null);

  const playerName = useMemo(() => {
    if (resolvedPlayerName) return resolvedPlayerName;
    const nickname = String(profile?.nickname || '').trim();
    if (nickname) return nickname;
    return String(profile?.full_name || '').trim().split(/\s+/)[0] || 'Jogador';
  }, [resolvedPlayerName, profile?.nickname, profile?.full_name]);

  useEffect(() => {
    let active = true;
    async function loadPlayerName() {
      if (!user?.id) return;
      const { data, error } = await supabase
        .from('profiles')
        .select('nickname,full_name')
        .eq('id', user.id)
        .maybeSingle();
      if (!active || error) return;
      const nickname = String(data?.nickname || '').trim();
      const firstName = String(data?.full_name || '').trim().split(/\s+/)[0] || '';
      setResolvedPlayerName(nickname || firstName || 'Jogador');
    }
    loadPlayerName();
    return () => {
      active = false;
    };
  }, [user?.id]);

  useEffect(() => {
    setSelectedMonth(null);
    if (user?.id) loadYear();
  }, [selectedYear, user?.id, profile?.nickname, profile?.full_name, profile?.email]);

  async function loadYear() {
    const dateFrom = `${selectedYear}-01-01`;
    const dateTo = `${selectedYear}-12-31`;
    setLoading(true);
    try {
      const { data: entryRows, error: entryError } = await supabase
        .from('player_entries')
        .select('id,user_id,player_name,team_side,match_id,date_iso,matches(*,match_results(*))')
        .eq('user_id', user.id)
        .gte('date_iso', dateFrom)
        .lte('date_iso', dateTo)
        .order('date_iso', { ascending: false });
      if (entryError) throw entryError;

      const dedupedEntries = Array.from(new Map((entryRows || [])
        .filter((entry) => entry.match_id && entry.matches)
        .map((entry) => [entry.match_id, entry])).values());
      const matchIds = dedupedEntries.map((entry) => entry.match_id);
      if (!matchIds.length) {
        setEntries([]);
        setBasketEvents([]);
        setAllMatchBaskets([]);
        return;
      }

      const { data: allBaskets, error: basketError } = await supabase
        .from('basket_events')
        .select('id,match_id,date_iso,points,player_name,player_user_id,created_at')
        .in('match_id', matchIds);
      if (basketError) throw basketError;

      const aliases = new Set();
      const addAlias = (value) => {
        const normalized = normalizeName(value);
        if (!normalized) return;
        aliases.add(normalized);
        aliases.add(normalized.split(/\s+/)[0]);
      };
      addAlias(profile?.nickname);
      addAlias(profile?.full_name);
      addAlias(profile?.email);
      addAlias(user.email);
      dedupedEntries.forEach((entry) => addAlias(entry.player_name));
      const ownBaskets = (allBaskets || []).filter((basket) => (
        basket.player_user_id === user.id
        || (!basket.player_user_id && aliases.has(normalizeName(basket.player_name)))
      ));

      setEntries(dedupedEntries);
      setBasketEvents(ownBaskets);
      setAllMatchBaskets(allBaskets || []);
    } catch (err) {
      setEntries([]);
      setBasketEvents([]);
      setAllMatchBaskets([]);
      showAlert(err.message || 'Erro ao carregar suas partidas.');
    } finally {
      setLoading(false);
    }
  }

  const basketsByMatch = useMemo(() => {
    const map = new Map();
    basketEvents.forEach((basket) => {
      const stats = map.get(basket.match_id) || blankStats();
      addBasket(stats, basket.points);
      map.set(basket.match_id, stats);
    });
    return map;
  }, [basketEvents]);

  const monthStats = useMemo(() => {
    const months = Array.from({ length: 12 }, blankStats);
    entries.forEach((entry) => {
      const match = entry.matches;
      const monthIndex = monthFromDate(entry.date_iso || match?.date_iso);
      if (monthIndex < 0 || monthIndex > 11) return;
      months[monthIndex].games += 1;
      months[monthIndex].minutes += matchDurationMinutes(match);
      const baskets = basketsByMatch.get(entry.match_id) || EMPTY_STATS;
      months[monthIndex].baskets += baskets.baskets;
      months[monthIndex].points += baskets.points;
      months[monthIndex].one += baskets.one;
      months[monthIndex].two += baskets.two;
      months[monthIndex].three += baskets.three;
    });
    return months;
  }, [entries, basketsByMatch]);

  const yearStats = useMemo(() => monthStats.reduce((total, month) => ({
    games: total.games + month.games,
    minutes: total.minutes + month.minutes,
    baskets: total.baskets + month.baskets,
    points: total.points + month.points,
    one: total.one + month.one,
    two: total.two + month.two,
    three: total.three + month.three
  }), blankStats()), [monthStats]);

  const selectedDates = useMemo(() => {
    if (selectedMonth === null) return [];
    const byDate = new Map();
    entries.forEach((entry) => {
      const dateISO = entry.date_iso || entry.matches?.date_iso;
      if (monthFromDate(dateISO) !== selectedMonth) return;
      if (!byDate.has(dateISO)) byDate.set(dateISO, []);
      byDate.get(dateISO).push(entry);
    });
    return Array.from(byDate.entries())
      .sort(([dateA], [dateB]) => dateB.localeCompare(dateA))
      .map(([dateISO, dateEntries]) => ({
        dateISO,
        entries: dateEntries.sort((a, b) => Number(a.matches?.match_no || 0) - Number(b.matches?.match_no || 0))
      }));
  }, [entries, selectedMonth]);

  function statsForEntries(dateEntries) {
    return dateEntries.reduce((stats, entry) => {
      stats.games += 1;
      stats.minutes += matchDurationMinutes(entry.matches);
      const baskets = basketsByMatch.get(entry.match_id) || EMPTY_STATS;
      stats.baskets += baskets.baskets;
      stats.points += baskets.points;
      stats.one += baskets.one;
      stats.two += baskets.two;
      stats.three += baskets.three;
      return stats;
    }, blankStats());
  }

  const bestDay = useMemo(() => {
    const byDate = new Map();
    entries.forEach((entry) => {
      const dateISO = entry.date_iso || entry.matches?.date_iso;
      if (!byDate.has(dateISO)) byDate.set(dateISO, []);
      byDate.get(dateISO).push(entry);
    });
    return Array.from(byDate.entries())
      .map(([dateISO, dateEntries]) => ({ dateISO, ...statsForEntries(dateEntries) }))
      .sort((a, b) => b.points - a.points || b.baskets - a.baskets)[0] || null;
  }, [entries, basketsByMatch]);

  const topScorerGames = useMemo(() => {
    const totalsByMatch = new Map();
    allMatchBaskets.forEach((basket) => {
      const key = basket.player_user_id || normalizeName(basket.player_name) || 'outros';
      if (!totalsByMatch.has(basket.match_id)) totalsByMatch.set(basket.match_id, new Map());
      const matchTotals = totalsByMatch.get(basket.match_id);
      matchTotals.set(key, (matchTotals.get(key) || 0) + Number(basket.points || 0));
    });
    return entries.reduce((count, entry) => {
      const matchTotals = totalsByMatch.get(entry.match_id);
      if (!matchTotals?.size) return count;
      const ownPoints = (basketsByMatch.get(entry.match_id) || EMPTY_STATS).points;
      const highest = Math.max(...matchTotals.values());
      return count + (ownPoints > 0 && ownPoints === highest ? 1 : 0);
    }, 0);
  }, [allMatchBaskets, basketsByMatch, entries]);

  async function prepareCanvas(title, subtitle, options = {}) {
    const {
      logoSize = 720,
      logoY = -20,
      titleY = 720,
      playerY = 810,
      subtitleY = 865
    } = options;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    canvas.width = IMAGE_WIDTH;
    canvas.height = IMAGE_HEIGHT;
    const background = ctx.createLinearGradient(0, 0, IMAGE_WIDTH, IMAGE_HEIGHT);
    background.addColorStop(0, '#020402');
    background.addColorStop(0.55, '#10170c');
    background.addColorStop(1, '#000000');
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, IMAGE_WIDTH, IMAGE_HEIGHT);
    ctx.save();
    ctx.globalAlpha = 0.1;
    ctx.strokeStyle = LIME;
    ctx.lineWidth = 2;
    for (let offset = -IMAGE_HEIGHT; offset < IMAGE_WIDTH; offset += 72) {
      ctx.beginPath();
      ctx.moveTo(offset, 0);
      ctx.lineTo(offset + IMAGE_HEIGHT, IMAGE_HEIGHT);
      ctx.stroke();
    }
    ctx.restore();
    try {
      const logo = await loadCanvasImage('/logo.png');
      ctx.drawImage(logo, (IMAGE_WIDTH - logoSize) / 2, logoY, logoSize, logoSize);
    } catch {
      // The image remains usable if the logo is unavailable.
    }
    ctx.textAlign = 'center';
    ctx.fillStyle = LIME;
    ctx.font = '900 40px Arial, sans-serif';
    ctx.fillText(title, IMAGE_WIDTH / 2, titleY);
    fitCanvasText(ctx, playerName, 900, 72);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(playerName, IMAGE_WIDTH / 2, playerY);
    ctx.fillStyle = '#aeb6a8';
    ctx.font = '700 30px Arial, sans-serif';
    ctx.fillText(subtitle, IMAGE_WIDTH / 2, subtitleY);
    return { canvas, ctx };
  }

  function drawStats(ctx, stats, topY = 920) {
    drawRoundedCard(ctx, 80, topY, 920, 260, 38, 'rgba(0,0,0,.72)', 'rgba(200,255,25,.55)');
    ctx.fillStyle = LIME;
    ctx.font = '1000 136px Arial, sans-serif';
    ctx.fillText(String(stats.points), IMAGE_WIDTH / 2, topY + 150);
    ctx.fillStyle = '#ffffff';
    ctx.font = '900 34px Arial, sans-serif';
    ctx.fillText(`PONTOS EM ${stats.baskets} CESTA${stats.baskets === 1 ? '' : 'S'}`, IMAGE_WIDTH / 2, topY + 210);
    [
      { value: stats.one, label: 'DE 1 PONTO' },
      { value: stats.two, label: 'DE 2 PONTOS' },
      { value: stats.three, label: 'DE 3 PONTOS' }
    ].forEach((card, index) => {
      const x = 80 + index * 310;
      drawRoundedCard(ctx, x, topY + 310, 300, 205, 28, 'rgba(200,255,25,.09)', 'rgba(200,255,25,.28)');
      ctx.fillStyle = '#ffffff';
      ctx.font = '1000 76px Arial, sans-serif';
      ctx.fillText(String(card.value), x + 150, topY + 410);
      ctx.fillStyle = LIME;
      ctx.font = '900 23px Arial, sans-serif';
      ctx.fillText(card.label, x + 150, topY + 460);
    });
  }

  function drawCenteredSegments(ctx, segments, centerX, y, initialFontSize, maxWidth = 470) {
    let fontSize = initialFontSize;
    let measured = [];
    do {
      measured = segments.map((segment) => {
        ctx.font = `${segment.bold ? '900' : '700'} ${fontSize}px Arial, sans-serif`;
        return { ...segment, width: ctx.measureText(segment.text).width };
      });
      if (measured.reduce((sum, segment) => sum + segment.width, 0) <= maxWidth) break;
      fontSize -= 1;
    } while (fontSize > 9);
    let x = centerX - measured.reduce((sum, segment) => sum + segment.width, 0) / 2;
    measured.forEach((segment) => {
      ctx.font = `${segment.bold ? '900' : '700'} ${fontSize}px Arial, sans-serif`;
      ctx.fillStyle = segment.bold ? LIME : '#ffffff';
      ctx.textAlign = 'left';
      ctx.fillText(segment.text, x, y);
      x += segment.width;
    });
    ctx.textAlign = 'center';
  }

  function drawDayMatches(ctx, dateEntries, topY = 1490) {
    const totals = statsForEntries(dateEntries);
    const availableHeight = 620;
    const headerHeight = 34;
    const rowHeight = Math.max(12, Math.min(40, Math.floor((availableHeight - headerHeight) / Math.max(1, dateEntries.length))));
    const fontSize = Math.max(9, Math.min(21, rowHeight - 7));
    const columns = { match: 105, score: 385, points: 680, baskets: 825, minutes: 965 };

    ctx.fillStyle = 'rgba(200,255,25,.12)';
    ctx.fillRect(65, topY - 25, 950, headerHeight);
    ctx.fillStyle = LIME;
    ctx.font = '900 16px Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('PARTIDA', columns.match, topY - 3);
    ctx.fillText('PLACAR', columns.score, topY - 3);
    ctx.fillText(`PONTOS (${totals.points})`, columns.points, topY - 3);
    ctx.fillText('1 / 2 / 3', columns.baskets, topY - 3);
    ctx.fillText(`MINUTOS (${totals.minutes})`, columns.minutes, topY - 3);

    dateEntries.forEach((entry, index) => {
      const match = entry.matches;
      const result = resultForMatch(match, entry.team_side);
      const stats = basketsByMatch.get(entry.match_id) || EMPTY_STATS;
      const y = topY + headerHeight + index * rowHeight;
      ctx.strokeStyle = 'rgba(200,255,25,.15)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(65, y - rowHeight + 8);
      ctx.lineTo(1015, y - rowHeight + 8);
      ctx.stroke();

      ctx.fillStyle = '#ffffff';
      ctx.font = `900 ${fontSize}px Arial, sans-serif`;
      ctx.fillText(match?.mode === 'tournament' ? `J${match?.match_no || '-'}` : `P${match?.match_no || '-'}`, columns.match, y);
      drawCenteredSegments(ctx, [
        { text: `${match?.team_a_name || 'Time A'} `, bold: entry.team_side === 'A' },
        { text: `${result.scoreA} × ${result.scoreB} `, bold: false },
        { text: match?.team_b_name || 'Time B', bold: entry.team_side === 'B' }
      ], columns.score, y, fontSize);
      ctx.fillStyle = '#ffffff';
      ctx.font = `900 ${fontSize}px Arial, sans-serif`;
      ctx.fillText(String(stats.points), columns.points, y);
      ctx.font = `700 ${fontSize}px Arial, sans-serif`;
      ctx.fillText(`${stats.one} / ${stats.two} / ${stats.three}`, columns.baskets, y);
      ctx.fillText(String(matchDurationMinutes(match)), columns.minutes, y);
    });
  }

  async function generateDayImage(dateISO, dateEntries) {
    setGeneratingImage(true);
    try {
      const stats = statsForEntries(dateEntries);
      const { canvas, ctx } = await prepareCanvas('MEU RACHÃO', formatDateBR(dateISO), {
        logoSize: 360,
        logoY: -10,
        titleY: 370,
        playerY: 455,
        subtitleY: 510
      });
      drawStats(ctx, stats, 560);
      drawDayMatches(ctx, dateEntries, 1130);
      setImageSrc(canvas.toDataURL('image/png'));
      setImageOpen(true);
    } catch (err) {
      showAlert(err.message || 'Não foi possível gerar a imagem.');
    } finally {
      setGeneratingImage(false);
    }
  }

  async function generateYearImage() {
    setGeneratingImage(true);
    try {
      const { canvas, ctx } = await prepareCanvas(`RETROSPECTIVA ${selectedYear}`, 'Minha temporada');
      drawStats(ctx, yearStats, 920);
      ctx.textAlign = 'left';
      ctx.fillStyle = '#ffffff';
      ctx.font = '800 29px Arial, sans-serif';
      ctx.fillText(`${yearStats.games} jogos · aproximadamente ${yearStats.minutes} minutos`, 115, 1515);
      ctx.fillText(`Cestinha em ${topScorerGames} jogo${topScorerGames === 1 ? '' : 's'}`, 115, 1575);
      ctx.fillStyle = LIME;
      const bestText = bestDay
        ? `Melhor pontuação: ${formatDateBR(bestDay.dateISO)} · ${bestDay.points} pontos`
        : 'Melhor pontuação: —';
      ctx.fillText(bestText, 115, 1635);
      ctx.textAlign = 'center';
      ctx.font = '900 28px Arial, sans-serif';
      ctx.fillText('RACHÃO DOS CRIAS', IMAGE_WIDTH / 2, 1840);
      setImageSrc(canvas.toDataURL('image/png'));
      setImageOpen(true);
    } catch (err) {
      showAlert(err.message || 'Não foi possível gerar a retrospectiva.');
    } finally {
      setGeneratingImage(false);
    }
  }

  async function shareImage() {
    if (!imageSrc) return;
    try {
      const response = await fetch(imageSrc);
      const blob = await response.blob();
      const file = new File([blob], `meu-rachao-${selectedYear}.png`, { type: 'image/png' });
      if (navigator.share && (!navigator.canShare || navigator.canShare({ files: [file] }))) {
        await navigator.share({ title: 'Meu Rachão', files: [file] });
        return;
      }
      const link = document.createElement('a');
      link.href = imageSrc;
      link.download = file.name;
      link.click();
    } catch (err) {
      if (err?.name !== 'AbortError') showAlert(err.message || 'Não foi possível compartilhar a imagem.');
    }
  }

  const metricRows = [
    { key: 'baskets', label: 'Cestas' },
    { key: 'points', label: 'Pontos' },
    { key: 'one', label: '1 pt' },
    { key: 'two', label: '2 pts' },
    { key: 'three', label: '3 pts' },
    { key: 'games', label: 'Jogos' },
    { key: 'minutes', label: 'Min.' }
  ];

  return (
    <div className="container my-games-page">
      <div className="my-games-title-row">
        <div>
          <h1 className="hTitle">Minhas Partidas</h1>
          <div className="muted">Progresso de {playerName}</div>
        </div>
        <button className="btn-outline my-year-art" onClick={generateYearImage} disabled={loading || generatingImage || !yearStats.games}>
          Retrospectiva {selectedYear}
        </button>
      </div>

      <div className="panel my-progress-panel">
        <div className="my-year-selector" aria-label="Selecionar ano">
          <button type="button" onClick={() => setSelectedYear((year) => year - 1)} aria-label="Ano anterior">‹</button>
          <strong>{selectedYear}</strong>
          <button type="button" onClick={() => setSelectedYear((year) => year + 1)} disabled={selectedYear >= currentYear} aria-label="Próximo ano">›</button>
        </div>

        {loading ? <div className="my-games-loading">Carregando seu progresso...</div> : (
          <div className="monthly-progress-wrap">
            <table className="monthly-progress-table">
              <thead>
                <tr>
                  <th aria-label="Métrica" />
                  {MONTHS.map((month, index) => (
                    <th key={month} className={selectedMonth === index ? 'selected' : ''}>
                      <button type="button" onClick={() => setSelectedMonth((current) => current === index ? null : index)}>{month}</button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {metricRows.map((metric) => (
                  <tr key={metric.key}>
                    <th>{metric.label}</th>
                    {monthStats.map((stats, index) => {
                      const current = stats[metric.key];
                      const previous = index === 0 ? 0 : monthStats[index - 1][metric.key];
                      const trend = trendFor(current, previous);
                      return (
                        <td key={`${metric.key}-${index}`} className={selectedMonth === index ? 'selected' : ''}>
                          <button
                            type="button"
                            onClick={() => setSelectedMonth((active) => active === index ? null : index)}
                            aria-label={`${MONTHS[index]}, ${metric.label}: ${current}, ${trend.label} em relação ao mês anterior`}
                          >
                            <span>{current || '–'}</span>
                            <small className={trend.className}>{current || previous ? trend.symbol : '–'}</small>
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="my-progress-hint">Toque em um mês para ver suas partidas.</div>
      </div>

      {selectedMonth !== null ? (
        <section className="my-month-detail" aria-live="polite">
          <div className="my-month-detail-head">
            <div>
              <div className="label">{MONTHS[selectedMonth]} de {selectedYear}</div>
              <div className="my-month-total">
                {monthStats[selectedMonth].games} jogos · {monthStats[selectedMonth].points} pontos · {monthStats[selectedMonth].minutes} min
              </div>
            </div>
            <button type="button" className="my-month-close" onClick={() => setSelectedMonth(null)} aria-label="Fechar mês">×</button>
          </div>

          {selectedDates.length === 0 ? <div className="panel my-games-empty">Nenhuma partida neste mês.</div> : selectedDates.map(({ dateISO, entries: dateEntries }) => {
            const dayStats = statsForEntries(dateEntries);
            return (
              <details className="my-date-card" key={dateISO}>
                <summary>
                  <span>{formatDateBR(dateISO)}</span>
                  <span>{dayStats.games} jogos · {dayStats.points} pts</span>
                </summary>
                <div className="my-date-content">
                  <table className="my-day-match-table">
                    <thead>
                      <tr>
                        <th>Partida ({dayStats.games})</th>
                        <th>Placar</th>
                        <th>Pontos ({dayStats.points})</th>
                        <th>1 pt ({dayStats.one})</th>
                        <th>2 pts ({dayStats.two})</th>
                        <th>3 pts ({dayStats.three})</th>
                        <th>Min. ({dayStats.minutes})</th>
                      </tr>
                    </thead>
                    <tbody>
                      {dateEntries.map((entry) => {
                        const match = entry.matches;
                        const result = resultForMatch(match, entry.team_side);
                        const stats = basketsByMatch.get(entry.match_id) || EMPTY_STATS;
                        return (
                          <tr key={entry.id}>
                            <td>
                              <strong>{matchLabel(match)}</strong>
                              <small className={`my-table-result ${result.className}`}>{result.label}</small>
                            </td>
                            <td className="my-table-score">
                              {entry.team_side === 'A' ? <strong>{match.team_a_name}</strong> : match.team_a_name}
                              {' '}{result.scoreA} × {result.scoreB}{' '}
                              {entry.team_side === 'B' ? <strong>{match.team_b_name}</strong> : match.team_b_name}
                            </td>
                            <td><strong>{stats.points}</strong></td>
                            <td>{stats.one}</td>
                            <td>{stats.two}</td>
                            <td>{stats.three}</td>
                            <td>{matchDurationMinutes(match)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  <button className="btn-outline my-day-art" onClick={() => generateDayImage(dateISO, dateEntries)} disabled={generatingImage}>
                    Gerar imagem do dia
                  </button>
                </div>
              </details>
            );
          })}
        </section>
      ) : null}

      {imageOpen ? (
        <div className="modal-overlay" role="dialog" aria-modal="true" aria-label="Imagem do meu progresso">
          <div className="modal my-basket-image-modal">
            <img className="my-basket-image-preview" src={imageSrc} alt="Resumo compartilhável do meu progresso" />
            <div className="muted my-basket-image-help">No celular, use Compartilhar / salvar ou toque e segure a imagem.</div>
            <div className="actions">
              <button className="btn-controle" onClick={shareImage}>Compartilhar / salvar</button>
              <button className="btn-outline" onClick={() => setImageOpen(false)}>Fechar</button>
            </div>
          </div>
        </div>
      ) : null}
      <canvas ref={canvasRef} style={{ display: 'none' }} />
    </div>
  );
}

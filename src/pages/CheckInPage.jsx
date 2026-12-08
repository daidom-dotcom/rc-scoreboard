import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useGame } from '../contexts/GameContext';
import { useAuth } from '../contexts/AuthContext';
import { fetchMatchesByDate } from '../lib/api';
import { supabase } from '../lib/supabase';
import { formatDateBR, todayISOInSaoPaulo } from '../utils/time';
import { preferredDisplayName } from '../utils/names';

const SUMMARY_IMAGE_WIDTH = 1080;
const SUMMARY_IMAGE_HEIGHT = 1350;
const SUMMARY_LIME = '#c8ff19';

function normalizePlayerName(value) {
  return String(value || '').trim().toLocaleLowerCase('pt-BR');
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

function fitCanvasText(ctx, text, maxWidth, initialSize, minSize = 34) {
  let size = initialSize;
  do {
    ctx.font = `900 ${size}px Arial, sans-serif`;
    if (ctx.measureText(text).width <= maxWidth) return size;
    size -= 2;
  } while (size > minSize);
  ctx.font = `900 ${minSize}px Arial, sans-serif`;
  return minSize;
}

export default function CheckInPage() {
  const { showAlert } = useGame();
  const { user, profile } = useAuth();
  const [dateISO, setDateISO] = useState(todayISOInSaoPaulo());
  const [matches, setMatches] = useState([]);
  const [loading, setLoading] = useState(false);
  const [entries, setEntries] = useState([]);
  const [onlyToday, setOnlyToday] = useState(true);
  const [basketSummary, setBasketSummary] = useState({ one: 0, two: 0, three: 0, baskets: 0, points: 0 });
  const [summaryImageSrc, setSummaryImageSrc] = useState('');
  const [summaryImageOpen, setSummaryImageOpen] = useState(false);
  const [generatingImage, setGeneratingImage] = useState(false);
  const summaryCanvasRef = useRef(null);

  useEffect(() => {
    if (!dateISO) return;
    loadMatches();
    if (user?.id) {
      loadEntries();
      loadBasketSummary();
    }
  }, [dateISO, onlyToday, user?.id, profile?.nickname, profile?.full_name, profile?.email]);

  const orderedMatches = useMemo(() => {
    const list = [...matches];
    list.sort((a, b) => {
      if (a.match_no && b.match_no) return a.match_no - b.match_no;
      const aTime = a.match_results?.[0]?.finished_at_sp || a.match_results?.[0]?.finished_at || a.created_at;
      const bTime = b.match_results?.[0]?.finished_at_sp || b.match_results?.[0]?.finished_at || b.created_at;
      return new Date(aTime).getTime() - new Date(bTime).getTime();
    });
    return list;
  }, [matches]);

  const orderMap = useMemo(() => new Map(orderedMatches.map((m, idx) => [m.id, idx + 1])), [orderedMatches]);

  const orderedEntries = useMemo(() => {
    const list = [...entries];
    list.sort((a, b) => {
      const aOrder = orderMap.get(a.match_id) || 9999;
      const bOrder = orderMap.get(b.match_id) || 9999;
      return aOrder - bOrder;
    });
    return list;
  }, [entries, orderMap]);

  const location = useLocation();
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const qDate = params.get('date');
    if (qDate && !onlyToday) setDateISO(qDate);
  }, [location.search, onlyToday]);

  async function loadMatches() {
    setLoading(true);
    try {
      const targetDate = onlyToday ? todayISOInSaoPaulo() : dateISO;
      const data = await fetchMatchesByDate(targetDate);
      setMatches(data || []);
    } catch (err) {
      showAlert(err.message || 'Erro ao carregar partidas');
    } finally {
      setLoading(false);
    }
  }

  async function loadEntries() {
    if (!user?.id || !dateISO) return;
    const targetDate = onlyToday ? todayISOInSaoPaulo() : dateISO;
    const { data, error } = await supabase
      .from('player_entries')
      .select('id, team_side, match_id, matches(id, match_no, team_a_name, team_b_name, date_iso)')
      .eq('user_id', user.id)
      .eq('date_iso', targetDate)
      .order('created_at', { ascending: false });
    if (error) return;
    setEntries(data || []);
  }

  async function loadBasketSummary() {
    if (!user?.id || !dateISO) return;
    const targetDate = onlyToday ? todayISOInSaoPaulo() : dateISO;
    try {
      const [{ data: ownEntries, error: entriesError }, { data: baskets, error: basketsError }] = await Promise.all([
        supabase
          .from('player_entries')
          .select('player_name')
          .eq('user_id', user.id)
          .eq('date_iso', targetDate),
        supabase
          .from('basket_events')
          .select('points,player_name,player_user_id')
          .eq('date_iso', targetDate)
      ]);
      if (entriesError) throw entriesError;
      if (basketsError) throw basketsError;

      const aliases = new Set();
      const addAlias = (value) => {
        const normalized = normalizePlayerName(value);
        if (!normalized) return;
        aliases.add(normalized);
        aliases.add(normalized.split(/\s+/)[0]);
      };
      addAlias(profile?.nickname);
      addAlias(profile?.full_name);
      addAlias(profile?.email);
      addAlias(user.email);
      addAlias(preferredDisplayName({ nickname: profile?.nickname, full_name: profile?.full_name, email: user.email }));
      (ownEntries || []).forEach((entry) => addAlias(entry.player_name));

      const ownBaskets = (baskets || []).filter((basket) => (
        basket.player_user_id === user.id
        || (!basket.player_user_id && aliases.has(normalizePlayerName(basket.player_name)))
      ));
      const next = ownBaskets.reduce((summary, basket) => {
        const points = Number(basket.points || 0);
        if (points === 1) summary.one += 1;
        if (points === 2) summary.two += 1;
        if (points === 3) summary.three += 1;
        summary.baskets += 1;
        summary.points += points;
        return summary;
      }, { one: 0, two: 0, three: 0, baskets: 0, points: 0 });
      setBasketSummary(next);
    } catch (err) {
      setBasketSummary({ one: 0, two: 0, three: 0, baskets: 0, points: 0 });
      showAlert(err.message || 'Erro ao carregar suas cestas.');
    }
  }

  async function generateSummaryImage() {
    const canvas = summaryCanvasRef.current;
    if (!canvas) return;
    setGeneratingImage(true);
    try {
      const ctx = canvas.getContext('2d');
      canvas.width = SUMMARY_IMAGE_WIDTH;
      canvas.height = SUMMARY_IMAGE_HEIGHT;

      const background = ctx.createLinearGradient(0, 0, SUMMARY_IMAGE_WIDTH, SUMMARY_IMAGE_HEIGHT);
      background.addColorStop(0, '#030503');
      background.addColorStop(0.55, '#10170c');
      background.addColorStop(1, '#000000');
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, SUMMARY_IMAGE_WIDTH, SUMMARY_IMAGE_HEIGHT);

      ctx.save();
      ctx.globalAlpha = 0.12;
      ctx.strokeStyle = SUMMARY_LIME;
      ctx.lineWidth = 2;
      for (let offset = -SUMMARY_IMAGE_HEIGHT; offset < SUMMARY_IMAGE_WIDTH; offset += 70) {
        ctx.beginPath();
        ctx.moveTo(offset, 0);
        ctx.lineTo(offset + SUMMARY_IMAGE_HEIGHT, SUMMARY_IMAGE_HEIGHT);
        ctx.stroke();
      }
      ctx.restore();

      try {
        const logo = await loadCanvasImage('/logo.png');
        const logoSize = 180;
        ctx.drawImage(logo, (SUMMARY_IMAGE_WIDTH - logoSize) / 2, 70, logoSize, logoSize);
      } catch {
        // The summary remains usable even if the logo asset is unavailable.
      }

      const playerName = preferredDisplayName({ nickname: profile?.nickname, full_name: profile?.full_name, email: user?.email }) || 'Jogador';
      ctx.textAlign = 'center';
      ctx.fillStyle = SUMMARY_LIME;
      ctx.font = '900 42px Arial, sans-serif';
      ctx.fillText('MEU RACHÃO', SUMMARY_IMAGE_WIDTH / 2, 305);
      fitCanvasText(ctx, playerName, 900, 78);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(playerName, SUMMARY_IMAGE_WIDTH / 2, 395);
      ctx.fillStyle = '#aeb6a8';
      ctx.font = '700 34px Arial, sans-serif';
      ctx.fillText(formatDateBR(onlyToday ? todayISOInSaoPaulo() : dateISO), SUMMARY_IMAGE_WIDTH / 2, 450);

      drawRoundedCard(ctx, 100, 505, 880, 310, 42, 'rgba(0,0,0,0.74)', 'rgba(200,255,25,0.65)');
      ctx.fillStyle = SUMMARY_LIME;
      ctx.font = '1000 158px Arial, sans-serif';
      ctx.fillText(String(basketSummary.points), SUMMARY_IMAGE_WIDTH / 2, 680);
      ctx.fillStyle = '#ffffff';
      ctx.font = '900 36px Arial, sans-serif';
      ctx.fillText('PONTOS NO DIA', SUMMARY_IMAGE_WIDTH / 2, 740);
      ctx.fillStyle = '#b7c0b1';
      ctx.font = '700 30px Arial, sans-serif';
      ctx.fillText(`${basketSummary.baskets} cesta${basketSummary.baskets === 1 ? '' : 's'} registrada${basketSummary.baskets === 1 ? '' : 's'}`, SUMMARY_IMAGE_WIDTH / 2, 785);

      const cards = [
        { count: basketSummary.one, points: basketSummary.one, label: '1 PONTO' },
        { count: basketSummary.two, points: basketSummary.two * 2, label: '2 PONTOS' },
        { count: basketSummary.three, points: basketSummary.three * 3, label: '3 PONTOS' }
      ];
      cards.forEach((card, index) => {
        const x = 100 + index * 300;
        drawRoundedCard(ctx, x, 865, 280, 260, 32, index === 1 ? 'rgba(200,255,25,0.15)' : 'rgba(255,255,255,0.055)', 'rgba(200,255,25,0.38)');
        ctx.fillStyle = '#ffffff';
        ctx.font = '1000 86px Arial, sans-serif';
        ctx.fillText(String(card.count), x + 140, 975);
        ctx.fillStyle = SUMMARY_LIME;
        ctx.font = '900 25px Arial, sans-serif';
        ctx.fillText(card.label, x + 140, 1025);
        ctx.fillStyle = '#aeb6a8';
        ctx.font = '700 24px Arial, sans-serif';
        ctx.fillText(`${card.points} pts`, x + 140, 1070);
      });

      ctx.fillStyle = SUMMARY_LIME;
      ctx.font = '900 30px Arial, sans-serif';
      ctx.fillText('RACHÃO DOS CRIAS', SUMMARY_IMAGE_WIDTH / 2, 1245);
      ctx.fillStyle = '#7f887a';
      ctx.font = '600 22px Arial, sans-serif';
      ctx.fillText('PLACAR DO RACHÃO', SUMMARY_IMAGE_WIDTH / 2, 1285);

      setSummaryImageSrc(canvas.toDataURL('image/png'));
      setSummaryImageOpen(true);
    } catch (err) {
      showAlert(err.message || 'Não foi possível gerar a imagem.');
    } finally {
      setGeneratingImage(false);
    }
  }

  async function shareSummaryImage() {
    if (!summaryImageSrc) return;
    try {
      const response = await fetch(summaryImageSrc);
      const blob = await response.blob();
      const fileName = `meu-rachao-${onlyToday ? todayISOInSaoPaulo() : dateISO}.png`;
      const file = new File([blob], fileName, { type: 'image/png' });
      if (navigator.share && (!navigator.canShare || navigator.canShare({ files: [file] }))) {
        await navigator.share({
          title: 'Meu Rachão',
          text: `Minhas cestas em ${formatDateBR(onlyToday ? todayISOInSaoPaulo() : dateISO)}`,
          files: [file]
        });
        return;
      }
      const link = document.createElement('a');
      link.href = summaryImageSrc;
      link.download = fileName;
      link.click();
    } catch (err) {
      if (err?.name === 'AbortError') return;
      showAlert(err.message || 'Não foi possível compartilhar a imagem.');
    }
  }

  return (
    <div className="container">
      <h1 className="hTitle">Minhas Partidas</h1>
      <div className="panel">
        <div className="label">Olá, {preferredDisplayName({ nickname: profile?.nickname, full_name: profile?.full_name, email: user?.email }) || user?.email}.</div>
        <div>Aqui você acompanha em quais partidas jogou no dia {formatDateBR(dateISO)}.</div>
      </div>

      <div className="panel">
        <div className="label">Filtro</div>
        <div className="users-filters">
          <label>
            <input type="checkbox" checked={onlyToday} onChange={(e) => setOnlyToday(e.target.checked)} />
            Apenas partidas do dia atual
          </label>
        </div>
        <div>{loading ? 'Carregando...' : `${matches.length} partidas encontradas no dia.`}</div>
      </div>

      <div className="panel">
        <div className="label">Minhas partidas do dia</div>
        <div className="my-basket-summary">
          <div className="my-basket-summary-head">
            <div>
              <div className="my-basket-summary-title">Minhas cestas em {formatDateBR(onlyToday ? todayISOInSaoPaulo() : dateISO)}</div>
              <div className="my-basket-summary-total">{basketSummary.baskets} cestas · {basketSummary.points} pontos</div>
            </div>
            <button className="btn-outline my-basket-art-btn" onClick={generateSummaryImage} disabled={generatingImage}>
              {generatingImage ? 'Gerando...' : 'Gerar imagem'}
            </button>
          </div>
          <div className="my-basket-summary-types">
            <span><strong>{basketSummary.one}</strong> de 1 ponto · {basketSummary.one} pts</span>
            <span><strong>{basketSummary.two}</strong> de 2 pontos · {basketSummary.two * 2} pts</span>
            <span><strong>{basketSummary.three}</strong> de 3 pontos · {basketSummary.three * 3} pts</span>
          </div>
        </div>
        {entries.length === 0 ? (
          <div>Nenhum check-in registrado.</div>
        ) : (
          <div className="users-table checkin-table">
            <div className="users-row users-head">
              <div>Partida</div>
              <div>Time</div>
            </div>
            {orderedEntries.map((e) => {
              const number = e.matches?.match_no || orderMap.get(e.match_id) || '-';
              return (
              <div className="users-row" key={e.id}>
                <div>Partida - {number} | {e.matches?.team_a_name} vs {e.matches?.team_b_name}</div>
                <div>{e.team_side === 'A' ? e.matches?.team_a_name : e.matches?.team_b_name}</div>
              </div>
            );
          })}
          </div>
        )}
      </div>

      {summaryImageOpen ? (
        <div className="modal-overlay" role="dialog" aria-modal="true" aria-label="Imagem das minhas cestas">
          <div className="modal my-basket-image-modal">
            <div className="modal-title">Minha imagem</div>
            <img className="my-basket-image-preview" src={summaryImageSrc} alt="Resumo compartilhável das minhas cestas" />
            <div className="muted my-basket-image-help">No celular, use Compartilhar / salvar ou toque e segure a imagem.</div>
            <div className="actions">
              <button className="btn-controle" onClick={shareSummaryImage}>Compartilhar / salvar</button>
              <button className="btn-outline" onClick={() => setSummaryImageOpen(false)}>Fechar</button>
            </div>
          </div>
        </div>
      ) : null}
      <canvas ref={summaryCanvasRef} style={{ display: 'none' }} />
    </div>
  );
}

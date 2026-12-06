const CANVAS_STYLE = `
  :root { --canvas-raised: var(--bg-card); }
  main { display: grid; gap: 18px; padding: 2px 2px 14px; }
  .overview {
    position: relative; overflow: hidden;
    display: flex; justify-content: space-between; align-items: end; gap: 20px;
    padding: clamp(18px, 3.2vw, 28px);
    border: 1px solid var(--space-accent-border);
    border-radius: 16px;
    background:
      radial-gradient(460px 180px at 94% 0%, var(--space-accent-glow), transparent 72%),
      linear-gradient(135deg, var(--space-accent-soft), var(--bg-card) 66%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06);
  }
  .overview::before {
    content: ''; position: absolute; top: 0; left: 0; right: 0; height: 2px;
    background: linear-gradient(90deg, var(--space-accent), transparent 70%);
    pointer-events: none;
  }
  h1, h2, p { margin: 0; }
  h1 { font-size: clamp(21px, 3.4vw, 30px); font-weight: 720; line-height: 1.18; letter-spacing: -.035em; }
  .overview p { margin-top: 6px; color: var(--text-dim); font-size: 13px; max-width: 560px; }
  .updated {
    color: var(--text-dim); white-space: nowrap; font-size: 11.5px; font-variant-numeric: tabular-nums;
    padding: 4px 10px; border-radius: 999px; border: 1px solid var(--border); background: var(--bg-raised);
  }
  .updated:empty { display: none; }
  .filters { display: flex; flex-wrap: wrap; gap: 7px; }
  button {
    padding: 6px 13px; border: 1px solid var(--border); border-radius: 999px;
    background: var(--bg-raised); color: var(--text-dim); font: inherit; font-size: 12px; font-weight: 500;
    cursor: pointer; transition: border-color 140ms ease, background 140ms ease, color 140ms ease;
  }
  button:hover { border-color: var(--border-strong); color: var(--text); }
  button[aria-pressed="true"] {
    color: var(--text); font-weight: 650;
    background: var(--space-accent-soft); border-color: var(--space-accent-border);
  }
  button:focus-visible, a:focus-visible { outline: 2px solid var(--space-accent); outline-offset: 3px; }
  .records {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 310px), 1fr));
    gap: 14px;
    align-items: stretch;
  }
  .record {
    position: relative; min-width: 0; display: flex; flex-direction: column; gap: 12px;
    padding: 16px 18px; border: 1px solid var(--border); border-radius: 15px;
    background:
      radial-gradient(280px 110px at 0% 0%, color-mix(in srgb, var(--space-accent-soft) 50%, transparent), transparent 72%),
      var(--canvas-raised);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06), 0 2px 10px rgba(4, 6, 13, 0.16);
    overflow: hidden; overflow-wrap: anywhere;
    transition: transform 160ms cubic-bezier(0.16, 1, 0.3, 1), border-color 160ms ease, box-shadow 160ms ease;
  }
  .record:hover {
    transform: translateY(-2px);
    border-color: var(--space-accent-border);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08), 0 10px 26px rgba(4, 6, 13, 0.24);
  }
  .radar .record::before, .record.is-live::before {
    content: ''; position: absolute; top: 0; left: 0; right: 0; height: 2.5px;
    background: linear-gradient(90deg, var(--space-accent), transparent 78%);
    pointer-events: none;
  }
  .record.is-live { border-color: color-mix(in srgb, var(--amber) 40%, var(--border)); }
  .record.is-live::before { background: linear-gradient(90deg, var(--amber), transparent 85%); }
  .record-top, .title-row { display: flex; align-items: center; flex-wrap: wrap; gap: 9px; }
  .record-top { justify-content: space-between; }
  .title-row { gap: 12px; }
  .record h2 { font-size: 16.5px; font-weight: 700; letter-spacing: -.018em; line-height: 1.28; }
  .record p { color: var(--text-dim); font-size: 12.5px; line-height: 1.58; }
  .meta { color: var(--text-dim); font-size: 11.5px; font-variant-numeric: tabular-nums; }
  .eyebrow {
    font-size: 10.5px; font-weight: 650; text-transform: uppercase; letter-spacing: .06em;
    color: var(--space-accent);
  }
  .label {
    display: inline-flex; align-items: center; gap: 5px;
    padding: 2.5px 9px; border-radius: 999px;
    border: 1px solid var(--space-accent-border);
    background: var(--space-accent-soft); color: var(--space-accent);
    font-size: 11px; font-weight: 650;
  }
  .label.tone-final {
    border-color: color-mix(in srgb, var(--green) 32%, transparent);
    background: color-mix(in srgb, var(--green) 14%, transparent);
    color: var(--green);
  }
  .label.tone-live {
    border-color: color-mix(in srgb, var(--amber) 36%, transparent);
    background: color-mix(in srgb, var(--amber) 16%, transparent);
    color: var(--amber);
  }
  .label.tone-scheduled {
    border-color: var(--border-strong);
    background: var(--bg-raised);
    color: var(--text-dim);
  }
  .live-dot {
    width: 6px; height: 6px; border-radius: 50%; background: var(--amber);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--amber) 24%, transparent);
  }
  .metric {
    display: flex; align-items: baseline; justify-content: space-between; gap: 8px; flex-wrap: wrap;
    padding: 9px 12px; border-radius: 10px;
    border: 1px solid var(--space-accent-border); border-left: 3px solid var(--space-accent);
    background: var(--space-accent-soft); font-variant-numeric: tabular-nums;
  }
  .metric strong { font-size: 19px; font-weight: 740; letter-spacing: -.02em; color: var(--space-accent); }
  .record-foot {
    margin-top: auto; padding-top: 10px; border-top: 1px solid var(--border);
    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
  }
  .record-tags { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
  .tag-chip {
    font-size: 11px; padding: 2px 7px; border-radius: 6px;
    background: var(--bg-raised); border: 1px solid var(--border); color: var(--text-dim);
  }
  .source-link {
    display: inline-flex; align-items: center; gap: 4px; width: fit-content;
    padding: 3px 9px; border-radius: 999px;
    background: var(--space-accent-soft); border: 1px solid var(--space-accent-border);
    color: var(--space-accent); font-size: 11.5px; font-weight: 600; text-decoration: none;
  }
  .source-link:hover { filter: brightness(1.08); text-decoration: none; }
  .logo {
    width: 42px; height: 42px; flex: none; display: inline-grid; place-items: center;
    border: 1px solid var(--space-accent-border); background: var(--space-accent-soft); border-radius: 11px;
    color: var(--space-accent); font-size: 12.5px; font-weight: 700; overflow: hidden;
  }
  .logo.has-img {
    background: rgba(255, 255, 255, 0.95); border-color: rgba(255, 255, 255, 0.16);
    box-shadow: 0 2px 8px rgba(4, 6, 13, 0.22);
  }
  .logo img { width: 100%; height: 100%; padding: 5px; object-fit: contain; display: block; }
  .match {
    display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
    align-items: center; gap: 10px; padding: 14px 12px; border-radius: 12px;
    border: 1px solid var(--border); background: var(--bg-raised); text-align: center;
  }
  .record.is-live .match {
    border-color: color-mix(in srgb, var(--amber) 30%, var(--border));
    background:
      radial-gradient(220px 80px at 50% 0%, color-mix(in srgb, var(--amber) 12%, transparent), transparent 75%),
      var(--bg-raised);
  }
  .team { display: grid; justify-items: center; gap: 6px; min-width: 0; }
  .team.is-loser { opacity: 0.72; }
  .team strong { font-size: 13px; font-weight: 620; line-height: 1.28; }
  .team.is-winner strong { font-weight: 720; }
  .team .logo { width: 54px; height: 54px; border-radius: 14px; }
  .team .logo img { padding: 6px; }
  .score {
    display: inline-flex; align-items: baseline; justify-content: center;
    font-size: clamp(22px, 3.8vw, 30px); font-weight: 760; letter-spacing: -.04em;
    font-variant-numeric: tabular-nums; white-space: nowrap; line-height: 1;
  }
  .score .score-lose { color: var(--text-faint); font-weight: 600; }
  .score .score-sep { color: var(--text-faint); font-size: 0.76em; font-weight: 500; margin: 0 2px; }
  .score.is-vs {
    font-size: 11.5px; font-weight: 700; letter-spacing: .12em;
    padding: 6px 12px; border-radius: 999px;
    border: 1px solid var(--space-accent-border); background: var(--space-accent-soft); color: var(--space-accent);
  }
  .empty { padding: 20px; border: 1px dashed var(--border-strong); border-radius: 12px; color: var(--text-dim); grid-column: 1 / -1; text-align: center; }
  .standings { display: grid; gap: 12px; }
  .standings[hidden] { display: none; }
  .standings-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .standings h2 { font-size: 17px; font-weight: 700; letter-spacing: -.02em; }
  .standing-source { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; font-size: 12px; }
  .table-wrap {
    max-width: 100%; overflow: auto; border: 1px solid var(--border);
    border-radius: 14px; background: var(--canvas-raised);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05);
  }
  table { width: 100%; min-width: 480px; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { padding: 10px 13px; text-align: right; border-bottom: 1px solid var(--border); }
  th { color: var(--text-faint); font-size: 11px; font-weight: 650; text-transform: uppercase; letter-spacing: .04em; background: var(--bg-raised); }
  th:nth-child(2), td:nth-child(2) { text-align: left; }
  tbody tr:last-child td { border-bottom: 0; }
  tbody tr:hover { background: var(--bg-subtle); }
  .rank-pill {
    display: inline-grid; place-items: center; min-width: 24px; height: 22px; padding: 0 6px;
    border-radius: 6px; font-size: 11.5px; font-weight: 650; background: var(--bg-raised); color: var(--text-dim);
  }
  .rank-pill.rank-top { background: var(--space-accent-soft); color: var(--space-accent); border: 1px solid var(--space-accent-border); }
  .standing-team { display: flex; align-items: center; gap: 9px; }
  .standing-team .logo { width: 30px; height: 30px; border-radius: 8px; }
  .standing-team .logo img { padding: 3px; }
  @media (max-width: 620px) {
    .overview { align-items: start; flex-direction: column; gap: 10px; }
    .records { grid-template-columns: 1fr; }
  }
  @media (max-width: 360px) {
    .team .logo { width: 42px; height: 42px; }
  }
`

const CANVAS_SCRIPT = String.raw`
  const scoreboard = document.body.classList.contains('scoreboard');
  const blockId = scoreboard ? 'games' : 'competitors';
  const zh = String(window.SPACE_DATA.locale).startsWith('zh');
  const locale = zh ? 'zh-CN' : 'en';
  const labels = zh
    ? { radar: '竞品动向', radarNote: '按类别查看产品变化、关键指标和一手来源。', games: '赛程与比分', gamesNote: '按日期查看开赛时间和比赛结果。', all: '全部', today: '今天', updated: '更新于', empty: '暂无记录。添加记录后，这里会自动更新。', other: '未分类', source: '查看来源', scheduled: '待开赛', live: '进行中', final: '已结束', tainted: '来自外部来源' }
    : { radar: 'Market pulse', radarNote: 'Explore product changes, key metrics, and primary sources by category.', games: 'Schedule and scores', gamesNote: 'Browse start times and results by date.', all: 'All', today: 'Today', updated: 'Updated', empty: 'Add a record to see it here. This view updates automatically.', other: 'Uncategorized', source: 'View source', scheduled: 'Scheduled', live: 'Live', final: 'Final', tainted: 'External source' };
  const rankings = zh
    ? { title: '联盟排名', east: '东部', west: '西部', columns: ['#', '球队', '胜', '负', '胜率', '胜差', '近况'] }
    : { title: 'Standings', east: 'East', west: 'West', columns: ['#', 'Team', 'W', 'L', 'Win %', 'GB', 'Streak'] };
  const filters = document.querySelector('.filters');
  const records = document.querySelector('.records');
  let selected = '';
  let conference = '';
  const dayOptions = { year: 'numeric', month: '2-digit', day: '2-digit' };
  const timeOptions = { hour: 'numeric', minute: '2-digit' };
  const dateLabel = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', month: 'short', day: 'numeric', weekday: 'short' });
  let day;
  let timeLabel;
  const updateLabel = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  document.documentElement.lang = locale;
  document.querySelector('h1').textContent = scoreboard ? labels.games : labels.radar;
  document.querySelector('.overview p').textContent = scoreboard ? labels.gamesNote : labels.radarNote;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }
  function safeUrl(value, image) {
    if (typeof value !== 'string') return '';
    if (image && /^data:image\//i.test(value)) return value;
    try {
      const url = new URL(value);
      if (url.protocol === 'https:' || url.protocol === 'http:') return url.href;
    } catch {}
    return '';
  }
  function logo(name, value) {
    const fallback = String(name || '?').trim().slice(0, 2).toLocaleUpperCase(locale);
    const box = element('span', 'logo', fallback);
    box.setAttribute('aria-hidden', 'true');
    const src = safeUrl(value, true);
    if (src) {
      box.classList.add('has-img');
      const img = element('img');
      img.src = src;
      img.alt = '';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', () => { box.classList.remove('has-img'); box.textContent = fallback; }, { once: true });
      box.replaceChildren(img);
    }
    return box;
  }
  function startOf(item) {
    const raw = item.data.startsAt;
    if (typeof raw !== 'string' || !raw) return null;
    const date = new Date(raw);
    return Number.isFinite(date.getTime()) ? date : null;
  }
  function configureClock(items) {
    const zone = items.find(item => typeof item.data.timeZone === 'string' && item.data.timeZone)?.data.timeZone;
    if (zone) {
      try {
        day = new Intl.DateTimeFormat('en-CA', { ...dayOptions, timeZone: zone });
        timeLabel = new Intl.DateTimeFormat(locale, { ...timeOptions, timeZone: zone, timeZoneName: 'short' });
        return;
      } catch {}
    }
    day = new Intl.DateTimeFormat('en-CA', dayOptions);
    timeLabel = new Intl.DateTimeFormat(locale, timeOptions);
  }
  function groupOf(item) {
    if (!scoreboard) return String(item.data.eyebrow || labels.other);
    const started = startOf(item);
    return started ? dateKey(started) : labels.other;
  }
  function dateKey(date) {
    const parts = Object.fromEntries(day.formatToParts(date).map(({ type, value }) => [type, value]));
    return [parts.year, parts.month, parts.day].join('-');
  }
  function linkFor(item) {
    const url = safeUrl(item.data.url, false);
    if (!url) return null;
    const link = element('a', 'source-link', (item.data.urlLabel || labels.source) + ' ↗');
    link.href = url;
    return link;
  }
  function competitorCard(item) {
    const card = element('article', 'record');
    const top = element('div', 'record-top');
    top.append(element('span', 'eyebrow', groupOf(item)));
    if (item.data.badge) top.append(element('span', 'label', item.data.badge));
    const title = element('div', 'title-row');
    title.append(logo(item.title, item.data.image), element('h2', '', item.title));
    card.append(top, title);
    if (item.data.metric != null && item.data.metric !== '') {
      const metric = element('div', 'metric');
      metric.append(element('strong', '', item.data.metric));
      if (item.data.metricLabel) metric.append(element('span', 'meta', item.data.metricLabel));
      card.append(metric);
    }
    if (item.data.summary) card.append(element('p', '', item.data.summary));
    return card;
  }
  function numScore(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
      const n = Number(value);
      if (Number.isFinite(n)) return n;
    }
    return null;
  }
  function team(name, image, record, outcome) {
    const side = element('div', 'team' + (outcome ? ' ' + outcome : ''));
    side.append(logo(name, image), element('strong', '', name));
    if (record) side.append(element('span', 'meta', record));
    return side;
  }
  function gameCard(item) {
    const state = item.status === 'final' || item.status === 'live' ? item.status : 'scheduled';
    const card = element('article', 'record' + (state === 'live' ? ' is-live' : ''));
    const data = item.data;
    const top = element('div', 'record-top');
    const start = startOf(item);
    const pill = element('span', 'label tone-' + state);
    if (state === 'live') pill.append(element('span', 'live-dot'));
    pill.append(element('span', '', data.badge || labels[state] || item.status || labels.scheduled));
    top.append(pill);
    if (start) {
      const time = element('time', 'meta', timeLabel.format(start));
      time.dateTime = start.toISOString();
      top.append(time);
    }
    const match = element('div', 'match');
    const away = numScore(data.awayScore);
    const home = numScore(data.homeScore);
    const hasScore = away !== null && home !== null;
    const awayWins = hasScore && away > home;
    const homeWins = hasScore && home > away;
    const scoreNode = element('strong', 'score' + (hasScore ? '' : ' is-vs'));
    if (hasScore) {
      scoreNode.append(
        element('span', awayWins ? 'score-win' : homeWins ? 'score-lose' : '', away),
        element('span', 'score-sep', ' : '),
        element('span', homeWins ? 'score-win' : awayWins ? 'score-lose' : '', home),
      );
    } else {
      scoreNode.textContent = 'VS';
    }
    match.append(
      team(data.awayTeam || item.title, data.awayLogo, data.awayRecord, awayWins ? 'is-winner' : homeWins ? 'is-loser' : ''),
      scoreNode,
      team(data.homeTeam || '—', data.homeLogo, data.homeRecord, homeWins ? 'is-winner' : awayWins ? 'is-loser' : ''),
    );
    card.append(top, match);
    if (data.summary) card.append(element('p', '', data.summary));
    return card;
  }
  function renderStandings(items) {
    const section = document.querySelector('.standings');
    const rows = items.filter(item => item.blockId === 'standings').sort((a, b) =>
      (Number(a.data.rank) || Infinity) - (Number(b.data.rank) || Infinity) || a.sortOrder - b.sortOrder,
    );
    const regions = [...new Set(rows.map(item => String(item.data.conference || labels.other)))];
    if (!regions.includes(conference)) conference = regions[0] || '';
    const selector = section.querySelector('.filters');
    selector.replaceChildren();
    for (const key of regions) {
      const lower = key.toLowerCase();
      const text = /^(east|东)/.test(lower) ? rankings.east : /^(west|西)/.test(lower) ? rankings.west : key;
      const button = element('button', '', text);
      button.type = 'button';
      button.setAttribute('aria-pressed', String(key === conference));
      button.addEventListener('click', () => {
        conference = key;
        renderStandings(items);
        selector.querySelector('[aria-pressed="true"]')?.focus();
      });
      selector.append(button);
    }
    const header = section.querySelector('thead tr');
    header.replaceChildren(...rankings.columns.map(label => {
      const cell = element('th', '', label);
      cell.scope = 'col';
      return cell;
    }));
    const body = section.querySelector('tbody');
    body.replaceChildren();
    for (const item of rows.filter(item => String(item.data.conference || labels.other) === conference)) {
      const row = element('tr');
      const title = element('div', 'standing-team');
      title.append(logo(item.title, item.data.logo), element('strong', '', item.title));
      const teamCell = element('td');
      teamCell.append(title);
      const rankVal = Number(item.data.rank);
      const rankCell = element('td');
      rankCell.append(element('span', 'rank-pill' + (rankVal > 0 && rankVal <= 3 ? ' rank-top' : ''), item.data.rank ?? '—'));
      row.append(rankCell, teamCell);
      for (const key of ['wins', 'losses', 'winPct', 'gamesBehind', 'streak']) row.append(element('td', '', item.data[key] ?? '—'));
      body.append(row);
    }
    section.querySelector('h2').textContent = rankings.title;
    const source = section.querySelector('.standing-source');
    source.replaceChildren();
    if (rows.length) {
      const link = linkFor(rows[0]);
      if (link) source.append(link);
      const asOf = new Date(rows[0].data.asOf || '');
      if (Number.isFinite(asOf.getTime())) {
        const stamp = element('time', 'meta', labels.updated + ' ' + dateKey(asOf) + ' ' + timeLabel.format(asOf));
        stamp.dateTime = asOf.toISOString();
        source.append(stamp);
      }
    }
    section.hidden = !rows.length;
  }
  function render(state) {
    const items = state.items.filter(item => item.blockId === blockId);
    if (scoreboard) configureClock(items);
    items.sort((a, b) => scoreboard
      ? (startOf(a)?.getTime() ?? Infinity) - (startOf(b)?.getTime() ?? Infinity) || a.sortOrder - b.sortOrder
      : b.updatedAt - a.updatedAt || a.sortOrder - b.sortOrder);
    const allGroups = [...new Set(items.map(groupOf))];
    if (!allGroups.includes(selected)) selected = '';
    const lastUpdate = Math.max(0, ...state.items.filter(item => scoreboard || item.blockId === blockId).map(item => item.updatedAt));
    document.querySelector('.updated').textContent = lastUpdate > 0
      ? labels.updated + ' ' + updateLabel.format(new Date(lastUpdate)) : '';
    filters.replaceChildren();
    if (allGroups.length) {
      for (const key of ['', ...allGroups]) {
        const date = new Date(key + 'T00:00:00Z');
        const label = scoreboard && Number.isFinite(date.getTime())
          ? (key === dateKey(new Date()) ? labels.today : dateLabel.format(date)) : key;
        const button = element('button', '', label || labels.all);
        button.type = 'button';
        button.setAttribute('aria-pressed', String(key === selected));
        button.addEventListener('click', () => {
          selected = key;
          render(window.SPACE_DATA);
          const active = [...filters.querySelectorAll('button')].find(control => control.getAttribute('aria-pressed') === 'true');
          active?.focus();
        });
        filters.append(button);
      }
    }
    records.replaceChildren();
    for (const item of items.filter(item => !selected || groupOf(item) === selected)) {
      const card = scoreboard ? gameCard(item) : competitorCard(item);
      const rawTags = typeof item.data.tags === 'string'
        ? item.data.tags.split(/[,，]/).map((s) => s.trim()).filter(Boolean).slice(0, 5)
        : [];
      const link = linkFor(item);
      if (rawTags.length || item.tainted || link) {
        const foot = element('div', 'record-foot');
        const tagsWrap = element('div', 'record-tags');
        for (const tag of rawTags) tagsWrap.append(element('span', 'tag-chip', tag));
        if (item.tainted) tagsWrap.append(element('span', 'meta', labels.tainted));
        foot.append(tagsWrap);
        if (link) foot.append(link);
        card.append(foot);
      }
      records.append(card);
    }
    if (!records.childElementCount) records.append(element('p', 'empty', labels.empty));
    if (scoreboard) renderStandings(state.items);
  }
  render(window.SPACE_DATA);
  window.addEventListener('space-data', (event) => render(event.detail));
`

function buildCanvas(layout: 'radar' | 'scoreboard'): string {
  return `<!doctype html>
<html lang="en" data-space-live>
<head><title>${layout === 'radar' ? 'Market pulse' : 'Schedule and scores'}</title><style>${CANVAS_STYLE}</style></head>
<body class="${layout}">
  <main>
    <header class="overview"><div><h1></h1><p></p></div><span class="updated"></span></header>
    <div class="filters"></div>
    <div class="records"></div>
    ${layout === 'scoreboard' ? '<section class="standings" hidden><h2></h2><div class="filters"></div><div class="table-wrap"><table><thead><tr></tr></thead><tbody></tbody></table></div><div class="standing-source"></div></section>' : ''}
  </main>
  <script>${CANVAS_SCRIPT}</script>
</body>
</html>`
}

export const RADAR_CANVAS = buildCanvas('radar')
export const SCOREBOARD_CANVAS = buildCanvas('scoreboard')

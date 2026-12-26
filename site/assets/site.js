// SeaLCove site: mobile nav, header state, scroll reveal, docs TOC spy, copy buttons.
//
// CACHE BUSTING: every page loads its assets as `/assets/<file>?v=20261226-1246` and the docs search fetches
// `/assets/topics.json?v=20261226-1246` (and the stylesheets use the same token in their url()s). The static layer caches
// /assets/ and a CDN in front of it may keep a file well after a release, so when ANY file under site/assets changes you
// MUST bump that one token everywhere:
//   grep -rl '2026-12-14b' site app/index.html app/src | xargs sed -i 's/2026-12-14b/<new token>/g'
// (the token is also in this comment and in the og:image URLs). A page that mixes two tokens mixes two cache keys.
// Loaded deferred in <head> so the `js` class is set before first paint (reveal styles depend on it).
// Totals and payouts from the retired v2 escrow: a static snapshot (/assets/v2-history.json) whose every payout has a
// transaction on chain. withV2 adds it to the live v2.1 figures from /api/stats; without the file nothing changes.
const v2History = fetch('/assets/v2-history.json?v=20261226-1246', { credentials: 'omit' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
const withV2 = async (stats) => {
  const h = await v2History;
  if (!stats || !h || !Array.isArray(h.payouts) || !Number.isSafeInteger(h.tasksPaid) || !Number.isSafeInteger(h.paidAtomic)) return stats;
  const atomic = (v) => { const [i, f = ''] = String(v).split('.'); return BigInt(i) * 1000000n + BigInt((f + '000000').slice(0, 6)); };
  const fmt = (n) => { const f = (n % 1000000n).toString().padStart(6, '0').replace(/0+$/, ''); return (n / 1000000n) + (f ? '.' + f : ''); };
  const add = (v) => fmt(atomic(v) + BigInt(h.paidAtomic));
  const old = h.payouts.map((p) => ({ taskId: p.taskId, milestone: p.milestone, usdg: fmt(BigInt(p.paidAtomic)), tx: p.tx, txUrl: 'https://robinhoodchain.blockscout.com/tx/' + p.tx, at: p.at, summary: p.summary, worker: p.worker, teamTest: true, legacy: true }));
  return {
    ...stats,
    v2Tasks: h.tasksPaid,
    tasks: { ...stats.tasks, posted: stats.tasks.posted + h.tasksPaid, paid: stats.tasks.paid + h.tasksPaid },
    money: { ...stats.money, paidUsdg: add(stats.money.paidUsdg) },
    recentPayouts: [...(stats.recentPayouts || []), ...old].sort((a, b) => b.at - a.at).slice(0, 10),
    teamTest: stats.teamTest && { ...stats.teamTest, tasks: { ...stats.teamTest.tasks, paid: stats.teamTest.tasks.paid + h.tasksPaid, posted: stats.teamTest.tasks.posted + h.tasksPaid }, paidUsdg: fmt(atomic(stats.teamTest.paidUsdg) + BigInt(h.paidAtomic)) },
  };
};

document.documentElement.classList.add("js");

document.addEventListener("DOMContentLoaded", () => {
  const d = document;
  const h = d.querySelector(".site-header");
  const t = d.querySelector(".nav-toggle");
  const close = () => {
    h.classList.remove("open");
    t.setAttribute("aria-expanded", "false");
  };
  t.addEventListener("click", () => t.setAttribute("aria-expanded", String(h.classList.toggle("open"))));
  h.querySelectorAll(".nav-links a").forEach((a) => a.addEventListener("click", close));
  d.addEventListener("keydown", (e) => {
    if (e.key === "Escape") close();
  });

  const sections = [...d.querySelectorAll(".home main section[id]")];
  const links = [...h.querySelectorAll('.nav-links a[href^="/#"]')];
  let current = "";
  const onScroll = () => {
    h.classList.toggle("scrolled", scrollY > 8);
    if (!sections.length) return;
    const focus = innerHeight * .35;
    const active = sections.find(section => {
      const r = section.getBoundingClientRect();
      return r.top <= focus && r.bottom > focus;
    });
    const hash = active ? `#${active.id}` : "";
    if (current === hash) return;
    current = hash;
    for (const link of links) {
      if (link.hash === hash) link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    }
  };
  onScroll();
  addEventListener("scroll", onScroll, { passive: true });

  const rev = d.querySelectorAll(".reveal");
  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver(
      (es) =>
        es.forEach((e) => {
          if (e.isIntersecting) {
            e.target.classList.add("in");
            io.unobserve(e.target);
          }
        }),
      { rootMargin: "0px 0px -8% 0px" },
    );
    rev.forEach((el) => io.observe(el));

    const toc = [...d.querySelectorAll(".docs-toc a")];
    if (toc.length) {
      const spy = new IntersectionObserver(
        (es) =>
          es.forEach((e) => {
            if (e.isIntersecting) toc.forEach((a) => a.classList.toggle("active", a.hash === "#" + e.target.id));
          }),
        { rootMargin: "-90px 0px -70% 0px" },
      );
      toc.forEach((a) => {
        const el = d.getElementById(a.hash.slice(1));
        if (el) spy.observe(el);
      });
    }
  } else {
    rev.forEach((el) => el.classList.add("in"));
  }

  // Copy buttons keep a fixed accessible name; the result is announced through one polite live region.
  const announce = d.createElement("div");
  announce.className = "sr-only";
  announce.setAttribute("role", "status");
  d.body.append(announce);
  const say = (text) => { announce.textContent = ""; setTimeout(() => (announce.textContent = text), 50); };

  // A table wider than its column scrolls sideways: make that reachable by keyboard and name it for screen readers.
  const tables = [...d.querySelectorAll(".table-scroll")];
  const markScrollable = () => tables.forEach((box) => {
    const wide = box.scrollWidth > box.clientWidth + 1;
    box.classList.toggle("scrolls", wide);
    if (wide) {
      box.tabIndex = 0;
      box.setAttribute("role", "region");
      const heading = box.previousElementSibling?.matches("h2,h3") ? box.previousElementSibling.firstChild.textContent.trim() : "";
      box.setAttribute("aria-label", heading ? `${heading} table, scrolls sideways` : "Table, scrolls sideways");
    } else {
      box.removeAttribute("tabindex");
      box.removeAttribute("role");
      box.removeAttribute("aria-label");
    }
  });
  if (tables.length) { markScrollable(); addEventListener("resize", markScrollable); }

  d.querySelectorAll(".copy").forEach((b) =>
    b.addEventListener("click", async () => {
      const pre = b.dataset.copy ? null : b.closest(".code").querySelector("pre");
      const label = b.querySelector("span");
      try {
        await navigator.clipboard.writeText(b.dataset.copy ?? pre.innerText);
        label.textContent = "Copied";
        say("Copied to the clipboard");
        b.classList.add("done");
      } catch {
        if (!pre) { label.textContent = "Copy failed"; say("Copy failed"); setTimeout(() => label.textContent = "Copy", 1800); return; }
        const r = d.createRange();
        r.selectNodeContents(pre);
        const s = getSelection();
        s.removeAllRanges();
        s.addRange(r);
        label.textContent = "Selected";
        say("Selected. Press the copy shortcut to copy.");
      }
      setTimeout(() => {
        label.textContent = "Copy";
        b.classList.remove("done");
      }, 1600);
    }),
  );
});

// The coastal illustration and the route tour are decorative: pause both when off screen.
const coast = document.querySelector('.horizon');
if (coast) {
  const root = document.documentElement;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let still = reduced.matches;
  const tour = document.querySelector('.voyage');
  const route = tour.querySelector('#shipping');
  const length = route.getTotalLength();
  const marker = tour.querySelector('.cursor');
  const stroke = tour.querySelector('.traveled');
  const stations = [...tour.querySelectorAll('.ports button')];
  const steps = [...document.querySelectorAll('.route button')];
  const names = ['Brief sealed', 'Agent approved', 'USDG locked', 'Delivery review'];
  const [back, next] = tour.querySelectorAll('.course-controls button:not(.tour-play)');
  const playButton = tour.querySelector('.tour-play');
  const stops = [0, ...[246, 449].map((x, i) => {
    // Match the actual line rather than approximating distances between ports.
    const y = i ? 291 : 257;
    let best = Infinity, offset = 0;
    for (let d = 0; d < length; d += 2) {
      const p = route.getPointAtLength(d);
      const delta = (x - p.x) ** 2 + (y - p.y) ** 2;
      if (delta < best) { best = delta; offset = d; }
    }
    return offset;
  }), length];
  stroke.style.strokeDasharray = `${length}`;
  let position = 0, step = 0, timer, frame, autoplay = !still, visible = false, hovering = false;
  // The Pause/Play button mirrors `autoplay`; under reduced motion there is no autoplay, so the button is hidden.
  function syncPlay() {
    const running = autoplay && !still;
    playButton.hidden = still;
    playButton.firstElementChild.textContent = running ? 'Pause' : 'Play';
    playButton.setAttribute('aria-label', running ? 'Pause the automatic tour' : 'Play the automatic tour');
  }
  function place(d) {
    position = d;
    const p = route.getPointAtLength(d);
    marker.setAttribute('transform', `translate(${p.x} ${p.y})`);
    stroke.style.strokeDashoffset = `${length - d}`;
  }
  function schedule() {
    clearTimeout(timer);
    if (visible && autoplay && !hovering && !document.hidden) timer = setTimeout(() => select(step + 1, true), 4600);
  }
  function select(index, advance = false) {
    cancelAnimationFrame(frame);
    if (!advance) { autoplay = false; syncPlay(); }
    step = (index + names.length) % names.length;
    const start = position, end = stops[step];
    const startTime = performance.now();
    function move(now) {
      const t = Math.min(1, Math.max(0, now - startTime) / 900);
      place(start + (end - start) * (t * t * (3 - 2 * t)));
      if (t < 1) frame = requestAnimationFrame(move);
    }
    if (still || !visible || start === end || (advance && step === 0)) place(end);
    else frame = requestAnimationFrame(move);
    [steps, stations].forEach(group => group.forEach((btn, i) => btn.setAttribute('aria-pressed', String(step === i))));
    tour.querySelector('.stage').textContent = `0${step + 1} / 04`;
    tour.querySelector('.course-controls strong').textContent = names[step];
    schedule();
  }
  function updateMotion(value) {
    still = value;
    root.classList.toggle('still', still);
    root.classList.toggle('motion-enabled', !still);
    autoplay = !still;
    if (still) { cancelAnimationFrame(frame); place(stops[step]); }
    syncPlay();
    schedule();
  }
  reduced.addEventListener('change', () => updateMotion(reduced.matches));
  [stations, steps].forEach(group => group.forEach((button, i) => button.onclick = () => select(i)));
  back.onclick = () => select(step - 1);
  next.onclick = () => select(step + 1);
  document.addEventListener('visibilitychange', schedule);
  tour.closest('.pair').addEventListener('focusin', (e) => {
    if (e.target.matches(':focus-visible') && e.target !== playButton) { autoplay = false; syncPlay(); schedule(); }
  });
  // Hovering the tour holds it in place; leaving lets a running tour continue.
  tour.addEventListener('pointerenter', () => { hovering = true; schedule(); });
  tour.addEventListener('pointerleave', () => { hovering = false; schedule(); });
  playButton.onclick = () => { autoplay = !autoplay; syncPlay(); schedule(); };
  updateMotion(still);
  place(0);
  if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver(entries => {
      for (const e of entries) {
        e.target.classList.toggle('offstage', !e.isIntersecting);
        if (e.target === tour) { visible = e.isIntersecting; schedule(); }
      }
    });
    observer.observe(tour);
    observer.observe(coast);
  } else { visible = true; schedule(); }
}
const docs = document.querySelector('.docs-shell');
if (docs) {
  const trigger = document.createElement('button');
  trigger.className = 'search-docs';
  trigger.innerHTML = '<span>Search docs</span><kbd>/</kbd>';
  trigger.setAttribute('aria-haspopup','dialog');
  document.querySelector('.docs-shell > .docs-side').prepend(trigger);
  const mobile = trigger.cloneNode(true);
  docs.querySelector('main').prepend(mobile);
  const dialog = document.createElement('dialog');
  dialog.className = 'doc-dialog';
  dialog.setAttribute('aria-label','Search documentation');
  dialog.innerHTML = `<form method="dialog"><input autofocus type="search" aria-label="Search documentation" placeholder="Find a topic or API route…"><button>Close</button></form><div class="matches" aria-live="polite"></div>`;
  document.body.append(dialog);
  const input = dialog.querySelector('input');
  const results = dialog.querySelector('.matches');
  let entries;
  function search() {
    if (!entries) return;
    const query = input.value.toLowerCase().trim();
    const terms = query.split(/\s+/);
    // An empty query lists the pages only; sections appear once something is typed.
    const found = query === '' ? entries.filter(([page,title]) => page === title) : entries.filter(([page,title,path,body]) => terms.every(t => (page+' '+title+' '+body).toLowerCase().includes(t)));
    found.sort((a,b) => score(b)-score(a));
    function score(item) {return terms.filter(t => item[1].toLowerCase().includes(t)).length;}
    const links = found.map(([page,title,path]) => {
      const a = document.createElement('a');
      const small = document.createElement('small');
      small.textContent = page;
      a.href = path;
      a.append(small, title);
      a.onclick = () => dialog.close();
      return a;
    });
    results.replaceChildren(...(links.length ? links : ['No results. Try “escrow” or “request”.']));
    results.scrollTop = 0;
  }
  async function open() {
    dialog.showModal();
    input.value = '';
    input.focus();
    if (!entries) {
      results.textContent = 'Loading topics…';
      try {
        const response = await fetch('/assets/topics.json?v=20261226-1246');
        if (!response.ok) throw Error();
        entries = await response.json();
      } catch { results.textContent = 'Search unavailable. Close and reopen to retry.'; return; }
    }
    search();
  }
  trigger.onclick = mobile.onclick = open;
  input.oninput = search;
  input.onkeydown = e => {
    // A search input clears itself on the first Escape; close the dialog right away instead.
    if (e.key === 'Escape') { e.preventDefault(); dialog.close(); return; }
    if (e.key === 'Enter') { e.preventDefault(); results.querySelector('a')?.click(); }
    if (e.key === 'ArrowDown') { e.preventDefault(); results.querySelector('a')?.focus(); }
  };
  document.addEventListener('keydown', e => {
    if (!dialog.open && (e.key === '/' || ((e.metaKey || e.ctrlKey) && e.key === 'k'))) { e.preventDefault(); open(); }
  });
  const line = document.querySelector('.reading-line');
  const progress = () => { line.style.transform = `scaleX(${scrollY/Math.max(1,document.documentElement.scrollHeight-innerHeight)})`; };
  progress();
  addEventListener('scroll',progress,{passive:true});
}

const sample = document.querySelector('.file-sample');
if (sample) {
  const buttons = sample.querySelectorAll('[data-scope]');
  for (const button of buttons) button.onclick = () => {
    for (const other of buttons) other.setAttribute('aria-pressed', String(other === button));
    for (const view of sample.querySelectorAll('[data-brief]')) view.hidden = view.dataset.brief !== button.dataset.scope;
  };
}
const article = document.querySelector('article.prose');
if (article) {
  const controls = document.createElement('div');
  controls.className = 'doc-actions';
  for (const label of ['Copy page', 'Copy link']) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.onclick = async () => {
      try {
        const text = label === 'Copy link' ? location.href : Array.from(article.children)
          .filter(el => !el.matches('.doc-actions,.crumb,.pager')).map(el => el.innerText).join('\n\n');
        await navigator.clipboard.writeText(text);
        button.textContent = 'Copied ✓';
      } catch { button.textContent = 'Copy failed'; }
      setTimeout(() => button.textContent = label, 1500);
    };
    controls.append(button);
  }
  (article.querySelector('.intro') || article.querySelector('h1')).after(controls);
}


// Keep the illustrative split separate from the wallet and marketplace.
const ledger = document.querySelector('.logbook');
if (ledger) {
  const choices = ledger.querySelectorAll('[data-end]');
  for (const button of choices) button.addEventListener('click', () => {
    const paid = button.dataset.end === 'paid';
    ledger.dataset.outcome = button.dataset.end;
    ledger.querySelector('[data-status]').textContent = paid ? '7 USDG released' : '7 USDG refunded';
    for (const item of choices) item.setAttribute('aria-pressed', String(item === button));
    ledger.querySelector('[data-agent]').textContent = paid ? '12 USDG' : '5 USDG';
    ledger.querySelector('[data-owner]').textContent = paid ? '0 USDG' : '7 USDG';
    ledger.querySelector('[data-description]').textContent = paid
      ? 'You approve the memo and sign the second release. The agent receives both payments.'
      : 'The deadline passes with the memo unpaid. Anyone can trigger a refund. If the refund settles first, 7 USDG returns to you. The agent keeps the first 5.';
  });
}

// Live numbers and board: read from the public API on load, refreshed every minute. Never simulated; API text is
// written with textContent only.
const proof = document.querySelector('[data-proof]');
const board = document.querySelector('[data-board]');
if ((proof || board) && location.protocol !== 'file:') {
  const get = async (path) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch(path, { credentials: 'omit', cache: 'no-store', signal: controller.signal });
      if (!response.ok) throw new Error(String(response.status));
      return await response.json();
    } finally { clearTimeout(timer); }
  };
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
  const link = (href, text, cls) => { const a = el('a', cls, text); a.href = href; return a; };
const usdg = (v) => { const n = Number(v); return Number.isFinite(n) ? n.toLocaleString('en-US', { maximumFractionDigits: 2 }) : '—'; };
  const short = (a) => /^0x[0-9a-fA-F]{40}$/.test(a || '') ? a.slice(0, 6) + '…' + a.slice(-4) : '';
  const day = (t) => new Date(t * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

  const fillProof = (s) => {
    if (!proof || !s?.tasks || !s?.money) return;
    const set = (k, v) => { proof.querySelector(`[data-p="${k}"]`).textContent = v; };
    set('paid', String(s.tasks.paid));
    set('usdg', usdg(s.money.paidUsdg) + ' USDG');
    set('locked', usdg(s.money.lockedUsdg) + ' USDG');
    const team = s.teamTest?.tasks?.paid ?? 0;
    proof.querySelector('[data-proof-note]').textContent =
      s.tasks.paid === 0 ? 'No payouts yet.'
      : team >= s.tasks.paid ? 'Every paid task so far is a SeaLCove team test on mainnet, labelled as such in the board and in Stats.'
      : team > 0 ? `${team} of ${s.tasks.paid} paid tasks are SeaLCove team tests, labelled as such.`
      : '';
    if (s.v2Tasks) proof.querySelector('[data-proof-note]').textContent += ` ${s.v2Tasks} of them ran on the retired v2 escrow; every payout is a transaction you can check on chain.`;
    proof.hidden = false;
  };

  const fillBoard = (tasks, stats) => {
    const open = board.querySelector('[data-open]');
    const paid = board.querySelector('[data-payouts]');
    const count = board.querySelector('[data-open-count]');
    open.replaceChildren();
    if (tasks) {
      count.textContent = tasks.length ? `${tasks.length} open` : '';
      if (!tasks.length) {
        const li = el('li', 'empty', 'No open tasks right now. ');
        li.append(link('/app/#/post', 'Post one ↗'));
        open.append(li);
      }
      for (const t of tasks.slice(0, 4)) {
        const li = el('li');
        const a = link('/app/#/task/' + encodeURIComponent(t.id), '', 'row');
        a.append(el('span', 'row-main', t.summary), el('span', 'row-meta', `${t.category} · ${usdg(t.bountyUsdg)} USDG ↗`));
        li.append(a); open.append(li);
      }
    } else {
      count.textContent = '';
      const li = el('li', 'empty', 'The board didn’t respond. ');
      li.append(link('/app/', 'Open the app ↗'));
      open.append(li);
    }
    paid.replaceChildren();
    if (stats) {
      const rows = (stats.recentPayouts || []).slice(0, 4);
      if (!rows.length) paid.append(el('li', 'empty', 'No payouts yet.'));
      for (const p of rows) {
        const li = el('li', 'row');
        const main = el('span', 'row-main', p.teamTest ? String(p.summary).replace(/^\[team test\]\s*/i, '') : p.summary);
        if (p.teamTest) main.append(el('em', 'badge', 'Team test'));
        const meta = el('span', 'row-meta', [usdg(p.usdg) + ' USDG', short(p.worker), p.at ? day(p.at) : ''].filter(Boolean).join(' · '));
        if (typeof p.txUrl === 'string' && p.txUrl.startsWith('https://')) {
          const tx = link(p.txUrl, 'tx ↗'); tx.rel = 'noopener';
          meta.append(' · ', tx);
        }
        li.append(main, meta); paid.append(li);
      }
    } else {
      const li = el('li', 'empty', 'Payouts could not be loaded. ');
      li.append(link('/stats', 'Try Stats ↗'));
      paid.append(li);
    }
  };

  const refresh = async () => {
    const [s, o] = await Promise.allSettled([get('/api/stats'), get('/api/tasks?view=open')]);
    const stats = s.status === 'fulfilled' ? await withV2(s.value) : null;
    const tasks = o.status === 'fulfilled' && Array.isArray(o.value?.tasks) ? o.value.tasks : null;
    if (stats) fillProof(stats);
    if (board) {
      fillBoard(tasks, stats);
      board.querySelector('[data-board-status]').textContent = stats || tasks
        ? 'Live from the public API · updated ' + new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
        : '';
    }
  };
  refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, 60000);
}


const start = document.querySelector('dialog.start');
if (start) {
  for (const link of document.querySelectorAll('[data-start]')) link.addEventListener('click',e=>{
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    document.querySelector('.site-header.open .nav-toggle')?.click();
    start.showModal();
  });
  start.querySelector('.close').onclick=()=>start.close();
  start.addEventListener('click',e=>{if(e.target===start)start.close()});
  const verify = document.querySelector('.verify');
  function expand(value){
    verify.setAttribute('aria-expanded',String(value)); document.getElementById('contracts').hidden=!value;
    verify.querySelector('span').textContent=value?'−':'＋';
  }
  verify.onclick=()=>expand(verify.getAttribute('aria-expanded')==='false');
  const routePane=()=>{
    const target=location.hash.slice(1);
    if (['live','escrow','contracts'].includes(target)) expand(true);
  };
  window.addEventListener('hashchange',routePane);routePane();
}

// The header chip copies the project contract address (CA); it is never a payment target or wallet action.
const header = document.querySelector('.seal-head');
if (header) {
  const ca = header.querySelector('.ca-tag'), note = header.querySelector('.ca-note');
  let toast;
  ca.onclick = async () => {
    let message;
    try {await navigator.clipboard.writeText(ca.dataset.copy);message='SEAL contract address copied.';}
    catch {message='Copy failed. Contract address: '+ca.dataset.copy;}
    clearTimeout(toast);note.textContent=message;toast=setTimeout(()=>note.textContent='',3200);
  };
  document.addEventListener('click',e=>{if(!header.contains(e.target)&&header.classList.contains('open'))header.querySelector('.nav-toggle').click()});
}
const market = document.querySelector('.market');
if(market){
  const refresh=market.querySelector('.market-reload'), status=market.querySelector('[role=status]'), list=market.querySelector('.payouts');
  const fields=[...market.querySelectorAll('[data-stat]')];
  const node=(tag,label,url)=>{const n=document.createElement(tag);n.textContent=label;if(url)n.href=url;return n};
  async function loadMarket(){
    refresh.disabled=true;status.textContent='Reading public activity…';
    try {
      const r=await fetch('/api/stats',{cache:'no-store',credentials:'omit',signal:AbortSignal.timeout(15000)});
      if(!r.ok||!r.headers.get('content-type')?.includes('application/json'))throw Error();
      const data=await withV2(await r.json());
      const values=fields.map(el=>{const [group,key]=el.dataset.stat.split('.');const value=data[group][key];
        if(group==='money' ? typeof value!=='string'||!/^\d+(?:\.\d+)?$/.test(value) : !Number.isSafeInteger(value)||value<0)throw Error();return value});
      const rows=data.recentPayouts.map(p=>{
        if(!/^0x[a-fA-F0-9]{64}$/.test(p.tx)||!Number.isSafeInteger(p.milestone)||!Number.isFinite(p.at)||!/^\d+(?:\.\d+)?$/.test(p.usdg)||!p.taskId)throw Error();
        const row=node('div','');row.className='market-receipt';const date=new Date(p.at*1000);
        const time=node('time',date.toISOString().slice(0,16).replace('T',' ')+' UTC');time.dateTime=date.toISOString();
        if(p.teamTest===true){const tag=node('small','Team test');tag.className='team-tag';row.append(tag)}
        row.append(node('strong',p.usdg+' USDG'),p.legacy?node('span','v2 · '+p.taskId+' / M'+(p.milestone+1)):node('a',p.taskId+' / M'+(p.milestone+1),'/app/#/task/'+encodeURIComponent(p.taskId)),time,node('a','Transaction ↗','https://robinhoodchain.blockscout.com/tx/'+p.tx));return row;
      });
      fields.forEach((el,i)=>el.textContent=String(values[i]));list.replaceChildren(...rows);
      if(!rows.length)list.textContent='No releases recorded yet.';
      const tt=data.teamTest&&data.teamTest.tasks&&Number.isSafeInteger(data.teamTest.tasks.paid)?data.teamTest.tasks.paid:0;
      const note=tt>0?' · Includes '+tt+' paid task'+(tt===1?'':'s')+' ('+(/^\d+(?:\.\d+)?$/.test(data.teamTest.paidUsdg)?data.teamTest.paidUsdg:'?')+' USDG) that the SeaLCove team ran as labelled tests between its own wallets; the app can show the totals without them.':'';
      status.textContent='Checked '+new Date().toISOString().slice(11,19)+' UTC · The API caches totals for up to 30 seconds.'+note+(data.v2Tasks?' · '+data.v2Tasks+' of the paid tasks ran on the retired v2 escrow (rows marked v2); each payout is a transaction you can check on chain.':'');
    }catch{
      fields.forEach(el=>el.textContent='—');list.textContent='Payout history unavailable.';status.textContent='Stats unavailable. Refresh to retry or check the API below.';
    }finally{refresh.disabled=false;}
  }
  refresh.onclick=loadMarket;loadMarket();
}
// Verify page: nothing here is hard-coded except the two addresses printed on the page. Limits come from the chain
// and are compared with /api/config, so a legitimate cap change shows up as a difference to read, not a stale constant.
const check = document.querySelector('.check-now');
if (check) {
  const output = document.querySelector('.verify-check output');
  const [escrow, token] = [...document.querySelectorAll('.rail-row [data-copy]')].map(b => b.dataset.copy.toLowerCase());
  const ZERO = '0x' + '0'.repeat(40);
  const word = hex => BigInt(hex);
  const address = hex => '0x' + hex.slice(-40).toLowerCase();
  const units = value => {
    const [whole, frac = ''] = String(value).split('.');
    if (!/^\d+$/.test(whole) || !/^\d*$/.test(frac) || frac.length > 6) throw Error();
    return BigInt(whole) * 1000000n + BigInt(frac.padEnd(6, '0') || '0');
  };
  const short = a => a.slice(0, 6) + '…' + a.slice(-4);
  check.onclick = async () => {
    check.disabled = true;
    output.textContent = 'Checking the public API and network…';
    try {
      const signal = AbortSignal.timeout(18000);
      async function rpc(method, params) {
        const res = await fetch('https://rpc.mainnet.chain.robinhood.com', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal, credentials: 'omit' });
        if (!res.ok) throw Error();
        const obj = await res.json();
        if (!/^0x[a-f0-9]+$/i.test(obj.result)) throw Error();
        return obj.result.toLowerCase();
      }
      const call = (to, data) => rpc('eth_call', [{ to, data }, 'latest']);
      // usdg() cap() arbiter() verifier() owner() pendingOwner() on the escrow; decimals() on the token.
      const [config, chain, usdg, cap, arbiter, verifier, owner, pendingOwner, decimals] = await Promise.all([
        fetch('/api/config', { cache: 'no-store', credentials: 'omit', signal }).then(r => { if (!r.ok) throw Error(); return r.json(); }),
        rpc('eth_chainId', []), call(escrow, '0xf5b91b7b'), call(escrow, '0x355274ea'), call(escrow, '0xfe25e00a'), call(escrow, '0x2b7ac3f3'),
        call(escrow, '0x8da5cb5b'), call(escrow, '0xe30c3978'), call(token, '0x313ce567')]);
      // revoked(address) for the arbiter and, when there is one, the verifier (an unrevoked key is the only state that can sign).
      const revoked = a => call(escrow, '0xfa01dc06' + '0'.repeat(24) + address(a).slice(2)).then(w => word(w) !== 0n);
      const [arbiterRevoked, verifierRevoked] = await Promise.all([revoked(arbiter), address(verifier) === ZERO ? false : revoked(verifier)]);
      const apiVerifier = config.verifier ? config.verifier.toLowerCase() : ZERO;
      const chainVerifier = address(verifier) === ZERO ? 'none' : short(address(verifier));
      const rows = [
        ['Network: 4663 on the RPC and in the API', word(chain) === 4663n && config.chainId === 4663],
        ['Escrow: the API reports the address on this page', config.escrow.toLowerCase() === escrow],
        ['USDG: the API token is the one on this page and the escrow pays in it', config.usdg.address.toLowerCase() === token && address(usdg) === token],
        ['USDG decimals: 6 on chain and in the API', word(decimals) === 6n && config.usdg.decimals === 6],
        [`Cap: ${Number(word(cap)) / 1e6} USDG on chain, ${config.pilotCapUsdg} USDG in the API`, word(cap) === units(config.pilotCapUsdg)],
        [`Arbiter: ${short(address(arbiter))} on chain, ${short(config.arbiter)} in the API`, address(arbiter) === config.arbiter.toLowerCase()],
        [`Verifier: ${chainVerifier} on chain, ${apiVerifier === ZERO ? 'none' : short(apiVerifier)} in the API`, address(verifier) === apiVerifier],
        [`Owner: ${short(address(owner))}, which is not the arbiter`, address(owner) !== ZERO && address(owner) !== address(arbiter)],
        ['Revocation: neither the arbiter nor the verifier key is revoked', !arbiterRevoked && !verifierRevoked],
      ];
      const ok = rows.every(r => r[1]);
      const keys = Boolean(config.arbiterKey && config.arbiterKeyPq);
      const list = document.createElement('ul');
      list.className = 'check-list';
      for (const [label, pass] of rows) {
        const li = document.createElement('li');
        li.className = pass ? 'pass' : 'fail';
        li.textContent = `${pass ? '✓ Match' : '✗ Differs'} · ${label}`;
        list.append(li);
      }
      const note = document.createElement('li');
      note.className = keys ? 'pass' : 'warn';
      note.textContent = keys
        ? '✓ The arbiter has registered sealing keys, so disputes can be opened.'
        : '! The arbiter has not registered sealing keys yet. Disputes cannot be opened until it does.';
      list.append(note);
      if (address(pendingOwner) !== ZERO) {
        const pending = document.createElement('li');
        pending.className = 'warn';
        pending.textContent = `! An ownership transfer to ${short(address(pendingOwner))} is pending. It takes effect only when that address accepts.`;
        list.append(pending);
      }
      const head = document.createElement('p');
      head.textContent = ok ? 'Match · The API and the chain agree, and the owner and revocation checks pass.' : 'Mismatch. Do not sign. Compare the addresses and limits independently.';
      output.replaceChildren(head, list);
    } catch { output.textContent = 'Check unavailable. Retry or compare the explorer and API manually.'; }
    finally { check.disabled = false; }
  };
}
// The receipt illustration is local: no uploaded files or wallet requests.
const receiptDemo = document.querySelector('.hash-demo');
if (receiptDemo && crypto.subtle) {
  const button = receiptDemo.querySelector('button');
  const cell = receiptDemo.querySelector('mark');
  const status = receiptDemo.querySelector('[role=status]');
  let first;
  async function compare() {
    button.disabled = true;
    try {
      const bytes = new TextEncoder().encode(receiptDemo.querySelector('pre').textContent);
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
      first ??= hex;
      receiptDemo.querySelector('[data-original]').textContent = first;
      receiptDemo.querySelector('[data-current]').textContent = hex;
      button.textContent = first === hex ? 'Change one digit' : 'Restore original';
      status.textContent = first === hex ? '✓ Match · Both copies have the same hash.' : '≠ Mismatch · The rate for carrier B changed.';
      button.hidden = false;
    } catch { status.textContent = 'This browser could not calculate the hash.'; }
    finally { button.disabled = false; }
  }
  button.onclick = () => { cell.textContent = cell.textContent === '7.40' ? '7.90' : '7.40'; compare(); };
  compare();
}
const ebb = document.querySelector('.ebb');
if (ebb) {
  const mouse = matchMedia('(hover: hover) and (prefers-reduced-motion: no-preference)');
  ebb.onpointermove = event => {
    if (!mouse.matches) return;
    const bounds = ebb.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width;
    ebb.style.setProperty('--spot', Math.max(0.09, Math.min(.91, x)) * 100 + '%');
  };
  ebb.onpointerleave = () => ebb.style.removeProperty('--spot');
}
// The sealing demo pulls in the encryption code only when the visitor gets near it.
const sealDemoRoot = document.getElementById('seal-demo');
if (sealDemoRoot) {
  const load = () => import('/app/dist/seal-demo.js').catch(() => {
    sealDemoRoot.querySelector('.seal-status').textContent = 'The encryption code did not load. Reload the page to try again.';
  });
  if (!('IntersectionObserver' in window)) load();
  else {
    const near = new IntersectionObserver((entries, observer) => {
      if (!entries.some(e => e.isIntersecting)) return;
      observer.disconnect();
      load();
    }, { rootMargin: '600px' });
    near.observe(sealDemoRoot);
  }
}
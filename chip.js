/* Practice points. Only the protected demo can request a fixed test order. */
function fillChipDraft(piece, input) {
  for (const [field,key] of Object.entries({name:'title',brand:'brand',size:'size',category:'category'})) {
    input(field).value = piece[key];
  }
}

// Browsing release only. Activate account rewards in a separate reviewed release.
const CHIP_REWARDS_LIVE = false;

// This practice ledger has no credentials or account state. A new instance is
// used for each visit. Each action represents one fictional order or listing.
function createChipPracticeLedger() {
  const events = new Map();
  function balance() {
    return Array.from(events.values()).reduce((sum, item) => sum + item.points, 0);
  }
  function apply(action) {
    if (events.has(action)) return false;
    const add = (label, points) => events.set(action, {key: action, label, points});
    switch (action) {
      case 'list': add('First listing bonus', 500); break;
      case 'buy': add('Verified purchase', 250); break;
      case 'sell': add('First verified sale', 250); break;
      case 'boost':
        if (balance() < 500) return false;
        add('Denim jacket boost', -500);
        break;
      case 'return':
        if (!events.has('buy')) return false;
        add('Sneakers returned', -events.get('buy').points);
        break;
      case 'refund':
        if (!events.has('sell')) return false;
        add('First sale refunded', -events.get('sell').points);
        break;
      default: return false;
    }
    return true;
  }
  return {
    apply,
    snapshot() {
      return {
        balance: balance(), used: new Set(events.keys()),
        history: Array.from(events.values(), item => ({...item})).reverse()
      };
    }
  };
}

// The preview server owns the order, amount and both test accounts. Never
// accept these from a form, URL, customer profile or browser wallet.
function installChipDevnet(panel) {
  if (CHIP_REWARDS_LIVE || location.protocol !== 'https:' ||
      !location.hostname.endsWith('.vercel.app')) return;
  const active = () => /^\/rewards\/?$/.test(location.pathname);
  const message = panel.querySelector('[role="status"]');
  const check = panel.querySelector('button');
  const link = panel.querySelector('a');
  const order = 'sneakers-01';
  const delays = [1500, 3000, 5000, 8000, 13000];
  let mode, busy = false, queued = false, submitted = false, timer;

  function show(state, text) {
    panel.dataset.state = state;
    if (state !== 'unavailable') panel.dataset.mode = mode;
    panel.hidden = false;
    message.textContent = text;
    check.hidden = !['pending', 'unavailable'].includes(state);
    check.textContent = queued && !submitted ? 'Retry test order' : 'Check again';
  }
  async function request(method = 'GET', poll = 0) {
    if (busy || !active()) return;
    clearTimeout(timer);
    busy = true;
    check.disabled = true;
    try {
      const response = await fetch('/api/chip-devnet', {
        method, credentials:'same-origin', redirect:'error', cache:'no-store',
        headers:method === 'POST' ? {'x-chip-practice':order} : {},
        signal:AbortSignal.timeout(20000)
      });
      if (!response.ok) throw Error();
      const data = await response.json();
      if (data.network !== 'devnet' || data.order !== order ||
          !['transfer','simulation'].includes(data.mode) || (mode && mode !== data.mode)) throw Error();
      mode = data.mode;
      if (data.status === 'ready' && method === 'GET') {
        if (submitted) throw Error(); // An unconfirmed send is never retried automatically.
        show('ready', mode === 'simulation' ?
          'Try the sneakers to simulate 50 test $RUNIT per side. No tokens will move.' :
          'Try the sneakers to send 50 test $RUNIT each to a sample buyer and seller, once per preview.');
      } else if (data.status === 'pending') {
        submitted = true;
        show('pending', 'Waiting for the Devnet result. Both practice accounts share one order.');
        if (active() && poll < delays.length) {
          timer = setTimeout(() => request('GET', poll + 1), delays[poll]);
        }
      } else if (data.buyer === 50 && data.seller === 50) {
        if (mode === 'simulation' && data.status === 'simulated') {
          submitted = true;
          show('simulated', 'Simulation complete. Buyer +50 and seller +50 test $RUNIT. No tokens moved.');
        } else if (mode === 'transfer' && data.status === 'finalized' &&
            typeof data.signature === 'string' && /^[1-9A-HJ-NP-Za-km-z]{87,88}$/.test(data.signature)) {
          submitted = true;
          show('finalized', 'Confirmed. The test buyer and seller each received 50 test $RUNIT.');
          link.href = 'https://explorer.solana.com/tx/' + data.signature + '?cluster=devnet';
          link.hidden = false;
        } else throw Error();
      } else throw Error();
    } catch {
      show('unavailable', submitted ?
        'We couldn’t verify this order. Check its status again before assuming it went through.' :
        'Practice points still work. The test connection is unavailable. Please try again.');
    } finally {
      busy = false;
      check.disabled = false;
    }
    if (queued && panel.dataset.state === 'ready') purchase();
  }
  function purchase() {
    if (!active() || submitted) return;
    queued = true;
    if (panel.dataset.state === 'unavailable') check.textContent = 'Retry test order';
    if (busy || panel.dataset.state !== 'ready') return;
    submitted = true;
    queued = false;
    show('checking', mode === 'simulation' ? 'Running a Devnet simulation…' : 'Submitting one test order…');
    request('POST');
  }
  function visit() {
    clearTimeout(timer);
    if (!active()) queued = false;
    else if (!panel.dataset.state || panel.dataset.state === 'pending') request();
  }
  check.onclick = () => request();
  window.addEventListener('rack-route-changed', visit);
  window.addEventListener('pageshow', visit);
  window.addEventListener('pagehide', () => clearTimeout(timer));
  visit();
  return purchase;
}

function installPointsPreview(root, openDraft) {
  const find = selector => root.querySelector(selector);
  root.classList.add('chip-preview');
  find('.hero-copy .eyebrow').textContent = '★  PRACTICE BALANCE';
  find('#chip-actions').innerHTML = '<progress max="500" value="0" aria-label="Practice progress toward a 500 point boost"></progress>';
  const cards = find('.chip-cards');
  // The live pilot and all of its account controls stay out of the preview.
  cards.hidden = true;
  cards.insertAdjacentHTML('beforebegin', `
    <div class="chip-sandbox">
      <div class="chip-lab-title">
        <h3>Try Chip Rewards</h3>
        <button type="button" data-do="reset" class="chip-reset">Start over</button>
      </div>
      <p class="chip-note">Try a sample listing or order. Practice points have no cash value and can’t be exchanged for crypto.</p>
      <div class="chip-lab-grid">
        <section aria-label="Practice earning points">
          <div class="chip-task">
            <span class="chip-tile" aria-hidden="true"></span>
            <div><h4>List a denim jacket</h4><p>One-time bonus for a listing with a photo.</p></div>
            <button type="button" data-do="list">+500 pts</button>
          </div>
          <div class="chip-task">
            <span class="chip-tile tile-footwork" aria-hidden="true"></span>
            <div><h4>Buy $50 sneakers</h4><p>5 points per dollar after verification.</p></div>
            <button type="button" data-do="buy">+250 pts</button>
          </div>
          <section id="chip-devnet" hidden aria-label="Sneakers test order">
            <strong>★ $RUNIT · SOLANA DEVNET</strong>
            <p role="status" aria-atomic="true"></p>
            <small>Test accounts only. No real value. Returns and resets affect points only.</small>
            <button type="button" class="chip-reset" id="chip-devnet-check" hidden>Check again</button>
            <a target="_blank" rel="noopener noreferrer" hidden>View test receipt ↗</a>
          </section>
          <div class="chip-task">
            <span class="chip-tile tile-carry" aria-hidden="true"></span>
            <div><h4>Sell a vintage bag</h4><p>Bonus for your first verified sale.</p></div>
            <button type="button" data-do="sell">+250 pts</button>
          </div>
        </section>
        <div class="chip-lab-extras">
          <section class="chip-feature">
            <h4>★ Featured for a day</h4>
            <p id="chip-demo-status" role="status"></p>
            <button class="chip-cta" type="button" data-do="boost">Boost for 500 pts</button>
          </section>
          <section class="chip-resale">
            <h4>RUN IT AGAIN.</h4>
            <p>Ready to pass on the sneakers? Try a resale draft with the details filled in.</p>
          </section>
        </div>
      </div>
      <section class="chip-events">
        <h4>Practice history</h4>
        <div id="chip-demo-log"></div>
      </section>
    </div>`);
  find('.chip-resale').append(openDraft);
  const finePrint = find('#chip-private + p');
  if (finePrint) finePrint.textContent = 'Practice only. Customer rewards and checkout are closed. Leaving this page resets your practice points.';
  const area = find('.chip-sandbox');
  const purchase = installChipDevnet(find('#chip-devnet'));
  const action = name => area.querySelector('[data-do="' + name + '"]');
  let ledger;
  function render() {
    const {balance, used, history} = ledger.snapshot();
    const needed = Math.max(0, 500 - balance);
    const boosted = used.has('boost');
    find('#chip-total').textContent = balance.toLocaleString('en-US') + ' pts';
    find('#chip-intro').textContent = boosted ? 'Sample jacket boosted for 24 hours.' :
      needed ? needed + ' more points for a listing boost.' : 'Your sample boost is ready.';
    find('#chip-actions progress').value = Math.max(0, Math.min(500, balance));
    const status = find('#chip-demo-status');
    status.textContent = boosted ? 'The denim jacket gets 24 hours in Featured in this example. The real feed stays the same.' :
      needed ? 'Earn ' + needed + ' more points to boost the sample denim jacket.' :
      'Use your practice points to feature a sample denim jacket for 24 hours.';
    status.textContent += ' Balance ' + balance.toLocaleString('en-US') + ' pts.';
    if (balance < 0) status.textContent += ' A reversal can take you below zero after a boost.';
    action('boost').disabled = boosted || needed > 0;
    action('boost').textContent = boosted ? 'Boost applied ✓' : 'Boost for 500 pts';
    for (const [key, points, undo] of [
      ['list',500], ['buy',250,'return'], ['sell',250,'refund']
    ]) {
      const control = action(key);
      control.disabled = used.has(key);
      control.textContent = used.has(undo) ? (key === 'buy' ? 'Returned' : 'Refunded') :
        used.has(key) ? 'Done ✓' : '+' + points + ' pts';
      const title = control.closest('.chip-task').querySelector('h4').textContent;
      control.setAttribute('aria-label', title + ' · ' + control.textContent);
    }
    const log = find('#chip-demo-log');
    log.replaceChildren();
    if (!history.length) log.textContent = 'Try a purchase or sale above to see how returns and refunds affect your points.';
    for (const entry of history) {
      const row = document.createElement('div');
      row.className = 'chip-row';
      const amount = document.createElement('strong');
      amount.textContent = (entry.points > 0 ? '+' : '−') + Math.abs(entry.points) + ' pts';
      const label = document.createElement('span');
      label.textContent = entry.label;
      const reversal = entry.key === 'buy' ? 'return' : entry.key === 'sell' ? 'refund' : null;
      if (reversal && !used.has(reversal)) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.do = reversal;
        button.className = 'chip-reset';
        button.textContent = reversal === 'return' ? 'Return sneakers' : 'Refund sale';
        label.append(button);
      }
      row.append(label, amount);
      log.append(row);
    }
  }
  function reset() {
    ledger = createChipPracticeLedger();
    render();
  }
  area.addEventListener('click', e => {
    const control = e.target.closest('button[data-do]');
    if (!control || control.disabled) return;
    const key = control.dataset.do;
    if (key === 'reset') return reset();
    if (ledger.apply(key)) {
      render();
      if (key === 'buy') purchase?.();
    }
  });
  reset();
  window.addEventListener('rack-route-changed', reset);
  window.addEventListener('pagehide', reset);
}

// Practice uses its own dialog. No listing form, account, storage or network writes.
document.addEventListener('DOMContentLoaded', () => {
  const card = document.querySelector('#chip-rewards .chip-cards article:last-child');
  if (!card) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'chip-try';
  button.className = 'chip-cta';
  button.textContent = 'Try RUN IT AGAIN';
  if (CHIP_REWARDS_LIVE) card.querySelector('a').replaceWith(button);
  else installPointsPreview(document.getElementById('chip-rewards'), button);
  card.parentElement.insertAdjacentHTML('afterend', ` <dialog id="chip-practice" aria-labelledby="chip-practice-title">
 <form method="dialog">
 <p class="eyebrow">PRACTICE ONLY · NO ACCOUNT NEEDED</p>
 <h2 id="chip-practice-title">RUN IT AGAIN.</h2>
 <div id="chip-example"><div class="chip-shoe" aria-hidden="true"></div><div><strong>Vintage court sneakers</strong><p>Example purchase · Size 10</p></div></div>
 <p>Chip filled in the basics. Try adding a price and today’s condition. Nothing here will be saved or published.</p>
 <div class="chip-fields">
 <label>Title<input name="name" readonly></label><label>Brand<input name="brand" readonly></label>
 <label>Category<input name="category" readonly></label><label>Size<input name="size" readonly></label>
 <label>Your price ($)<input name="price" type="number" min="1" max="100000" step=".01" placeholder="Enter price"></label>
 <label>Condition<select name="condition"><option value="">Choose condition</option><option>New with tags</option><option>Like new</option><option>Good</option><option>Fair</option></select></label>
 </div>
 <button class="chip-cta" formnovalidate>Close practice draft</button>
 </form>
 </dialog>
`);
  const practice = document.getElementById('chip-practice');
  const start = document.getElementById('chip-try');
  const form = practice.querySelector('form');
  start.disabled = false;
  start.onclick = () => {
    form.reset();
    fillChipDraft({title:'Vintage court sneakers',brand:'Rack Relic',size:'10',category:'Sneakers'},
      field=>form.elements.namedItem(field));
    practice.showModal();
  };
  practice.addEventListener('close',()=>form.reset());
  window.addEventListener('rack-route-changed',()=>{ if(practice.open) practice.close(); });
});

window.RackChip = {
  connect(client) {
    if (!CHIP_REWARDS_LIVE) return null;
    const $ = id => document.getElementById(id);
    const node = (tag, text) => {
      const item = document.createElement(tag);
      item.textContent = text;
      return item;
    };
    const link = (text, href) => Object.assign(node('a', text), {href});
    function button(text, onclick) {
      return Object.assign(node('button', text), {type:'button', className:'chip-cta', onclick});
    }
    const total = $('chip-total'), intro = $('chip-intro'), actions = $('chip-actions');
    let member, sequence = 0, boosts = new Map(), refreshId = 0, repaint;
    const active = () => location.pathname.replace(/\/$/, '') === '/rewards';
    function clear() {
      $('chip-private').hidden = true;
      for (const id of ['chip-purchases','chip-history','chip-boost','chip-actions']) $(id).replaceChildren();
      total.textContent = 'Meet Chip.';
      intro.textContent = 'Preview our rewards pilot. Try a practice resale below.';
    }
    function row(id, label, action) {
      const item = node('div','');
      item.className = 'chip-row';
      item.append(node('span',label), action);
      $(id).append(item);
    }
    function relist(piece, owner, ticket) {
      if (!owner || member !== owner || ticket !== sequence || !active()) return;
      window.RackNavigation.navigate('/sell/new');
      if (location.pathname !== '/sell/new' || !$('listing-form').isConnected || member !== owner) return;
      // A fresh private draft. Never reuse another seller's photos, description or listing ID.
      fillChipDraft(piece,field=>$('listing-'+field));
      $('listing-name').dispatchEvent(new Event('input',{bubbles:true}));
      $('page-title').textContent = 'RUN IT AGAIN.';
      $('page-description').textContent = 'Check the details, take fresh photos and add the current condition, price and description. Save privately before publishing.';
    }
    async function refreshBoosts(render) {
      const id = ++refreshId;
      repaint = render;
      try {
        const {data,error} = await client.rpc('chip_featured');
        if (id !== refreshId || error || !Array.isArray(data)) return;
        boosts = new Map(data.map(b=>[b.listing_id,Date.parse(b.expires_at)]));
        render();
      } catch { /* Unavailable rewards never block browsing. */ }
    }
    const boosted = id => boosts.get(id) > Date.now();
    function show(data, ticket, owner) {
      const {balance, history, purchases, listings, claimed} = data;
      total.textContent = balance.toLocaleString('en-US') + ' points';
      intro.textContent = balance >= 500 ? 'You have enough for a listing boost.' : (500-balance)+' more points to unlock a listing boost.';
      const bar = node('progress','');
      bar.max = 500;
      bar.value = Math.max(0,Math.min(balance,500));
      bar.setAttribute('aria-label','Progress toward a 500-point boost');
      actions.append(bar);
      if (!claimed) actions.append(listings.length ?
        button('Claim 500 points',()=>load('claim')) : link('List a piece with a photo','/sell/new'));
      const eligible = listings.filter(d=>d.in_feed && !d.boosted);
      const panel = $('chip-boost');
      if (balance >= 500 && eligible.length) {
        const pick = node('select','');
        pick.setAttribute('aria-label','Choose a listing to boost');
        for (const d of eligible) pick.add(new Option(d.title,d.id));
        panel.append(pick,button('Boost for 500 points',()=>{
          if (confirm('Spend 500 points to boost “'+pick.selectedOptions[0].text+'” for 24 hours?')) load('boost',pick.value);
        }));
      } else panel.textContent = balance < 500 ? 'Locked · 500 points' : 'No eligible listings to boost.';
      for (const listing of listings.filter(d=>d.boosted)) panel.append(node('p','★ Boosted · '+listing.title));
      $('chip-private').hidden = false;
      for (const p of purchases) {
        row('chip-purchases',p.title+' · '+p.brand+' · '+p.size,button('RUN IT AGAIN',()=>relist(p,owner,ticket)));
      }
      if (!purchases.length) $('chip-purchases').textContent = 'Your RUN IT AGAIN button will appear here after a verified delivery.';
      for (const entry of history) {
        row('chip-history',entry.label+' · '+new Date(entry.at).toLocaleDateString(),node('strong',(entry.points>0?'+':'')+entry.points+' pts'));
      }
      if (!history.length) $('chip-history').textContent = 'No points activity yet.';
    }
    async function load(action='view', target=null) {
      const ticket = ++sequence, owner = member;
      clear();
      if (!active()) return;
      if (!owner) {
        actions.append(link('Sign in to see your points','/account'));
        return;
      }
      intro.textContent = 'Checking your points…';
      try {
        const {data,error} = await client.rpc('chip_account',{action,target});
        if (ticket !== sequence || !active() || member !== owner) return;
        if (error?.code === 'PGRST202' || error?.code === '42883') {
          intro.textContent = 'The points pilot hasn’t opened yet. Try a practice resale below.';
          return;
        }
        if (error || !data || data.member !== owner) throw Error();
        show(data,ticket,owner);
        if (action==='boost' && repaint) refreshBoosts(repaint);
      } catch {
        if (ticket !== sequence) return;
        clear();
        intro.textContent = 'We couldn’t confirm your points. Refresh your balance before trying again.';
        actions.append(button('Refresh balance',()=>load()));
      }
    }
    window.addEventListener('rack-route-changed',()=>load());
    return {
      session(id) { member=id; load(); },
      boosted, refreshBoosts,
      rank(rows) { rows.sort((a,b)=>Number(boosted(b.id))-Number(boosted(a.id))); }
    };
  }
};

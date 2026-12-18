/* Practice points. Only the protected demo can request a fixed test order. */
function fillChipDraft(piece, input) {
  for (const [field,key] of Object.entries({name:'title',brand:'brand',size:'size',category:'category'})) {
    input(field).value = piece[key];
  }
}

// Browsing release only. Activate account rewards in a separate reviewed release.
const CHIP_REWARDS_LIVE = false;

// One local ledger per sample customer. The standalone exercise keeps its
// empty start. The two dashboard profiles see opposite sides of the same orders.
function createChipPracticeLedger(profile = 'solo') {
  const events = new Map();
  const buyer = profile === 'buyer', seller = profile === 'seller';
  const has = key => events.has(key);
  const sneakers = () => has('buy') && !has('return');
  const bag = () => has('sell') && !has('refund');
  function balance() {
    return Array.from(events.values()).reduce((sum, item) => sum + item.points, 0);
  }
  function apply(action) {
    if (has(action)) return false;
    const add = (label, points, item, note, at = 'This visit') =>
      events.set(action, {key:action, label, points, item, note, at});
    // The first-sale bonus belongs to the member. A second eligible
    // sale keeps the bonus active if the first order is later reversed.
    function sale(item, otherValid, reversal) {
      if (otherValid) add(reversal ? 'Sale reversed' : 'Sale verified', 0, item,
        'Another sale qualifies for the one-time bonus. Your balance stays the same.');
      else if (reversal) add('Sale bonus reversed', -250, item,
        'The last qualifying sale was reversed. This removes the first-sale bonus.');
      else add('First verified sale', 250, item,
        'Your first eligible sale earns 250 points. You can have one active sale bonus.');
    }
    switch (action) {
      case 'jacket':
        if (!buyer) return false;
        add('Verified purchase', 320, 'jacket', '$64 × 5 points per dollar. Delivery and the return window cleared.', 'Dec 16, 2026');
        break;
      case 'list':
        add('First listing bonus', 500, 'jacket', 'One-time bonus for a published listing with a photo.',
          seller ? 'Dec 16, 2026' : 'This visit');
        break;
      case 'buy':
        if (seller) sale('sneakers', bag(), false);
        else add('Verified purchase', 250, 'sneakers', '$50 × 5 points per dollar. This example has cleared its return window.');
        break;
      case 'sell':
        if (has('cancel')) return false;
        if (buyer) add('Verified purchase', 180, 'bag', '$36 × 5 points per dollar. The return window has closed.');
        else sale('bag', seller && sneakers(), false);
        break;
      case 'cancel':
        if (has('sell')) return false;
        add('Order canceled', 0, 'bag', 'Canceled during the return window. No points posted.');
        break;
      case 'boost':
        if (balance() < 500) return false;
        add('Listing boost', -500, 'jacket', 'Featured for 24 hours in this exercise. Your public listings stay the same.');
        break;
      case 'return':
        if (!sneakers()) return false;
        if (seller) sale('sneakers', bag(), true);
        else add('Sneakers returned', -250, 'sneakers', 'Purchase points reversed. Confirmed Devnet credits stay in the test account.');
        break;
      case 'refund':
        if (!bag()) return false;
        if (buyer) add('Purchase refunded', -180, 'bag', 'A full refund removes the 180 points from this order.');
        else sale('bag', seller && sneakers(), true);
        break;
      default: return false;
    }
    return true;
  }
  if (buyer) apply('jacket');
  if (seller) apply('list');
  return {
    apply,
    snapshot() {
      const history = Array.from(events.values(), item => ({...item})).reverse();
      let hold;
      if ((buyer || seller) && !has('sell') && !has('cancel')) {
        const points = buyer ? 180 : sneakers() ? 0 : 250;
        hold = {key:'hold', item:'bag', at:'Dec 17, 2026', label:'Return window open',
          points, pending:points > 0, note:buyer ? 'The $36 bag earns 180 points after the return window closes.' :
            points ? 'The bag qualifies for your first-sale bonus once the return window closes.' :
            'Your sneaker sale already earned the first-sale bonus. This bag is still on hold.'};
      }
      return {balance:balance(), used:new Set(events.keys()), history, hold};
    }
  };
}

// Verified Dec 18 on the same Devnet mint and recipients as the hosted
// exercise. The earlier QA run and hosted order have distinct signatures.
const CHIP_OPENING_RECEIPT = 'nYMqo2ZLDPsYP6rwitvsUEgFJ5WuHfbU6Gh43speryeGBK7DXr1BCZ9vvtwrkCwnGUaM8Evz5cWz4KQ2yWT3i8P';
function createChipDashboard() {
  let ledgers, confirmed, waiting = false, interrupted = false, simulated = false;
  function reset() {
    simulated = false;
    ledgers = {buyer:createChipPracticeLedger('buyer'), seller:createChipPracticeLedger('seller')};
  }
  reset();
  function apply(role, action) {
    if (!Object.hasOwn(ledgers, role)) return false;
    if (action === 'boost' || action === 'list') return ledgers[role].apply(action);
    if (['buy','return'].includes(action) && role !== 'buyer') return false;
    if (!['buy','return','sell','cancel','refund'].includes(action)) return false;
    // Both ledgers advance together for shared orders, never for boosts.
    if (!ledgers.buyer.apply(action)) return false;
    ledgers.seller.apply(action);
    return true;
  }
  function setOrder({state, mode, signature}) {
    if (confirmed) return;
    interrupted = state === 'unavailable';
    if (interrupted) return; // A failed recheck cannot erase the last known pending credit.
    simulated = mode === 'simulation' && state === 'simulated';
    waiting = mode === 'transfer' && state === 'pending';
    if (mode === 'transfer' && state === 'finalized' && signature !== CHIP_OPENING_RECEIPT &&
        typeof signature === 'string' && /^[1-9A-HJ-NP-Za-km-z]{87,88}$/.test(signature)) confirmed = signature;
  }
  function snapshot(role) {
    const {balance, used, history, hold} = ledgers[role].snapshot();
    const prior = {key:'opening', label:'Earlier Devnet test', item:'token', at:'Dec 18, 2026',
      tokens:50, signature:CHIP_OPENING_RECEIPT, note:'Verified test credit to this sample ' + role + '. The buyer and seller each received 50 test $RUNIT.'};
    // Recent exercises precede the three dated examples in descending order.
    const opening = history.pop();
    history.push(prior);
    if (hold) history.push(hold);
    history.push(opening);
    // Projections have no receipt and never count as earned or pending.
    const projectedBonus = simulated && used.has('buy') && !used.has('return') ? 50 : 0;
    if (projectedBonus) history.unshift({key:'projection', label:'Court sneakers', item:'token',
      tokens:projectedBonus, simulated:true, at:'$50 test order',
      note:'The Devnet simulation added 50 test $RUNIT to this example. No transfer was submitted.'});
    if (waiting || confirmed) history.unshift({key:'transfer', label:'Sneakers · Devnet', item:'token',
      tokens:50, signature:confirmed, pending:waiting, at:'Preview order',
      note:interrupted ? 'Last seen pending. Check the test connection again to verify the result.' :
        waiting ? 'Waiting for Solana to confirm both credits. The amount is excluded from earned tokens.' :
        'This sample ' + role + ' received 50 test $RUNIT. Returns and resets affect practice points only.'});
    return {
      balance, used, history,
      pending:history.reduce((sum, row) => sum + (row.pending ? row.points || 0 : 0), 0),
      tokens:history.reduce((sum, row) => sum + (row.pending || row.simulated ? 0 : row.tokens || 0), 0),
      projectedBonus,
      pendingTokens:waiting ? 50 : 0
    };
  }
  return {reset, apply, snapshot, setOrder};
}

// The preview server owns the order, amount and both test accounts. Never
// accept these from a form, URL, customer profile or browser wallet.
function isChipReplay() {
  return /[?&]replay=sneakers-01(?:&|$)/.test(location.search);
}
function installChipDevnet(panel, notify = () => {}) {
  if (CHIP_REWARDS_LIVE || location.protocol !== 'https:' ||
      !location.hostname.endsWith('.vercel.app')) return;
  const active = () => /^\/rewards\/?$/.test(location.pathname) && !isChipReplay();
  const message = panel.querySelector('[role="status"]');
  const check = panel.querySelector('button');
  const link = panel.querySelector('a');
  const order = 'sneakers-01';
  const delays = [1500, 3000, 5000, 8000, 13000];
  let mode, busy = false, queued = false, submitted = false, timer;

  function show(state, text, signature) {
    panel.dataset.state = state;
    if (state !== 'unavailable') panel.dataset.mode = mode;
    panel.hidden = false;
    message.textContent = text;
    check.hidden = !['pending', 'unavailable'].includes(state);
    check.textContent = queued && !submitted ? 'Retry test order' : 'Check again';
    notify({state, mode, signature});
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
          'Use the Buyer view to try the sneakers. Each sample account gets 50 test $RUNIT once.');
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
          show('finalized', 'Confirmed. The test buyer and seller each received 50 test $RUNIT.', data.signature);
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
  purchase.clearQueue = () => {
    queued = false;
    check.textContent = 'Check again';
  };
  check.onclick = () => request();
  window.addEventListener('rack-route-changed', visit);
  window.addEventListener('pageshow', visit);
  window.addEventListener('pagehide', () => clearTimeout(timer));
  visit();
  return purchase;
}

function installPointsPreview(root, openDraft) {
  const find = selector => root.querySelector(selector);
  const model = createChipDashboard();
  // A replay is a fixed, read-only snapshot for this document. Never
  // initialize a connection, send an order or accept URL-supplied amounts.
  const replay = /^\/rewards\/?$/.test(location.pathname) && isChipReplay();
  if (replay) root.classList.add('chip-replay');
  let role = 'buyer', filter = 'all';
  root.classList.add('chip-preview');
  find('.hero-copy .eyebrow').textContent = '★  Chip points';
  find('#chip-actions').innerHTML = '<progress max="500" value="0" aria-label="Practice progress toward a 500 point boost"></progress>';
  // Leave the live account elements in place and hidden.
  const cards = find('.chip-cards');
  cards.hidden = true;
  root.insertAdjacentHTML('afterbegin', `
    <div class="chip-sandbox">
      <div class="chip-toolbar">
        <div><strong class="chip-test">Test mode</strong> <span>Sample accounts only · No cash value</span></div>
        <div class="chip-roles" role="group" aria-label="View sample account">
          <button type="button" data-profile="buyer">Buyer</button>
          <button type="button" data-profile="seller">Seller</button>
        </div>
      </div>
      <div class="chip-overview">
        <section class="chip-token" aria-labelledby="chip-token-label">
          <h2 id="chip-token-label">Test $RUNIT</h2>
          <strong id="chip-projected" hidden></strong>
          <div class="chip-credit"><strong id="chip-tokens"></strong><span id="chip-confirmed-label" hidden> confirmed</span></div>
          <span class="chip-coin" aria-hidden="true">R</span>
          <button type="button" data-show="tokens"><span id="chip-token-action">Devnet receipts</span> <span aria-hidden="true">↓</span></button>
        </section>
        <section class="chip-hold" aria-labelledby="chip-hold-label">
          <h2 id="chip-hold-label"><svg aria-hidden="true" width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="10" cy="10" r="8"/><path d="M10 5v5l3 2"/></svg> Pending</h2>
          <strong id="chip-pending"></strong>
          <span id="chip-pending-tokens" hidden></span>
          <button type="button" data-show="pending">View pending <span aria-hidden="true">↓</span></button>
        </section>
      </div>
      <div class="chip-order-story" hidden>
        <span class="chip-tile tile-footwork" aria-hidden="true"></span>
        <div><strong id="chip-story-title"></strong><p id="chip-story-note"></p></div>
      </div>
      <div class="chip-body">
        <section class="chip-events" aria-labelledby="chip-history-title">
          <div class="chip-title">
            <h2 id="chip-history-title">Transaction history</h2>
            <button class="chip-shortcut" type="button" data-show="practice">Try an order ↓</button>
          </div>
          <div class="chip-filters" role="group" aria-label="Filter transaction history">
            <button type="button" data-filter="all">All</button>
            <button type="button" data-filter="points">Chip points</button>
            <button type="button" data-filter="tokens">$RUNIT</button>
            <button type="button" data-filter="pending">Pending</button>
          </div>
          <div id="chip-demo-log"></div>
          <p id="chip-announcement" class="chip-sr" role="status" aria-atomic="true"></p>
        </section>
        <section class="chip-practice-area" aria-labelledby="chip-lab-heading">
          <div class="chip-title">
            <h2 id="chip-lab-heading" tabindex="-1">Try it out</h2>
            <button type="button" data-do="reset" class="chip-reset">Reset points</button>
          </div>
          <p id="chip-result" role="status">These examples update both test accounts.</p>
          <div class="chip-task">
            <span class="chip-tile tile-carry" aria-hidden="true"></span>
            <div><h3>Vintage bag · $36</h3><p id="chip-bag-note"></p></div>
            <div class="chip-task-actions">
              <button type="button" data-do="sell">Clear hold</button>
              <button type="button" class="chip-reset" data-do="cancel">Cancel order</button>
              <button type="button" data-do="refund">Refund bag</button>
            </div>
          </div>
          <div class="chip-task">
            <span class="chip-tile tile-footwork" aria-hidden="true"></span>
            <div><h3 id="chip-sneaker-title">Buy $50 sneakers</h3><p id="chip-shoe-note"></p></div>
            <div class="chip-task-actions">
              <button type="button" data-do="buy" aria-label="Buy $50 sneakers · +250 pts">+250 pts</button>
              <button type="button" data-do="return">Return sneakers</button>
            </div>
          </div>
          <section id="chip-devnet" hidden aria-label="Sneakers test order">
            <strong>★ $RUNIT · SOLANA DEVNET</strong>
            <p role="status" aria-atomic="true"></p>
            <small>One shared test order. Resets and returns only change points.</small>
            <button type="button" class="chip-reset" id="chip-devnet-check" hidden>Check again</button>
            <a target="_blank" rel="noopener noreferrer" hidden>View test receipt →</a>
          </section>
          <div class="chip-task">
            <span class="chip-tile" aria-hidden="true"></span>
            <div><h3>List a denim jacket</h3><p>One-time bonus for a listing with a photo.</p></div>
            <button type="button" data-do="list" aria-label="List a denim jacket · +500 pts">+500 pts</button>
          </div>
          <section class="chip-feature">
            <h3>★ Featured for a day</h3>
            <p id="chip-demo-status"></p>
            <button class="chip-cta" type="button" data-do="boost">Boost for 500 pts</button>
          </section>
          <section class="chip-resale">
            <h3>RUN IT AGAIN.</h3>
            <p>Pass on the sneakers with a prefilled resale draft.</p>
          </section>
        </section>
      </div>
    </div>`);
  const area = find('.chip-sandbox');
  if (replay) {
    find('.chip-practice-area').hidden = true;
    find('.chip-shortcut').hidden = true;
    find('.chip-toolbar .chip-test').textContent = 'Test replay';
    find('.chip-toolbar span').textContent = 'No money or tokens moved';
    find('.chip-order-story').hidden = false;
  }
  find('.chip-overview').prepend(find('.chip-hero'));
  find('.chip-resale').append(openDraft);
  const finePrint = find('#chip-private + p');
  if (finePrint) finePrint.textContent = 'Practice points reset when you leave. Test $RUNIT shows confirmed Devnet rewards for these sample accounts. Points can’t be converted to tokens. Customer rewards and checkout are closed.';
  if (replay && finePrint) finePrint.textContent = 'This replay uses sample accounts. Chip points stay inside Rack Relic. Only the earlier test credit has a receipt on Solana Devnet.';
  const action = name => find('[data-do="' + name + '"]');
  const log = find('#chip-demo-log');
  const items = {
    jacket:['Denim jacket',''], bag:['Vintage bag','tile-carry'],
    sneakers:['Court sneakers','tile-footwork'], token:['Test $RUNIT','']
  };
  function node(tag, className, text) {
    const el = document.createElement(tag);
    el.className = className;
    if (text) el.textContent = text;
    return el;
  }
  function transaction(row) {
    const [name, tile] = items[row.item];
    const details = node('details','chip-entry');
    details.dataset.key = row.key;
    const summary = node('summary','');
    const art = row.tokens ? node('span','chip-coin','R') : node('span','chip-tile ' + tile);
    art.setAttribute('aria-hidden', 'true');
    const title = node('span','chip-line');
    title.append(node('strong','', row.tokens ? row.label : name), node('small','',row.tokens ? 'Test $RUNIT' : row.label));
    const amount = row.tokens || row.points;
    const status = row.simulated ? 'Simulated' : row.pending ? 'Pending' : row.key === 'hold' ? 'On hold' : row.key === 'cancel' ? 'Canceled' :
      row.key === 'boost' ? 'Spent' : ['return','refund'].includes(row.key) ? 'Reversed' :
      row.tokens ? 'Confirmed' : amount === 0 ? 'No change' : 'Earned';
    const value = node('span','chip-value');
    const signed = amount ? (amount > 0 ? '+' : '−') + Math.abs(amount) : '0';
    value.append(node('strong','',signed + (row.tokens ? ' $RUNIT' : ' pts')), node('small','',status));
    details.dataset.status = status;
    summary.append(art, title, node('span','chip-date',row.at), value);
    const info = node('div','chip-detail');
    info.append(node('span','chip-when',row.at), node('p','',row.note));
    if (row.signature) {
      const link = node('a','', 'View Solana Devnet receipt →');
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.href = 'https://explorer.solana.com/tx/' + row.signature + '?cluster=devnet';
      info.append(link);
    }
    details.append(summary, info);
    return details;
  }
  function renderHistory(data) {
    const entries = data.history.filter(row => filter === 'all' ||
      (filter === 'pending' && row.pending) || (filter === 'tokens' && row.tokens) ||
      (filter === 'points' && !row.tokens));
    const open = new Set(Array.from(log.querySelectorAll('details[open]'), d => d.dataset.key));
    const focus = document.activeElement;
    const focusedKey = log.contains(focus) && focus.closest('details')?.dataset.key;
    const rows = entries.map(entry => {
      const el = transaction(entry);
      el.open = open.has(entry.key);
      return el;
    });
    log.replaceChildren(...rows);
    if (!rows.length) log.append(node('p','chip-empty','All caught up. No pending rewards for this account.'));
    if (focusedKey) rows.find(el => el.dataset.key === focusedKey)?.querySelector(
      focus.tagName === 'A' ? 'a' : 'summary')?.focus({preventScroll:true});
    for (const button of area.querySelectorAll('[data-filter]')) {
      button.setAttribute('aria-pressed', button.dataset.filter === filter);
    }
    find('#chip-announcement').textContent = role + ' · ' + data.balance + ' points, ' + data.tokens +
      ' confirmed test $RUNIT, ' + data.projectedBonus + ' simulated test $RUNIT, ' + data.pending + ' pending points, ' + data.pendingTokens + ' pending test $RUNIT. ' +
      rows.length + ' transactions shown.';
  }
  function render() {
    const data = model.snapshot(role);
    const {balance, used, pending, tokens, pendingTokens} = data;
    const buyer = role === 'buyer', boosted = used.has('boost');
    const needed = Math.max(0, 500 - balance);
    const holding = !used.has('sell') && !used.has('cancel');
    for (const button of area.querySelectorAll('[data-profile]')) {
      button.setAttribute('aria-pressed', button.dataset.profile === role);
    }
    find('#chip-total').textContent = balance.toLocaleString('en-US') + ' pts';
    find('#chip-tokens').textContent = tokens;
    const projection = data.projectedBonus > 0;
    find('.chip-token').classList.toggle('chip-projection',projection);
    find('#chip-projected').hidden = find('#chip-confirmed-label').hidden = !projection;
    find('#chip-projected').textContent = projection ? tokens + data.projectedBonus : '';
    find('#chip-token-action').textContent = projection ? 'Simulated total' : 'Devnet receipts';
    if (replay) {
      find('#chip-story-title').textContent = buyer ? 'You bought $50 sneakers' : 'You sold $50 sneakers';
      find('#chip-story-note').textContent = buyer ?
        'You earned 250 points at 5 per dollar. The 180 pending points are for the vintage bag.' :
        'You earned 250 points for your first verified sale. The vintage bag won’t earn a second bonus.';
    }
    find('#chip-pending').textContent = pending + ' pts';
    find('#chip-pending-tokens').hidden = !pendingTokens;
    find('#chip-pending-tokens').textContent = pendingTokens + ' test $RUNIT';
    find('#chip-intro').textContent = boosted ? '24-hour boost applied.' :
      needed ? needed + ' pts to your next boost' : 'Your boost is ready';
    find('#chip-actions progress').value = Math.max(0, Math.min(500, balance));
    find('#chip-actions').hidden = boosted;
    find('#chip-demo-status').textContent = boosted ? 'Sample jacket boosted for 24 hours.' +
      (balance < 0 ? ' A refund after spending can take your balance below zero.' : '') :
      needed ? 'Earn ' + needed + ' more points to boost the sample denim jacket.' :
      'Feature a sample denim jacket for 24 hours.';
    action('boost').disabled = boosted || needed > 0;
    action('boost').textContent = boosted ? 'Boost applied ✓' : 'Boost for 500 pts';
    action('list').closest('.chip-task').hidden = !buyer;
    action('list').disabled = used.has('list');
    action('list').setAttribute('aria-label', used.has('list') ? 'Denim jacket listed' : 'List a denim jacket · +500 pts');
    action('list').textContent = used.has('list') ? 'Listed ✓' : '+500 pts';
    find('#chip-bag-note').textContent = used.has('cancel') ? 'Canceled before rewards cleared.' :
      used.has('refund') ? 'Refunded. Points updated.' : used.has('sell') ? 'Return window closed.' :
      pending ? pending + ' pts on hold until the return window closes.' : 'Return window open. Sale bonus already earned.';
    action('sell').hidden = action('cancel').hidden = !holding;
    action('refund').hidden = !used.has('sell') || used.has('refund');
    find('#chip-sneaker-title').textContent = buyer ? (used.has('buy') ? 'Sneakers · $50' : 'Buy $50 sneakers') : 'Sneaker sale · $50';
    find('#chip-shoe-note').textContent = used.has('return') ? 'Returned. Points updated.' :
      used.has('buy') ? 'Purchase verified.' : buyer ? '5 points per dollar after verification.' : 'Switch to Buyer to try this order.';
    action('buy').hidden = !buyer || used.has('buy');
    action('return').hidden = !buyer || !used.has('buy') || used.has('return');
    find('.chip-resale').hidden = !buyer || used.has('return');
    renderHistory(data);
  }
  let purchase;
  function reset() {
    purchase?.clearQueue();
    model.reset();
    if (replay) {
      model.apply('buyer','buy');
      model.setOrder({mode:'simulation',state:'simulated'});
    }
    filter = 'all';
    log.replaceChildren();
    find('#chip-result').textContent = 'Practice orders update both sample accounts.';
    render();
  }
  reset();
  if (!replay) purchase = installChipDevnet(find('#chip-devnet'), result => {
    model.setOrder(result);
    render();
  });
  area.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    const {profile, filter:choice, show, do:key} = button.dataset;
    if (profile) {
      if (role === profile) return;
      role = profile;
      find('#chip-result').textContent = 'Practice orders update both sample accounts.';
      log.replaceChildren();
      render();
    } else if (show === 'practice') {
      find('#chip-lab-heading').focus();
    } else if (choice || show) {
      filter = choice || show;
      renderHistory(model.snapshot(role));
      if (show) {
        const first = log.querySelector('details');
        if (first && show === 'pending') first.open = true;
        const target = find('[data-filter="' + filter + '"]');
        target.focus({preventScroll:true});
        target.scrollIntoView({block:'center'});
      }
    } else if (replay) {
      return;
    } else if (key === 'reset') {
      reset();
    } else if (key && model.apply(role, key)) {
      filter = 'all';
      render();
      const next = model.snapshot(role);
      const messages = {sell:'Hold cleared', cancel:'Order canceled', buy:'Purchase verified',
        refund:'Bag refunded', return:'Sneakers returned', list:'Listing bonus added', boost:'Boost applied'};
      const result = find('#chip-result');
      result.textContent = messages[key] + ' · ' + next.balance.toLocaleString('en-US') + ' pts available.';
      if (button.hidden || button.disabled) {
        result.tabIndex = -1;
        result.focus({preventScroll:true});
      }
      if (key === 'return') purchase?.clearQueue();
      if (key === 'buy') purchase?.();
    }
  });
  window.addEventListener('rack-route-changed', () => { role = 'buyer'; reset(); });
  window.addEventListener('pagehide', () => { role = 'buyer'; reset(); });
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

/* Points and validated order snapshots only. No wallet or payment actions. */
function fillChipDraft(piece, input) {
  for (const [field,key] of Object.entries({name:'title',brand:'brand',size:'size',category:'category'})) {
    input(field).value = piece[key];
  }
}

// Browsing release only. Activate account rewards in a separate reviewed release.
const CHIP_REWARDS_LIVE = false;

// Practice uses its own dialog. No listing form, account, storage or network writes.
document.addEventListener('DOMContentLoaded', () => {
  const card = document.querySelector('#chip-rewards .chip-cards article:last-child');
  if (!card) return;
  if (!CHIP_REWARDS_LIVE) {
    const cards = card.parentElement.children;
    document.getElementById('chip-intro').textContent = 'Chip Rewards is coming soon. Try a practice resale below.';
    document.getElementById('chip-actions').replaceChildren();
    cards[0].querySelector('p').textContent = 'Preview only. Points are not being issued yet.';
    cards[0].querySelectorAll('p')[1].textContent = 'We’re planning rewards for giving clothes a second life. Details will be announced before launch.';
    cards[1].querySelector('p').textContent = 'Coming soon. Use points to give a piece more visibility in Featured results.';
  }
  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'chip-try';
  button.className = 'chip-cta';
  button.textContent = 'Try RUN IT AGAIN';
  card.querySelector('a').replaceWith(button);
  card.insertAdjacentHTML('afterend', ` <dialog id="chip-practice" aria-labelledby="chip-practice-title">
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

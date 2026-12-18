'use strict';
// One fictional, completed sneaker order. No signer, wallet connection, or
// customer records. The preview holds one single-use transaction for Devnet.
const {createHash} = require('node:crypto');
const genesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const endpoint = 'https://api.devnet.solana.com';
const branch = 'chip-rewards-practice-and-reversals';
const order = 'sneakers-01';
const token = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const base = {order, network:'devnet', mode:'transfer'};
const paid = {status:'finalized', buyer:50, seller:50};
function check(condition) {
  if (!condition) throw Error('Unverified Devnet result');
}

function verifyTransfer(tx, ticket) {
  const message = tx.transaction.message;
  check(tx.meta.err === null && tx.transaction.signatures[0] === ticket.signature);
  check(Number.isSafeInteger(tx.slot) && tx.slot > 0);
  const keys = message.accountKeys.map(key => key.pubkey);
  const ix = message.instructions;
  check(ix.length === 4 && ix[0].parsed?.type === 'advanceNonce' &&
    ix[0].parsed.info.nonceAccount === ticket.nonce && ix[3].parsed === ticket.memo);
  const roles = ['rewards','buyer','seller'];
  check(new Set(roles.map(role => ticket.accounts[role])).size === 3);
  check(new Set(roles.map(role => ticket.owners[role])).size === 3);
  function amount(list, role) {
    const rows = list.filter(row => keys[row.accountIndex] === ticket.accounts[role]);
    check(rows.length === 1);
    const row = rows[0];
    check(row.mint === ticket.mint && row.owner === ticket.owners[role] &&
      row.uiTokenAmount.decimals === 6 && /^\d+$/.test(row.uiTokenAmount.amount));
    return BigInt(row.uiTokenAmount.amount);
  }
  for (const [i, role] of roles.entries()) {
    const change = amount(tx.meta.postTokenBalances, role) - amount(tx.meta.preTokenBalances, role);
    check(change === (i === 0 ? -100000000n : 50000000n));
    if (i === 0) continue;
    const {programId, parsed} = ix[i];
    const info = parsed.info;
    check(programId === token && parsed.type === 'transferChecked' &&
      info.source === ticket.accounts.rewards && info.destination === ticket.accounts[role] &&
      info.mint === ticket.mint && info.authority === ticket.owners.rewards &&
      info.tokenAmount.amount === '50000000' && info.tokenAmount.decimals === 6);
  }
  return {...base, ...paid, signature:ticket.signature, slot:tx.slot};
}

function createDevnetHandler(env, ticket, fetchImpl = globalThis.fetch) {
  const packet = env.CHIP_DEVNET_ORDER_V1 || '';
  const enabled = env.VERCEL_ENV === 'preview' && env.VERCEL_GIT_COMMIT_REF === branch &&
    packet.length > 0 && packet.length <= 1700 &&
    createHash('sha256').update(Buffer.from(packet,'base64')).digest('hex') === ticket.hash;
  async function rpc(method, params = []) {
    const res = await fetchImpl(endpoint, {
      method:'POST', headers:{'Content-Type':'application/json'}, redirect:'error',
      body:JSON.stringify({jsonrpc:'2.0', id:1, method, params}),
      signal:AbortSignal.timeout(8000)
    });
    check(res.ok);
    const response = await res.json();
    check(response.id === 1 && !response.error && 'result' in response);
    return response.result;
  }
  let sending;
  async function run(submit) {
    check(await rpc('getGenesisHash') === genesis);
    const signature = ticket.signature;
    const status = (await rpc('getSignatureStatuses',[[signature], {searchTransactionHistory:true}])).value;
    check(status.length === 1 && status[0] !== undefined);
    if (status[0] !== null) {
      check(status[0].err === null);
      if (status[0].confirmationStatus === 'finalized') {
        const tx = await rpc('getTransaction',[signature, {
          encoding:'jsonParsed', commitment:'finalized', maxSupportedTransactionVersion:0
        }]);
        if (tx) {
          check(tx.slot === status[0].slot);
          return verifyTransfer(tx, ticket);
        }
      }
      return {...base, status:'pending'};
    }
    if (!submit) return {...base, status:'ready'};
    // No new signature on retry. Both transfers and the nonce advance are
    // in one signed packet. Parallel instances cannot pay twice.
    const result = await rpc('sendTransaction',[packet, {
      encoding:'base64', skipPreflight:false, preflightCommitment:'confirmed', maxRetries:2
    }]);
    check(result === signature);
    return {...base, status:'pending'};
  }
  return async (req,res) => {
    res.setHeader('Cache-Control','private, no-store');
    res.setHeader('Content-Type','application/json');
    function reply(code,data) {
      res.statusCode=code;
      res.end(JSON.stringify(data));
    }
    const host = req.headers.host;
    if (!enabled || !host || ![env.VERCEL_URL,env.VERCEL_BRANCH_URL].includes(host) ||
        !host.endsWith('.vercel.app') || req.url !== '/api/chip-devnet') return reply(404,{});
    if (!['GET','POST'].includes(req.method)) return reply(405,{});
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0 ||
        (req.body != null && req.body !== '')) return reply(400,{});
    const submit = req.method === 'POST';
    if (submit && (req.headers.origin !== 'https://' + host ||
        req.headers['x-chip-practice'] !== order ||
        (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin'))) return reply(403,{});
    try {
      if (submit && !sending) sending = run(true).finally(() => {sending = undefined;});
      const outcome = await (sending || run(false));
      return reply(200,outcome);
    } catch {
      return reply(503,{...base,status:'unverified'});
    }
  };
}
module.exports={createDevnetHandler,verifyTransfer};

// Test wallet for the local copy only. It answers like a browser wallet and passes requests to the local node.
const rpc = async (method, params = []) => {
  const res = await fetch('/api/fork/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const body = await res.json();
  if (body.error) throw Object.assign(new Error(body.error.message ?? body.error), { code: body.error.code });
  return body.result;
};
const provider = {
  on() {},
  request({ method, params }) {
    if (method === 'eth_requestAccounts') return rpc('eth_accounts');
    const ask = { eth_sendTransaction: 'send this transaction', eth_signTypedData_v4: 'sign this order', personal_sign: 'sign in' }[method];
    if (ask && !confirm(`Test wallet: ${ask}?`)) return Promise.reject(Object.assign(new Error('Rejected'), { code: 4001 }));
    // anvil suggests a tip above this chain's gas price, so the fees are set here.
    if (method === 'eth_sendTransaction') params = [{ ...params[0], maxFeePerGas: '0x3b9aca00', maxPriorityFeePerGas: '0x0' }];
    return rpc(method, params);
  },
};
const detail = Object.freeze({ info: { uuid: 'ponspan-test', name: 'Test wallet', rdns: 'local.ponspan.test', icon: '' }, provider });
const announce = () => dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail }));
addEventListener('eip6963:requestProvider', announce);
announce();

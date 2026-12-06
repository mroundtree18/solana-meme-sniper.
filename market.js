const json = async (url, headers={}) => {
  const r = await fetch(url, {headers, signal: AbortSignal.timeout(10000)});
  if (!r.ok) throw new Error(`HTTP ${r.status} from ${new URL(url).hostname}`);
  return r.json();
};
export async function marketFor(mint) {
  const pairs = await json(`https://api.dexscreener.com/token-pairs/v1/solana/${mint}`);
  return (pairs || [])
    .filter(p => p.chainId === "solana" && p.baseToken?.address === mint)
    .sort((a,b) => Number(b.liquidity?.usd||0)-Number(a.liquidity?.usd||0))[0] || null;
}
export async function rugCheck(mint) {
  return json(`https://api.rugcheck.xyz/v1/tokens/${mint}/report`);
}
export async function solUsd() {
  const p = await marketFor("So11111111111111111111111111111111111111112");
  const n = Number(p?.priceUsd);
  if (!n || !Number.isFinite(n)) throw new Error("SOL/USD price unavailable");
  return n;
}

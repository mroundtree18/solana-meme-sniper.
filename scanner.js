import WebSocket from "ws";
import { db } from "./db.js";
import { marketFor, rugCheck } from "./market.js";
import { notify } from "./notify.js";
import { buy } from "./trader.js";

const seen = new Set();
const trusted = new Set((process.env.TRUSTED_INFLUENCERS||"").split(",").map(x=>x.trim().toLowerCase()).filter(Boolean));
const mentionCounts = new Map();

function score(mint, market, socialCount) {
  const liquidity = Number(market.liquidity?.usd || 0);
  const volume1h = Number(market.volume?.h1 || 0);
  const buys5m = Number(market.txns?.m5?.buys || 0);
  const sells5m = Number(market.txns?.m5?.sells || 0);
  const change5m = Number(market.priceChange?.m5 || 0);
  return Math.min(100,
    Math.min(25, socialCount*5) +
    Math.min(15, socialCount>=3 ? 15 : socialCount*5) +
    (volume1h>=10000?20:volume1h>=3000?12:0) +
    (liquidity>=25000?15:liquidity>=10000?10:0) +
    (change5m>0 && buys5m>sells5m?15:0) +
    (buys5m>=10?10:buys5m>=3?5:0)
  );
}
async function evaluate(mint, source="launch") {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint) || seen.has(mint)) return;
  seen.add(mint);
  try {
    const market = await marketFor(mint);
    if (!market) return;
    const liquidity = Number(market.liquidity?.usd || 0);
    if (liquidity < Number(process.env.MIN_LIQUIDITY_USD||10000)) return;

    const report = await rugCheck(mint);
    if (!report || typeof report.score !== "number") return;
    const risks = report.risks || [];
    const critical = risks.some(r => ["danger","critical"].includes(String(r.level).toLowerCase()));
    if (critical || report.score > Number(process.env.MAX_RUGCHECK_SCORE||100)) return;

    const socialCount = mentionCounts.get(mint)||0;
    const s = score(mint, market, socialCount);
    db.prepare(`INSERT INTO candidates(mint,symbol,score,liquidity,status,first_seen,updated_at,raw)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(mint) DO UPDATE SET score=excluded.score,liquidity=excluded.liquidity,updated_at=excluded.updated_at,raw=excluded.raw`)
      .run(mint, market.baseToken?.symbol||"?", s, liquidity, "screened", Date.now(), Date.now(), JSON.stringify({source, reportScore:report.score}));
    if (s >= Number(process.env.MIN_SCORE||75)) {
      const msg = `SNIPER CANDIDATE ${market.baseToken?.symbol||""}\nScore: ${s}/100\nLiquidity: $${Math.round(liquidity)}\nMint: ${mint}\nhttps://dexscreener.com/solana/${mint}`;
      await notify(msg);
      await buy(mint, market, s);
    }
  } catch (e) {
    console.error("Candidate evaluation:", mint, e.message);
  }
}
async function scanX() {
  if (!process.env.X_BEARER_TOKEN) return;
  const query = process.env.X_QUERY || "(solana meme OR pumpfun) -is:retweet";
  const params = new URLSearchParams({query, max_results:"100", expansions:"author_id", "tweet.fields":"author_id,public_metrics", "user.fields":"username"});
  const r = await fetch(`https://api.x.com/2/tweets/search/recent?${params}`, {
    headers:{Authorization:`Bearer ${process.env.X_BEARER_TOKEN}`}, signal:AbortSignal.timeout(12000)
  });
  if (!r.ok) throw new Error(`X API ${r.status}`);
  const data = await r.json();
  const users = new Map((data.includes?.users||[]).map(u=>[u.id,u.username?.toLowerCase()]));
  for (const post of data.data||[]) {
    const author = users.get(post.author_id);
    const matches = post.text.match(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g)||[];
    for (const mint of matches) {
      mentionCounts.set(mint,(mentionCounts.get(mint)||0)+1+(trusted.has(author)?3:0));
      await evaluate(mint,"x");
    }
  }
}
export function startScanner() {
  const url = process.env.PUMPPORTAL_API_KEY
    ? `wss://pumpportal.fun/api/data?api-key=${process.env.PUMPPORTAL_API_KEY}`
    : "wss://pumpportal.fun/api/data";
  let ws;
  const connect = () => {
    ws = new WebSocket(url);
    ws.on("open", () => {
      console.log("PumpPortal connected");
      ws.send(JSON.stringify({method:"subscribeNewToken"}));
      ws.send(JSON.stringify({method:"subscribeMigration"}));
    });
    ws.on("message", async raw => {
      try {
        const event = JSON.parse(raw.toString());
        if (event.mint) await evaluate(event.mint,"pumpportal");
      } catch(e) { console.error("Feed message:",e.message); }
    });
    ws.on("close",()=>setTimeout(connect,5000));
    ws.on("error",e=>console.error("PumpPortal:",e.message));
  };
  connect();
  scanX().catch(e=>console.error("X scan:",e.message));
  setInterval(()=>scanX().catch(e=>console.error("X scan:",e.message)),60000);
  setInterval(async()=>{
    const rows = db.prepare("SELECT mint FROM candidates WHERE status='screened' ORDER BY updated_at DESC LIMIT 100").all();
    for (const r of rows) await evaluate(r.mint,"refresh");
  },120000);
}

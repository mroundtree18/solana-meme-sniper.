import { Keypair, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { db, getState, setState, logTrade } from "./db.js";
import { marketFor, solUsd } from "./market.js";
import { notify } from "./notify.js";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const key = process.env.BS58_PRIVATE_KEY;
const wallet = key ? Keypair.fromSecretKey(bs58.decode(key)) : null;
const live = () => process.env.LIVE_TRADING_ENABLED === "true";
const auto = () => process.env.AUTO_BUY === "true";
const api = "https://api.jup.ag/swap/v2";
const headers = () => ({ "x-api-key": process.env.JUPITER_API_KEY || "" });

function dailyPnl() {
  const day = new Date(); day.setUTCHours(0,0,0,0);
  return Number(db.prepare("SELECT COALESCE(SUM(realized_pnl),0) n FROM positions WHERE closed_at>=?").get(day.getTime()).n);
}
function riskAllowed() {
  if (getState("paused", false)) return false;
  if (dailyPnl() <= -Number(process.env.MAX_DAILY_LOSS_USD||15)) {
    setState("paused", true);
    notify("KILL SWITCH: daily realized loss limit reached. New buys paused.");
    return false;
  }
  const open = db.prepare("SELECT COUNT(*) n FROM positions WHERE status='open'").get().n;
  return open < Number(process.env.MAX_OPEN_POSITIONS||5);
}
async function swap(inputMint, outputMint, amount) {
  if (!wallet) throw new Error("No dedicated trading wallet configured");
  if (!process.env.JUPITER_API_KEY) throw new Error("Missing Jupiter API key");
  const q = new URLSearchParams({
    inputMint, outputMint, amount:String(amount),
    taker:wallet.publicKey.toBase58(),
    maxSlippageBps:String(process.env.MAX_SLIPPAGE_BPS||150)
  });
  const orderRes = await fetch(`${api}/order?${q}`, {headers:headers(),signal:AbortSignal.timeout(15000)});
  if (!orderRes.ok) throw new Error(`Jupiter order ${orderRes.status}`);
  const order = await orderRes.json();
  if (!order.transaction || !order.requestId) throw new Error(order.errorMessage||"No Jupiter transaction");
  const tx = VersionedTransaction.deserialize(Buffer.from(order.transaction,"base64"));
  const message = tx.message;
  const feePayer = message.staticAccountKeys?.[0]?.toBase58();
  if (feePayer !== wallet.publicKey.toBase58()) throw new Error("Unexpected transaction fee payer");
  tx.sign([wallet]);
  const executeRes = await fetch(`${api}/execute`, {
    method:"POST", headers:{...headers(),"content-type":"application/json"},
    body:JSON.stringify({signedTransaction:Buffer.from(tx.serialize()).toString("base64"),requestId:order.requestId}),
    signal:AbortSignal.timeout(30000)
  });
  const result = await executeRes.json();
  if (!executeRes.ok || result.status !== "Success") throw new Error(result.error||"Swap failed");
  return {signature:result.signature, inputAmount:result.totalInputAmount, outputAmount:result.totalOutputAmount, order};
}
export async function buy(mint, market, score) {
  if (!auto() || !live()) {
    await notify(`PAPER BUY ALERT\n${market.baseToken?.symbol||mint}\nScore ${score}/100\nNo funds moved. Enable live trading only after testing.`);
    return;
  }
  if (!riskAllowed()) return;
  const usd = Number(process.env.MAX_BUY_USD||10);
  const solPrice = await solUsd();
  const lamports = Math.floor((usd/solPrice)*1e9);
  const before = await marketFor(mint);
  if (!before || Number(before.liquidity?.usd||0)<Number(process.env.MIN_LIQUIDITY_USD||10000)) throw new Error("Liquidity gate failed at execution");
  const result = await swap(SOL_MINT,mint,lamports);
  const entryPrice = Number(before.priceUsd||0);
  db.prepare(`INSERT OR REPLACE INTO positions(mint,symbol,status,entry_usd,token_amount,entry_price,last_price,peak_price,opened_at,buy_signature)
    VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .run(mint,market.baseToken?.symbol||"?", "open", usd, result.outputAmount, entryPrice, entryPrice, entryPrice, Date.now(), result.signature);
  logTrade({mint,side:"buy",usd_value:usd,token_amount:result.outputAmount,price:entryPrice,signature:result.signature,status:"confirmed",created_at:Date.now(),note:"Jupiter v2"});
  await notify(`BUY CONFIRMED\n${market.baseToken?.symbol||mint}\nSpend approx $${usd}\nTx: https://solscan.io/tx/${result.signature}`);
}
export async function sellPosition(pos, fraction=1, reason="exit") {
  if (!live() || !wallet) {
    await notify(`PAPER SELL SIGNAL\n${pos.symbol} ${reason}\nNo funds moved.`);
    return;
  }
  const amount = BigInt(pos.token_amount);
  const sellAmount = (amount*BigInt(Math.round(fraction*10000)))/10000n;
  if (sellAmount <= 0n) return;
  const result = await swap(pos.mint,SOL_MINT,sellAmount.toString());
  const m = await marketFor(pos.mint);
  const exitPrice = Number(m?.priceUsd||pos.last_price||0);
  const entry = Number(pos.entry_price||0);
  const pnl = entry>0 ? (exitPrice-entry)/entry*Number(pos.entry_usd||0)*fraction : 0;
  logTrade({mint:pos.mint,side:"sell",usd_value:Number(pos.entry_usd||0)*fraction,token_amount:sellAmount.toString(),price:exitPrice,signature:result.signature,status:"confirmed",created_at:Date.now(),note:reason});
  if (fraction >= 0.999) {
    db.prepare("UPDATE positions SET status='closed',closed_at=?,realized_pnl=?,sell_signature=? WHERE mint=?")
      .run(Date.now(),pnl,result.signature,pos.mint);
  } else {
    db.prepare("UPDATE positions SET token_amount=?,entry_usd=entry_usd-?,tp1_done=1,realized_pnl=realized_pnl+? WHERE mint=?")
      .run((amount-sellAmount).toString(),Number(pos.entry_usd)*fraction,pnl,pos.mint);
  }
  await notify(`SELL CONFIRMED\n${pos.symbol}\nReason: ${reason}\nApprox P/L: $${pnl.toFixed(2)}\nTx: https://solscan.io/tx/${result.signature}`);
}
export async function monitorPositions() {
  const rows = db.prepare("SELECT * FROM positions WHERE status='open'").all();
  for (const pos of rows) {
    try {
      const m = await marketFor(pos.mint);
      if (!m) { await notify(`EXIT WARNING: no market data for ${pos.symbol}`); continue; }
      const price = Number(m.priceUsd||0);
      if (!price || !pos.entry_price) continue;
      const peak = Math.max(Number(pos.peak_price||price),price);
      db.prepare("UPDATE positions SET last_price=?,peak_price=? WHERE mint=?").run(price,peak,pos.mint);
      const change = (price/Number(pos.entry_price)-1)*100;
      const trail = (price/peak-1)*100;
      if (!pos.tp1_done && change >= Number(process.env.TAKE_PROFIT_1_PCT||30)) {
        await sellPosition(pos, Number(process.env.TAKE_PROFIT_1_SELL_PCT||50)/100, "take-profit-1");
      } else if (change >= Number(process.env.TAKE_PROFIT_2_PCT||60) ||
                 change <= -Number(process.env.STOP_LOSS_PCT||15) ||
                 (peak>Number(pos.entry_price) && trail <= -Number(process.env.TRAILING_STOP_PCT||20))) {
        await sellPosition(pos,1, change<0?"stop-loss": "take-profit-or-trailing-stop");
      }
    } catch(e) { console.error("Position monitor:",pos.mint,e.message); }
  }
}

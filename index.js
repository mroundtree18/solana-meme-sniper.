import "dotenv/config";
import express from "express";
import basicAuth from "express-basic-auth";
import { db, getState, setState } from "./db.js";
import { startScanner } from "./scanner.js";
import { monitorPositions } from "./trader.js";
import { notify } from "./notify.js";

const app = express();
app.use(express.json({limit:"20kb"}));
const user = process.env.DASHBOARD_USER || "admin";
const pass = process.env.DASHBOARD_PASSWORD;
if (!pass || pass.length < 20) {
  console.error("Set DASHBOARD_PASSWORD to a strong value of at least 20 characters.");
  process.exit(1);
}
app.use(basicAuth({users:{[user]:pass}, challenge:true}));
app.use(express.static("public"));

app.get("/health",(req,res)=>res.json({ok:true,paused:getState("paused",false),live:process.env.LIVE_TRADING_ENABLED==="true"}));
app.get("/api/status",(req,res)=>{
  const open=db.prepare("SELECT * FROM positions WHERE status='open' ORDER BY opened_at DESC").all();
  const day=new Date(); day.setUTCHours(0,0,0,0);
  const pnl=db.prepare("SELECT COALESCE(SUM(realized_pnl),0) n FROM positions WHERE closed_at>=?").get(day.getTime()).n;
  res.json({paused:getState("paused",false),live:process.env.LIVE_TRADING_ENABLED==="true",autoBuy:process.env.AUTO_BUY==="true",openPositions:open,dailyRealizedPnl:pnl, candidates:db.prepare("SELECT * FROM candidates ORDER BY updated_at DESC LIMIT 30").all(),trades:db.prepare("SELECT * FROM trades ORDER BY created_at DESC LIMIT 30").all()});
});
app.post("/api/pause",(req,res)=>{setState("paused",true);res.json({ok:true,paused:true});});
app.post("/api/resume",(req,res)=>{setState("paused",false);res.json({ok:true,paused:false});});
app.post("/api/kill",(req,res)=>{setState("paused",true);setState("kill",true);res.json({ok:true,paused:true,kill:true});notify("EMERGENCY KILL SWITCH ACTIVATED");});

const port=Number(process.env.PORT||3000);
app.listen(port,"0.0.0.0",()=>console.log(`Dashboard listening on ${port}`));
startScanner();
setInterval(()=>monitorPositions().catch(e=>console.error(e)),Number(process.env.POLL_SECONDS||15)*1000);

// Telegram commands: /status, /pause, /resume, /kill
async function pollTelegram() {
  const token=process.env.TELEGRAM_BOT_TOKEN, chat=process.env.TELEGRAM_CHAT_ID;
  if(!token||!chat) return;
  let offset=0;
  while(true) {
    try {
      const r=await fetch(`https://api.telegram.org/bot${token}/getUpdates?timeout=25&offset=${offset}`);
      const data=await r.json();
      for(const u of data.result||[]) {
        offset=u.update_id+1;
        const msg=u.message;
        if(String(msg?.chat?.id)!==String(chat)) continue;
        const cmd=(msg.text||"").trim().split(/\s+/)[0];
        if(cmd==="/pause") {setState("paused",true);await notify("Trading paused.");}
        if(cmd==="/resume") {setState("paused",false);setState("kill",false);await notify("Trading resumed. Live setting remains controlled by server environment.");}
        if(cmd==="/kill") {setState("paused",true);setState("kill",true);await notify("Emergency kill switch active.");}
        if(cmd==="/status") {
          const n=db.prepare("SELECT COUNT(*) n FROM positions WHERE status='open'").get().n;
          await notify(`Status: ${getState("paused",false)?"PAUSED":"RUNNING"}\nOpen positions: ${n}\nLive: ${process.env.LIVE_TRADING_ENABLED==="true"}`);
        }
      }
    } catch(e) { console.error("Telegram polling:",e.message); await new Promise(r=>setTimeout(r,5000)); }
  }
}
pollTelegram();

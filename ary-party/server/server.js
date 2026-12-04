const http = require("http");
const WebSocket = require("ws");
const crypto = require("crypto");

const PORT = process.env.PORT || 8080;
const rooms = new Map();
const server = http.createServer((req,res) => {
  if (req.url === "/health") { res.writeHead(200,{"content-type":"application/json"}); return res.end(JSON.stringify({ok:true,service:"ary-party"})); }
  res.writeHead(200,{"content-type":"text/plain"}); res.end("ARY Party signaling server");
});
const wss = new WebSocket.Server({server});
const send = (ws,obj) => { if(ws.readyState===WebSocket.OPEN) ws.send(JSON.stringify(obj)); };
function cleanRoom(code){return String(code||"").toUpperCase().replace(/[^A-Z0-9]/g,"").slice(0,8);}
function broadcast(room,obj,except=null){for(const p of room.peers)if(p!==except)send(p,obj);}
wss.on("connection", ws => {
  ws.id = crypto.randomUUID(); ws.room = null; ws.role = "guest"; ws.isAlive = true;
  ws.on("pong",()=>ws.isAlive=true);
  ws.on("message", raw => {
    let msg; try { msg=JSON.parse(raw.toString()); } catch { return send(ws,{type:"error",message:"Invalid message."}); }
    if(msg.type==="join"){
      const code=cleanRoom(msg.room);
      if(code.length!==6) return send(ws,{type:"error",message:"Room code must be six characters."});
      let room=rooms.get(code);
      if(!room){ if(msg.role!=="host") return send(ws,{type:"error",message:"Room not found. Ask your friend to create it first."}); room={peers:new Set(),host:null,state:null}; rooms.set(code,room); }
      if(room.peers.size>=2) return send(ws,{type:"error",message:"This room is full."});
      if(msg.role==="host" && room.host && room.host.readyState===WebSocket.OPEN) return send(ws,{type:"error",message:"This room already has a host."});
      ws.room=code; ws.role=msg.role==="host"?"host":"guest"; room.peers.add(ws);
      if(ws.role==="host")room.host=ws;
      send(ws,{type:"joined",state:room.state});
      broadcast(room,{type:"peer",joined:true},ws);
      return;
    }
    const room=ws.room && rooms.get(ws.room);
    if(!room)return send(ws,{type:"error",message:"Join a room first."});
    if(msg.type==="sync"){
      if(ws.role!=="host")return;
      const s=msg.state||{};
      if(typeof s.time!=="number"||!Number.isFinite(s.time))return;
      room.state={time:Math.max(0,s.time),paused:!!s.paused,rate:1,sentAt:Date.now()};
      broadcast(room,{type:"sync",state:room.state},ws);
    } else if(msg.type==="chat"){
      const message=String(msg.message||"").trim().slice(0,500);
      if(!message)return;
      broadcast(room,{type:"chat",name:ws.role==="host"?"Host":"Friend",message,at:Date.now()});
    }
  });
  ws.on("close",()=>{
    const room=ws.room && rooms.get(ws.room); if(!room)return;
    room.peers.delete(ws);
    if(room.host===ws)room.host=null;
    broadcast(room,{type:"peer",joined:false});
    if(room.peers.size===0)rooms.delete(ws.room);
  });
});
const heartbeat=setInterval(()=>{wss.clients.forEach(ws=>{if(!ws.isAlive){ws.terminate();return;}ws.isAlive=false;ws.ping();});},30000);
wss.on("close",()=>clearInterval(heartbeat));
server.listen(PORT,()=>console.log(`ARY Party server listening on ${PORT}`));
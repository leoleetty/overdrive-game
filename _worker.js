const encoder=new TextEncoder();
const cookieName='__Host-overdrive';
const DAY=86400000, TTL=30*DAY;
const counts=[7,10,12,13,15,18,19,20,22,24,26,30,34,38,42,48,56,4,3,4,5,5,6,20,38];
const hex=b=>Array.from(new Uint8Array(b),x=>x.toString(16).padStart(2,'0')).join('');
const random=(n=32)=>hex(crypto.getRandomValues(new Uint8Array(n)));
const hash=async s=>hex(await crypto.subtle.digest('SHA-256',encoder.encode(s)));
const unhex=s=>Uint8Array.from(s.match(/../g),x=>parseInt(x,16));
async function passwordHash(p,salt){const key=await crypto.subtle.importKey('raw',encoder.encode(p),'PBKDF2',false,['deriveBits']);return hex(await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt:unhex(salt),iterations:100000},key,256));}
function equal(a,b){if(typeof a!=='string'||typeof b!=='string'||a.length!==b.length)return false;let d=0;for(let i=0;i<a.length;i++)d|=a.charCodeAt(i)^b.charCodeAt(i);return d===0;}
function reply(data,status=200,extra={}){return new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...extra}});}
const fail=(message,status=400)=>reply({error:message},status);
const cookie=(token,age)=>`${cookieName}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`;
function tokenOf(req){return (req.headers.get('Cookie')||'').split(';').map(s=>s.trim()).find(s=>s.startsWith(cookieName+'='))?.slice(cookieName.length+1)||'';}
async function auth(db,req){const token=tokenOf(req);if(!/^[a-f0-9]{64}$/.test(token))return null;return db.prepare('SELECT u.id,u.username FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?').bind(await hash(token),Date.now()).first();}
async function newSession(db,user,req){const token=random();const old=tokenOf(req);if(/^[a-f0-9]{64}$/.test(old))await db.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await hash(old)).run();await db.prepare('INSERT INTO sessions VALUES (?,?,?)').bind(await hash(token),user.id,Date.now()+TTL).run();return reply({user:{username:user.username}},200,{'Set-Cookie':cookie(token,TTL/1000)});}
async function rate(db,key,max,windowMs){let now=Date.now(),bucket=Math.floor(now/windowMs);let r=await db.prepare('INSERT INTO rate_limits VALUES (?,1,?) ON CONFLICT(key) DO UPDATE SET count=count+1 RETURNING count').bind(key+':'+bucket,(bucket+1)*windowMs).first();return r.count<=max;}
function stageMode(stage,mode){return Number.isInteger(stage)&&stage>=0&&stage<counts.length&&(mode==='normal'||mode==='ex');}
// Preserve the original D1 runs table and all existing scores. The new table is created automatically.
async function ensureGodRuns(db){await db.prepare(`CREATE TABLE IF NOT EXISTS runs_god (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), stage INTEGER NOT NULL CHECK(stage BETWEEN 12 AND 14), mode TEXT NOT NULL CHECK(mode IN ('normal','ex')), started_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0)`).run();}
async function ensureImpossibleRuns(db){await db.prepare(`CREATE TABLE IF NOT EXISTS runs_impossible (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), stage INTEGER NOT NULL CHECK(stage BETWEEN 15 AND 16), mode TEXT NOT NULL CHECK(mode IN ('normal','ex')), started_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0)`).run();}
async function ensureTrainingRuns(db){await db.prepare(`CREATE TABLE IF NOT EXISTS runs_training (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), stage INTEGER NOT NULL CHECK(stage BETWEEN 17 AND 22), mode TEXT NOT NULL CHECK(mode IN ('normal','ex')), started_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0)`).run();}
async function ensureGlitchRuns(db){await db.prepare(`CREATE TABLE IF NOT EXISTS runs_glitch (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), stage INTEGER NOT NULL CHECK(stage BETWEEN 23 AND 24), mode TEXT NOT NULL CHECK(mode IN ('normal','ex')), started_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0)`).run();}
let socialSchema;
function ensureSocial(db){if(!socialSchema)socialSchema=db.batch([
 db.prepare('CREATE TABLE IF NOT EXISTS online_presence (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, seen_at INTEGER NOT NULL, activity TEXT NOT NULL)'),
 db.prepare('CREATE INDEX IF NOT EXISTS online_presence_seen ON online_presence(seen_at)'),
 db.prepare('CREATE TABLE IF NOT EXISTS online_chat (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL REFERENCES users(id), message TEXT NOT NULL, created_at INTEGER NOT NULL)'),
 db.prepare('CREATE TABLE IF NOT EXISTS online_private_chat (id INTEGER PRIMARY KEY AUTOINCREMENT, sender_id TEXT NOT NULL REFERENCES users(id), recipient_id TEXT NOT NULL REFERENCES users(id), message TEXT NOT NULL, created_at INTEGER NOT NULL)'),
 db.prepare('CREATE INDEX IF NOT EXISTS online_private_sender ON online_private_chat(sender_id,id DESC)'),
 db.prepare('CREATE INDEX IF NOT EXISTS online_private_recipient ON online_private_chat(recipient_id,id DESC)')
 ]).catch(e=>{socialSchema=null;throw e});return socialSchema;}
// Live spectator relay, using the existing D1 binding (no new service required).
let liveSchema;
function ensureLive(db){if(!liveSchema)liveSchema=db.batch([
 db.prepare('CREATE TABLE IF NOT EXISTS live_sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, target_id TEXT, snapshot TEXT, seen_at INTEGER NOT NULL)'),
 db.prepare('CREATE INDEX IF NOT EXISTS live_user ON live_sessions(user_id,seen_at)'),
 db.prepare('CREATE INDEX IF NOT EXISTS live_target ON live_sessions(target_id,seen_at)')
]).catch(e=>{liveSchema=null;throw e});return liveSchema;}
const LIVE_TTL=8000;
function validFrame(f){
 if(!f||!stageMode(f.stage,f.mode)||!['play','pause'].includes(f.activity)||!f.p||typeof f.p!=='object')return false;
 const numeric=['x','y','w','h','vx','vy','face','dash','dashDir','wallLock','hitCD','dashCharges','dashRecharge','stun'];
 if(!numeric.every(k=>typeof f.p[k]==='number'&&Number.isFinite(f.p[k])&&Math.abs(f.p[k])<1e7))return false;
 if(f.p.w!==30||![18,34].includes(f.p.h)||![-1,1].includes(f.p.face)||![-1,1].includes(f.p.dashDir))return false;
 if(!['ground','slide','landStun'].every(k=>typeof f.p[k]==='boolean'))return false;
 if(!['cam','elapsed','hits','falls','cp','wall','shake','flash','msgT'].every(k=>typeof f[k]==='number'&&Number.isFinite(f[k])&&Math.abs(f[k])<1e8))return false;
 return typeof f.msg==='string'&&f.msg.length<=100&&typeof f.run==='string'&&/^[a-f0-9]{16}$/.test(f.run)&&[f.orbs,f.shafts].every(a=>Array.isArray(a)&&a.length<=200&&a.every(x=>typeof x==='boolean'));
}
async function viewerCount(db,id,now){const row=await db.prepare('SELECT COUNT(DISTINCT l.user_id) AS n FROM live_sessions l JOIN sessions s ON s.token_hash=l.token_hash AND s.user_id=l.user_id WHERE l.target_id=? AND l.user_id<>? AND l.seen_at>? AND s.expires_at>?').bind(id,id,now-LIVE_TTL,now).first();return Number(row.n)||0;}
async function body(req){if(!req.headers.get('Content-Type')?.startsWith('application/json'))throw new Error('body');const raw=await req.text();if(raw.length>4096)throw new Error('body');const value=JSON.parse(raw);if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('body');return value;}
export default {async fetch(req,env,ctx){const url=new URL(req.url);if(!url.pathname.startsWith('/api/'))return env.ASSETS.fetch(req);if(!env.DB)return fail('D1 DB 연결이 필요합니다.',503);const db=env.DB,path=url.pathname,method=req.method;try{
 if(method==='POST'&&req.headers.get('Origin')!==url.origin)return fail('잘못된 요청 출처입니다.',403);
 if(path==='/api/me'&&method==='GET'){const u=await auth(db,req);return reply({user:u?{username:u.username}:null});}
 if((path==='/api/register'||path==='/api/login')&&method==='POST'){
  const ip=await hash(req.headers.get('CF-Connecting-IP')||'unknown');const register=path.endsWith('register');
  if(!await rate(db,'auth:'+ip,20,600000))return fail('로그인 요청이 너무 많습니다. 10분 후 다시 시도하세요.',429);
  const b=await body(req);let username=typeof b.username==='string'?b.username.trim():'';const p=b.password;
  if(!/^[A-Za-z0-9_가-힣]{3,20}$/.test(username)||typeof p!=='string'||p.length<8||p.length>128)return fail('아이디 3~20자(한글/영문/숫자/_), 비밀번호 8~128자를 입력하세요.');
  if(!await rate(db,'account:'+await hash(username.toLowerCase()),10,600000))return fail('잠시 후 다시 시도하세요.',429);
  if(register){if(await db.prepare('SELECT id FROM users WHERE username=?').bind(username).first())return fail('이미 사용 중인 아이디입니다.',409);const salt=random(16),id=random(16),ph=await passwordHash(p,salt);let result=await db.prepare('INSERT INTO users VALUES (?,?,?,?,?) ON CONFLICT(username) DO NOTHING').bind(id,username,salt,ph,Date.now()).run();if(!result.meta.changes)return fail('이미 사용 중인 아이디입니다.',409);return newSession(db,{id,username},req);}
  const u=await db.prepare('SELECT * FROM users WHERE username=?').bind(username).first();const ph=await passwordHash(p,u?.salt||'00000000000000000000000000000000');if(!u||!equal(ph,u.password_hash))return fail('아이디 또는 비밀번호가 틀렸습니다.',401);return newSession(db,u,req);
 }
 if(path==='/api/logout'&&method==='POST'){const t=tokenOf(req);if(/^[a-f0-9]{64}$/.test(t))await db.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await hash(t)).run();return reply({ok:true},200,{'Set-Cookie':cookie('',0)});}
 if(path==='/api/progress'&&method==='GET'){
  const u=await auth(db,req);if(!u)return fail('로그인이 필요합니다.',401);
  const rows=await db.prepare('SELECT stage,mode,best_ms,last_ms FROM scores WHERE user_id=? ORDER BY stage,mode').bind(u.id).all();return reply({records:rows.results});
 }
 if(path==='/api/live'&&method==='POST'){
  const u=await auth(db,req);if(!u)return fail('로그인이 필요합니다.',401);const b=await body(req),now=Date.now();await ensureLive(db);
  // Read-only fast polling: authenticated watchers refresh their relay presence separately.
  if(b.action==='watch'&&b.heartbeat===false){
   if(typeof b.target!=='string'||! /^[A-Za-z0-9_가-힣]{3,20}$/.test(b.target))return fail('관전할 아이디를 선택하세요.');
   const live=await db.prepare('SELECT l.snapshot,l.seen_at FROM users u JOIN live_sessions l ON l.user_id=u.id JOIN sessions s ON s.token_hash=l.token_hash AND s.user_id=l.user_id WHERE u.username=? AND u.id<>? AND l.snapshot IS NOT NULL AND l.seen_at>? AND s.expires_at>? ORDER BY l.seen_at DESC,l.token_hash DESC LIMIT 1').bind(b.target,u.id,now-LIVE_TTL,now).first();
   return reply({target:b.target,frame:live?JSON.parse(live.snapshot):null,stamp:live?.seen_at??null});
  }
  const token=await hash(tokenOf(req));
  if(b.action==='leave'){await db.prepare('DELETE FROM live_sessions WHERE token_hash=?').bind(token).run();return reply({ok:true});}
  let target=null,frame=null;
  if(b.action==='publish'){if(!validFrame(b.frame))return fail('잘못된 관전 데이터입니다.');frame=JSON.stringify(b.frame);}
  else if(b.action==='watch'){
   if(typeof b.target!=='string'||! /^[A-Za-z0-9_가-힣]{3,20}$/.test(b.target))return fail('관전할 아이디를 선택하세요.');
   target=await db.prepare('SELECT id,username FROM users WHERE username=?').bind(b.target).first();if(!target||target.id===u.id)return fail('관전할 수 없는 플레이어입니다.',404);
  }else return fail('잘못된 관전 요청입니다.');
  // One relay row per authenticated session; a switch between play and watch replaces it.
  await db.prepare('INSERT INTO live_sessions(token_hash,user_id,target_id,snapshot,seen_at) VALUES (?,?,?,?,?) ON CONFLICT(token_hash) DO UPDATE SET target_id=excluded.target_id,snapshot=excluded.snapshot,seen_at=excluded.seen_at WHERE live_sessions.seen_at<=excluded.seen_at-150 OR live_sessions.target_id IS NOT excluded.target_id OR (live_sessions.snapshot IS NULL)<>(excluded.snapshot IS NULL)').bind(token,u.id,target?.id??null,frame,now).run();
  if(Math.random()<.005)ctx.waitUntil(db.prepare('DELETE FROM live_sessions WHERE seen_at<?').bind(now-DAY).run().catch(()=>{}));
  if(!target)return reply({viewers:await viewerCount(db,u.id,now)});
  const live=await db.prepare('SELECT l.snapshot,l.seen_at FROM live_sessions l JOIN sessions s ON s.token_hash=l.token_hash AND s.user_id=l.user_id WHERE l.user_id=? AND l.snapshot IS NOT NULL AND l.seen_at>? AND s.expires_at>? ORDER BY l.seen_at DESC,l.token_hash DESC LIMIT 1').bind(target.id,now-LIVE_TTL,now).first();
  return reply({target:target.username,frame:live?JSON.parse(live.snapshot):null,stamp:live?.seen_at??null,viewers:await viewerCount(db,target.id,now)});
 }
 if(path==='/api/social'&&method==='POST'){
  const u=await auth(db,req);if(!u)return fail('로그인이 필요합니다.',401);const b=await body(req),now=Date.now();
  if(!await rate(db,'social:'+u.id,60,60000))return fail('접속 갱신 요청이 너무 많습니다.',429);
  await ensureSocial(db);let activity='lobby';if(stageMode(b.stage,b.mode)&&b.activity==='play')activity='play:'+b.stage+':'+b.mode;else if(b.activity==='pause'&&stageMode(b.stage,b.mode))activity='pause:'+b.stage+':'+b.mode;else if(b.activity==='watch')activity='watch';
  const token=await hash(tokenOf(req));
  const results=await db.batch([
   db.prepare('INSERT INTO online_presence(token_hash,user_id,seen_at,activity) VALUES (?,?,?,?) ON CONFLICT(token_hash) DO UPDATE SET seen_at=excluded.seen_at,activity=excluded.activity').bind(token,u.id,now,activity),
   db.prepare(`SELECT u.username,p.activity FROM online_presence p JOIN sessions s ON s.token_hash=p.token_hash AND s.user_id=p.user_id JOIN users u ON u.id=p.user_id WHERE p.seen_at>? AND s.expires_at>? AND p.token_hash=(SELECT p2.token_hash FROM online_presence p2 JOIN sessions s2 ON s2.token_hash=p2.token_hash AND s2.user_id=p2.user_id WHERE p2.user_id=p.user_id AND p2.seen_at>? AND s2.expires_at>? ORDER BY p2.seen_at DESC,p2.token_hash DESC LIMIT 1) ORDER BY u.username COLLATE NOCASE`).bind(now-45000,now,now-45000,now),
   db.prepare('SELECT c.id,u.username,c.message,c.created_at FROM online_chat c JOIN users u ON u.id=c.user_id ORDER BY c.id DESC LIMIT 60'),
   db.prepare('SELECT stage,mode,best_ms,last_ms FROM scores WHERE user_id=? ORDER BY stage,mode').bind(u.id),
   db.prepare('SELECT c.id,s.username,r.username AS recipient,c.message,c.created_at FROM online_private_chat c JOIN users s ON s.id=c.sender_id JOIN users r ON r.id=c.recipient_id WHERE c.sender_id=? OR c.recipient_id=? ORDER BY c.id DESC LIMIT 150').bind(u.id,u.id)
  ]);
  if(Math.random()<.025)ctx.waitUntil(db.batch([db.prepare('DELETE FROM online_presence WHERE seen_at<?').bind(now-DAY),db.prepare('DELETE FROM online_chat WHERE id < (SELECT COALESCE(MAX(id),0)-1000 FROM online_chat)'),db.prepare('DELETE FROM rate_limits WHERE expires_at<?').bind(now)]).catch(()=>{}));
  return reply({players:results[1].results,messages:results[2].results.reverse(),records:results[3].results,privateMessages:results[4].results.reverse()});
 }
 if(path==='/api/chat'&&method==='POST'){
  const u=await auth(db,req);if(!u)return fail('로그인이 필요합니다.',401);const b=await body(req);const message=typeof b.message==='string'?b.message.trim().replace(/[\r\n\t]+/g,' '):'';
  if(!message||Array.from(message).length>200||/[\u0000-\u001f\u007f]/.test(message))return fail('채팅은 1~200자까지 입력할 수 있습니다.');
  if(!await rate(db,'chat:'+u.id,8,30000))return fail('채팅이 너무 빠릅니다. 잠시 후 보내세요.',429);
  await ensureSocial(db);const channel=b.channel===undefined?'global':b.channel;
  if(channel==='global'){if(b.recipient!=null)return fail('전체 채팅에는 받는 사람을 지정할 수 없습니다.');await db.prepare('INSERT INTO online_chat(user_id,message,created_at) VALUES (?,?,?)').bind(u.id,message,Date.now()).run();}
  else if(channel==='private'){if(typeof b.recipient!=='string'||! /^[A-Za-z0-9_가-힣]{3,20}$/.test(b.recipient))return fail('받는 사람을 선택하세요.');const recipient=await db.prepare('SELECT id FROM users WHERE username=?').bind(b.recipient).first();if(!recipient)return fail('존재하지 않는 플레이어입니다.',404);if(recipient.id===u.id)return fail('자기 자신에게는 개인 채팅을 보낼 수 없습니다.');await db.prepare('INSERT INTO online_private_chat(sender_id,recipient_id,message,created_at) VALUES (?,?,?,?)').bind(u.id,recipient.id,message,Date.now()).run();}
  else return fail('잘못된 채팅 종류입니다.');return reply({ok:true});
 }
 if(path==='/api/leaderboard'&&method==='GET'){
  const stage=Number(url.searchParams.get('stage')),mode=url.searchParams.get('mode');if(!url.searchParams.has('stage')||!stageMode(stage,mode))return fail('잘못된 맵입니다.');
  const rows=await db.prepare('SELECT u.username,s.best_ms FROM scores s JOIN users u ON u.id=s.user_id WHERE s.stage=? AND s.mode=? ORDER BY s.best_ms,s.achieved_at,s.user_id LIMIT 30').bind(stage,mode).all();const u=await auth(db,req);let mine=null;if(u){mine=await db.prepare('SELECT best_ms,last_ms FROM scores WHERE user_id=? AND stage=? AND mode=?').bind(u.id,stage,mode).first();if(mine){const r=await db.prepare('SELECT COUNT(*)+1 AS rank FROM scores WHERE stage=? AND mode=? AND best_ms<?').bind(stage,mode,mine.best_ms).first();mine.rank=r.rank;}}return reply({rows:rows.results,mine});
 }
 if((path==='/api/start'||path==='/api/finish')&&method==='POST'){
  const u=await auth(db,req);if(!u)return fail('로그인이 필요합니다.',401);const b=await body(req);const now=Date.now();
  if(path==='/api/start'){
   if(!stageMode(b.stage,b.mode))return fail('잘못된 맵입니다.');if(!await rate(db,'start:'+u.id,120,600000))return fail('시작 요청이 너무 많습니다. 잠시 후 다시 시도하세요.',429);
   await ensureGodRuns(db);await ensureImpossibleRuns(db);await ensureTrainingRuns(db);await ensureGlitchRuns(db);const glitch=b.stage>=23,training=b.stage>=17&&!glitch,impossible=b.stage>=15&&b.stage<17,god=b.stage>=12&&b.stage<15,table=glitch?'runs_glitch':training?'runs_training':impossible?'runs_impossible':god?'runs_god':'runs',id=(glitch?'x':training?'t':impossible?'i':god?'g':'')+random();await db.prepare(`INSERT INTO ${table} VALUES (?,?,?,?,?,0)`).bind(id,u.id,b.stage,b.mode,now).run();
   // Periodic cleanup, outside the response path.
   if(Math.random()<.03)ctx.waitUntil(db.batch([db.prepare('DELETE FROM runs WHERE started_at<?').bind(now-DAY),db.prepare('DELETE FROM runs_god WHERE started_at<?').bind(now-DAY),db.prepare('DELETE FROM runs_impossible WHERE started_at<?').bind(now-DAY),db.prepare('DELETE FROM runs_training WHERE started_at<?').bind(now-DAY),db.prepare('DELETE FROM runs_glitch WHERE started_at<?').bind(now-DAY),db.prepare('DELETE FROM sessions WHERE expires_at<?').bind(now),db.prepare('DELETE FROM rate_limits WHERE expires_at<?').bind(now)]).catch(()=>{}));
   return reply({run:id});
  }
  if(typeof b.run!=='string'||! /^[gitx]?[a-f0-9]{64}$/.test(b.run))return fail('잘못된 도전 번호입니다.');
  const glitch=b.run.startsWith('x'),training=b.run.startsWith('t'),impossible=b.run.startsWith('i'),god=b.run.startsWith('g'),table=glitch?'runs_glitch':training?'runs_training':impossible?'runs_impossible':god?'runs_god':'runs';if(glitch)await ensureGlitchRuns(db);if(training)await ensureTrainingRuns(db);if(impossible)await ensureImpossibleRuns(db);if(god)await ensureGodRuns(db);const r=await db.prepare(`SELECT * FROM ${table} WHERE id=? AND user_id=?`).bind(b.run,u.id).first();if(!r)return fail('유효하지 않은 도전입니다.',409);if(r.used){const mine=await db.prepare('SELECT best_ms,last_ms FROM scores WHERE user_id=? AND stage=? AND mode=?').bind(u.id,r.stage,r.mode).first();if(!mine)return fail('저장된 기록이 없습니다.',409);const rank=await db.prepare('SELECT COUNT(*)+1 AS rank FROM scores WHERE stage=? AND mode=? AND best_ms<?').bind(r.stage,r.mode,mine.best_ms).first();return reply({time_ms:mine.last_ms,best_ms:mine.best_ms,rank:rank.rank,already_saved:true});}
  const ms=now-r.started_at;const lower=Math.floor((700+counts[r.stage]*900-110)/4000*1000);if(ms<lower||ms>DAY)return fail('기록 검증 실패: 너무 짧거나 만료된 도전입니다.',400);
  // Both statements run atomically; the unused ticket predicate prevents duplicate submissions.
  const result=await db.batch([db.prepare(`INSERT INTO scores(user_id,stage,mode,best_ms,last_ms,achieved_at) SELECT user_id,stage,mode,?,?,? FROM ${table} WHERE id=? AND user_id=? AND used=0 ON CONFLICT(user_id,stage,mode) DO UPDATE SET last_ms=excluded.last_ms,achieved_at=CASE WHEN excluded.best_ms<scores.best_ms THEN excluded.achieved_at ELSE scores.achieved_at END,best_ms=MIN(scores.best_ms,excluded.best_ms)`).bind(ms,ms,now,b.run,u.id),db.prepare(`UPDATE ${table} SET used=1 WHERE id=? AND user_id=? AND used=0`).bind(b.run,u.id)]);if(!result[1].meta.changes)return fail('이미 제출된 기록입니다.',409);
  const mine=await db.prepare('SELECT best_ms,last_ms FROM scores WHERE user_id=? AND stage=? AND mode=?').bind(u.id,r.stage,r.mode).first();const rank=await db.prepare('SELECT COUNT(*)+1 AS rank FROM scores WHERE stage=? AND mode=? AND best_ms<?').bind(r.stage,r.mode,mine.best_ms).first();return reply({time_ms:ms,best_ms:mine.best_ms,rank:rank.rank});
 }
 return fail('요청한 기능을 찾을 수 없습니다.',404);
 }catch(e){if(e instanceof SyntaxError||e.message==='body')return fail('잘못된 요청입니다.');console.error('OVERDRIVE API',e?.message);return fail('서버 오류: D1 설정 또는 서비스 상태를 확인하세요.',500);}}};

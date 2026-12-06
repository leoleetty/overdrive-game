const encoder=new TextEncoder();
const cookieName='__Host-overdrive';
const DAY=86400000, TTL=30*DAY;
const counts=[7,10,12,13,15,18,19,20,22,24,26,30,34,38,42];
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
 if(path==='/api/leaderboard'&&method==='GET'){
  const stage=Number(url.searchParams.get('stage')),mode=url.searchParams.get('mode');if(!url.searchParams.has('stage')||!stageMode(stage,mode))return fail('잘못된 맵입니다.');
  const rows=await db.prepare('SELECT u.username,s.best_ms FROM scores s JOIN users u ON u.id=s.user_id WHERE s.stage=? AND s.mode=? ORDER BY s.best_ms,s.achieved_at,s.user_id LIMIT 30').bind(stage,mode).all();const u=await auth(db,req);let mine=null;if(u){mine=await db.prepare('SELECT best_ms,last_ms FROM scores WHERE user_id=? AND stage=? AND mode=?').bind(u.id,stage,mode).first();if(mine){const r=await db.prepare('SELECT COUNT(*)+1 AS rank FROM scores WHERE stage=? AND mode=? AND best_ms<?').bind(stage,mode,mine.best_ms).first();mine.rank=r.rank;}}return reply({rows:rows.results,mine});
 }
 if((path==='/api/start'||path==='/api/finish')&&method==='POST'){
  const u=await auth(db,req);if(!u)return fail('로그인이 필요합니다.',401);const b=await body(req);const now=Date.now();
  if(path==='/api/start'){
   if(!stageMode(b.stage,b.mode))return fail('잘못된 맵입니다.');if(!await rate(db,'start:'+u.id,120,600000))return fail('시작 요청이 너무 많습니다. 잠시 후 다시 시도하세요.',429);
   await ensureGodRuns(db);const god=b.stage>=12,table=god?'runs_god':'runs',id=(god?'g':'')+random();await db.batch([db.prepare('DELETE FROM runs WHERE user_id=? AND used=0').bind(u.id),db.prepare('DELETE FROM runs_god WHERE user_id=? AND used=0').bind(u.id),db.prepare(`INSERT INTO ${table} VALUES (?,?,?,?,?,0)`).bind(id,u.id,b.stage,b.mode,now)]);
   // Periodic cleanup, outside the response path.
   if(Math.random()<.03)ctx.waitUntil(db.batch([db.prepare('DELETE FROM runs WHERE started_at<?').bind(now-DAY),db.prepare('DELETE FROM runs_god WHERE started_at<?').bind(now-DAY),db.prepare('DELETE FROM sessions WHERE expires_at<?').bind(now),db.prepare('DELETE FROM rate_limits WHERE expires_at<?').bind(now)]).catch(()=>{}));
   return reply({run:id});
  }
  if(typeof b.run!=='string'||! /^g?[a-f0-9]{64}$/.test(b.run))return fail('잘못된 도전 번호입니다.');
  const god=b.run.startsWith('g'),table=god?'runs_god':'runs';if(god)await ensureGodRuns(db);const r=await db.prepare(`SELECT * FROM ${table} WHERE id=? AND user_id=? AND used=0`).bind(b.run,u.id).first();if(!r)return fail('이미 종료되었거나 유효하지 않은 도전입니다.',409);
  const ms=now-r.started_at;const lower=Math.floor((700+counts[r.stage]*900-110)/4000*1000);if(ms<lower||ms>DAY)return fail('기록 검증 실패: 너무 짧거나 만료된 도전입니다.',400);
  // Both statements run atomically; the unused ticket predicate prevents duplicate submissions.
  const result=await db.batch([db.prepare(`INSERT INTO scores(user_id,stage,mode,best_ms,last_ms,achieved_at) SELECT user_id,stage,mode,?,?,? FROM ${table} WHERE id=? AND user_id=? AND used=0 ON CONFLICT(user_id,stage,mode) DO UPDATE SET last_ms=excluded.last_ms,achieved_at=CASE WHEN excluded.best_ms<scores.best_ms THEN excluded.achieved_at ELSE scores.achieved_at END,best_ms=MIN(scores.best_ms,excluded.best_ms)`).bind(ms,ms,now,b.run,u.id),db.prepare(`UPDATE ${table} SET used=1 WHERE id=? AND user_id=? AND used=0`).bind(b.run,u.id)]);if(!result[1].meta.changes)return fail('이미 제출된 기록입니다.',409);
  const mine=await db.prepare('SELECT best_ms,last_ms FROM scores WHERE user_id=? AND stage=? AND mode=?').bind(u.id,r.stage,r.mode).first();const rank=await db.prepare('SELECT COUNT(*)+1 AS rank FROM scores WHERE stage=? AND mode=? AND best_ms<?').bind(r.stage,r.mode,mine.best_ms).first();return reply({time_ms:ms,best_ms:mine.best_ms,rank:rank.rank});
 }
 return fail('요청한 기능을 찾을 수 없습니다.',404);
 }catch(e){if(e instanceof SyntaxError||e.message==='body')return fail('잘못된 요청입니다.');console.error('OVERDRIVE API',e?.message);return fail('서버 오류: D1 설정 또는 서비스 상태를 확인하세요.',500);}}};

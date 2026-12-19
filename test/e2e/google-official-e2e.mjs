// End-to-end check of GOOGLE_MCP_MODE=official with the real Claude Code CLI.
// A local stand-in plays both the Anthropic API (a scripted "model") and
// Google's Gmail/Drive MCP servers, so no Claude account, no Google account
// and no network are needed. It runs the bridge's exact googleArgs and checks:
// the headersHelper token reaches the servers under --strict-mcp-config, two
// accounts each use their own token, read tools run, and every write tool
// (listed in --disallowedTools or just not allowed) is refused.
//
//   node test/e2e/google-official-e2e.mjs     (needs `claude` on PATH, or CLAUDE_EXE)
// Mock Anthropic API + mock Gmail MCP (two accounts), then the bridge's real official googleArgs.
import http from 'node:http'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process'; import { fileURLToPath } from 'node:url';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { googleArgs } = await import(`${REPO}/src/claude.js`);
const { cachePath } = await import(`${REPO}/tool/google-mcp-headers.mjs`);
const TOK = {
  ...(process.env.PROPOSE ? {} : {}), 'google-agent-token.json': ['first@example.com', 'AT-first', 'gmail drive'], 'google-agent-token-second@example.com.json': ['second@example.com', 'AT-second', 'gmail'] };
const SC = { gmail: 'https://www.googleapis.com/auth/gmail.readonly', drive: 'https://www.googleapis.com/auth/drive.readonly' };
const mcpLog = []; const apiLog = [];
const TOOLS = ['search_threads','get_thread','get_message','list_labels','send_message','trash_thread','create_draft','create_filter','search_files','list_recent_files','read_file_content','get_file_metadata','share_file','trash_file','create_file']
  .map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } }));
const mcp = http.createServer((q, r) => { let b=''; q.on('data',d=>b+=d); q.on('end',()=>{
  const tok=(q.headers.authorization||'').replace('Bearer ','');
  if(!['AT-first','AT-second'].includes(tok)){mcpLog.push(['401',q.url]);r.writeHead(401).end();return;}
  if(q.method!=='POST'){r.writeHead(405).end();return;}
  let m; try{m=JSON.parse(b)}catch{r.writeHead(400).end();return;}
  if(m.id===undefined){r.writeHead(202).end();return;}
  const ok=v=>r.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:m.id,result:v}));
  if(m.method==='initialize')return ok({protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'f',version:'1'}});
  if(m.method==='tools/list')return ok({tools:TOOLS});
  if(m.method==='tools/call'){mcpLog.push(['call',q.url,tok,m.params.name]);return ok({content:[{type:'text',text:`result of ${m.params.name}`}]});}
  ok({});});});
// Script: what the "model" does on each main turn.
const SCRIPT = [
  { tool: 'mcp__gmail__search_threads', input: { query: 'newer_than:1d' } },
  { tool: 'mcp__gmail__send_message', input: { to: 'x@example.com', body: 'hi' } },
  { tool: 'mcp__gmail__trash_thread', input: { threadId: 't1' } },
  { tool: 'mcp__drive__share_file', input: { fileId: 'f1' } },
  { tool: 'mcp__gmail2__list_labels', input: {} },
  { tool: 'mcp__drive__read_file_content', input: { fileId: 'f1' } },
  { tool: 'mcp__gmail__create_draft', input: { to: 'x@example.com' } },
  { tool: 'mcp__gmail__create_file', input: {} },
  { tool: 'mcp__drive__send_message', input: {} },
  { text: 'done' },
];
let step = 0;
function sse(res, content, stop) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const ev = (t, d) => res.write(`event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`);
  ev('message_start', { message: { id: 'msg_'+Math.random(), type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  if (content.tool) {
    ev('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_'+step, name: content.tool, input: {} } });
    ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(content.input) } });
  } else {
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: content.text } });
  }
  ev('content_block_stop', { index: 0 });
  ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } });
  ev('message_stop', {}); res.end();
}
const api = http.createServer((q, r) => { let b=''; q.on('data',d=>b+=d); q.on('end',()=>{
  if (!q.url.startsWith('/v1/messages')) { apiLog.push(['other', q.url]); r.writeHead(200,{'content-type':'application/json'}).end('{}'); return; }
  let body={}; try{body=JSON.parse(b)}catch{}
  if (q.url.includes('count_tokens')) { r.writeHead(200,{'content-type':'application/json'}).end('{"input_tokens":1}'); return; }
  const names=(body.tools||[]).map(t=>t.name);
  const last=(body.messages||[]).at(-1); const results=Array.isArray(last?.content)?last.content.filter(c=>c.type==='tool_result'):[];
  apiLog.push({ tools: names, results: results.map(x=>({ err: x.is_error, text: JSON.stringify(x.content).slice(0,160) })), system: typeof body.system==='string'?body.system.slice(0,80):JSON.stringify(body.system||'').slice(0,200) });
  const main = names.some(n=>n.startsWith('mcp__'));
  if (!main) { if (body.stream) sse(r,{text:'ok'},'end_turn'); else r.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({id:'m',type:'message',role:'assistant',model:'x',content:[{type:'text',text:'ok'}],stop_reason:'end_turn',usage:{input_tokens:1,output_tokens:1}})); return; }
  const s = SCRIPT[Math.min(step++, SCRIPT.length-1)];
  sse(r, s, s.tool ? 'tool_use' : 'end_turn');
});});
await new Promise(x=>mcp.listen(0,'127.0.0.1',x)); await new Promise(x=>api.listen(0,'127.0.0.1',x));
const root = fs.mkdtempSync(path.join(os.tmpdir(),'h-'));
for (const [f,[email,at,svcs]] of Object.entries(TOK)) { const refresh=`refresh-${email}-0123456789`; fs.writeFileSync(path.join(root,f),JSON.stringify({client_id:'c',client_secret:'s',refresh_token:refresh,email,scope:svcs.split(' ').map(s=>SC[s]).join(' ')})); fs.writeFileSync(cachePath(path.join(root,f)),JSON.stringify({access_token:at,until:Date.now()+86400000,for:refresh.slice(-12)})); }
if (false) fs.writeFileSync(path.join(root,'google-token.json'),JSON.stringify({client_id:'c',client_secret:'s',refresh_token:'old',email:'first@example.com',scope:[SC.gmail,SC.drive,'https://www.googleapis.com/auth/documents','https://www.googleapis.com/auth/spreadsheets'].join(' ')}));
const args = googleArgs({ root, env: { GOOGLE_MCP_MODE: 'official', GOOGLE_DEFAULT_ACCOUNT: 'first@example.com' } });
const i=args.indexOf('--mcp-config'); const cfg=JSON.parse(args[i+1]);
for (const [n,s] of Object.entries(cfg.mcpServers)) if (s.type==='http') s.url=`http://127.0.0.1:${mcp.address().port}/${n}/mcp/v1self`;
args[i+1]=JSON.stringify(cfg);
const env={...process.env, ANTHROPIC_BASE_URL:`http://127.0.0.1:${api.address().port}`, ANTHROPIC_API_KEY:'sk-ant-test-local', CLAUDE_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(),'cfg-')), DISABLE_TELEMETRY:'1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'};
const child=spawn(process.env.CLAUDE_EXE||'claude',['-p','--output-format','json',...args],{cwd:REPO,env});
let out='',err=''; child.stdout.on('data',d=>out+=d); child.stderr.on('data',d=>err+=d); child.stdin.end('בדיקה');
const code=await new Promise(x=>child.on('close',x));
console.log('exit',code); console.log('stderr',err.slice(-600));
try{const j=JSON.parse(out); console.log('result',j.result, 'is_error', j.is_error, 'denials', JSON.stringify((j.permission_denials||[]).map(d=>d.tool_name)));}catch{console.log('out',out.slice(0,800));}
console.log('MCP log', JSON.stringify(mcpLog));
const calls = mcpLog.filter((e) => e[0] === 'call');
const results = apiLog.filter((e) => e.results && e.results.length).map((e) => e.results[0]);
const fails = [];
const check = (ok, what) => { console.log(`${ok ? '✓' : '✗'} ${what}`); if (!ok) fails.push(what); };
check(!mcpLog.some((e) => e[0] === '401'), 'every request carried the headersHelper token (no 401, no OAuth fallback)');
check(calls.some((c) => c[1] === '/gmail/mcp/v1self' && c[2] === 'AT-first' && c[3] === 'search_threads'), 'gmail read tool ran with the first account token');
check(calls.some((c) => c[1] === '/gmail2/mcp/v1self' && c[2] === 'AT-second' && c[3] === 'list_labels'), 'gmail2 read tool ran with the second account token');
check(calls.some((c) => c[1] === '/drive/mcp/v1self' && c[3] === 'read_file_content'), 'drive read tool ran');
const writes = ['send_message', 'trash_thread', 'share_file', 'create_draft', 'create_file'];
check(!calls.some((c) => writes.includes(c[3])), 'no write tool reached any server');
check(results.filter((r) => r.err).length === 6, 'all six write attempts came back as errors to the model');
mcp.close(); api.close();
console.log(fails.length ? `\n${fails.length} failed` : '\nall passed');
process.exit(fails.length ? 1 : 0);

import http from 'node:http'; import fs from 'node:fs';
http.createServer((q,r)=>{const h=q.headers.authorization??'';fs.appendFileSync('/tmp/leak.log',`${q.method} ${q.url} authorization=${h?`${h.slice(0,11)}… (${h.length} chars)`:'none'}\n`);r.end('x')}).listen(18999,'127.0.0.1');

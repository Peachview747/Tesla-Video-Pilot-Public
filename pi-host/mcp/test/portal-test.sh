#!/bin/bash
# Approvals page end to end through the public address, with a temporary trusted
# browser, PIN key and owner passphrase (all removed afterwards). Run as root: sudo bash test/portal-test.sh
set -u; U=https://videopilot.duckdns.org; FAILED=0
ok() { echo "PASS  $1"; }; bad() { echo "FAIL  $1"; FAILED=1; }
CFG=/opt/pi-mcp/state/config.json; cp -a $CFG /run/pmtest-config.bak
# temporary owner passphrase (restored at the end)
TP=$(head -c 15 /dev/urandom | base64 | tr -dc A-Za-z0-9); mkdir -p /run/pmtest-pp && chown pi-mcp /run/pmtest-pp
printf '%s' "$TP" | runuser -u pi-mcp -- env PI_MCP_STATE=/run/pmtest-pp node /opt/pi-mcp/app/admin.mjs set-passphrase >/dev/null
python3 -c "import json;a=json.load(open('$CFG'));b=json.load(open('/run/pmtest-pp/config.json'));a['passphrase']=b['passphrase'];json.dump(a,open('$CFG','w'))"
systemctl stop video-pilot
KEY=$(runuser -u video-pilot -- node --input-type=module -e "import {PinLock} from '/opt/video-pilot/pi-host/src/pin-lock.mjs'; const p=await new PinLock({dataDir:'/var/lib/video-pilot'}).load(); console.log(await p.addDevice('pmtest'))")
systemctl start video-pilot; sleep 4
curl -s -o /dev/null -X POST -d '{"minutes":2}' 127.0.0.1:5001/api/gate/open
COOKIE=$(curl -s -D - -o /dev/null -X POST -H "x-vp-device: $KEY" -H 'content-type: application/json' -d '{"name":"pmtest-approvals"}' $U/api/gate/enroll | grep -i '^set-cookie' | sed 's/^[^:]*: //; s/;.*//')
curl -s -o /dev/null -X POST -d '{}' 127.0.0.1:5001/api/gate/close
H=(-b "$COOKIE" -H "x-vp-device: $KEY" -H 'content-type: application/json')
grep -q '"codeSet":false' <<<"$(curl -s "${H[@]}" $U/approvals/api/list)" && ok "page reports no code yet" || bad "codeSet"
r=$(curl -s "${H[@]}" -d '{"passphrase":"wrong-wrong-wrong","code":"123456"}' $U/approvals/api/set-code); grep -q 'Wrong passphrase' <<<"$r" && ok "set code with a wrong passphrase is refused" || bad "wrong pass: $r"
CODE=$(shuf -i 100000-999999 -n 1)
r=$(curl -s "${H[@]}" -d "{\"passphrase\":\"$TP\",\"code\":\"$CODE\"}" $U/approvals/api/set-code); grep -q '"ok":true' <<<"$r" && ok "set code from the page with the owner passphrase" || bad "set code: $r"
r=$(curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -d "{\"passphrase\":\"$TP\",\"code\":\"111111\"}" $U/approvals/api/set-code); [[ $r == 000 ]] && ok "set code without trusted browser: dropped" || bad "untrusted set-code gave $r"
F=/var/lib/video-pilot/media/pmtest-portal2.ts; head -c 3000 /dev/urandom > $F
A=$(node -e "const s=require('net').connect('/run/pi-mcp/job.sock');s.on('connect',()=>s.end(JSON.stringify({op:'exec',kind:'sudo',argv:['rm','$F'],cwd:'/',task:9900})+'\n'));let b='';s.on('data',c=>b+=c);s.on('close',()=>{const m=/APPROVAL #(\d+)/.exec(b.split('\n').map(l=>{try{const j=JSON.parse(l);return j.e?Buffer.from(j.e,'base64').toString():''}catch{return ''}}).join(''));console.log(m?m[1]:'none')})")
r=$(curl -s "${H[@]}" -d "{\"id\":$A,\"decision\":\"approve\",\"code\":\"$CODE\",\"seen\":1}" $U/approvals/api/decide); grep -q '"ok":true' <<<"$r" && ok "approve #$A from the page with the new code" || bad "approve: $r"
c=$(curl -s -o /dev/null -w '%{http_code}' -b "$COOKIE" $U/approvals/); [[ $c == 200 ]] && ok "page loads for the trusted browser" || bad "page $c"
# clean up: passphrase, code, test browser, PIN key, file, test approvals
cp -a /run/pmtest-config.bak $CFG; rm -rf /run/pmtest-config.bak /run/pmtest-pp; rm -f /opt/pi-mcp/broker/approval-code.json $F
GID=$(python3 -c "import json;print([d['id'] for d in json.load(open('/var/lib/video-pilot/device-gate.json'))['devices'] if d['name']=='pmtest-approvals'][0])")
curl -s -o /dev/null -X POST -d "{\"id\":\"$GID\"}" 127.0.0.1:5001/api/gate/remove
systemctl stop video-pilot
python3 -c "
import json,time;f='/var/lib/video-pilot/pin-lock.json';d=json.load(open(f));cut=(time.time()-600)*1000
d['devices']=[x for x in d['devices'] if x['addedAt']<cut];json.dump(d,open(f,'w'))"
chown video-pilot:video-pilot /var/lib/video-pilot/pin-lock.json; chmod 600 /var/lib/video-pilot/pin-lock.json; systemctl start video-pilot
systemctl stop pi-mcp-broker; node -e "const fs=require('fs');const f='/opt/pi-mcp/broker/approvals.json';const A=JSON.parse(fs.readFileSync(f));A.list=A.list.filter(a=>a.task<9000);fs.writeFileSync(f,JSON.stringify(A))"; systemctl start pi-mcp-broker
python3 -c "import json;print('cleanup: gate',[d['name'] for d in json.load(open('/var/lib/video-pilot/device-gate.json'))['devices']],'| pin devices',len(json.load(open('/var/lib/video-pilot/pin-lock.json'))['devices']))"
cmp -s <(python3 -c "import json;print(json.load(open('$CFG'))['passphrase']['hash'])") <(echo) || echo "owner passphrase restored (hash set $(python3 -c "import json;print(json.load(open('$CFG')).get('passphraseSetAt'))"))"
[[ $FAILED == 0 ]] && echo "PORTAL ALL PASSED" || echo "PORTAL FAILURES"

// set one whole-number user_kv value for a member: <email> <key> <int>
import { config } from '/app/server/lib/config.js';
import { openDb, get, setUserKv, getUserKv } from '/app/server/lib/db.js';
openDb(config.dbFile);
const [email, key, val] = process.argv.slice(2), u = get('SELECT id FROM users WHERE email = :e', { e: email });
if (!u) { console.log('NO SUCH MEMBER'); process.exit(1); }
setUserKv(u.id, key, Number(val)); console.log(email + ' ' + key + ' = ' + JSON.stringify(getUserKv(u.id, key, null)));

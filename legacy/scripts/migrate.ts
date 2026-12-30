import { loadConfig } from '../src/config.ts';
import { Db } from '../src/db/db.ts';

const config = loadConfig();
const db = new Db(config.databasePath);
const ran = db.migrate();
process.stdout.write(ran.length ? `Applied: ${ran.join(', ')}\n` : 'Database is up to date.\n');
db.close();

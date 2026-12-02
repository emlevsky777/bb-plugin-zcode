// Runs in the existing native supervisor before native spawn. A delayed old
// generation cannot register after a bridge-death reservation was superseded.
export const supervisorOwnershipProgram = String.raw`
let ownershipDb;
function ownershipUpdate(phase) {
  if (!launch.ownership) return;
  const { database, key, generation } = launch.ownership;
  ownershipDb ||= new (require('node:sqlite').DatabaseSync)(database);
  ownershipDb.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE');
  try {
    const row = ownershipDb.prepare('SELECT value FROM owners WHERE key=?').get(key);
    const owner = row && JSON.parse(row.value);
    if (!owner || owner.generation !== generation || (phase === 'running' && owner.phase !== 'reserved')) throw Error('Native ownership generation changed');
    // Fork children share this supervisor only until positive session/close.
    // Settlement covers still-resident children even if their ACK was lost.
    const siblings = ownershipDb.prepare('SELECT key,value FROM owners').all();
    for (const sibling of siblings) {
      const value = JSON.parse(sibling.value);
      if (value.generation === generation && value.phase !== 'released')
        ownershipDb.prepare('UPDATE owners SET value=? WHERE key=?').run(JSON.stringify({ ...value, phase, pgid: process.pid }), sibling.key);
    }
    ownershipDb.exec('COMMIT');
  } catch (error) { ownershipDb.exec('ROLLBACK'); throw error; }
}
`;
